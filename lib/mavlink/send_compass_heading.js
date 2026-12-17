//Send the car's IMU compass heading to Noah as a NAMED_VALUE_FLOAT (name "CAR_HDG", value = degrees 0-360)
var IMU_STALE_MS = 1000;

//Whether the last check had a fresh heading (null until the first check), so a change is logged once and not every tick
var heading_fresh = null;

var send_compass_heading = function (white_rabbit) {
	var car = white_rabbit.car;
	var now = Date.now();

	//Don't send an old heading if the IMU has gone quiet
	var fresh = car.heading !== null && now - car.last_update <= IMU_STALE_MS;
	if (fresh !== heading_fresh) {
		if (fresh) {
			console.log('CAR_HDG: IMU heading is back, sending to Noah again (' + car.heading.toFixed(1) + ' deg)');
		}
		else if (car.heading === null) {
			console.log('CAR_HDG: no IMU heading - not sending heading to Noah (IMU port connected: ' + white_rabbit.imu_port.connected + ')');
		}
		else {
			console.log('CAR_HDG: IMU heading is stale (last update ' + ((now - car.last_update) / 1000).toFixed(1) +
				' s ago) - not sending heading to Noah');
		}
		heading_fresh = fresh;
	}

	if (!fresh || !white_rabbit.radio_port.connected || !white_rabbit.radio_port.mavlink) {
		return;
	}

	var time_boot_ms = (now - white_rabbit.radio_port.mavlink.startup_time) >>> 0;

	var request = new white_rabbit.mavlink.messages.named_value_float(
		time_boot_ms,
		white_rabbit.heading_message_name,
		car.heading
	);

	white_rabbit.send_mavlink_command(white_rabbit, null, request);
};


module.exports = send_compass_heading;
