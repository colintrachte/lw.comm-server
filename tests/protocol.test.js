'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./fixture');
const features = require('../firmwareFeatures');

for (const type of ['usb', 'telnet', 'esp8266']) {
  test(type + ' accepts fragmented greetings and batched CRLF lines', t => {
    const s = fixture(t);
    const device = s.open(type);
    device.receive('Gr');
    assert.deepEqual(s.values('data'), []);
    device.receive('bl 1.1h\r\nalpha\r\nbeta\n');
    assert.equal(s.values('firmware')[0]?.firmware, 'grbl');
    assert.deepEqual(s.values('data'), ['alpha', 'beta']);
  });
}

test('grblHAL is recognized and unsupported actions return an error to the caller', t => {
  const s = fixture(t);
  s.open().receive('grblHAL 1.1f\n');
  assert.equal(s.values('firmware')[0]?.firmware, 'grbl');
  s.ui.emit('home', 'x');
  assert.equal(s.values('error').length, 1);
});

test('legacy GRBL flags do not mutate modern capabilities', () => {
  assert.equal(features.get('grbl', ' 0.9').feedOverride, false);
  assert.equal(features.get('grbl', '1.1').feedOverride, true);
  assert.equal(features.get('unknown').home, false);
});

test('GRBL 0.x frames and 1.1 status fields preserve axis precision', t => {
  const s = fixture(t);
  const device = s.open();
  device.receive('{1/2}Grbl 0.9j\n');
  s.ui.emit('getFeatureList');
  assert.equal(s.values('featureList')[0].spindleOverride, false);
  device.receive('Grbl 1.1h\n<Idle|WPos:0,-2.5,3|FS:12,0|Ov:100,50,99>\n<Idle|WCO:1,2,3,4>\n');
  assert.deepEqual(s.values('wPos'), [{ x: '0.00', y: '-2.50', z: '3.00' }]);
  assert.equal(s.values('wOffset')[0].a, '4.00');
  assert.deepEqual(s.values('realSpindle'), ['0']);
  assert.deepEqual(s.values('rapidOverride'), ['50']);
});

test('Smoothie and Telnet coordinate formats support both WCS and MCS', t => {
  const s = fixture(t);
  const device = s.open('telnet');
  device.receive('Build version: edge, Build date: Jan 12 2020, LPC1769\n');
  device.receive('<Idle,MPos:12.5,4,3,WPos:1,1,1>\n');
  assert.equal(s.values('wOffset')[0].x, '11.50');
  device.receive('realtime WCS: X:0.0000 Y:0.0045 Z:0.0000 MCS: X:44.2000 Y:76.5125 Z:0.0000 APOS: X:1\n');
  assert.deepEqual(s.values('mPos')[0], { x: '44.20', y: '76.51', z: '0.00' });
});

test('TinyG handles invalid JSON, zero coordinates and both legacy output formats', t => {
  const s = fixture(t);
  for (const type of ['usb', 'esp8266']) {
    const device = s.open(type);
    device.receive('{bad}\n{"r":{"fb":440},"f":[1,0,9]}\n{"sr":{"posx":0,"posy":-1,"posz":5,"posa":0}}\n');
    assert.equal(s.values('firmware')[0].firmware, 'tinyg');
    if (type === 'usb') assert.equal(s.values('wPos')[0].x, '0.00');
    else assert.equal(s.values('wPos')[0], '0.0000,-1.0000,5.0000,0.0000');
    assert.equal(s.timers(250).length, type === 'usb' ? 0 : 1);
    device.close();
  }
});

test('shared feature defaults remain independent across families and callers', () => {
  const marlin = features.get('marlin');
  marlin.pause = false;
  assert.equal(features.get('repetier').pause, true);
  assert.equal(features.get('marlin').pause, true);
  assert.equal(features.get('smoothie').aAxes, true);
  assert.equal(features.get('reprapfirmware').aAxes, false);
  assert.equal(features.get('reprapfirmware').spindleOverride, true);
  assert.equal(features.get('tinyg').spindleOverride, false);
});

test('optional pendant displays positions through the simulated HID writer', () => {
  const { EventEmitter } = require('node:events');
  const reports = [];
  const HID = {
    devices: () => ['read', 'write'].map(path => ({ path, vendorId: 4302, productId: 60272 })),
    HID: class extends EventEmitter {
      getFeatureReport() { return []; }
      sendFeatureReport(bytes) { reports.push(bytes); }
    },
  };
  const mpg = require('../mpg')('HB04', {
    HID, writeLog() {}, feedOverride: 100, spindleOverride: 100,
  });
  mpg.wPos({ x: -1.25, y: 0, z: 2 });
  assert.equal(reports.length, 6);
  assert.deepEqual(reports[0].slice(4), [1, 0, 196, 137]);
  mpg.mPos({ x: 3, y: 1, z: 2 });
  // The low byte of machine X follows the report ID and high work Z fraction.
  assert.equal(reports[2][2], 0);
  assert.equal(reports[8][2], 3);
});

test('RepRap variants identify correctly and terminate SD and abort writes', t => {
  const s = fixture(t);
  for (const [banner, name] of [
    ['Marlin_2.0', 'marlin'], ['MK_4.0', 'marlinkimbra'],
    ['Repetier_1.0', 'repetier'], [' RepRapFirmware FIRMWARE_VERSION: 3.5', 'reprapfirmware'],
  ]) {
    const device = s.open();
    device.receive('FIRMWARE_NAME:' + banner + '\n');
    assert.equal(s.values('firmware')[0].firmware, name);
    s.ui.emit('sd.list');
    s.ui.emit('stop');
    assert.equal(device.writes.at(-1), 'M112\n');
    assert.ok(device.writes.every(line => line.endsWith('\n') && !line.includes('/n')));
    device.close();
  }
});
