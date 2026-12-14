'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const updateFrontend = require('../helper_scripts/update-frontend');

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-package-'));
  t.after(() => {
    for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file));
    fs.rmdirSync(dir);
  });
  return dir;
}

test('an incomplete or overlapping frontend source leaves existing assets alone', t => {
  const from = folder(t);
  const to = folder(t);
  fs.writeFileSync(path.join(to, 'index.html'), 'existing');
  fs.writeFileSync(path.join(from, 'index.html'), 'new');
  assert.throws(() => updateFrontend(from, to));
  assert.throws(() => updateFrontend(to, to));
  assert.equal(fs.readFileSync(path.join(to, 'index.html'), 'utf8'), 'existing');
  fs.writeFileSync(path.join(from, 'index.js'), 'bundle');
  fs.writeFileSync(path.join(from, '.private'), 'ignored');
  updateFrontend(from, to);
  assert.equal(fs.readFileSync(path.join(to, 'index.html'), 'utf8'), 'new');
  assert.deepEqual(fs.readdirSync(to).sort(), ['index.html', 'index.js']);
});

test('Docker runtime files load the server and its optional modules without starting it', t => {
  const root = path.resolve(__dirname, '..');
  const stage = folder(t);
  // Resolve the flat runtime COPY instructions against the actual source files.
  // Use installed dependencies, without needing a Docker daemon or npm downloads.
  const docker = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  for (const [, files] of docker.matchAll(/^COPY (.+) \.\/$/gm)) {
    for (const item of files.split(/\s+/)) {
      const sources = item === '*.js' ? fs.readdirSync(root).filter(f => f.endsWith('.js')) : [item];
      for (const file of sources) fs.copyFileSync(path.join(root, file), path.join(stage, file));
    }
  }
  const script = "require('./server'); require('./mpg'); require('./config'); require('./package-lock.json')";
  execFileSync(process.execPath, ['-e', script], {
    cwd: stage, env: { ...process.env, NODE_PATH: path.join(root, 'node_modules') },
  });
});
