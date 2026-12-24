// Runs the Electron tests and checks their TAP output: every planned test must report a
// result and none may fail. The app can end its own process (app.exit) with code 0, for
// example in a test that restarts it; without this check a run that stopped half-way
// would count as passed.
const { spawn } = require('node:child_process');
const path = require('node:path');
const electron = require('electron');

const child = spawn(electron, ['--js-flags=--expose-gc', path.join(__dirname, 'run.cjs')], { stdio: ['ignore', 'pipe', 'inherit'], env: process.env });
let planned = null;
let results = 0;
let failed = 0;
let buf = '';
child.stdout.on('data', (d) => {
  process.stdout.write(d);
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).replace(/\r$/, '');
    buf = buf.slice(i + 1);
    const plan = /^1\.\.(\d+)$/.exec(line);
    if (plan) planned = Number(plan[1]);
    else if (/^ok \d+ /.test(line)) results++;
    else if (/^not ok \d+ /.test(line)) {
      results++;
      failed++;
    }
  }
});
child.on('exit', (code, signal) => {
  let problem = '';
  if (planned === null) problem = 'the tests never started';
  else if (results !== planned) problem = `only ${results} of ${planned} tests reported a result`;
  else if (failed > 0) problem = `${failed} test(s) failed`;
  else if (code !== 0) problem = `the app exited with ${signal ?? code}`;
  if (problem) {
    console.log(`# FAILED: ${problem}`);
    process.exit(1);
  }
  process.exit(0);
});
