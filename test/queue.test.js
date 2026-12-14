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
