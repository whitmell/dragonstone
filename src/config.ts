import { readFile } from 'node:fs/promises';
import { z } from 'zod';

/** Exactly the abbreviations the Bookly calendar renders. */
export const MONTH_ABBREVS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;

export type MonthAbbrev = (typeof MONTH_ABBREVS)[number];

export const NtfySchema = z.object({
  server: z.string().url().default('https://ntfy.sh'),
  topic: z.string().min(1),
  token: z.string().optional(),
  priority: z.enum(['min', 'low', 'default', 'high', 'urgent']).default('high'),
});

export const ConfigSchema = z.object({
  /** Page hosting the Bookly booking widget. */
  url: z.string().url(),
  /** Substring matched case-insensitively against the visible reservation-type options. */
  ticketType: z.string().min(1),
  numberOfTickets: z.number().int().positive(),
  /** Month abbreviation exactly as the widget renders it. */
  month: z.enum(MONTH_ABBREVS),
  /** Required: the expected day count (and so the anti-revert check) depends on it. */
  year: z.number().int().min(2024).max(2100),
  days: z.array(z.number().int().min(1).max(31)).min(1),
  intervalSeconds: z.number().int().min(60),
  jitterSeconds: z.number().int().min(0).default(0),
  headless: z.boolean().default(true),
  navigationTimeoutMs: z.number().int().positive().default(60_000),
  /** Settle time after accepting the consent banner ("WAIT 5s" in xpath.txt). */
  cookieWaitMs: z.number().int().min(0).default(5_000),
  /**
   * How long to let the calendar apply the month we clicked before judging it.
   * Guards against mistaking a slow widget for an instant revert.
   */
  monthSettleMs: z.number().int().min(0).default(8_000),
  /**
   * How long the month header must then continuously read the target month before
   * the grid is trusted. Must comfortably exceed the widget's revert delay
   * (measured at ~2.8-3.2 s on the live site).
   */
  monthLockHoldMs: z.number().int().min(0).default(8_000),
  failureAlertThreshold: z.number().int().min(1).default(3),
  ntfy: NtfySchema,
});

export type Config = z.infer<typeof ConfigSchema>;

export async function loadConfig(path: string): Promise<Config> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    throw new Error(`Config file not found: ${path}. Copy config.example.json to config.json and edit it.`);
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Config file ${path} is not valid JSON: ${(err as Error).message}`);
  }

  const parsed = ConfigSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Config file ${path} is invalid:\n${issues}`);
  }

  const cfg = parsed.data;
  if (process.env.NTFY_TOKEN) {
    cfg.ntfy.token = process.env.NTFY_TOKEN;
  }
  return cfg;
}
