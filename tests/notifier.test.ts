import { describe, expect, it, vi } from 'vitest';
import { sendNtfy, type NtfyOptions } from '../src/notifier.js';

const OPTS: NtfyOptions = { server: 'https://ntfy.sh', topic: 'dragonstone-alerts', priority: 'high' };

function fakeFetch(status = 200, statusText = 'OK') {
  return vi.fn(async () => new Response('ok', { status, statusText })) as unknown as typeof fetch;
}

function callOf(fn: unknown): { url: string; init: RequestInit & { headers: Record<string, string> } } {
  const mock = fn as unknown as { mock: { calls: [string, RequestInit & { headers: Record<string, string> }][] } };
  const call = mock.mock.calls[0]!;
  return { url: call[0], init: call[1] };
}

describe('sendNtfy', () => {
  it('POSTs the message body to server/topic', async () => {
    const f = fakeFetch();
    await sendNtfy(OPTS, { title: 'Hi', message: 'Body text' }, f);
    const { url, init } = callOf(f);
    expect(url).toBe('https://ntfy.sh/dragonstone-alerts');
    expect(init.method).toBe('POST');
    expect(init.body).toBe('Body text');
  });

  it('strips a trailing slash from the server', async () => {
    const f = fakeFetch();
    await sendNtfy({ ...OPTS, server: 'https://ntfy.example.com/' }, { title: 'T', message: 'M' }, f);
    expect(callOf(f).url).toBe('https://ntfy.example.com/dragonstone-alerts');
  });

  it('sets Title and falls back to the configured priority', async () => {
    const f = fakeFetch();
    await sendNtfy(OPTS, { title: 'Tickets available', message: 'M' }, f);
    const { init } = callOf(f);
    expect(init.headers['Title']).toBe('Tickets available');
    expect(init.headers['Priority']).toBe('high');
  });

  it('lets the notification override the priority', async () => {
    const f = fakeFetch();
    await sendNtfy(OPTS, { title: 'T', message: 'M', priority: 'low' }, f);
    expect(callOf(f).init.headers['Priority']).toBe('low');
  });

  it('joins tags with commas and sets Click', async () => {
    const f = fakeFetch();
    await sendNtfy(OPTS, { title: 'T', message: 'M', tags: ['tada', 'ticket'], clickUrl: 'https://x.test/b' }, f);
    const { init } = callOf(f);
    expect(init.headers['Tags']).toBe('tada,ticket');
    expect(init.headers['Click']).toBe('https://x.test/b');
  });

  it('omits Tags and Click when not provided', async () => {
    const f = fakeFetch();
    await sendNtfy(OPTS, { title: 'T', message: 'M', tags: [] }, f);
    const { init } = callOf(f);
    expect(init.headers['Tags']).toBeUndefined();
    expect(init.headers['Click']).toBeUndefined();
  });

  it('adds a bearer token when configured', async () => {
    const f = fakeFetch();
    await sendNtfy({ ...OPTS, token: 'tk_123' }, { title: 'T', message: 'M' }, f);
    expect(callOf(f).init.headers['Authorization']).toBe('Bearer tk_123');
  });

  it('omits Authorization when no token is configured', async () => {
    const f = fakeFetch();
    await sendNtfy(OPTS, { title: 'T', message: 'M' }, f);
    expect(callOf(f).init.headers['Authorization']).toBeUndefined();
  });

  it('strips CR/LF from the title so headers cannot be injected', async () => {
    const f = fakeFetch();
    await sendNtfy(OPTS, { title: 'Evil\r\nX-Injected: 1', message: 'M' }, f);
    expect(callOf(f).init.headers['Title']).toBe('Evil X-Injected: 1');
  });

  it('replaces the en dash the real site uses in option labels', async () => {
    const f = fakeFetch();
    await sendNtfy(OPTS, { title: 'Individual (1–10 people)', message: 'M' }, f);
    expect(callOf(f).init.headers['Title']).toBe('Individual (1?10 people)');
  });

  it('leaves the body untouched', async () => {
    const f = fakeFetch();
    await sendNtfy(OPTS, { title: 'T', message: 'Individual (1–10)\nline two' }, f);
    expect(callOf(f).init.body).toBe('Individual (1–10)\nline two');
  });

  it('throws with the status when ntfy rejects the request', async () => {
    const f = fakeFetch(403, 'Forbidden');
    await expect(sendNtfy(OPTS, { title: 'T', message: 'M' }, f)).rejects.toThrow(/403 Forbidden/);
  });
});
