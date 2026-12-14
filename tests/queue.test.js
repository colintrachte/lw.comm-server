'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./fixture');

for (const mode of ['disconnect', 'closePort']) {
  test(mode + ' discards queued work, counters and outstanding acknowledgments', t => {
    const s = fixture(t, { grblBufferSize: 8 });
    const first = s.open();
    first.receive('Grbl 1.1h\n');
    s.ui.emit('runJob', 'ITEM_A\nITEM_B');
    assert.deepEqual(first.writes, ['ITEM_A\n']);
    if (mode === 'disconnect') first.close();
    else s.ui.emit('closePort');
    const next = s.open();
    next.receive('Grbl 1.1h\nok\n');
    assert.deepEqual(next.writes, []);
    assert.deepEqual(s.actions, []);
    s.ui.emit('runCommand', 'NEW');
    assert.deepEqual(next.writes, ['NEW\n']);
  });
}

test('only the final job acknowledgment finishes a job, once', t => {
  const s = fixture(t);
  const device = s.open();
  device.receive('Grbl 1.1h\nok\n');
  s.ui.emit('runJob', 'A ; comment\n ; blank\nB');
  assert.deepEqual(device.writes, ['A\n', 'B\n']);
  device.receive('ok\n');
  assert.deepEqual(s.values('runStatus'), ['running']);
  device.receive('ok\nok\n');
  assert.deepEqual(s.values('runStatus'), ['running', 'finished']);
  assert.deepEqual(s.actions, ['fake-finish']);
});

test('back-to-back jobs start and finish in acknowledgment order', t => {
  const s = fixture(t, { jobOnStart: 'fake-start' });
  const device = s.open();
  device.receive('Grbl 1.1h\n');
  s.ui.emit('runJob', 'FIRST');
  s.ui.emit('runJob', 'SECOND');
  assert.deepEqual(s.actions, ['fake-start']);
  assert.deepEqual(device.writes, ['FIRST\n']);
  device.receive('ok\n');
  assert.deepEqual(s.actions, ['fake-start', 'fake-finish', 'fake-start']);
  assert.deepEqual(device.writes, ['FIRST\n', 'SECOND\n']);
  device.receive('ok\n');
  assert.deepEqual(s.actions, ['fake-start', 'fake-finish', 'fake-start', 'fake-finish']);
  assert.equal(s.timers(500).length, 0);
});

test('a job that exceeds the byte budget is rejected before any partial writes', t => {
  const s = fixture(t, { grblBufferSize: 5, jobOnStart: 'fake-start' });
  const device = s.open();
  device.receive('Grbl 1.1h\n');
  s.ui.emit('runJob', 'A\n\u00e9\u00e9\u00e9');
  assert.equal(s.values('error').length, 1);
  assert.deepEqual(s.actions, []);
  assert.deepEqual(device.writes, []);
  s.ui.emit('runCommand', 'NEXT');
  assert.deepEqual(device.writes, ['NEXT\n']);
});

test('a transport write failure releases the session without finishing the job', t => {
  const s = fixture(t);
  const device = s.open();
  device.receive('Grbl 1.1h\n');
  device.write = () => { throw new Error('write failed'); };
  s.ui.emit('runJob', 'FIRST\nSECOND');
  assert.deepEqual(s.values('error'), ['write failed']);
  assert.equal(s.values('connectStatus').at(-1), 'Connect');
  assert.equal(s.timers(500).length, 0);
  const next = s.open();
  next.receive('Grbl 1.1h\nok\n');
  assert.deepEqual(next.writes, []);
  assert.deepEqual(s.actions, []);
});

test('manual commands and empty jobs never invoke job hooks', t => {
  const s = fixture(t);
  const device = s.open();
  device.receive('Grbl 1.1h\n');
  s.ui.emit('runCommand', 'A');
  device.receive('ok\n');
  s.ui.emit('runJob', '; empty\n');
  assert.deepEqual(s.actions, []);
  assert.deepEqual(s.values('runStatus'), []);
});

test('a position query consumes its own acknowledgment before job completion', t => {
  const s = fixture(t);
  const device = s.open();
  device.receive('FIRMWARE_NAME:Marlin_2.0\n');
  s.timers(250)[0].callback();
  s.ui.emit('runJob', 'A');
  assert.deepEqual(device.writes, ['M114\n', 'A\n']);
  device.receive('X:1234.56 Y:-2 Z:0 E:0\nok\n');
  assert.equal(s.values('wPos')[0].x, '1234.56');
  assert.deepEqual(s.actions, []);
  device.receive('ok\n');
  assert.deepEqual(s.actions, ['fake-finish']);
});

test('paused jobs retain buffer credits and resume in order', t => {
  const s = fixture(t, { grblBufferSize: 4 });
  const device = s.open();
  device.receive('Grbl 1.1h\n');
  s.ui.emit('runJob', 'AAA\nBBB');
  s.ui.emit('pause');
  device.receive('ok\n');
  assert.ok(!device.writes.includes('BBB\n'));
  s.ui.emit('resume');
  assert.equal(device.writes.at(-1), 'BBB\n');
  device.receive('ok\n');
  assert.deepEqual(s.actions, ['fake-finish']);
});

test('a failed line cannot be treated as a successful job by later replies', t => {
  const s = fixture(t);
  const device = s.open();
  device.receive('Grbl 1.1h\n');
  s.ui.emit('runJob', 'A\nB');
  device.receive('error:2\nok\nok\n');
  assert.deepEqual(s.actions, []);
  s.ui.emit('stop');
  s.ui.emit('runJob', 'C');
  device.receive('ok\n');
  assert.deepEqual(s.actions, ['fake-finish']);
});

test('TinyG waits for JSON command replies and ignores unsolicited reports', t => {
  const s = fixture(t);
  const device = s.open();
  device.receive('{"r":{"fb":440},"f":[1,0,9]}\n');
  s.ui.emit('runJob', 'A');
  device.receive('{"sr":{"posx":0}}\n');
  assert.deepEqual(s.actions, []);
  device.receive('{"r":{"gc":"A"},"f":[1,0,9]}\n');
  assert.deepEqual(s.actions, ['fake-finish']);
});
