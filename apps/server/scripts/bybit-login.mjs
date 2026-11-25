// Authorize your Bybit TESTNET account for EYELINE through Bybit's AI
// sub-account OAuth ("Agent Connect"), then save that sub-account's API key
// to .env. Testnet only: every host below is a testnet host.
//
//   npm run bybit:login                       1. prints a link; authorize in the browser
//   npm run bybit:login -- --sub <id>         2. use that AI sub-account
//   npm run bybit:login -- --create           2. or create a new AI sub-account
//   npm run bybit:login -- --code <code>      fallback: paste the code the page showed
//
// The AI sub-account can trade and read its positions only: no withdrawals and
// no access to your main account. Same protocol as Bybit's official helper
// (github.com/bybit-exchange/skills, modules/oauth.js). Secrets go to .env and
// .data/ (owner-only) and are never printed.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ENV_FILE = join(ROOT, '.env');
const DATA = join(ROOT, '.data');
const TOKEN_FILE = join(DATA, 'bybit-oauth.json');
const PENDING_FILE = join(DATA, 'bybit-oauth-pending.json');

const CLIENT_ID = 'ai-agent';
const AUTHORIZE_URL = 'https://testnet.bybit.com/oauth';
const OAUTH_API = 'https://api2-testnet.bybit.com';
const TRADE_API = 'https://api-testnet.bybit.com';
/** How long the local callback server waits for you to click Authorize. Bybit's
 *  10-minute code expiry only starts once you do, and we exchange it instantly. */
const WAIT_MS = 30 * 60_000;
const RECV_WINDOW = '5000';

/* ------------------------------ helpers ------------------------------ */

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
const mask = (k) => (k && k.length >= 9 ? `${k.slice(0, 5)}...${k.slice(-4)}` : '***');
const fail = (msg) => {
  console.error(`\n${msg}`);
  process.exit(1);
};

function writePrivate(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}
const readJson = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);

async function call(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000), headers: { 'User-Agent': 'eyeline-bybit-login/1.0', ...(init.headers ?? {}) } });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${new URL(url).host}${new URL(url).pathname}: HTTP ${res.status}, not JSON`);
  }
}
const retOf = (r) => r?.retCode ?? r?.ret_code;
const msgOf = (r) => r?.retMsg ?? r?.ret_msg ?? 'unknown error';

/* ------------------------------ OAuth ------------------------------ */

function listen(state) {
  return new Promise((resolve, reject) => {
    const tryPort = (port) => {
      if (port > 9886) return reject(new Error('no free port in 9876-9886'));
      let settle;
      const got = new Promise((res, rej) => (settle = { res, rej }));
      const server = createServer((req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (u.pathname !== '/callback') {
          res.writeHead(404).end();
          return;
        }
        const code = u.searchParams.get('code');
        if (u.searchParams.get('state') !== state) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('EYELINE: authorization failed (state mismatch). Close this tab and run npm run bybit:login again.');
          settle.rej(new Error('state mismatch: the callback did not come from this login attempt'));
        } else if (code) {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('EYELINE: Bybit testnet authorized. You can close this tab and return to the terminal.');
          settle.res(code);
        } else {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('EYELINE: authorization was not granted.');
          settle.rej(new Error(`authorization not granted: ${u.searchParams.get('error') ?? 'no code returned'}`));
        }
      });
      server.once('error', () => tryPort(port + 1));
      server.listen(port, '127.0.0.1', () => resolve({ server, port, got }));
    };
    tryPort(9876);
  });
}

async function exchangeCode(code, verifier) {
  // Bybit accepts exactly these three fields here; nothing else.
  const r = await call(`${OAUTH_API}/oauth/v1/public/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, code, code_verifier: verifier }).toString(),
  });
  const t = r?.result ?? r;
  if (!t?.access_token) fail(`Token exchange failed: ${msgOf(r)} (code ${retOf(r)}).${retOf(r) === 10001 ? ' The code expired or was already used: run npm run bybit:login again.' : ''}`);
  const token = {
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_in: Number(t.expires_in) || 86400,
    refresh_token_expires_in: Number(t.refresh_token_expires_in) || 2592000,
    created_at: now(),
    env: 'testnet',
  };
  writePrivate(TOKEN_FILE, token);
  return token;
}

async function freshToken() {
  const token = readJson(TOKEN_FILE);
  if (!token?.access_token) fail('Not authorized yet: run npm run bybit:login first.');
  if (now() - token.created_at < token.expires_in - 60) return token;
  if (!token.refresh_token || now() - token.created_at >= token.refresh_token_expires_in) fail('Authorization expired: run npm run bybit:login again.');
  const r = await call(`${OAUTH_API}/oauth/v1/public/refresh_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, refresh_token: token.refresh_token }).toString(),
  });
  const t = r?.result ?? r;
  if (!t?.access_token) fail(`Token refresh failed: ${msgOf(r)}. Run npm run bybit:login again.`);
  const next = { ...token, access_token: t.access_token, refresh_token: t.refresh_token ?? token.refresh_token, expires_in: Number(t.expires_in) || token.expires_in, created_at: now() };
  writePrivate(TOKEN_FILE, next);
  return next;
}

async function aiAccounts(query = '') {
  let token = await freshToken();
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await call(`${OAUTH_API}/oauth/v1/resource/restrict/ai_accounts${query}`, { headers: { Authorization: `Bearer ${token.access_token}` } });
    const code = retOf(r);
    if (code === undefined || code === 0) return r?.result ?? r;
    if (code === 20039) fail('Bybit says: bind 2FA on your testnet account first (Account & Security), then run npm run bybit:login again.');
    if (code === 33004 && attempt === 0) {
      writePrivate(TOKEN_FILE, { ...token, created_at: 0 });
      token = await freshToken();
      continue;
    }
    fail(`Could not fetch AI sub-accounts: ${msgOf(r)} (code ${code}).${code === 401 || code === 10001 ? ' Run npm run bybit:login again.' : ''}`);
  }
}

const listOf = (res) => (Array.isArray(res) ? res : Array.isArray(res?.accounts) ? res.accounts : null);

function printAccounts(list) {
  console.log('\nYour AI sub-accounts on Bybit testnet:\n');
  if (!list.length) console.log('  (none yet)');
  list.forEach((a, i) => console.log(`  ${i + 1}. ${a.nickname || 'AI sub-account'} (${a.sub_member_id})`));
  console.log('\nChoose one:');
  if (list.length) console.log('  npm run bybit:login -- --sub <id>');
  if (list.length < 5) console.log('  npm run bybit:login -- --create      (new AI sub-account)');
  else console.log('  (5 AI sub-accounts is the maximum; pick an existing one)');
}

/* ------------------------- trading API (read-only) ------------------------- */

async function signedGet(apiKey, apiSecret, path, query, offsetMs) {
  const ts = String(Date.now() + offsetMs);
  const sign = createHmac('sha256', apiSecret).update(ts + apiKey + RECV_WINDOW + query).digest('hex');
  return call(`${TRADE_API}${path}${query ? `?${query}` : ''}`, {
    headers: { 'X-BAPI-API-KEY': apiKey, 'X-BAPI-TIMESTAMP': ts, 'X-BAPI-RECV-WINDOW': RECV_WINDOW, 'X-BAPI-SIGN': sign },
  });
}

async function verifyKey(apiKey, apiSecret) {
  const t0 = Date.now();
  const time = await call(`${TRADE_API}/v5/market/time`);
  const offsetMs = Number(time.time) - Math.round((t0 + Date.now()) / 2);
  let info;
  for (let i = 0; i < 4; i++) {
    info = await signedGet(apiKey, apiSecret, '/v5/user/query-api', '', offsetMs);
    if (info.retCode === 0) break;
    await new Promise((r) => setTimeout(r, 2000)); // a brand-new key can take a moment to propagate
  }
  if (info.retCode !== 0) fail(`Bybit testnet rejected the new key: ${info.retMsg} (code ${info.retCode}). Nothing was written to .env.`);
  const wallet = await signedGet(apiKey, apiSecret, '/v5/account/wallet-balance', 'accountType=UNIFIED', offsetMs);
  return { info: info.result, wallet: wallet.retCode === 0 ? wallet.result?.list?.[0] : null, walletError: wallet.retCode === 0 ? null : wallet.retMsg };
}

/* ------------------------------- .env ------------------------------- */

const ENV_HEADER = '# --- Bybit testnet AI sub-account (npm run bybit:login) ---';

function upsertEnv(values) {
  const original = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf8') : '';
  const mode = existsSync(ENV_FILE) ? statSync(ENV_FILE).mode & 0o777 : 0o600;
  const lines = original.split('\n');
  const missing = [];
  for (const [k, raw] of Object.entries(values)) {
    const v = /^[A-Za-z0-9_.:/+=-]*$/.test(raw) ? raw : JSON.stringify(raw);
    const i = lines.findIndex((l) => l.startsWith(`${k}=`));
    if (i >= 0) lines[i] = `${k}=${v}`;
    else missing.push(`${k}=${v}`);
  }
  // Keep the block together: a key that went missing goes back under the
  // block's header (or next to its siblings), not into a second block.
  const header = lines.indexOf(ENV_HEADER);
  const sibling = lines.findIndex((l) => /^BYBIT_TESTNET_[A-Z_]+=/.test(l));
  if (missing.length && header >= 0) lines.splice(header + 1, lines[header + 1] === '' ? 1 : 0, ...missing);
  else if (missing.length && sibling >= 0) lines.splice(sibling, 0, ...missing);
  let out = lines.join('\n');
  if (missing.length && header < 0 && sibling < 0) {
    if (out.length && !out.endsWith('\n')) out += '\n';
    out += `\n${ENV_HEADER}\n${missing.join('\n')}\n`;
  }
  const tmp = `${ENV_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, out, { mode });
  renameSync(tmp, ENV_FILE);
}

/* ------------------------------- main ------------------------------- */

const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

async function finishWithCode(code) {
  const pending = readJson(PENDING_FILE);
  if (!pending?.verifier) fail('No login in progress: run npm run bybit:login first.');
  await exchangeCode(code.trim(), pending.verifier);
  try {
    unlinkSync(PENDING_FILE);
  } catch {
    /* already gone */
  }
  console.log('\nAuthorized. Token saved (owner-only) in .data/bybit-oauth.json.');
  const res = await aiAccounts();
  const list = listOf(res);
  if (list) printAccounts(list);
  else if (res?.api_key) printAccounts([{ sub_member_id: res.sub_member_id, nickname: res.nickname }]);
  else fail('Bybit returned no AI sub-account list.');
}

async function login() {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = randomBytes(8).toString('hex');
  const { server, port, got } = await listen(state);
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  writePrivate(PENDING_FILE, { verifier, state, redirectUri, created_at: now() });
  const url =
    `${AUTHORIZE_URL}?client_id=${CLIENT_ID}&response_type=code&scope=ai-account&state=${state}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256`;
  console.log('[TESTNET] Open this link, log in to testnet.bybit.com and click Authorize:\n');
  console.log(url);
  console.log(`\nWaiting for Bybit to call back on ${redirectUri} (${WAIT_MS / 60_000} minutes)...`);
  const timer = setTimeout(() => {
    server.close();
    fail('Timed out waiting for the callback. If the page showed a code: npm run bybit:login -- --code <code>');
  }, WAIT_MS);
  try {
    const code = await got;
    clearTimeout(timer);
    server.close();
    await finishWithCode(code);
  } catch (e) {
    clearTimeout(timer);
    server.close();
    fail(`Authorization failed: ${e.message}`);
  }
}

async function choose(query, wanted) {
  const res = await aiAccounts(query);
  const list = listOf(res);
  const acct = list ? list.find((a) => a.api_key && (!wanted || String(a.sub_member_id) === wanted)) : res;
  if (!acct?.api_key || !acct?.api_secret) fail('Bybit did not return API credentials for that AI sub-account. Check the id with npm run bybit:login, or try again.');
  const { info, wallet, walletError } = await verifyKey(acct.api_key, acct.api_secret);
  upsertEnv({ BYBIT_TESTNET_API_KEY: acct.api_key, BYBIT_TESTNET_API_SECRET: acct.api_secret, BYBIT_TESTNET_SUB_UID: String(acct.sub_member_id ?? info?.userID ?? '') });

  const perms = Object.entries(info?.permissions ?? {})
    .filter(([, v]) => Array.isArray(v) && v.length)
    .map(([k, v]) => `${k}: ${v.join(', ')}`);
  const usdt = wallet?.coin?.find((c) => c.coin === 'USDT');
  console.log('\n[TESTNET] Bybit authorization successful.');
  console.log(`AI sub-account: ${acct.sub_member_id ?? info?.userID}${acct.nickname ? ` (${acct.nickname})` : ''}`);
  console.log(`API key:        ${mask(acct.api_key)}   (secret saved, not shown)`);
  console.log(`read-only:      ${info?.readOnly ? 'yes - EYELINE will not be able to trade' : 'no'}`);
  console.log(`permissions:    ${perms.join(' | ') || 'none listed'}`);
  if (perms.some((p) => /Withdraw/i.test(p))) console.log('WARNING:        this key can withdraw; EYELINE never calls withdrawal endpoints, but consider revoking it.');
  console.log(`expires:        ${info?.expiredAt ? new Date(info.expiredAt).toISOString().slice(0, 10) : 'no expiry listed'}${info?.deadlineDay ? ` (${info.deadlineDay} days left)` : ''}`);
  console.log(`USDT:           ${usdt ? `${Number(usdt.walletBalance).toFixed(2)} in wallet` : walletError ? `unknown (${walletError})` : '0'}${wallet?.totalAvailableBalance ? ` | available ${Number(wallet.totalAvailableBalance).toFixed(2)} USD` : ''}`);
  console.log('\n.env updated: BYBIT_TESTNET_API_KEY, BYBIT_TESTNET_API_SECRET, BYBIT_TESTNET_SUB_UID');
}

if (argv.includes('--help')) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
} else if (arg('--code-from-env')) {
  // Same as --code, but reads the code from an env var so it never appears in a command line.
  const v = (process.env[arg('--code-from-env')] ?? '').trim();
  if (!v) fail(`${arg('--code-from-env')} is empty.`);
  await finishWithCode(v);
} else if (arg('--code')) {
  await finishWithCode(arg('--code'));
} else if (arg('--sub')) {
  await choose(`?sub_member_id=${encodeURIComponent(arg('--sub'))}`, arg('--sub'));
} else if (argv.includes('--create')) {
  await choose('?is_create=true');
} else {
  await login();
}
