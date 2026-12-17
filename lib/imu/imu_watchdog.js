//The IMU's USB serial port can stay open while the IMU itself stops sending (power glitch on the IMU, loose wire),
//so no 'close' or 'error' ever fires and the heading just goes stale. If no angle packet has arrived for
//imu_watchdog_seconds, close the port: the 'close' handler in imu_connect.js resets it and the next port scan reopens it.

var imu_watchdog = function (white_rabbit) {
	var imu = white_rabbit.imu_port;

	if (!imu.connected || !imu.serial) {
		return;
	}

	var now = Date.now();
	//Count from when the port opened, so a port that never sent anything is caught too
	var last_heard = Math.max(white_rabbit.car.last_update, imu.opened_at || 0);
	var silent_ms = now - last_heard;

	if (silent_ms < white_rabbit.imu_watchdog_seconds * 1000) {
		return;
	}

	console.log('IMU watchdog: no angle packet for ' + (silent_ms / 1000).toFixed(1) + ' s - closing IMU port to reconnect');

	//Keep the port scan from reopening the port until this close has finished
	imu.connected = false;
	imu.connecting = true;

	var serial = imu.serial;
	serial.close(function (err) {
		if (err) {
			console.log('IMU watchdog: close failed: ' + err.message);
			//No 'close' event will come, so reset the port here
			if (imu.serial === serial && imu.lost) {
				imu.lost(err);
			}
		}
	});
};


module.exports = imu_watchdog;
