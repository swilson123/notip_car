/*
#========================================================================================================================================== #
..................................................................Global Variables.........................................................
#========================================================================================================================================== #
*/

var path = require('path');

//Start logging first so every console.log below goes to the log files...
var log = require('./lib/logging/logging.js');

console.log('...................................................White Rabbit Car............................................');

//Fetch setup params......................
var fs = require('fs');
var config = null;

try {
	var data = fs.readFileSync(path.join(__dirname, 'setup.json'));
	config = JSON.parse(data);

} catch (err) {
	console.log('There has been an error reading/parsing the setup JSON.');
	console.log(err);
	process.exit(1);
}

//NTRIP login lives outside setup.json so the password never gets committed (ntrip_credentials.json is in .gitignore)
var ntrip_credentials = {};

try {
	ntrip_credentials = JSON.parse(fs.readFileSync(path.join(__dirname, 'ntrip_credentials.json')));
} catch (err) {
	console.log('No ntrip_credentials.json - NTRIP on the car will not connect');
}

//mavlink2.js (same file Noah uses - Noah's parser only accepts MAVLink 2 frames) exports the message namespace and defines the MAVLink parser class as a global
if (!process.env.ARK_MIDDLEWARE_TOKEN) {
	console.log('ARK_MIDDLEWARE_TOKEN is not set - ATLAS fleet state POSTs will be rejected with 401');
}

var mavlink = require('./lib/mavlink/mavlink2.js');

var white_rabbit = {
	SerialPort: require('serialport').SerialPort,
	net: require('net'),
	log: log,
	mavlink: mavlink,
	MAVLink: global.MAVLink,
	connect_to_radio: require('./lib/mavlink/connect_to_radio.js'),
	create_mavlink_server: require('./lib/mavlink/create_mavlink_server.js'),
	mavlink_message_handler: require('./lib/mavlink/mavlink_message_handler.js'),
	mavlink_frame_splitter: require('./lib/mavlink/mavlink_frame_splitter.js'),
	send_mavlink_command: require('./lib/mavlink/send_mavlink_command.js'),
	send_compass_heading: require('./lib/mavlink/send_compass_heading.js'),
	imu_connect: require('./lib/imu/imu_connect.js'),
	imu_message_handler: require('./lib/imu/imu_message_handler.js'),
	imu_watchdog: require('./lib/imu/imu_watchdog.js'),
	ubx: require('./lib/rtk/ubx.js'),
	rtk_connect: require('./lib/rtk/rtk_connect.js'),
	rtk_configure: require('./lib/rtk/rtk_configure.js'),
	rtk_message_handler: require('./lib/rtk/rtk_message_handler.js'),
	rtk_set_survey: require('./lib/rtk/rtk_set_survey.js'),
	rtk_base_manager: require('./lib/rtk/rtk_base_manager.js'),
	send_rtcm_to_noah: require('./lib/rtk/send_rtcm_to_noah.js'),
	send_rtk_options_to_noah: require('./lib/rtk/send_rtk_options_to_noah.js'),
	rtcm_frame_splitter: require('./lib/rtk/rtcm_frame_splitter.js'),
	create_ntrip_client: require('./lib/ntrip/create_ntrip_client.js'),
	update_ntrip_location: require('./lib/ntrip/update_ntrip_location.js'),
	ntrip_manager: require('./lib/ntrip/ntrip_manager.js'),
	mission_upload: require('./lib/mavlink/mission_upload.js'),
	mission_upload_handler: require('./lib/mavlink/mission_upload_handler.js'),
	mission_upload_finish: require('./lib/mavlink/mission_upload_finish.js'),
	fetch_atlas_dispatch: require('./lib/atlas/fetch_atlas_dispatch.js'),
	atlas_dispatch_to_noah: require('./lib/atlas/atlas_dispatch_to_noah.js'),
	send_dispatch_json_to_noah: require('./lib/atlas/send_dispatch_json_to_noah.js'),
	send_groundstation_to_noah: require('./lib/atlas/send_groundstation_to_noah.js'),
	post_fleet_state: require('./lib/atlas/post_fleet_state.js'),
	radio_comName: config.radio_comName,
	radio_baudrate: config.radio_baudrate,
	witmotion_hwt906_comName: config.witmotion_hwt906_comName,
	witmotion_hwt906_baudrate: config.witmotion_hwt906_baudrate,

	//Telemetry radio connected to Noah.......................
	radio_port: {
		comName: null,
		productId: config.radio_productId || 'EA60',
		baudrate: config.radio_baudrate,
		serial: null,
		connecting: false,
		connected: false,
		mavlink: null,
		//Identity used for messages this bridge creates (the compass heading)
		commandSystem: config.bridge_system_id || 255,
		commandComponent: config.bridge_component_id || 158,
		//TCP server Mission Planner connects to.....
		ip_address: config.mission_planner_ip_address || '0.0.0.0',
		port: config.mission_planner_port || 5760,
		server: null,
		mavlink_sockets: [],
	},

	//WitMotion HWT906 IMU..................................
	imu_port: {
		comName: config.witmotion_hwt906_comName,
		productId: config.witmotion_hwt906_productId || '7523',
		baudrate: config.witmotion_hwt906_baudrate,
		serial: null,
		connecting: false,
		connected: false,
		buffer: Buffer.alloc(0),
	},

	//Latest car orientation from the IMU...................
	car: {
		heading: null,		//degrees 0-360, clockwise from north
		roll: null,
		pitch: null,
		yaw: null,			//raw IMU yaw, -180..180
		last_update: 0,
		//Accelerometer motion check (see imu_message_handler.js)
		accel_fast: null,		//[x, y, z] g, short average (smooths vibration)
		accel_slow: null,		//[x, y, z] g, long average (gravity + tilt)
		accel_last_chunk: 0,
		accel_update: 0,		//last time an acceleration packet arrived
		accel_motion_metric_g: 0,
		accel_motion_start: 0,	//when the metric first went over the threshold
		accel_motion_time: 0,	//last time sustained acceleration (= the car driving) was seen
		accel_motion_since: 0,	//when that sustained acceleration started
		accel_peak_g: 0,		//biggest metric since the base manager last logged it
	},

	heading_send_rate_hz: config.heading_send_rate_hz || 5,
	heading_message_name: config.heading_message_name || 'CAR_HDG',
	imu_heading_offset: config.imu_heading_offset || 0,
	imu_heading_reverse: config.imu_heading_reverse !== false,
	imu_watchdog_seconds: config.imu_watchdog_seconds || 5,	//reopen the IMU port after this long with no angle packet

	//What we hear from Noah..................................
	noah: {
		system_id: null,
		last_heartbeat: 0,
		gps: null,				//latest GPS_RAW_INT
		battery_percent: null,
		current_waypoint_sequence: null,
		ntrip_ok: null,			//Noah's own NTRIP status (NAMED_VALUE_INT "NTRIP_OK")
		ntrip_ok_time: 0,
		armed: null,			//from the Pixhawk heartbeat, null until the first one
		pi_system_id: null,		//Noah's Raspberry Pi (heartbeat with no autopilot) - where the dispatch JSON goes
		pi_component_id: null,
	},

	//Who gives Noah its waypoints: "mission_planner" (written to the Pixhawk by hand) or "atlas" (car pulls them on arm)
	groundstation: config.groundstation || 'mission_planner',

	//Atlas ground station..................................
	atlas: {
		dispatch_url: config.atlas_dispatch_url,
		noah_id: config.atlas_noah_id,			//only accept dispatches for this Noah
		ark_id: config.atlas_ark_id,			//...and this car
		middleware_id: config.atlas_middleware_id || 'mw-ark-01',
		ingest_url: config.atlas_ingest_url || 'https://atlas-staging-backend-hpqlw.ondigitalocean.app/api/fleet/middleware/ingest',
		middleware_token: "w1qhfyT8RfILzEK1-2pXgsXTA2KMZXOsRSoGm9Rdxl47uHjcbOnbtkgXQY2i8ouh",
		fleet_state_in_flight: false,
		default_altitude_m: config.atlas_default_altitude_m || 0,	//used when a waypoint has no altitude
		busy: false,
		last_dispatch_id: null,
	},

	//Mission upload to Noah's Pixhawk in progress..................................
	mission_upload_state: {
		active: false,
		items: null,
		target_system: null,
		target_component: null,
		started: 0,
		requested: false,
		timer: null,
		done: null,
	},

	//Whole dispatch JSON going to Noah's Raspberry Pi over MAVLink TUNNEL..................................
	dispatch_json_state: {
		active: false,
		transfer_id: 0,
		chunks: null,
		round: 0,
		timer: null,
		chunk_timer: null,
		done: null,
		rtcm_paused: false,		//RTK corrections held off while a transfer is active
	},

	//Which RTK correction options are on (rtk_car_ntrip / rtk_noah_ntrip / rtk_here4_base in setup.json, re-read live)
	rtk_options: {
		car_ntrip: config.rtk_car_ntrip === true,
		noah_ntrip: config.rtk_noah_ntrip === true,
		here4_base: config.rtk_here4_base === true,
	},

	//Car NTRIP client (Ohio Real Time Network)..................................
	ntrip: {
		address: config.ntrip_address,
		port_number: config.ntrip_port || 2101,
		mountpoint: config.ntrip_mountpoint,
		username: ntrip_credentials.username,
		password: ntrip_credentials.password,
		client: null,
		connected: false,
		healthy: false,			//corrections arriving right now
		splitter: null,
		GGA: null,				//car position sent to the caster for VRS
		last_location_update: 0,
		last_data_time: 0,
		last_rtcm_time: 0,
		last_close_time: 0,
		bytes: 0,
	},

	//Here 4 Base (u-blox F9P) on USB..................................
	rtk_port: {
		comName: null,
		vendorId: (config.rtk_vendorId || '1546').toLowerCase(),	//u-blox USB vendor id
		baudrate: config.rtk_baudrate || 115200,
		serial: null,
		connecting: false,
		connected: false,
		buffer: Buffer.alloc(0),
	},

	//RTK base state + corrections sent to Noah.......................
	rtk: {
		state: 'disconnected',		//disconnected | rover | waiting_for_stop | surveying | fixed
		pvt: null,					//latest UBX-NAV-PVT from the base
		svin: null,					//latest UBX-NAV-SVIN (survey-in progress)
		stopped_since: 0,
		survey_started: 0,
		last_progress_log: 0,
		base_position: null,		//where the base got fixed (survey-in or NTRIP RTK fix)
		fixed_heading: null,		//car heading when the base position was fixed
		rtcm_seq: 0,
		rtcm_sent: 0,
		rtcm_bytes: 0,
		active_source: null,		//which source/priority is feeding Noah right now
		rtcm_messages: config.rtk_rtcm_messages || [1005, 1074, 1084, 1094, 1124, 1230],
		survey_min_seconds: config.rtk_survey_min_seconds || 30,
		survey_accuracy_m: config.rtk_survey_accuracy_m || 2.0,
		stationary_seconds: config.rtk_stationary_seconds || 3,
		moving_speed_mps: config.rtk_moving_speed_mps || 1.0,
		heading_restart_deg: config.rtk_heading_restart_deg !== undefined ? config.rtk_heading_restart_deg : 20,
		ntrip_fix_timeout_seconds: config.rtk_ntrip_fix_timeout_seconds || 60,
		fixed_time: 0,				//when the base position was locked
		//Fix 1: car moved while the base is locked, seen by the IMU accelerometer
		motion_accel_g: config.rtk_motion_accel_g || 0.05,
		motion_seconds: config.rtk_motion_seconds || 1.0,
		last_motion_log: 0,
		accel_missing_logged: false,
		//Fix 4: locked base position vs Noah's own uncorrected (3D) GPS position while Noah is still docked
		noah_check_distance_m: config.rtk_noah_check_distance_m || 20,
		noah_check_samples: config.rtk_noah_check_samples || 5,
		noah_check_max_resurveys: config.rtk_noah_check_max_resurveys || 2,
		noah_check_positions: [],
		noah_check_last_gps_time: 0,
		noah_check_done: false,
		noah_armed_since_lock: false,
		noah_check_resurveys: 0,
	},

};



/*
#========================================================================================================================================== #
..................................................................Mission Planner Server.....................................................
#========================================================================================================================================== #
*/

//Created once at startup so a radio reconnect doesn't try to re-bind the port
white_rabbit.create_mavlink_server(white_rabbit);



/*
#========================================================================================================================================== #
..................................................................Serial -> USB Ports.................................................................
#========================================================================================================================================== #
*/


function update_serialports(show_ports) {
	white_rabbit.SerialPort.list().then(function (ports) {
		ports.forEach(function (port) {
			if (show_ports) {
				console.log(port);
			}

			if (port.productId && String(white_rabbit.imu_port.productId).toLowerCase() == port.productId.toLowerCase()) {
				if (!white_rabbit.imu_port.connected && !white_rabbit.imu_port.connecting) {
					console.log('IMU Port Found: ' + port.path);
					white_rabbit.imu_port.comName = port.path;
					white_rabbit.imu_connect(white_rabbit);
				}
			}

			if (port.productId && String(white_rabbit.radio_port.productId).toLowerCase() == port.productId.toLowerCase()) {
				if (!white_rabbit.radio_port.connected && !white_rabbit.radio_port.connecting) {
					console.log('Radio Port Found: ' + port.path);
					white_rabbit.radio_port.comName = port.path;
					white_rabbit.connect_to_radio(white_rabbit);
				}
			}

			if (port.vendorId && white_rabbit.rtk_port.vendorId == port.vendorId.toLowerCase()) {
				if (!white_rabbit.rtk_port.connected && !white_rabbit.rtk_port.connecting) {
					console.log('RTK Base Port Found: ' + port.path);
					white_rabbit.rtk_port.comName = port.path;
					white_rabbit.rtk_connect(white_rabbit);
				}
			}

		});
	}).catch(function (err) {
		console.log('update_serialports error: ', err);
	});
};

//Connect to Serial Ports.........................................................

update_serialports(true);

setInterval(function () {
	//Retry connection...........
	update_serialports(false);

}, 5000);



/*
#========================================================================================================================================== #
..................................................................Send Compass Heading to Noah...............................................
#========================================================================================================================================== #
*/

setInterval(function () {
	white_rabbit.send_compass_heading(white_rabbit);

}, Math.round(1000 / white_rabbit.heading_send_rate_hz));

//Reopen the IMU port if it's open but the IMU has gone quiet
setInterval(function () {
	white_rabbit.imu_watchdog(white_rabbit);

}, 1000);



/*
#========================================================================================================================================== #
..................................................................RTK Corrections -> Noah....................................................
#========================================================================================================================================== #
*/

console.log('Ground station: ' + white_rabbit.groundstation);
console.log('RTK options - car NTRIP: ' + white_rabbit.rtk_options.car_ntrip + ', Noah NTRIP: ' + white_rabbit.rtk_options.noah_ntrip +
	', Here 4 base: ' + white_rabbit.rtk_options.here4_base);

//Flip rtk_car_ntrip / rtk_noah_ntrip / rtk_here4_base / groundstation in setup.json while running - no restart needed
fs.watchFile(path.join(__dirname, 'setup.json'), { interval: 1000 }, function () {
	try {
		var updated = JSON.parse(fs.readFileSync(path.join(__dirname, 'setup.json')));
		var options = {
			car_ntrip: updated.rtk_car_ntrip === true,
			noah_ntrip: updated.rtk_noah_ntrip === true,
			here4_base: updated.rtk_here4_base === true,
		};

		var groundstation = updated.groundstation || 'mission_planner';
		if (groundstation !== white_rabbit.groundstation) {
			white_rabbit.groundstation = groundstation;
			console.log('Ground station changed to: ' + groundstation);
		}

		if (JSON.stringify(options) !== JSON.stringify(white_rabbit.rtk_options)) {
			white_rabbit.rtk_options = options;
			console.log('RTK options changed - car NTRIP: ' + options.car_ntrip + ', Noah NTRIP: ' + options.noah_ntrip + ', Here 4 base: ' + options.here4_base);
		}
	} catch (err) {
		console.log('setup.json changed but could not be read: ', err.message);
	}
});

setInterval(function () {
	white_rabbit.ntrip_manager(white_rabbit);
	white_rabbit.rtk_base_manager(white_rabbit);
	white_rabbit.send_rtk_options_to_noah(white_rabbit);
	white_rabbit.send_groundstation_to_noah(white_rabbit);
	white_rabbit.post_fleet_state(white_rabbit);

}, 1000);
