const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
if (!process.argv[2] || !process.argv[3] || process.argv[3].startsWith('--')) {
  throw new Error('Usage: native-resource-smoke.cjs <node-pty module> <output.json> [--assert-no-leaks]');
}
const pty = require(process.argv[2]);
function fds() {
  const result = execFileSync('/usr/sbin/lsof', ['-p', String(process.pid), '-Ftn'], {encoding: 'utf8'});
  return result.split('\n').filter(x => /^n\/dev\/(ptmx|ttys)/.test(x) || x === 'tKQUEUE').sort();
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  if (process.env.ONEKEY_PROBE_CLOSED_STDIO === '1') for (const fd of [0,1,2]) {try {fs.closeSync(fd);} catch {}}
  const before = fds();
  for (let n = 0; n < 8; n++) {
    await new Promise((resolve, reject) => {
      const term = pty.spawn('/bin/sh', ['-c', 'printf native-resource-probe'], {cols: 80, rows: 24, cwd: '/private/tmp', env: {PATH:'/usr/bin:/bin', TERM:'xterm-256color'}});
      const timer = setTimeout(() => {term.kill(); reject(new Error('PTY did not exit'));}, 5000);
      term.onExit(() => {clearTimeout(timer); resolve();});
    });
  }
  await pause(250);
  const afterSuccess = fds();
  let failures = 0;
  for (let n = 0; n < 4; n++) {
    try {pty.spawn('/bin/echo', ['x'.repeat(3*1024*1024)], {cwd:'/private/tmp', env:{PATH:'/usr/bin:/bin'}});}
    catch {failures++;}
  }
  await pause(250);
  const afterFailures = fds();
  const result = {pid:process.pid, spawns:8, forcedSpawnFailures:failures,
    initialPtyFDs:before.length, afterSuccessfulSpawns:afterSuccess.length, afterFailedSpawns:afterFailures.length,
    successfulSpawnFDDelta:afterSuccess.length-before.length, failedSpawnFDDelta:afterFailures.length-afterSuccess.length,
    descriptorKinds:'PTY device and kqueue', scope:'isolated probe process; no live service or real user data; all remaining FDs released by process exit'};
  fs.writeFileSync(process.argv[3], JSON.stringify(result,null,2));
  if (process.env.ONEKEY_PROBE_CLOSED_STDIO !== '1') console.log(JSON.stringify(result));
  if (process.argv.includes('--assert-no-leaks') && (result.successfulSpawnFDDelta !== 0 || result.failedSpawnFDDelta !== 0 || failures !== 4)) process.exitCode = 1;
})().catch(e => {console.error(e.message); process.exitCode=1;});
