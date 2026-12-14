'use strict';

const { format } = require('node:util');
const grblStrings = require('./grblStrings');

const reprapNames = { repetier: 'repetier', marlin: 'marlin', mk: 'marlinkimbra', reprapfirmware: 'reprapfirmware' };

function identify(data) {
  // Both Grbl and grblHAL advertise the version after the first space.
  const grbl = /^grbl(?:hal|[-_][\w-]+)?\s+(\S+)/i.exec(data);
  if (grbl) return { firmware: 'grbl', version: grbl[1], date: '' };
  if (data.includes('LPC176')) { // LPC1768 or LPC1769 should be Smoothie
    return {
      firmware: 'smoothie',
      // Preserve the original one-element version array for Smoothieware clients.
      version: [data.match(/version:\s*([^,]+)/i)?.[1] || ''],
      date: new Date(data.match(/Build date:\s*([^,]+)/i)?.[1]),
    };
  }
  const name = /FIRMWARE_NAME:\s*(Repetier|Marlin|MK|RepRapFirmware)(?:[_ ]([^\s]*))?(?=\s|$)/i.exec(data);
  if (name) {
    const firmware = reprapNames[name[1].toLowerCase()];
    const version = data.match(/FIRMWARE_VERSION:\s*(\S+)/i)?.[1] || name[2];
    const date = data.match(/FIRMWARE_DATE:\s*([^:]+?)(?=\s+\w+:|$)/i)?.[1];
    return { firmware, version, date: date ? new Date(date) : '' };
  }
}

module.exports = function createProtocol({
  config, type, sockets, connection, queue, mpg, onFirmware, writeLog, jsonParseErrorLog,
}) {
  let firmware = false;
  const position = { x: 0, y: 0, z: 0, a: 0 };
  const axes = ['x', 'y', 'z', 'a'];
  const fixed = value => Number(value).toFixed(config.posDecimals);
  const emit = (event, value) => sockets.emit(event, value);

  function detect(info) {
    firmware = info.firmware;
    onFirmware(info);
    writeLog(firmware + ' detected (' + info.version + ')', 1);
    emit('firmware', info);
    // Start a single interval for status queries. TinyG over USB reports status
    // asynchronously. Its former {sr:n} polling loop remains disabled there.
    if (firmware === 'grbl' || firmware === 'smoothie') {
      connection.poll(() => connection.send('?'));
    } else if (firmware === 'tinyg') {
      connection.poll(type === 'esp8266' ? queue.queryPosition : null);
    } else {
      connection.poll(queue.queryPosition);
    }
  }

  // Wait for the controller to be ready. Grbl should already be detected
  // before trying Smoothieware, TinyG, then Repetier, Marlin, MK and RepRap.
  function probe(index = 0) {
    const probes = [
      [config.grblWaitTime, 'version\n'],
      [config.smoothieWaitTime, '{fb:n}\n'],
      [config.tinygWaitTime, 'M115\n'],
    ];
    const [seconds, command] = probes[index];
    connection.later(() => {
      if (firmware) return;
      if (command === 'M115\n') queue.request(command);
      else connection.send(command);
      if (index + 1 < probes.length) probe(index + 1);
    }, seconds * 1000);
  }
  probe();
  if (config.firmwareWaitTime > 0) {
    connection.later(() => {
      if (firmware) return;
      const message = 'No supported firmware detected. Closing connection to ' + connection.address;
      writeLog(message, 1);
      emit('data', message);
      connection.close();
    }, config.firmwareWaitTime * 1000);
  }

  function publish(event, point) {
    if (event === 'wPos') Object.assign(position, point);
    emit(event, point);
    mpg[event]?.(point);
  }

  function coordinates(values) {
    if (!values || values.length < 3) return;
    const point = {};
    for (const [i, value] of values.slice(0, 4).entries()) {
      if (!value || !Number.isFinite(Number(value))) return;
      point[axes[i]] = fixed(value);
    }
    return point;
  }

  function status(data) {
    // appSocket.emit('runStatus', state) is intentionally left to the job lifecycle.
    emit('data', data);
    // Grbl 1.1 uses pipes. Smoothieware and older Grbl use commas between fields.
    const fields = {};
    for (const [, key, value] of data.matchAll(/[|,](\w+):([^|>]*?)(?=[|>]|,\w+:|$)/g)) {
      fields[key.toLowerCase()] = value.split(',');
    }
    // Extract work position, work offset (Grbl > 1.1) or derive the
    // Smoothieware offset from the machine and work coordinates.
    const work = coordinates(fields.wpos);
    const machine = coordinates(fields.mpos);
    const offset = coordinates(fields.wco);
    if (work) publish('wPos', work);
    if (offset) publish('wOffset', offset);
    else if (machine && (firmware === 'smoothie' || work)) {
      const derived = {};
      for (const axis of Object.keys(machine)) derived[axis] = fixed(machine[axis] - position[axis]);
      publish('wOffset', derived);
    }
    // Extract override values and realtime feed and spindle (Grbl > v1.1).
    for (const [key, events] of [
      ['ov', ['feedOverride', 'rapidOverride', 'spindleOverride']],
      ['fs', ['realFeed', 'realSpindle']],
    ]) {
      events.forEach((event, index) => {
        if (fields[key]?.[index]) emit(event, fields[key][index]);
      });
    }
  }

  function labeled(data) {
    const point = {};
    for (const [, name, value] of data.matchAll(/([XYZAE]):\s*([-+]?\d*\.?\d+)/gi)) {
      const axis = name.toLowerCase() === 'e' ? 'a' : name.toLowerCase();
      point[axis] ??= fixed(value);
    }
    return point;
  }

  function tinyG(data) {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      jsonParseErrorLog('Received invalid JSON from firmware: ' + data, 1);
      return;
    }
    const reply = message.r;
    const body = reply ?? message;
    const footer = message.f || body.f;
    if (body.er || (footer && footer[1] !== 0)) {
      queue.fail();
      if (body.er) emit('data', data);
      else {
        const code = footer[1];
        let text;
        if (code === 108 || code === 20) {
          const kind = code === 108 ? 'a syntax' : 'an internal';
          text = format("TinyG reported %s error reading '%s': %d (based on %d bytes read)",
            kind, JSON.stringify(reply), code, footer[2]);
        } else if (code === 202) {
          text = format('TinyG reported a TOO SHORT MOVE on line %d', reply?.n);
        } else if (code === 204) {
          text = format("TinyG reported COMMAND REJECTED BY ALARM '%s'", JSON.stringify(reply));
        } else {
          text = format("TinyG reported an error reading '%s': %d (based on %d bytes read)",
            JSON.stringify(reply), code, footer[2]);
        }
        emit('data', text);
        writeLog('Response: ' + text + data, 3);
      }
      return;
    }
    if (body.fb != null) detect({ firmware: 'tinyg', version: body.fb, date: '' });
    if (reply && firmware === 'tinyg' && body.fb == null) queue.ack();
    if (body.sr) {
      queue.positionReceived();
      const point = {};
      for (const axis of axes) {
        const value = body.sr['pos' + axis];
        if (value != null && Number.isFinite(Number(value))) {
          point[axis] = Number(value).toFixed(type === 'esp8266' ? 4 : config.posDecimals);
        }
      }
      if (Object.keys(point).length) {
        Object.assign(position, point);
        // ESP8266 TinyG clients expect a comma-separated position.
        emit('wPos', type === 'esp8266' ? axes.map(axis => position[axis]).join(',') : { ...position });
        mpg.wPos?.(position);
      }
      if (body.sr.stat != null) {
        // Initializing, ready, shutdown, stop, end, run, hold, probe cycle, cycling, homing.
        const status = ['Init', 'Idle', 'Alarm', 'Idle', 'Idle', 'Run', 'Hold', 'Probe', 'Run', 'Home'][body.sr.stat];
        if (status) emit('data', '<' + status + ',>');
      }
    }
    if (body.gc != null || body.rx != null) emit('data', data);
  }

  return function receive(line) {
    // Strip GRBL 0.x framing prefix {count/total} if present.
    const data = line.replace(/^\{\d+\/\d+\}/, '');
    if (!data.trim()) return;
    writeLog('Recv: ' + data, 3);
    if (/^ok(?:\s|$)/i.test(data)) {
      if (firmware !== 'tinyg') queue.ack();
    } else if (data.startsWith('<')) {
      status(data);
    } else if (data.startsWith('X:')) {
      // Extract wPos for RepRap (Repetier, Marlin, MK, RepRapFirmware).
      queue.positionReceived();
      publish('wPos', { ...position, ...labeled(data) });
    } else if (type === 'telnet' && /[WM]CS:/.test(data)) {
            // IN: "last C: X:0.0000 Y:-0.0000 Z:0.0000 realtime WCS: X:0.0000 Y:0.0045 Z:0.0000 MCS: X:44.2000 Y:76.5125 Z:0.0000 APOS: X:44.2000 Y:76.5125 Z:0.0000 MP: X:44.2000 Y:76.5080 Z:0.0000 CMP: X:44.2000 Y:76.5080 Z:0.0000"
            // OUT: "<Run,MPos:49.5756,279.7644,-15.0000,WPos:0.0000,0.0000,0.0000>"
      for (const [, frame, values] of data.matchAll(/([WM])CS:(.*?)(?=\s+\w{2,}:|$)/g)) {
        publish(frame === 'W' ? 'wPos' : 'mPos', labeled(values));
      }
    } else if (data.startsWith('start')) {
      queue.request('M115\n'); // Check if it's Repetier or MarlinKimbra.
    } else if (data.startsWith('{')) {
      tinyG(data);
    } else if (/^(ALARM|error)/i.test(data)) {
      // Error received -> stay blocked until the queue is explicitly cleared.
      queue.fail();
      if (firmware === 'grbl') {
        const alarm = data.startsWith('ALARM');
        const code = parseInt(data.split(':')[1], 10);
        const text = (alarm ? 'ALARM: ' : 'error: ') + code + ' - ' +
          (alarm ? grblStrings.alarms(code) : grblStrings.errors(code));
        writeLog(text, 1);
        emit('data', text);
      } else emit('data', data);
    } else if (data.startsWith('wait')) {
      // Got wait from Repetier -> ignore.
    } else if (data.startsWith('Resend')) {
      // TODO: resend corresponding line. Never count this as success.
      queue.fail();
      emit('data', data);
    } else {
      const info = identify(data);
      if (info) detect(info);
      else if (type === 'esp8266' && data.includes('Smoothie')) {
        // Smoothie welcome message, ask for version before starting polling.
        connection.send('version\n');
      } else emit('data', data);
    }
  };
};
