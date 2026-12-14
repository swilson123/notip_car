//WitMotion HWT906 standard protocol: 11 byte packets
//[0x55][type][8 data bytes][checksum = low byte of the sum of the first 10 bytes]
//type 0x51 = acceleration: x, y, z as int16 little-endian, g = value / 32768 * 16
//type 0x53 = angle: roll, pitch, yaw as int16 little-endian, degrees = value / 32768 * 180
var PACKET_LENGTH = 11;
var HEADER = 0x55;
var TYPE_ACCEL = 0x51;
var TYPE_ANGLE = 0x53;

//Motion check: a short average of the acceleration minus a long average (gravity + how the car is tilted).
//Driving off pushes the short average away from the long one for seconds; vibration, doors and Noah undocking are brief jolts.
var FAST_TAU_S = 0.5;
var SLOW_TAU_S = 10;
var MAX_CHUNK_GAP_S = 0.5;

var update_motion = function (white_rabbit, samples, now) {
	var car = white_rabbit.car;
	var rtk = white_rabbit.rtk;

	//Several packets arrive in one serial chunk with the same Date.now(), so spread the chunk's time over them
	var chunk_s = car.accel_last_chunk ? Math.min((now - car.accel_last_chunk) / 1000, MAX_CHUNK_GAP_S) : 0;
	car.accel_last_chunk = now;
	var dt = chunk_s / samples.length;

	samples.forEach(function (a) {
		if (!car.accel_fast) {
			car.accel_fast = a.slice();
			car.accel_slow = a.slice();
			return;
		}
		var fast_k = 1 - Math.exp(-dt / FAST_TAU_S);
		var slow_k = 1 - Math.exp(-dt / SLOW_TAU_S);
		for (var i = 0; i < 3; i++) {
			car.accel_fast[i] += (a[i] - car.accel_fast[i]) * fast_k;
			car.accel_slow[i] += (a[i] - car.accel_slow[i]) * slow_k;
		}
	});

	var metric = Math.hypot(car.accel_fast[0] - car.accel_slow[0], car.accel_fast[1] - car.accel_slow[1], car.accel_fast[2] - car.accel_slow[2]);
	car.accel_motion_metric_g = metric;
	car.accel_update = now;
	if (metric > car.accel_peak_g) {
		car.accel_peak_g = metric;
	}

	if (metric > rtk.motion_accel_g) {
		if (!car.accel_motion_start) {
			car.accel_motion_start = now;
		}
		if (now - car.accel_motion_start >= rtk.motion_seconds * 1000) {
			car.accel_motion_time = now;
			car.accel_motion_since = car.accel_motion_start;
		}
	}
	else {
		car.accel_motion_start = 0;
	}
};

var imu_message_handler = function (white_rabbit, data) {

	var imu = white_rabbit.imu_port;
	var accel_samples = [];
	imu.buffer = Buffer.concat([imu.buffer, data]);

	while (imu.buffer.length >= PACKET_LENGTH) {
		if (imu.buffer[0] !== HEADER) {
			imu.buffer = imu.buffer.slice(1);
			continue;
		}

		var sum = 0;
		for (var i = 0; i < PACKET_LENGTH - 1; i++) {
			sum += imu.buffer[i];
		}
		// if ((sum & 0xFF) !== imu.buffer[PACKET_LENGTH - 1]) {
		// 	//Not a real packet start, resync one byte on
		// 	imu.buffer = imu.buffer.slice(1);
		// 	continue;
		// }

		var packet = imu.buffer.slice(0, PACKET_LENGTH);
		imu.buffer = imu.buffer.slice(PACKET_LENGTH);

		if (packet[1] === TYPE_ACCEL) {
			accel_samples.push([
				packet.readInt16LE(2) / 32768 * 16,
				packet.readInt16LE(4) / 32768 * 16,
				packet.readInt16LE(6) / 32768 * 16,
			]);
		}
		else if (packet[1] === TYPE_ANGLE) {
			var roll = packet.readInt16LE(2) / 32768 * 180;
			var pitch = packet.readInt16LE(4) / 32768 * 180;
			var yaw = packet.readInt16LE(6) / 32768 * 180;

			//IMU yaw is counter-clockwise positive; compass heading is clockwise from north
			var heading = white_rabbit.imu_heading_reverse ? -yaw : yaw;
			heading = heading + white_rabbit.imu_heading_offset;
			heading = ((heading % 360) + 360) % 360;

			white_rabbit.car.roll = roll;
			white_rabbit.car.pitch = pitch;
			white_rabbit.car.yaw = yaw;
			white_rabbit.car.heading = heading;
			white_rabbit.car.last_update = Date.now();
			//console.log(white_rabbit.car.heading);
		}
	}

	if (accel_samples.length > 0) {
		update_motion(white_rabbit, accel_samples, Date.now());
	}
};


module.exports = imu_message_handler;
