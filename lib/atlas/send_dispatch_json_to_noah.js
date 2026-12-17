//Send the whole Atlas dispatch JSON to Noah's Raspberry Pi over MAVLink TUNNEL (id 385), so it gets every waypoint field
//(semantic_type, heading_degrees, ...) and not just the lat/lon the Pixhawk mission holds.
//
//The Pixhawk routes TUNNEL to the Pi: target_system/target_component are the Pi's ids, learned from its heartbeat.
//
//DATA  car -> Pi, payload_type 32800, one TUNNEL per chunk, payload_length = 10 + data bytes:
//  byte 0     protocol version (1)
//  byte 1     transfer id (0-255, new for each dispatch sent; a new id means drop any partial transfer)
//  byte 2     chunk index (0 .. count-1)
//  byte 3     chunk count
//  bytes 4-5  total JSON length in bytes, uint16 little endian
//  bytes 6-9  CRC-32 (zlib/IEEE) of the whole JSON, uint32 little endian
//  bytes 10.. up to 118 bytes of the JSON (UTF-8), in order
//
//ACK   Pi -> car, payload_type 32801, sent to the car (system 255, component 158 by default), payload_length 3:
//  byte 0     protocol version (1)
//  byte 1     transfer id being answered
//  byte 2     status: 0 = all chunks in, CRC matches and the JSON parses; 1 = CRC or JSON parse failed (car sends again)
//The Pi should ACK again if chunks of a transfer it already finished arrive (its first ACK may have been lost).
//
//No ACK within ACK_TIMEOUT_MS: every chunk is sent again, up to SEND_ROUNDS times, then the send fails.

var PAYLOAD_TYPE_DATA = 32800;
var PAYLOAD_TYPE_ACK = 32801;
var PROTOCOL_VERSION = 1;
var HEADER_LENGTH = 10;
var TUNNEL_PAYLOAD_LENGTH = 128;
var CHUNK_DATA_LENGTH = TUNNEL_PAYLOAD_LENGTH - HEADER_LENGTH;
var MAX_CHUNKS = 255;
var CHUNK_SPACING_MS = 40;		//don't flood the radio's buffer (RTCM shares the link)
var ACK_TIMEOUT_MS = 2000;
var SEND_ROUNDS = 5;
var ACK_STATUS_OK = 0;
var RTCM_DRAIN_MS = 1000;		//RTCM pauses while a transfer is active (send_rtcm_to_noah.js): let what's already queued in the radio go first

var crc_table = null;

var crc32 = function (buf) {
	if (!crc_table) {
		crc_table = [];
		for (var n = 0; n < 256; n++) {
			var c = n;
			for (var k = 0; k < 8; k++) {
				c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
			}
			crc_table[n] = c >>> 0;
		}
	}
	var crc = 0xFFFFFFFF;
	for (var i = 0; i < buf.length; i++) {
		crc = crc_table[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
	}
	return (crc ^ 0xFFFFFFFF) >>> 0;
};

//Split the JSON into the TUNNEL payloads (header + data) for one transfer
var build_chunks = function (transfer_id, json) {
	var data = Buffer.from(json, 'utf8');
	var count = Math.ceil(data.length / CHUNK_DATA_LENGTH);
	var crc = crc32(data);
	var chunks = [];

	for (var i = 0; i < count; i++) {
		var part = data.slice(i * CHUNK_DATA_LENGTH, (i + 1) * CHUNK_DATA_LENGTH);
		var chunk = Buffer.alloc(HEADER_LENGTH + part.length);
		chunk[0] = PROTOCOL_VERSION;
		chunk[1] = transfer_id;
		chunk[2] = i;
		chunk[3] = count;
		chunk.writeUInt16LE(data.length, 4);
		chunk.writeUInt32LE(crc, 6);
		part.copy(chunk, HEADER_LENGTH);
		chunks.push(chunk);
	}
	return chunks;
};

var finish = function (white_rabbit, err) {
	var state = white_rabbit.dispatch_json_state;
	if (!state.active) {
		return;
	}
	clearTimeout(state.timer);
	clearTimeout(state.chunk_timer);
	state.active = false;
	state.timer = null;
	state.chunk_timer = null;
	if (state.rtcm_paused) {
		console.log('RTK corrections to Noah resumed');
		state.rtcm_paused = false;
	}

	var done = state.done;
	state.done = null;
	if (done) {
		done(err);
	}
};

var send_round = function (white_rabbit) {
	var state = white_rabbit.dispatch_json_state;
	var noah = white_rabbit.noah;

	if (!state.active) {
		return;
	}
	if (state.round >= SEND_ROUNDS) {
		finish(white_rabbit, new Error('Noah did not acknowledge the dispatch JSON after ' + SEND_ROUNDS + ' tries'));
		return;
	}
	if (!white_rabbit.radio_port.connected || !white_rabbit.radio_port.mavlink) {
		finish(white_rabbit, new Error('radio disconnected while sending the dispatch JSON'));
		return;
	}
	state.round++;

	//The Pi if we've heard its heartbeat, otherwise every component of Noah's system
	var target_system = noah.pi_system_id || noah.system_id || 0;
	var target_component = noah.pi_component_id || 0;
	if (state.round === 1 && !noah.pi_component_id) {
		console.log('ATLAS no Raspberry Pi heartbeat heard yet - sending dispatch JSON to all of system ' + target_system);
	}

	var index = 0;
	var send_next = function () {
		if (!state.active) {
			return;
		}
		var chunk = state.chunks[index];
		var request = new white_rabbit.mavlink.messages.tunnel(target_system, target_component, PAYLOAD_TYPE_DATA,
			chunk.length, chunk.toString('latin1'));	//jspack packs the payload from a string, one char per byte
		white_rabbit.send_mavlink_command(white_rabbit, null, request);
		index++;

		if (index < state.chunks.length) {
			state.chunk_timer = setTimeout(send_next, CHUNK_SPACING_MS);
		}
		else {
			state.chunk_timer = null;
			state.timer = setTimeout(function () {
				console.log('ATLAS no dispatch JSON ACK from Noah (try ' + state.round + '/' + SEND_ROUNDS + ')');
				send_round(white_rabbit);
			}, ACK_TIMEOUT_MS);
		}
	};
	send_next();
};

//json: the dispatch JSON text. done(err) once the Pi has acknowledged it (err null) or the send gave up.
var send_dispatch_json_to_noah = function (white_rabbit, json, done) {
	var state = white_rabbit.dispatch_json_state;

	if (state.active) {
		done(new Error('a dispatch JSON send is already running'));
		return;
	}
	if (!white_rabbit.radio_port.connected || !white_rabbit.radio_port.mavlink) {
		done(new Error('Noah not connected'));
		return;
	}
	if (Buffer.byteLength(json, 'utf8') > MAX_CHUNKS * CHUNK_DATA_LENGTH) {
		done(new Error('dispatch JSON is ' + Buffer.byteLength(json, 'utf8') + ' bytes, too big for one transfer'));
		return;
	}

	state.transfer_id = (state.transfer_id + 1) & 0xFF;
	state.chunks = build_chunks(state.transfer_id, json);
	state.round = 0;
	state.active = true;
	state.done = done;

	console.log('ATLAS sending dispatch JSON to Noah: ' + Buffer.byteLength(json, 'utf8') + ' bytes in ' + state.chunks.length +
		' TUNNEL chunks, transfer ' + state.transfer_id);
	state.timer = setTimeout(function () {
		send_round(white_rabbit);
	}, RTCM_DRAIN_MS);
};

//A TUNNEL from Noah: handle the Pi's ACK for the transfer in progress
send_dispatch_json_to_noah.handle_tunnel = function (white_rabbit, message) {
	var state = white_rabbit.dispatch_json_state;
	var radio = white_rabbit.radio_port;

	if (message.payload_type !== PAYLOAD_TYPE_ACK || !state.active) {
		return;
	}
	if ((message.target_system !== 0 && message.target_system !== radio.commandSystem) ||
		(message.target_component !== 0 && message.target_component !== radio.commandComponent)) {
		return;
	}

	//Decoding leaves the raw MAVLink payload in message.payload: payload_type(2) target_system target_component payload_length then the data
	var ack = Buffer.from(message.payload).slice(5, 5 + message.payload_length);
	if (ack.length < 3 || ack[0] !== PROTOCOL_VERSION || ack[1] !== state.transfer_id) {
		return;
	}

	if (ack[2] === ACK_STATUS_OK) {
		console.log('ATLAS Noah acknowledged dispatch JSON transfer ' + state.transfer_id);
		finish(white_rabbit, null);
		return;
	}

	//Pi got it all but the CRC or JSON was bad: send again now instead of waiting out the timeout
	console.log('ATLAS Noah reported a bad dispatch JSON (status ' + ack[2] + ') - sending again');
	clearTimeout(state.timer);
	clearTimeout(state.chunk_timer);
	send_round(white_rabbit);
};

send_dispatch_json_to_noah.crc32 = crc32;
send_dispatch_json_to_noah.build_chunks = build_chunks;
send_dispatch_json_to_noah.PAYLOAD_TYPE_DATA = PAYLOAD_TYPE_DATA;
send_dispatch_json_to_noah.PAYLOAD_TYPE_ACK = PAYLOAD_TYPE_ACK;


module.exports = send_dispatch_json_to_noah;
