#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { compact } = require('../lib/context-phoenix.cjs');

const USAGE = 'Usage: context-phoenix-cli.cjs [--dry-run] [--respawn] [--help] [project-path]\n';

const args = process.argv.slice(2);
let dryRun = false;
let respawn = false;
let help = false;
const positionals = [];

for (const arg of args) {
  if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '--respawn') {
    respawn = true;
  } else if (arg === '--help') {
    help = true;
  } else if (arg.startsWith('-')) {
    process.stderr.write(USAGE);
    process.exit(1);
  } else {
    positionals.push(arg);
  }
}

if (help) {
  if (positionals.length > 1) {
    process.stderr.write(USAGE);
    process.exit(1);
  }
  process.stdout.write(USAGE);
  process.exit(0);
}

if (positionals.length > 1) {
  process.stderr.write(USAGE);
  process.exit(1);
}

const project = positionals[0];
if (project === '') {
  process.stderr.write('Context Phoenix failed: project path does not exist.\n');
  process.exit(1);
}

const projectRoot = project !== undefined ? path.resolve(project) : process.cwd();
let stat;
try {
  stat = fs.statSync(projectRoot);
} catch {
  process.stderr.write(`Context Phoenix failed: project path does not exist: ${projectRoot}\n`);
  process.exit(1);
}
if (!stat.isDirectory()) {
  process.stderr.write(`Context Phoenix failed: project path is not a directory: ${projectRoot}\n`);
  process.exit(1);
}

try {
  const result = compact({ projectRoot, dryRun, trigger: respawn ? 'respawn' : 'manual' });
  if (dryRun) {
    process.stdout.write(result.content);
  } else {
    process.stdout.write('Context Phoenix complete.\n');
    process.stdout.write(`Output: ${result.outputPath}\n`);
    process.stdout.write(`Words compacted: ${result.wordCount}\n`);
    if (respawn) process.stdout.write(`Metadata: ${JSON.stringify(result.metadata)}\n`);
  }
} catch (err) {
  process.stderr.write(`Context Phoenix failed: ${err.message}\n`);
  process.exit(1);
}
