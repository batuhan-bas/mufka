// Stops a release build whose Google Calendar sign-in would not work: the
// client id and secret come from .env.local (README, "Building the app"), which
// is not in the repository, and a build without them succeeds silently.
import fs from 'node:fs';

const js = fs.readFileSync('out/main/index.js', 'utf8');
const ok = /MUFKA_GOOGLE_CLIENT_ID \|\| "[^"]+\.apps\.googleusercontent\.com"/.test(js)
  && /MUFKA_GOOGLE_CLIENT_SECRET \|\| "[^"]+"/.test(js);
if (!ok) {
  console.error('No Google client in this build: put MAIN_VITE_GOOGLE_CLIENT_ID and MAIN_VITE_GOOGLE_CLIENT_SECRET in .env.local, then build again.');
  process.exit(1);
}
