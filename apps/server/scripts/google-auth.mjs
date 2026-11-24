// One-time helper: get a Google refresh token for Calendar + Gmail drafts.
// 1. In Google Cloud Console create an OAuth client of type "Desktop app",
//    enable the Calendar API and Gmail API.
// 2. GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... node scripts/google-auth.mjs
// 3. Open the printed URL, approve, and copy GOOGLE_REFRESH_TOKEN into .env.
import { createServer } from 'node:http';

const id = process.env.GOOGLE_CLIENT_ID;
const secret = process.env.GOOGLE_CLIENT_SECRET;
if (!id || !secret) {
  console.error('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET first.');
  process.exit(1);
}
const port = 5555;
const redirect = `http://localhost:${port}`;
const scopes = ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/gmail.compose'];
const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
url.search = new URLSearchParams({
  client_id: id,
  redirect_uri: redirect,
  response_type: 'code',
  scope: scopes.join(' '),
  access_type: 'offline',
  prompt: 'consent',
}).toString();

const server = createServer(async (req, res) => {
  const code = new URL(req.url ?? '/', redirect).searchParams.get('code');
  if (!code) {
    res.end('No code');
    return;
  }
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: id, client_secret: secret, redirect_uri: redirect, grant_type: 'authorization_code' }),
  });
  const j = await r.json();
  res.end(j.refresh_token ? 'Done. Return to the terminal.' : `Failed: ${JSON.stringify(j)}`);
  if (j.refresh_token) console.log(`\nGOOGLE_REFRESH_TOKEN=${j.refresh_token}\n`);
  else console.error(j);
  server.close();
});
server.listen(port, () => console.log(`Open this URL and approve:\n\n${url}\n`));
