'use strict';

const fs = require('node:fs');
const path = require('node:path');

function updateFrontend(source, target) {
  const from = fs.realpathSync(source);
  const to = fs.realpathSync(target);
  for (const [parent, child] of [[from, to], [to, from]]) {
    const relative = path.relative(parent, child);
    if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
      throw new Error('Use a separate frontend build directory or set UI_PATH in .env');
    }
  }
  for (const entry of ['index.html', 'index.js']) {
    const file = fs.lstatSync(path.join(from, entry));
    if (!file.isFile() || !file.size) throw new Error('Missing or empty frontend asset: ' + entry);
  }
  // Do not wipe the current bundle or stage changes in the user's Git index.
  fs.cpSync(from, to, {
    recursive: true,
    filter: file => file === from || (!path.basename(file).startsWith('.') &&
      !fs.lstatSync(file).isSymbolicLink() && path.basename(file) !== 'node_modules'),
  });
}

if (require.main === module) {
  const source = process.argv[2] || require('../config').uipath;
  updateFrontend(source, path.resolve(__dirname, '../app'));
  console.log('Copied frontend build. Review git status for changed or obsolete assets.');
}

module.exports = updateFrontend;
