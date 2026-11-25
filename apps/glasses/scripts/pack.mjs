// Package EYELINE for Even Hub (.ehpk) pointed at your public server.
//
//   EYELINE_PUBLIC_URL=https://abc.trycloudflare.com npm run pack -w @eyeline/glasses
//
// - builds the plugin with that server as its default (wss://<host>/ws);
// - writes a manifest whose network whitelist holds exactly the two origins
//   the plugin talks to (Even Hub allows one exact origin per entry);
// - runs `evenhub pack`. Output: apps/glasses/eyeline.ehpk
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const raw = process.env.EYELINE_PUBLIC_URL;
if (!raw) {
  console.error('Set EYELINE_PUBLIC_URL to your server\'s public https URL (see "npm run tunnel").');
  process.exit(1);
}
const url = new URL(raw);
if (url.protocol !== 'https:') {
  console.error('EYELINE_PUBLIC_URL must be https:// (the packaged plugin only reaches whitelisted https/wss origins).');
  process.exit(1);
}
const origins = [`https://${url.host}`, `wss://${url.host}`];
const server = `wss://${url.host}/ws`;

execFileSync('npx', ['vite', 'build'], { cwd: here, stdio: 'inherit', env: { ...process.env, VITE_EYELINE_SERVER: server } });

const manifest = JSON.parse(readFileSync(join(here, 'app.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
manifest.version = pkg.version;
manifest.permissions = manifest.permissions.map((p) => (p.name === 'network' ? { ...p, whitelist: origins } : p));
const tmp = join(mkdtempSync(join(tmpdir(), 'eyeline-pack-')), 'app.json');
writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`manifest: version ${manifest.version}, whitelist ${origins.join(' + ')}`);

execFileSync('npx', ['evenhub', 'pack', tmp, join(here, 'dist'), '-o', join(here, 'eyeline.ehpk')], { cwd: here, stdio: 'inherit' });
console.log(`\nPackaged apps/glasses/eyeline.ehpk -> default server ${server}`);
