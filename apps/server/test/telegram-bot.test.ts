import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loopbackOrigin } from '../src/config.js';
import { TelegramBot } from '../src/integrations/telegram-bot.js';
import { Store } from '../src/store.js';

type Update = { update_id: number; message?: { message_id: number; chat: { id: number }; from?: { id: number; first_name: string }; text: string } };

/** A Bot API double behind fetchImpl: queued updates for getUpdates, every call recorded. */
function fakeApi(o: { failPolls?: number } = {}) {
  const calls: { url: string; method: string; body: Record<string, unknown> }[] = [];
  const queue: Update[] = [];
  let fail = o.failPolls ?? 0;
  let id = 0;
  const json = (status: number, j: unknown) => new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const method = u.split('/').pop() ?? '';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ url: u, method, body });
    if (method === 'getUpdates') {
      if (fail > 0) {
        fail--;
        return json(409, { ok: false, description: 'Conflict: terminated by other getUpdates request' });
      }
      await new Promise((r) => setTimeout(r, 5));
      return json(200, { ok: true, result: queue.splice(0) });
    }
    if (method === 'sendMessage') return json(200, { ok: true, result: { message_id: ++id } });
    return json(200, { ok: true, result: method === 'getMe' ? { username: 'test_bot' } : true });
  }) as typeof fetch;
  const msg = (chat: number, text: string): Update => ({ update_id: ++id, message: { message_id: id, chat: { id: chat }, from: { id: chat, first_name: 'T' }, text } });
  const sent = () => calls.filter((c) => c.method === 'sendMessage').map((c) => ({ chat: String(c.body['chat_id']), text: String(c.body['text']) }));
  return { calls, queue, fetchImpl, msg, sent };
}

const store = () => new Store(mkdtempSync(join(tmpdir(), 'eyeline-tg-')));
async function until(fn: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return fn();
}

describe('TelegramBot: where it talks, and what it says when it cannot', () => {
  it('calls the configured Bot API origin (api.telegram.org by default)', async () => {
    const a = fakeApi();
    await new TelegramBot({ botToken: 'T0K', store: store(), fetchImpl: a.fetchImpl }).me();
    await new TelegramBot({ botToken: 'T0K', store: store(), fetchImpl: a.fetchImpl, apiBase: 'http://127.0.0.1:9/' }).me();
    expect(a.calls.map((c) => c.url)).toEqual(['https://api.telegram.org/botT0K/getMe', 'http://127.0.0.1:9/botT0K/getMe']);
  });

  it('TELEGRAM_API_BASE is honoured only on this machine', () => {
    expect(loopbackOrigin('http://127.0.0.1:8080/x')).toBe('http://127.0.0.1:8080');
    expect(loopbackOrigin('http://localhost:9')).toBe('http://localhost:9');
    expect(loopbackOrigin('http://[::1]:9')).toBe('http://[::1]:9');
    expect(loopbackOrigin('https://example.com')).toBeUndefined();
    expect(loopbackOrigin('http://127.0.0.1.example.com')).toBeUndefined();
    expect(loopbackOrigin('ftp://127.0.0.1')).toBeUndefined();
    expect(loopbackOrigin('not a url')).toBeUndefined();
  });

  it('a polling failure is logged once, not every retry, and so is the recovery', async () => {
    const a = fakeApi({ failPolls: 3 });
    const logs: string[] = [];
    const bot = new TelegramBot({ botToken: 'T', store: store(), fetchImpl: a.fetchImpl, log: (m) => logs.push(m), pollRetryMs: 5 });
    bot.start();
    expect(await until(() => logs.includes('telegram: polling again'))).toBe(true);
    bot.stop();
    expect(logs.filter((l) => l.startsWith('telegram: polling failed'))).toEqual(['telegram: polling failed (Telegram getUpdates: Conflict: terminated by other getUpdates request); retrying every 0.005 s']);
  });

  it('another chat gets nothing but the refusal of /start, and the log says why', async () => {
    const a = fakeApi();
    const logs: string[] = [];
    const bot = new TelegramBot({ botToken: 'T', chatId: '1', store: store(), fetchImpl: a.fetchImpl, log: (m) => logs.push(m) });
    bot.onCommand('book', async () => 'your book');
    a.queue.push(a.msg(2, '/book'), a.msg(2, '/start'), a.msg(1, '/book'));
    bot.start();
    expect(await until(() => a.sent().some((s) => s.chat === '1'))).toBe(true);
    bot.stop();
    expect(a.sent()).toEqual([
      { chat: '2', text: 'This EYELINE server is linked to another chat.' },
      { chat: '1', text: 'your book' },
    ]);
    expect(logs).toContain('telegram: /book from another chat ignored (EYELINE answers only the linked chat)');
    expect(logs).toContain('telegram: /start from another chat refused (linked to one chat)');
    expect(logs).toContain('telegram: /book answered');
  });

  it('before /start, a command is answered with how to link, not silence', async () => {
    const a = fakeApi();
    let ran = false;
    const bot = new TelegramBot({ botToken: 'T', store: store(), fetchImpl: a.fetchImpl });
    bot.onCommand('note', async () => {
      ran = true;
      return 'saved';
    });
    a.queue.push(a.msg(5, '/note SOL hold above 230'));
    bot.start();
    expect(await until(() => a.sent().length > 0)).toBe(true);
    bot.stop();
    expect(a.sent()).toEqual([{ chat: '5', text: 'Send /start first: EYELINE answers only the chat that sent it.' }]);
    expect(ran).toBe(false);
    expect(bot.linked).toBe(false);
  });

  it('a reply Telegram refuses for its HTML still arrives, once, as plain text', async () => {
    const calls: Record<string, unknown>[] = [];
    const logs: string[] = [];
    const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      const refuse = body['parse_mode'] === 'HTML' && /<=/.test(String(body['text']));
      return new Response(JSON.stringify(refuse ? { ok: false, description: "Bad Request: can't parse entities: Unsupported start tag \"=\"" } : { ok: true, result: { message_id: 7 } }), { status: refuse ? 400 : 200 });
    }) as typeof fetch;
    const bot = new TelegramBot({ botToken: 'T', chatId: '1', store: store(), fetchImpl, log: (m) => logs.push(m) });
    expect(await bot.send('<b>Best</b> &amp; worst: breakeven <= 72 h')).toBe(7);
    expect(calls.map((c) => [c['parse_mode'], c['text']])).toEqual([
      ['HTML', '<b>Best</b> &amp; worst: breakeven <= 72 h'],
      [undefined, 'Best & worst: breakeven <= 72 h'],
    ]);
    expect(logs).toEqual([`telegram: sendMessage refused its HTML (Telegram sendMessage: Bad Request: can't parse entities: Unsupported start tag "="); sent as plain text`]);
  });

  it('a send the network drops is tried once more, and arrives once', async () => {
    let n = 0;
    const logs: string[] = [];
    const fetchImpl = (async () => {
      if (++n === 1) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 9 } }), { status: 200 });
    }) as typeof fetch;
    const bot = new TelegramBot({ botToken: 'T', chatId: '1', store: store(), fetchImpl, log: (m) => logs.push(m), netRetryMs: 5 });
    expect(await bot.send('the recap')).toBe(9);
    expect(n).toBe(2);
    expect(logs).toEqual(['telegram: sendMessage hit the network (The operation was aborted due to timeout); trying once more']);
  });

  it('a second network failure is reported, not retried again', async () => {
    let n = 0;
    const fetchImpl = (async () => {
      n++;
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const bot = new TelegramBot({ botToken: 'T', chatId: '1', store: store(), fetchImpl, netRetryMs: 5 });
    await expect(bot.send('hi')).rejects.toThrow('fetch failed');
    expect(n).toBe(2);
  });

  it('any other failure is not retried as plain text', async () => {
    let n = 0;
    const fetchImpl = (async () => {
      n++;
      return new Response(JSON.stringify({ ok: false, description: 'Forbidden: bot was blocked by the user' }), { status: 403 });
    }) as typeof fetch;
    const bot = new TelegramBot({ botToken: 'T', chatId: '1', store: store(), fetchImpl });
    await expect(bot.send('hi')).rejects.toThrow('Forbidden: bot was blocked by the user');
    expect(n).toBe(1);
  });

  it("the log names the command, never what was typed after it", async () => {
    const a = fakeApi();
    const logs: string[] = [];
    const bot = new TelegramBot({ botToken: 'T', chatId: '1', store: store(), fetchImpl: a.fetchImpl, log: (m) => logs.push(m) });
    bot.onCommand('note', async () => 'saved');
    a.queue.push(a.msg(1, '/note SOL hold above 230'), a.msg(1, '/typo my secret words'));
    bot.start();
    expect(await until(() => a.sent().length === 2)).toBe(true);
    bot.stop();
    expect(logs).toEqual(['telegram: /note answered', 'telegram: /unknown answered']);
    expect(a.sent()[1]?.text).toBe('Unknown command /typo');
  });
});
