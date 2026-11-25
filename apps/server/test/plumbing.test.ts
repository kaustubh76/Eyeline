import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clockOffset } from '../src/http.js';
import { TelegramBot } from '../src/integrations/telegram-bot.js';
import { Store } from '../src/store.js';

describe('clockOffset', () => {
  it('ignores a cold, lopsided first round trip and keeps the fastest sample', async () => {
    // The server is 100 ms ahead. The first request spends 1.8 s in the TLS
    // handshake before the server stamps it; the second is a clean 50 + 50 ms.
    let clock = 0;
    const legs = [
      [1800, 200],
      [50, 50],
    ];
    let i = 0;
    const serverMs = async () => {
      const [out, back] = legs[i++]!;
      clock += out;
      const stamped = clock + 100;
      clock += back;
      return stamped;
    };
    const offset = await clockOffset(serverMs, { now: () => clock });
    expect(offset).toBe(100);
    expect(i).toBe(2); // stopped once a round trip was fast enough
  });

  it('falls back to 0 when the server never returns a usable time', async () => {
    expect(await clockOffset(async () => Number.NaN, { now: () => 0 })).toBe(0);
  });
});

describe('TelegramBot setup checks', () => {
  const store = () => new Store(mkdtempSync(join(tmpdir(), 'eyeline-tg-')));
  const bot = (handlers: Record<string, (body: Record<string, unknown>) => unknown>) => {
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const method = String(url).split('/').pop()!;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result: handlers[method]?.(body) ?? true }), { status: 200 });
    }) as typeof fetch;
    return { b: new TelegramBot({ botToken: '1:x', store: store(), fetchImpl }), calls };
  };

  it('sees a waiting /start without consuming it or changing which updates the bot receives', async () => {
    const { b, calls } = bot({
      getUpdates: () => [
        { update_id: 7, message: { message_id: 1, chat: { id: 42, type: 'private' }, text: 'hello', from: { first_name: 'Kai' } } },
        { update_id: 8, message: { message_id: 2, chat: { id: 42, type: 'private' }, text: '/start', from: { first_name: 'Kai' } } },
      ],
    });
    expect(await b.pendingStart()).toEqual({ from: 'Kai' });
    const peek = calls.find((c) => c.method === 'getUpdates')!;
    expect(peek.body['offset']).toBe(0); // not past update 8: Telegram keeps it for the server
    expect(peek.body['timeout']).toBe(0);
    expect(peek.body).not.toHaveProperty('allowed_updates');
    expect(b.linked).toBe(false); // a peek never links
    expect(calls.some((c) => c.method === 'sendMessage')).toBe(false);
  });

  it('only counts a real /start command', async () => {
    const { b } = bot({ getUpdates: () => [{ update_id: 1, message: { message_id: 1, chat: { id: 1, type: 'private' }, text: '/startup now' } }] });
    expect(await b.pendingStart()).toBeNull();
    const { b: named } = bot({ getUpdates: () => [{ update_id: 1, message: { message_id: 1, chat: { id: 1, type: 'private' }, text: '/start@some_bot' } }] });
    expect(await named.pendingStart()).toEqual({ from: 'someone' });
  });

  it('reports a webhook left by another app', async () => {
    expect(await bot({ getWebhookInfo: () => ({ url: 'https://other.example.com/hook' }) }).b.webhookUrl()).toBe('https://other.example.com/hook');
    expect(await bot({ getWebhookInfo: () => ({ url: '' }) }).b.webhookUrl()).toBeNull();
  });
});
