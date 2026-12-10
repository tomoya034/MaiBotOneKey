// Signed RC only. Loading this profile does not authorize signing or publication.
// Credential values belong in the authorized build environment, never this file.
const base = require('./config-beta-rc.cjs');
const builderMajor = Number(require('electron-builder/package.json').version.split('.')[0]);
if (builderMajor !== 26) throw new Error('Review the signing profile before changing electron-builder major versions.');
const value = name => process.env[name]?.trim();
const identity = value('CSC_NAME')?.replace(/^Developer ID Application:\s*/, '').trim();
if (!identity || identity === '-') throw new Error('A selected Developer ID identity (CSC_NAME) is required; ad-hoc fallback is disabled.');
if (!/^[A-Z0-9]{10}$/.test(value('APPLE_TEAM_ID') || '')) throw new Error('The publisher APPLE_TEAM_ID is required.');
// Match electron-builder26 credential precedence, rejecting incomplete sets
// before it can build an apparently successful but unnotarized artifact.
if (value('APPLE_ID') || value('APPLE_APP_SPECIFIC_PASSWORD')) {
  if (!value('APPLE_ID') || !value('APPLE_APP_SPECIFIC_PASSWORD')) throw new Error('Complete the Apple ID notarization credential set.');
} else if (value('APPLE_API_KEY') || value('APPLE_API_KEY_ID') || value('APPLE_API_ISSUER')) {
  if (!value('APPLE_API_KEY') || !value('APPLE_API_KEY_ID') || !value('APPLE_API_ISSUER')) throw new Error('Complete the App Store Connect notarization credential set.');
} else if (!value('APPLE_KEYCHAIN_PROFILE')) {
  throw new Error('Authorized notarization credentials or a keychain profile are required.');
}
// Squirrel validates CFBundleShortVersionString, while its JSON feed and the
// desktop UI use app.getVersion(). Keep both aligned with the numeric build.
const releaseVersion = base.buildVersion;
if (typeof releaseVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(releaseVersion)) {
  throw new Error('Signed updater candidates require a numeric three-part build version.');
}
const feed = value('ONEKEY_MACOS_UPDATE_FEED');
if (feed) {
  const url = new URL(feed);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('The signed macOS update feed must be a credential-free HTTPS static Squirrel JSON URL.');
  }
}
module.exports = {
  ...base,
  extraMetadata: { ...base.extraMetadata, version: releaseVersion },
  forceCodeSigning: true,
  directories: { ...base.directories, output: 'release/macos-signed-rc.noindex' },
  mac: {
    ...base.mac,
    extendInfo: { ...base.mac.extendInfo,
      CFBundleShortVersionString: releaseVersion,
      ElectronSquirrelPreventDowngrades: true,
      ...(feed ? { OneKeyUpdateMode: 'signed-auto', OneKeyUpdateFeedURL: new URL(feed).href,
        OneKeyUpdateTeamID: value('APPLE_TEAM_ID') } : {}),
    },
    identity,
    type: 'distribution',
    hardenedRuntime: true,
    sign: require('./sign-release.cjs'),
    notarize: true,
  },
  publish: null,
};
