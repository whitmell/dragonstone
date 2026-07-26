export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export function createLogger(
  minLevel: LogLevel = 'info',
  sink: (line: string) => void = (line) => console.log(line),
): Logger {
  const emit =
    (level: LogLevel) =>
    (msg: string, meta?: Record<string, unknown>): void => {
      if (ORDER[level] < ORDER[minLevel]) return;
      sink(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(meta ?? {}) }));
    };

  return {
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
  };
}
