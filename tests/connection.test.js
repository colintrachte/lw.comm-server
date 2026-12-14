'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./fixture');

test('repeated greetings replace polling and disconnect retires all timers', t => {
  const s = fixture(t);
  const device = s.open();
  device.receive('Grbl 1.1h\nGrbl 1.1h\n');
  assert.equal(s.timers(250).length, 1);
  device.close();
  s.ui.emit('disconnect', 'transport close');
  assert.equal(s.timers().length, 0);
});

test('late timeouts and events cannot affect a replacement connection', t => {
  const s = fixture(t);
  const old = s.open('telnet');
  const timeout = s.timers(10000)[0];
  old.close();
  s.open('telnet', 'new');
  timeout.callback();
  old.receive('Grbl 1.1h\n');
  old.close();
  s.ui.emit('getConnectStatus');
  assert.equal(s.values('connectStatus').at(-1), 'opened:new');
  assert.equal(s.values('firmware').at(-1).firmware, false);
});

test('switching from USB reports only the current network address', t => {
  const s = fixture(t);
  s.open().close();
  s.open('telnet');
  s.ui.emit('getConnectStatus');
  assert.deepEqual(s.values('activeIP'), ['telnet-test']);
  assert.deepEqual(s.values('connectStatus'), ['opened:telnet-test']);
});

test('simultaneous port refreshes share a scan', async t => {
  const s = fixture(t);
  s.ui.emit('getPorts');
  s.timers(2000)[0].callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.list.mock.callCount(), 1);
  assert.deepEqual(s.values('ports').at(-1), []);
});

test('an opening failure releases the slot and duplicate connects do not race', t => {
  const s = fixture(t);
  s.ui.emit('connectTo', 'usb,port,115200');
  s.ui.emit('connectTo', 'telnet,other');
  assert.equal(s.devices.length, 1);
  s.devices[0].emit('error', new Error('open failed'));
  assert.deepEqual(s.values('error'), ['open failed']);
  s.open('esp8266').receive('Grbl 1.1h\n');
  assert.equal(s.devices.length, 2);
  assert.equal(s.values('firmware')[0].firmware, 'grbl');
});

test('a partial frame cannot leak across reconnects', t => {
  const s = fixture(t);
  const old = s.open('esp8266');
  old.receive('unfinished');
  old.close();
  const next = s.open('esp8266');
  old.receive('late\n');
  next.receive('fresh\n');
  assert.deepEqual(s.values('data'), ['fresh']);
});

test('firmware timeout closes only the unrecognized session', t => {
  const s = fixture(t);
  s.open('telnet');
  s.timers(10000)[0].callback();
  assert.equal(s.values('connectStatus').at(-1), 'Connect');
  assert.equal(s.timers(1000).length, 0);
});

test('legacy USB baud labels and client-supplied reset flags are preserved', t => {
  const s = fixture(t, { resetOnConnect: 1 });
  s.ui.emit('connectTo', 'USB,port,baud115200,false');
  const device = s.devices[0];
  device.emit('open');
  assert.equal(device.baudRate, 115200);
  assert.deepEqual(device.writes, ['\n']);
  s.ui.emit('getConnectStatus');
  assert.deepEqual(s.values('activeBaudRate'), [115200]);
});

test('port discovery recovers from a rejected scan and broadcasts later changes', async t => {
  const s = fixture(t);
  const tick = s.timers(2000)[0].callback;
  await new Promise(resolve => setImmediate(resolve));
  s.list.mock.mockImplementationOnce(async () => { throw new Error('busy'); });
  tick();
  await new Promise(resolve => setImmediate(resolve));
  s.list.mock.mockImplementation(async () => [{ path: 'USB-test' }]);
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(s.values('ports').at(-1), [{ path: 'USB-test' }]);
  const count = s.values('ports').length;
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.values('ports').length, count);
});
