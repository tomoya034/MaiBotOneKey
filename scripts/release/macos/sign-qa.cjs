const { join } = require('node:path');
const { optionsForFile } = require('./sign-release.cjs');

// Keep builder's existing ad-hoc QA options for Electron/Python. Plain Git
// executables must not inherit its broad default Electron entitlements.
function optionsForQaFile(app, file, defaults = {}) {
  const classified = optionsForFile(app, file, defaults);
  return classified.entitlements === join(__dirname, 'entitlements-native.plist')
    ? { ...defaults, entitlements: classified.entitlements } : defaults;
}

module.exports = async function signQa(configuration) {
  if (configuration.identity !== '-') throw new Error('QA signing requires the explicit ad-hoc identity. Use the release profile for Developer ID.');
  const { signAsync } = require('@electron/osx-sign');
  await signAsync({ ...configuration, optionsForFile: file => optionsForQaFile(configuration.app, file, configuration.optionsForFile?.(file)) });
};
module.exports.optionsForQaFile = optionsForQaFile;
