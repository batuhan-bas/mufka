// npm run dist:msstore — the Microsoft Store build: an unsigned .appx for
// Partner Center, which signs it. Builds only on Windows (makeappx.exe); the
// "Microsoft Store package" workflow makes it on GitHub Actions.
//
// The store build differs from the Releases one (main.js, process.windowsStore):
// no built-in updater (the Store updates it), no AI clients (MCP) and no Handy.
//
// The identity values come from Partner Center → Mufka → Product identity.
// The Store wants the last part of the version to be 0 (1.15.0 → 1.15.0.0),
// and every upload must have a higher version than the one before.

const base = require('./package.json').build;

const { afterPack, publish, ...rest } = base;

module.exports = {
  ...rest,
  // No app-update.yml: the store version never updates itself.
  publish: null,
  win: {
    ...base.win,
    target: [{ target: 'appx', arch: ['x64', 'arm64'] }],
  },
  appx: {
    identityName: 'CalexisLabs.Mufka',
    publisher: 'CN=9662DB30-F2C4-4B59-83A0-2D023537603C',
    publisherDisplayName: 'Calexis Labs',
    applicationId: 'Mufka',
    displayName: 'Mufka',
    backgroundColor: 'transparent',
    languages: ['en-US'],
    artifactName: 'Mufka-${version}-${arch}.${ext}',
  },
};
