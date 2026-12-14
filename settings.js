'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Settings are persisted as a single JSON file alongside the server by default.
// The UI can store anything it wants in this blob — the server treats
// it as opaque data and never validates the contents.
function createSettings(directory = __dirname) {
  const SETTINGS_PATH = path.join(directory, 'lw.settings.json');

  function load() {
    try {
      return JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('Settings: failed to load:', err.message);
      return {}; // return empty object if file missing or corrupt
    }
  }

  function save(data) {
    const temporary = SETTINGS_PATH + '.' + randomUUID() + '.tmp';
    let created = false;
    try {
      const json = JSON.stringify(data, null, 2);
      fs.mkdirSync(directory, { recursive: true });
      // Replace only after the complete document is on disk.
      const fd = fs.openSync(temporary, 'wx', 0o600);
      created = true;
      try {
        fs.writeFileSync(fd, json, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, SETTINGS_PATH);
      return true;
    } catch (err) {
      if (created) {
        try { fs.unlinkSync(temporary); }
        catch (cleanup) { console.error('Settings: failed to clean up:', cleanup.message); }
      }
      console.error('Settings: failed to save:', err.message);
      return false;
    }
  }

  return { load, save, SETTINGS_PATH };
}

module.exports = { ...createSettings(), createSettings };
