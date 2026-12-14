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
