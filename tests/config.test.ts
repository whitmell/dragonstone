import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';

let dir: string;

const VALID = {
  url: 'https://public.tiketa.eus/gaztelugatxe/?lang=en',
  ticketType: 'Individual',
  numberOfTickets: 2,
  month: 'Aug',
  year: 2026,
  days: [14, 15, 16],
  intervalSeconds: 900,
  ntfy: { topic: 'dragonstone-alerts' },
};

async function writeConfig(contents: unknown | string): Promise<string> {
  const path = join(dir, 'config.json');
  await writeFile(path, typeof contents === 'string' ? contents : JSON.stringify(contents), 'utf8');
  return path;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dragonstone-cfg-'));
  delete process.env.NTFY_TOKEN;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  delete process.env.NTFY_TOKEN;
});

describe('loadConfig', () => {
  it('applies documented defaults to a minimal config', async () => {
    const cfg = await loadConfig(await writeConfig(VALID));
    expect(cfg.headless).toBe(true);
    expect(cfg.jitterSeconds).toBe(0);
    expect(cfg.failureAlertThreshold).toBe(3);
    expect(cfg.cookieWaitMs).toBe(5000);
    expect(cfg.navigationTimeoutMs).toBe(60_000);
    expect(cfg.monthSettleMs).toBe(8000);
    // Must stay well above the ~3s revert measured on the live site.
    expect(cfg.monthLockHoldMs).toBe(8000);
    expect(cfg.monthLockHoldMs).toBeGreaterThan(4000);
    expect(cfg.ntfy.server).toBe('https://ntfy.sh');
    expect(cfg.ntfy.priority).toBe('high');
  });

  it('keeps explicit values over defaults', async () => {
    const cfg = await loadConfig(await writeConfig({ ...VALID, headless: false, jitterSeconds: 120 }));
    expect(cfg.headless).toBe(false);
    expect(cfg.jitterSeconds).toBe(120);
  });

  it('lets NTFY_TOKEN override the file value', async () => {
    process.env.NTFY_TOKEN = 'tk_from_env';
    const cfg = await loadConfig(await writeConfig({ ...VALID, ntfy: { topic: 't', token: 'tk_from_file' } }));
    expect(cfg.ntfy.token).toBe('tk_from_env');
  });

  it('names the missing file in the error', async () => {
    await expect(loadConfig(join(dir, 'nope.json'))).rejects.toThrow(/nope\.json/);
  });

  it('reports invalid JSON as such', async () => {
    await expect(loadConfig(await writeConfig('{ not json'))).rejects.toThrow(/not valid JSON/);
  });

  it('lists every failing field path', async () => {
    const bad = { ...VALID, url: 'not-a-url', days: [], intervalSeconds: 5 };
    await expect(loadConfig(await writeConfig(bad))).rejects.toThrow(/url[\s\S]*days[\s\S]*intervalSeconds/);
  });

  it('rejects day numbers outside 1-31', async () => {
    await expect(loadConfig(await writeConfig({ ...VALID, days: [0, 32] }))).rejects.toThrow(/days/);
  });

  it('requires year, because the expected day count depends on it', async () => {
    const { year: _year, ...noYear } = VALID;
    await expect(loadConfig(await writeConfig(noYear))).rejects.toThrow(/year/);
  });

  it('rejects a month abbreviation the widget would never render', async () => {
    await expect(loadConfig(await writeConfig({ ...VALID, month: 'Augustus' }))).rejects.toThrow(/month/);
    await expect(loadConfig(await writeConfig({ ...VALID, month: 'aug' }))).rejects.toThrow(/month/);
  });
});
