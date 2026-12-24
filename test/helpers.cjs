'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { main } = require('../src/cli.cjs');

/** Writes `files` into a new folder and calls `use` with its path. */
function inProject(files, use) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'catch-bad-tests-')));
  try {
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), body);
    }
    return use(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Runs the command line in `root`. */
function run(root, ...args) {
  let stdout = '';
  let stderr = '';
  const status = main(args, {
    cwd: root,
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  return { status, stdout, stderr };
}

/** The JSON result for a project made of `files`. */
function audit(files, ...args) {
  return inProject(files, (root) => {
    const { status, stdout, stderr } = run(root, '--format', 'json', ...args);
    if (!stdout) throw new Error(stderr);
    return { status, ...JSON.parse(stdout) };
  });
}

module.exports = { inProject, run, audit };
