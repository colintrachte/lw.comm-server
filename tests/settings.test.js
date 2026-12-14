'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createSettings } = require('../settings');
const fixture = require('./fixture');

function store(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-settings-'));
  const settings = createSettings(dir);
  t.after(() => {
    if (fs.existsSync(settings.SETTINGS_PATH)) fs.unlinkSync(settings.SETTINGS_PATH);
    fs.rmdirSync(dir);
  });
  return { settings, dir };
}

test('missing or corrupt settings are recoverable and saves replace the entire document', t => {
  const { settings } = store(t);
  const log = t.mock.method(console, 'error', () => {});
  assert.deepEqual(settings.load(), {});
  assert.equal(log.mock.callCount(), 0);
  fs.writeFileSync(settings.SETTINGS_PATH, '{');
  assert.deepEqual(settings.load(), {});
  assert.equal(log.mock.callCount(), 1);
  assert.equal(settings.save({ old: true }), true);
  assert.equal(settings.save({ nested: [false, 1] }), true);
  assert.deepEqual(settings.load(), { nested: [false, 1] });
});

test('a failed replacement preserves the previous document and removes its temporary file', t => {
  const { dir, settings } = store(t);
  assert.equal(settings.save({ saved: true }), true);
  t.mock.method(console, 'error', () => {});
  t.mock.method(fs, 'renameSync', () => { throw new Error('read only'); });
  assert.equal(settings.save({ saved: false }), false);
  assert.deepEqual(settings.load(), { saved: true });
  assert.deepEqual(fs.readdirSync(dir), ['lw.settings.json']);
});

test('settings broadcasts reflect only a successful save in the configured directory', t => {
  const { dir, settings } = store(t);
  const s = fixture(t, { dataDir: dir });
  s.ui.emit('saveSettings', null);
  assert.deepEqual(s.values('settingsData'), []);
  s.ui.emit('saveSettings', { units: 'mm' });
  s.ui.emit('firstLoad');
  s.ui.emit('getSettings');
  assert.deepEqual(settings.load(), { units: 'mm' });
  assert.deepEqual(s.values('settingsData'), Array(3).fill({ units: 'mm' }));
});

test('server-relative paths, version and typed settings are independent of launch directory', () => {
  const script = 'const c = require(' + JSON.stringify(require.resolve('../config')) +
    '); console.log(JSON.stringify([c.uipath,c.dataDir,c.serverVersion,c.resetOnConnect,c.firmwareWaitTime,c.grblWaitTime,c.posDecimals,c.webPort]))';
  const result = execFileSync(process.execPath, ['-e', script], {
    cwd: os.tmpdir(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, UI_PATH: 'other ui', DATA_DIR: 'data', RESET_ON_CONNECT: '0',
      FIRMWARE_WAIT_TIME: '0', GRBL_WAIT_TIME: '0.25', DRO_DECIMALS: '101', WEB_PORT: '8123' },
  });
  const [major, minor, patch] = require('../package.json').version.split('.');
  assert.deepEqual(JSON.parse(result), [
    path.resolve(__dirname, '../other ui'), path.resolve(__dirname, '../data'),
    [major, minor, patch.padStart(3, '0')].join('.'), 0, 0, 0.25, 2, 8123,
  ]);
});
