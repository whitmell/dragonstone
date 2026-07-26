import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/logger.js';

function capture(minLevel?: 'debug' | 'info' | 'warn' | 'error') {
  const lines: string[] = [];
  const log = createLogger(minLevel, (l) => lines.push(l));
  return { lines, log, parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

describe('createLogger', () => {
  it('emits one JSON object per call with level, msg and timestamp', () => {
    const { log, parsed } = capture('debug');
    log.info('hello');
    const [entry] = parsed();
    expect(entry).toMatchObject({ level: 'info', msg: 'hello' });
    expect(typeof entry!.ts).toBe('string');
    expect(new Date(entry!.ts as string).toString()).not.toBe('Invalid Date');
  });

  it('merges meta fields into the object', () => {
    const { log, parsed } = capture('debug');
    log.warn('careful', { days: [14, 15] });
    expect(parsed()[0]).toMatchObject({ level: 'warn', msg: 'careful', days: [14, 15] });
  });

  it('suppresses entries below the minimum level', () => {
    const { log, lines } = capture('warn');
    log.debug('a');
    log.info('b');
    log.warn('c');
    log.error('d');
    expect(lines).toHaveLength(2);
  });

  it('defaults to info level', () => {
    const { log, lines } = capture();
    log.debug('hidden');
    log.info('shown');
    expect(lines).toHaveLength(1);
  });
});
