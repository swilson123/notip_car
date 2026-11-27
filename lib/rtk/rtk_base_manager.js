//Runs once a second. Gets the base station position locked in as fast as possible after the car parks:
//  waiting_for_stop -> car stopped for rtk_stationary_seconds ->
//      Here 4 has an RTK fixed position from car NTRIP -> fixed at that position (cm absolute, no survey needed)
//      no car NTRIP (or no RTK fix within rtk_ntrip_fix_timeout_seconds) -> surveying -> survey valid -> fixed
//  surveying + car moves -> waiting_for_stop (survey of a moving antenna is useless)
//  fixed + IMU heading changes -> waiting_for_stop (car has driven off, the old base position is wrong)
//  fixed + IMU accelerometer shows the car driving -> waiting_for_stop (catches a straight pull-forward the heading check misses)
//  fixed + Noah (still docked, plain 3D fix) is far from the base position -> survey again (base was locked somewhere else)
//  rtk_here4_base off -> rover (Here 4 is just a GPS for the NTRIP location updates)
//The receiver keeps tracking satellites the whole drive so it's warm and converges quickly on arrival.
//While the base is locked its own GPS reports the locked position and zero speed, so it can't tell that the car moved.
var PVT_STALE_MS = 3000;
var IMU_STALE_MS = 1000;
var PROGRESS_LOG_MS = 5000;
var MOTION_LOG_MS = 60000;
var NOAH_GPS_STALE_MS = 2000;
var NOAH_MAX_H_ACC_M = 10;
var GPS_3D_FIX = 3;
var RTK_FIXED = 2;

var heading_difference = function (a, b) {
	var d = Math.abs(a - b) % 360;
	return d > 180 ? 360 - d : d;
};

var ecef_to_lat_lon = function (x, y, z) {
	var a = 6378137;
	var e2 = 6.69437999014e-3;
	var p = Math.hypot(x, y);
	var lat = Math.atan2(z, p * (1 - e2));
	for (var i = 0; i < 5; i++) {
		var n = a / Math.sqrt(1 - e2 * Math.sin(lat) * Math.sin(lat));
		var h = p / Math.cos(lat) - n;
		lat = Math.atan2(z, p * (1 - e2 * n / (n + h)));
	}
	return { lat: lat * 180 / Math.PI, lon: Math.atan2(y, x) * 180 / Math.PI };
};

var distance_m = function (lat1, lon1, lat2, lon2) {
	var north = (lat2 - lat1) * 111132;
	var east = (lon2 - lon1) * 111320 * Math.cos((lat1 + lat2) / 2 * Math.PI / 180);
	return { north: north, east: east, total: Math.hypot(north, east) };
};

var median = function (values) {
	var sorted = values.slice().sort(function (a, b) { return a - b; });
	var mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

//Fix 1: has the IMU seen the car drive since the base was locked?
var car_moved_by_accel = function (white_rabbit, now) {
	var rtk = white_rabbit.rtk;
	var car = white_rabbit.car;

	if (now - car.accel_update >= IMU_STALE_MS) {
		if (!rtk.accel_missing_logged) {
			rtk.accel_missing_logged = true;
			console.log('RTK no IMU acceleration data - while the base is locked only a heading change can show the car moved');
		}
		return false;
	}
	rtk.accel_missing_logged = false;

	//One line a minute so the threshold can be tuned from real drives
	if (rtk.last_motion_log < rtk.fixed_time) {
		rtk.last_motion_log = now;
		car.accel_peak_g = 0;
	}
	else if (now - rtk.last_motion_log >= MOTION_LOG_MS) {
		console.log('RTK base locked: IMU motion peak ' + car.accel_peak_g.toFixed(3) + ' g in the last minute (limit ' + rtk.motion_accel_g + ' g for ' + rtk.motion_seconds + 's)');
		rtk.last_motion_log = now;
		car.accel_peak_g = 0;
	}

	//Only acceleration that started after the lock counts (braking into the parking spot can still be fading out)
	if (car.accel_motion_time > rtk.fixed_time && car.accel_motion_since > rtk.fixed_time) {
		console.log('RTK car is moving (IMU acceleration ' + car.accel_motion_metric_g.toFixed(3) + ' g for over ' + rtk.motion_seconds + 's), base position dropped');
		return true;
	}
	return false;
};

//Fix 4: compare the locked base position with Noah's own GPS while Noah is still docked on the car.
//Only plain 3D fixes count - once Noah has DGPS/RTK its position already includes any error in the base position.
//Returns true if it restarted the survey.
var check_against_noah = function (white_rabbit, now) {
	var rtk = white_rabbit.rtk;
	var noah = white_rabbit.noah;
	var gps = noah.gps;

	if (rtk.noah_check_done || !rtk.base_position) {
		return false;
	}

	//Once Noah has been armed it may have driven off, and its position no longer says where the car is
	if (noah.armed === true) {
		rtk.noah_armed_since_lock = true;
	}
	if (rtk.noah_armed_since_lock) {
		return false;
	}

	if (!gps || gps.time === rtk.noah_check_last_gps_time || now - gps.time > NOAH_GPS_STALE_MS) {
		return false;
	}
	rtk.noah_check_last_gps_time = gps.time;

	if (gps.fix_type !== GPS_3D_FIX || gps.lat === null || gps.lon === null || (gps.h_acc !== null && gps.h_acc > NOAH_MAX_H_ACC_M)) {
		return false;
	}

	rtk.noah_check_positions.push({ lat: gps.lat, lon: gps.lon });
	if (rtk.noah_check_positions.length < rtk.noah_check_samples) {
		return false;
	}

	rtk.noah_check_done = true;
	var noah_lat = median(rtk.noah_check_positions.map(function (p) { return p.lat; }));
	var noah_lon = median(rtk.noah_check_positions.map(function (p) { return p.lon; }));
	var base = rtk.base_position;
	var d = distance_m(noah_lat, noah_lon, base.lat, base.lon);
	var summary = 'base position is ' + d.total.toFixed(1) + ' m from docked Noah (' + d.north.toFixed(1) + ' m N, ' + d.east.toFixed(1) + ' m E; ' +
		rtk.noah_check_positions.length + ' Noah 3D fixes at ' + noah_lat.toFixed(7) + ', ' + noah_lon.toFixed(7) + ')';

	if (d.total <= rtk.noah_check_distance_m) {
		console.log('RTK base check OK: ' + summary);
		rtk.noah_check_resurveys = 0;
		return false;
	}

	if (rtk.noah_check_resurveys >= rtk.noah_check_max_resurveys) {
		console.log('RTK WARNING base check failed again: ' + summary + ' - already surveyed ' + rtk.noah_check_resurveys +
			' times here, keeping this position. Check where Noah and the car are.');
		return false;
	}

	rtk.noah_check_resurveys++;
	console.log('RTK base check FAILED: ' + summary + ', limit ' + rtk.noah_check_distance_m + ' m - surveying again');
	white_rabbit.rtk_set_survey(white_rabbit, 'survey');
	return true;
};

var rtk_base_manager = function (white_rabbit) {
	var rtk = white_rabbit.rtk;
	var now = Date.now();

	if (!white_rabbit.rtk_port.connected || rtk.state === 'disconnected') {
		return;
	}

	//Toggle changed..........................
	if (!white_rabbit.rtk_options.here4_base) {
		if (rtk.state !== 'rover') {
			console.log('Here 4 base station turned off');
			white_rabbit.rtk_set_survey(white_rabbit, 'rover');
		}
		return;
	}
	if (rtk.state === 'rover') {
		console.log('Here 4 base station turned on');
		rtk.state = 'waiting_for_stop';
		rtk.stopped_since = 0;
	}

	var pvt = rtk.pvt;
	var pvt_fresh = pvt && now - pvt.time < PVT_STALE_MS;
	//Only call it moving when the speed is bigger than the receiver's own speed uncertainty (poor sky view = noisy speed)
	var moving = pvt_fresh && pvt.g_speed_mps > rtk.moving_speed_mps && pvt.g_speed_mps > pvt.s_acc_mps;
	var rtk_fixed = pvt_fresh && pvt.carr_soln === RTK_FIXED;
	var car = white_rabbit.car;
	var imu_fresh = car.heading !== null && now - car.last_update < IMU_STALE_MS;

	if (rtk.state === 'waiting_for_stop') {
		if (pvt_fresh && pvt.fix_type >= 3 && !moving) {
			if (!rtk.stopped_since) {
				rtk.stopped_since = now;
			}

			var stopped_ms = now - rtk.stopped_since;
			if (stopped_ms >= rtk.stationary_seconds * 1000) {
				if (rtk_fixed) {
					white_rabbit.rtk_set_survey(white_rabbit, 'fixed', pvt);
					rtk.fixed_heading = imu_fresh ? car.heading : null;
				}
				else if (!white_rabbit.ntrip.healthy || stopped_ms >= (rtk.stationary_seconds + rtk.ntrip_fix_timeout_seconds) * 1000) {
					white_rabbit.rtk_set_survey(white_rabbit, 'survey');
				}
				else if (now - rtk.last_progress_log > PROGRESS_LOG_MS) {
					rtk.last_progress_log = now;
					console.log('RTK waiting for Here 4 RTK fix from car NTRIP (' + (pvt.carr_soln === 1 ? 'float' : 'no RTK') + ', ' + pvt.num_sv + ' sats)');
				}
			}
		}
		else {
			rtk.stopped_since = 0;
		}
	}
	else if (rtk.state === 'surveying') {
		var svin = rtk.svin;
		//Ignore a NAV-SVIN from before the restart (its duration would be longer than this survey has run)
		var svin_current = svin && svin.time > rtk.survey_started && svin.duration <= (now - rtk.survey_started) / 1000 + 2;

		if (moving) {
			console.log('RTK survey-in aborted, car is moving (' + pvt.g_speed_mps.toFixed(2) + ' m/s)');
			white_rabbit.rtk_set_survey(white_rabbit, 'rover');
		}
		else if (rtk_fixed) {
			//Car NTRIP came through mid-survey - its RTK position beats the survey
			white_rabbit.rtk_set_survey(white_rabbit, 'fixed', pvt);
			rtk.fixed_heading = imu_fresh ? car.heading : null;
		}
		else if (svin_current && svin.valid) {
			var surveyed = ecef_to_lat_lon(svin.ecef_x, svin.ecef_y, svin.ecef_z);
			rtk.state = 'fixed';
			rtk.fixed_time = now;
			rtk.base_position = { ecef_x: svin.ecef_x, ecef_y: svin.ecef_y, ecef_z: svin.ecef_z, lat: surveyed.lat, lon: surveyed.lon, accuracy_m: svin.mean_acc_m, source: 'survey' };
			rtk.fixed_heading = imu_fresh ? car.heading : null;
			console.log('RTK base position fixed after ' + ((now - rtk.survey_started) / 1000).toFixed(0) + 's survey-in, accuracy ' +
				svin.mean_acc_m.toFixed(3) + 'm (' + pvt.lat.toFixed(7) + ', ' + pvt.lon.toFixed(7) + ')');
		}
		else if (svin_current && now - rtk.last_progress_log > PROGRESS_LOG_MS) {
			rtk.last_progress_log = now;
			console.log('RTK survey-in: ' + svin.duration + 's, accuracy ' + svin.mean_acc_m.toFixed(2) + 'm, ' +
				(pvt_fresh ? pvt.num_sv : '?') + ' sats, ' + rtk.rtcm_sent + ' RTCM msgs sent to Noah');
		}
	}
	else if (rtk.state === 'fixed') {
		if (rtk.heading_restart_deg > 0 && imu_fresh) {
			if (rtk.fixed_heading === null) {
				rtk.fixed_heading = car.heading;
			}
			else if (heading_difference(car.heading, rtk.fixed_heading) > rtk.heading_restart_deg) {
				console.log('RTK car heading changed ' + heading_difference(car.heading, rtk.fixed_heading).toFixed(0) + ' deg, car has moved');
				rtk.noah_check_resurveys = 0;
				white_rabbit.rtk_set_survey(white_rabbit, 'rover');
				return;
			}
		}

		if (car_moved_by_accel(white_rabbit, now)) {
			rtk.noah_check_resurveys = 0;
			white_rabbit.rtk_set_survey(white_rabbit, 'rover');
			return;
		}

		check_against_noah(white_rabbit, now);
	}
};


module.exports = rtk_base_manager;
