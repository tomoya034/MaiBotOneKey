const { resolve, relative, isAbsolute, sep, join } = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

// Python runs official Core/plugin wheels in an external writable environment.
// Its library exception must not spread to Electron, PTY or unrelated binaries.
function optionsForFile(app, file, defaults = {}) {
  const name = relative(resolve(app), resolve(file));
  if (isAbsolute(name) || name === '..' || name.startsWith('..' + sep)) throw new Error('Refusing to sign a file outside the candidate App.');
  const python = name.startsWith(join('Contents', 'Resources', 'runtime', 'python') + sep);
  const git = name.startsWith(join('Contents', 'Resources', 'runtime', 'git') + sep);
  return {
    ...defaults,
    hardenedRuntime: true,
    entitlements: join(__dirname, python ? 'entitlements-python.plist' : git ? 'entitlements-native.plist' : 'entitlements-electron.plist'),
  };
}

module.exports = async function signRelease(configuration) {
  const team = process.env.APPLE_TEAM_ID?.trim();
  if (!configuration.identity || configuration.identity === '-' || !/^[A-Z0-9]{10}$/.test(team || '')) throw new Error('Developer ID signing requires an identity and publisher Team ID.');
  const { signAsync } = require('@electron/osx-sign');
  await signAsync({
    ...configuration,
    identityValidation: true,
    optionsForFile: file => optionsForFile(configuration.app, file, configuration.optionsForFile?.(file)),
  });
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', configuration.app], { stdio: 'pipe' });
  // codesign writes display metadata to stderr; query it without exposing any
  // keychain credentials. A failed check stops before builder's notarization.
  const display = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', configuration.app], { encoding: 'utf8' });
  const metadata = (display.stdout || '') + (display.stderr || '');
  if (display.status !== 0 || !metadata.includes('Authority=Developer ID Application:') ||
      !metadata.split('\n').includes('TeamIdentifier=' + team) || !metadata.includes('(runtime)')) {
    throw new Error('Candidate signature must be Developer ID, Hardened Runtime and the selected publisher Team ID.');
  }
};
module.exports.optionsForFile = optionsForFile;
