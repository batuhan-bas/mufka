// npm run dist:mas — the Mac App Store build: Electron's MAS flavour inside the
// App Sandbox, a .pkg for App Store Connect (Transporter). npm run dist:mas-dev
// makes a development-signed .app of the same build that runs on this Mac.
//
// The store build differs from the Releases one (main.js, process.mas): no
// built-in updater (the App Store updates it), no AI clients (MCP) and no
// Handy, and the notes folder is reached through a security-scoped bookmark.
//
// Needs, in the keychain: "Apple Distribution" and "3rd Party Mac Developer
// Installer" (Mac Installer Distribution) for Calexis Labs OU (B5XU49S3PN), or
// "Apple Development" for mas-dev. In the environment (never in the repo):
//   MUFKA_MAS_PROFILE      Mac App Store Connect provisioning profile
//   MUFKA_MAS_DEV_PROFILE  macOS App Development profile (mas-dev)
//   MUFKA_MAS_BUILD        build number, higher on every upload (default: the version)

const base = require('./package.json').build;

const { afterPack, publish, ...rest } = base;
const dev = process.env.MUFKA_MAS_DEV === '1';

module.exports = {
  ...rest,
  // No app-update.yml: the store version never updates itself.
  publish: null,
  mac: {
    ...base.mac,
    target: [{ target: dev ? 'mas-dev' : 'mas', arch: ['universal'] }],
    bundleVersion: process.env.MUFKA_MAS_BUILD || undefined,
    // Electron names its app group from ElectronTeamID; electron-builder would
    // take it from the identity, which for an Apple Development certificate is
    // the member's id, not the team's.
    extendInfo: { ...base.mac.extendInfo, ITSAppUsesNonExemptEncryption: false, ElectronTeamID: 'B5XU49S3PN' },
  },
  mas: {
    identity: 'Calexis Labs OU (B5XU49S3PN)',
    hardenedRuntime: false,
    entitlements: 'build/entitlements.mas.plist',
    entitlementsInherit: 'build/entitlements.mas.inherit.plist',
    provisioningProfile: process.env.MUFKA_MAS_PROFILE,
  },
  masDev: {
    identity: process.env.MUFKA_MAS_DEV_IDENTITY || 'Batuhan Baş (77F589ZWVG)',
    provisioningProfile: process.env.MUFKA_MAS_DEV_PROFILE,
    // The application and team identifiers osx-sign would add need a profile;
    // without one macOS kills the app at launch.
    preAutoEntitlements: Boolean(process.env.MUFKA_MAS_DEV_PROFILE),
  },
};
