// One-time login for your own Telegram account (MTProto via GramJS).
//
// 1. Create an app at https://my.telegram.org -> "API development tools".
//    Title: "EYELINE (Unofficial)" (Telegram's terms require "Unofficial").
// 2. Put TELEGRAM_API_ID and TELEGRAM_API_HASH in .env, then run:
//      npm run telegram:login
// 3. Copy the printed TELEGRAM_SESSION=... line into .env. Treat it like a
//    password: it is full access to your account. Never commit it.
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';

const apiId = Number(process.env.TELEGRAM_API_ID);
const apiHash = process.env.TELEGRAM_API_HASH;
if (!apiId || !apiHash) {
  console.error('Set TELEGRAM_API_ID and TELEGRAM_API_HASH in .env first (https://my.telegram.org).');
  process.exit(1);
}

const rl = createInterface({ input: stdin, output: stdout });
const ask = (q) => rl.question(q);

const client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 3, deviceModel: 'EYELINE (Unofficial)', appVersion: '0.2.0' });
client.setLogLevel('error');
try {
  await client.start({
    phoneNumber: async () => (await ask('Phone number (international format, e.g. +91...): ')).trim(),
    phoneCode: async () => (await ask('Code Telegram just sent you: ')).trim(),
    password: async () => (await ask('Two-step verification password (empty if none): ')).trim(),
    onError: (e) => console.error(`  ${e.message}`),
  });
  const me = await client.getMe();
  console.log(`\nLogged in as ${[me.firstName, me.lastName].filter(Boolean).join(' ')}${me.username ? ` (@${me.username})` : ''}.`);
  console.log('Add this line to .env (keep it secret):\n');
  console.log(`TELEGRAM_SESSION=${client.session.save()}\n`);
  console.log('Then pick the chats that may reach your lens, e.g.  TELEGRAM_WATCH=@alice,Trading Desk');
} catch (e) {
  console.error(`Login failed: ${e.message}`);
  process.exitCode = 1;
} finally {
  rl.close();
  await client.disconnect().catch(() => {});
  process.exit();
}
