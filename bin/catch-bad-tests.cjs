#!/usr/bin/env node
'use strict';

// `catch-bad-tests | head` closes the pipe early, which is not an error.
process.stdout.on('error', (error) => {
  if (error.code !== 'EPIPE') throw error;
  process.exit();
});
process.exitCode = require('../src/cli.cjs').main(process.argv.slice(2));
