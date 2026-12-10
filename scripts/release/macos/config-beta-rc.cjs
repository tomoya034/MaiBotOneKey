const base = require("./config.cjs");
const buildVersion = "0.1.101";

module.exports = {
  ...base,
  buildVersion,
  extraMetadata: { ...base.extraMetadata, version: "0.1.0-beta.6" },
  directories: { ...base.directories, output: `release/macos-beta-rc-${buildVersion}.noindex` },
  mac: {
    ...base.mac,
    extendInfo: { ...base.mac.extendInfo, CFBundleShortVersionString: buildVersion },
    artifactName: "MaiBot-OneKey-macOS-Beta-RC6-arm64.${ext}",
  },
};
