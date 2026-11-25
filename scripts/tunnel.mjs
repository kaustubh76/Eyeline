// Expose the local EYELINE server over HTTPS (for the packaged .ehpk and for judges).
//   npm run tunnel            # cloudflared quick tunnel -> https://<random>.trycloudflare.com
// The quick-tunnel URL changes on every run; for a stable URL use a named
// Cloudflare tunnel or an ngrok static domain (see README). Keep this running
// while the packaged plugin is in use.
import { spawn, spawnSync } from 'node:child_process';

const port = process.env.PORT ?? '8797';
if (spawnSync('cloudflared', ['--version']).error) {
  console.error('cloudflared is not installed. On macOS:  brew install cloudflared');
  console.error(`Or with ngrok:  ngrok http ${port}   (then use its https URL as EYELINE_PUBLIC_URL)`);
  process.exit(1);
}
const p = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://localhost:${port}`], { stdio: ['ignore', 'pipe', 'pipe'] });
let shown = false;
const scan = (buf) => {
  const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(String(buf));
  if (m && !shown) {
    shown = true;
    console.log(`\nPublic URL: ${m[0]}`);
    console.log(`Glasses connect to: wss://${new URL(m[0]).host}/ws`);
    console.log(`Package the plugin:  EYELINE_PUBLIC_URL=${m[0]} npm run pack -w @eyeline/glasses\n`);
  }
};
p.stdout.on('data', scan);
p.stderr.on('data', scan);
p.on('exit', (code) => process.exit(code ?? 0));
process.on('SIGINT', () => p.kill('SIGINT'));
