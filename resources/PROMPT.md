# Ticket Availability Monitor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a long-running Node service that repeatedly drives the Gaztelugatxe Bookly booking widget in a real browser, reads the tour calendar for a configured month, and sends an Ntfy push alert whenever any of the configured day numbers is bookable.

**Architecture:** A single `npm start` process runs an interval loop with jitter. Each iteration launches a headless Chromium via Playwright, walks the Bookly booking form (consent banner → reservation type → people → NEXT → month picker → calendar), extracts every day cell's text, class list and `disabled` attribute, and hands that raw data to a pure parsing module. Browser interaction is isolated in `selectors.ts` / `scraper.ts`; all decision logic is pure and unit-tested offline against a local HTML fixture that replicates the real widget's measured behaviour. Every layer is dependency-injected so the runner, scheduler, and notifier are testable without a network or a browser.

**Tech Stack:** Node 20+, TypeScript (ESM), Playwright (Chromium), Zod for config validation, Vitest for tests, `fetch` (built-in) for Ntfy. No database — the process is stateless between runs by design.

**Target:** `https://public.tiketa.eus/gaztelugatxe/?lang=en` · Ntfy topic `dragonstone-alerts`

---

## Verified DOM Facts

**Every fact below was measured against the live site on 2026-07-26. Do not re-derive them; do not substitute assumptions.** Where a fact contradicts `xpath.txt`, this section wins — `xpath.txt` was captured by hand and its absolute XPaths embed a per-render hash.

### 1. The form id is a per-render hash — never use it

Two loads of the same URL produced `bookly-form-6a66826a89cfd` and `bookly-form-6a6682a810f3e`. The hash also appears in `data-form_id`, `bookly-from-<hash>`, `bookly-to-<hash>`.

**The form carries a stable `class="bookly-form"`, and exactly one element matches it.** That is the root anchor. Every other lookup is scoped to it.

### 2. Bookly exposes stable "hook" classes — use these, not positional XPath

| Class | Matches | Purpose |
|---|---|---|
| `.bookly-form` | 1 | Form root |
| `.bookly-js-next-step` | 1 visible | The NEXT button (2 further hidden mobile variants exist) |
| `.bookly-js-slot-calendar` | 1 | Calendar container |
| `.bookly-calendar-controls-mark` | 1 | Calendar header row |
| `.bookly-calendar-left-button-mark` | 1 | Previous-month arrow |
| `.bookly-calendar-middle-button-mark` | 1 | Month/year toggle — reads e.g. `Sep 2026` |
| `.bookly-calendar-right-button-mark` | 1 | Next-month arrow |
| `.bookly-calendar-current-month-mark` | 28–31 | Day cells belonging to the displayed month |

The `bookly-js-*` and `*-mark` classes are Bookly's own scripting hooks. They are the correct answer to "how do I find the control without the hash".

### 3. Selects come in hidden/visible pairs — filter to visible

The form contains six `<select>` elements; only two are visible:

| # | Visible | Options |
|---|---|---|
| 0 | no | "Select a reservation type", "Reserva individual" — **Spanish, stale** |
| 1 | **yes** | "Select reservation type", "Individual (1–10 people)", "Group (11–20 people)" |
| 2 | no | 44 numeric options |
| 3 | **yes** | 10 numeric options (1–10) |
| 4 | no | `bookly-js-select-time-from` |
| 5 | no | `bookly-js-select-time-to` |

Scanning all selects in DOM order for "individual" hits hidden #0. Scanning for "all options numeric" hits hidden #2. **Both must be filtered by visibility first.** This is precisely what `select[2]` in `xpath.txt` was working around.

### 4. Unavailable cells have *no* `role` attribute

Measured over September 2026 (30 cells):

```
1+ 2+ 3+ 4+ 5+ 6+ 7+ 8+ 9+ 10+ 11+ 12+ 13+ 14+ 15+ 16+ 17+ 18+ 19+ 20+
21- 22- 23- 24- 25- 26+ 27+ 28- 29- 30-      (+ = bookable, - = not)
```

- 22 cells had `role="button"`; **8 had no `role` attribute at all**
- `pointer-events-none` ⟺ `role` absent ⟺ `disabled="true"` — perfectly correlated across all 30
- Background-colour classes are **not** the signal (day 1 is styled differently but is bookable)

**Therefore day cells MUST be selected via `.bookly-calendar-current-month-mark`, never `[role="button"]`** — the latter silently drops every unavailable day. The month picker follows the same convention: Jan–Jun were disabled (no `role`), Jul–Dec enabled.

### 5. ⚠ The calendar reverts the selected month — the central hazard

The calendar opens on **Sep 2026**, not the current month (Jul) and not Aug. Selecting a month with no bookable slots displays it for roughly three seconds and then snaps back to the first month that does have slots.

Confirmed with real Playwright clicks against the live site (8 s hold, 2026-07-26):

| Month | Result | Cells | Expected | Open days |
|---|---|---|---|---|
| **Aug** | **reverted after 2834 ms** → Sep | — | — | none |
| **Sep** | held past 6.7 s | 30 | 30 ✓ | 22 days, incl. 14, 15, 16 |
| **Oct** | held past 6.7 s | 31 | 31 ✓ | 3, 4, 10, 11, 12, 17, 18, 24, 25, 31 |
| **Nov** | held past 6.7 s | 30 | 30 ✓ | 1 only |

Months that *do* have slots hold indefinitely and return their own grid with the correct day count and visibly different availability (October's open days are all weekends; November is down to a single day). So the revert is a reliable signal meaning **"this month has no bookable slots"**, not a malfunction.

> **Correction to an earlier draft of this document.** It previously claimed "the day grid never changes" during a revert. That was wrong — an artifact of probing with synthetic `dispatchEvent` clicks, which update the header but never trigger Bookly's data reload. With real clicks the grid updates correctly. The revert finding itself stands and was re-confirmed; the stale-grid claim was a measurement error.

**Why this dominates the design.** An implementation that clicks "Aug", waits a second or two, confirms the header says `Aug 2026`, and reads the grid could report **another month's availability as August's**. September 14, 15 and 16 are open, so it would fire a false `Tickets available: Aug 14, 15, 16` alert on every single poll, forever. That is the exact failure this application exists to avoid.

The **month-lock protocol** (Task 5) therefore applies five independent defences:

1. **Enabled check** — refuse to click a month entry that lacks `role="button"`.
2. **Settle** — wait up to `monthSettleMs` for the calendar to actually apply the clicked month, so a slow render is not mistaken for an instant revert. If the header settles on a *different* month that is a revert; if it never becomes a month view at all (still the year view) that is **breakage and is raised**, because a click that silently stopped working must not masquerade as a sold-out month.
3. **Hold** — the header must then read the target month continuously for `monthLockHoldMs`.
4. **Read-verify-read** — re-read the header *after* extracting the grid; if it changed, discard the read.
5. **Count check** — the grid must contain exactly `daysInMonth(month, year)` cells. *(This is why `year` is a required config field.)*

**Reverts are a normal outcome, not an error.** A revert or a disabled month means "no availability that month". `scrapeAvailability` returns `{ kind: 'month-not-open', reason, detail }` rather than throwing; the runner logs it at info, counts the poll as successful, and sends no notification. Only genuine breakage (missing selectors, timeouts, unparseable or wrong-sized grids) counts as a failure and alerts. Modelling this as an error would have alerted every few polls for as long as the target month stayed sold out.

Because `holdMonth` bails the instant the header diverges, a "no availability" poll finishes at the revert (~3 s) rather than running out the full hold window.

**Timing defaults.** Measured revert ≈ 2.8–3.2 s; months with slots held past 6.7 s. Defaults are `monthSettleMs` 8000 and `monthLockHoldMs` 8000 — clear of both, and irrelevant against a 15-minute poll interval.

### 6. Consent banner

`#cmplz-cookiebanner-container` itself has **no** classes; its child div carries `cmplz-cookiebanner … cmplz-show` — exactly as `xpath.txt` describes. The banner is positioned bottom-right and overlaps the form's lower-right corner, so it can cover the NEXT button. Dismissal is genuinely required, not optional.

The accept control is `<button class="cmplz-btn cmplz-accept">Accept</button>` — **use the `cmplz-accept` class**, which is Complianz's own stable hook. The banner also contains a hidden `.cmplz-deny` ("Denegar"), a `.cmplz-view-preferences`, and a `div.cmplz-close[role="button"]`.

**Complianz renders the banner progressively:** the container can carry `cmplz-show` before the buttons exist. A lookup that samples once (`count() === 0`) loses that race and fails on the live site — this actually happened. Wait for the button rather than sampling. `tests/fixtures/bookly-page.html` reproduces the delayed render via `acceptDelayMs`.

---

## Global Constraints

- **Node.js 20 or newer.** Required for built-in global `fetch` and `AbortSignal`. Verify with `node --version` before starting.
- **ESM only.** `package.json` has `"type": "module"`. All relative imports inside `src/` and `tests/` MUST carry the `.js` extension (e.g. `import { loadConfig } from './config.js'`) even though the sources are `.ts`.
- **TypeScript `strict: true`.** No `any` in `src/` except where explicitly shown.
- **Silence must never be indistinguishable from breakage.** If the calendar cannot be read with confidence, the code MUST throw — never return "no dates available".
- **Never hard-code a `bookly-form-<hash>` id.** Anchor on `.bookly-form`.
- **Never select day cells by `[role="button"]`.** Use `.bookly-calendar-current-month-mark`.
- **Never trust the month header alone.** Apply the full month-lock protocol from Verified DOM Fact 5.
- **Filter selects to visible before matching them.**
- **Vitest is the test runner, not `@playwright/test`.** Playwright's `expect(locator).toHaveCount()` / `.toHaveText()` matchers are unavailable — assert with `await locator.count()` and `await locator.textContent()`.
- **Secrets never live in tracked files.** `config.json` is gitignored; the Ntfy token may come from `NTFY_TOKEN`.
- **Alerting behaviour (decided):** alert on *every* poll while a wanted date is available (no dedup state file). Failure alerts fire only after N consecutive failures.
- **Be a considerate scraper.** Minimum poll interval 60 s; the shipped default is 900 s with 120 s jitter.

---

## Mapping from `xpath.txt` to this plan

`xpath.txt` remains the record of intent. Its selectors are superseded as follows.

| `xpath.txt` step | Original selector | Replaced by | Why |
|---|---|---|---|
| 1 — accept cookies | `//*[@id="cmplz-cookiebanner-container"]/div` + `…/div[6]/button[1]` | `#cmplz-cookiebanner-container .cmplz-show` + accessible-name match | Structure confirmed; button found by name, not position |
| 2 — ticket type | `…/div[1]/div[1]/div[1]/div/select[2]` | first **visible** select with an option matching the needle | `select[2]` meant "the visible one of the pair" |
| 3 — number of tickets | `…/div[1]/div[1]/div[3]/div/select[2]` | first **visible** all-numeric select | same |
| 4 — Next | `…/div[2]/div[2]/div[2]/div/button` | `.bookly-js-next-step` | stable Bookly hook class |
| 5 — pick month | `…/div[4]/div/div[1]/div/div[2]` then div containing span "Aug" | `.bookly-calendar-middle-button-mark` then `div:has(> span:text-is("Aug"))` | stable hook class + exact text |
| 6 — examine days | elements with `pointer-events-none` | `.bookly-calendar-current-month-mark`, `pointer-events-none` cross-checked against `disabled` | signal confirmed; container class needed because unavailable cells lack `role` |

The literal XPaths are deliberately **not** kept as fallbacks: they embed a hash, and the measured DOM nesting does not match them. Keeping dead selectors would invite a future maintainer to "restore" a broken path.

---

## File Structure

| File | Responsibility |
|------|----------------|
| `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore` | Project scaffold |
| `config.example.json` | Committed template; user copies to gitignored `config.json` |
| `src/config.ts` | Zod schema, `loadConfig()`, `NTFY_TOKEN` env override |
| `src/logger.ts` | Structured JSON logger with level filtering and injectable sink |
| `src/notifier.ts` | Ntfy HTTP client, header sanitisation |
| `src/availability.ts` | **Pure.** Month arithmetic, day-cell parsing, calendar assertions, wanted-day matching |
| `src/selectors.ts` | **All** DOM knowledge: hook-class locators, visible-select filtering, month-lock protocol |
| `src/scraper.ts` | Browser lifecycle + the ordered booking flow with read-verify-read |
| `src/failureTracker.ts` | **Pure.** Consecutive-failure counting and alert cadence |
| `src/runner.ts` | One check cycle: scrape → parse → match → notify |
| `src/scheduler.ts` | Interval loop with jitter, abortable sleep |
| `src/index.ts` | Entrypoint: wiring, signal handling |
| `tests/fixtures/bookly-page.html` | Offline replica reproducing the measured quirks, including month revert |
| `tests/*.test.ts` | One test file per `src` module |
| `README.md` | Setup, config reference, troubleshooting |

`selectors.ts` is the only file that knows about the site's DOM. When the site changes, exactly one file needs editing.

---

## Task 1: Scaffold, Config, and Logger

**Files:**
- Create: `.gitignore`, `package.json`, `tsconfig.json`, `vitest.config.ts`, `config.example.json`
- Create: `src/config.ts`, `src/logger.ts`
- Test: `tests/config.test.ts`, `tests/logger.test.ts`

**Interfaces:**
- Consumes: nothing (first task).
- Produces:
  - `Config` type and `loadConfig(path: string): Promise<Config>` from `src/config.ts`
  - `ConfigSchema` (Zod), `MONTH_ABBREVS`, `MonthAbbrev` from `src/config.ts`
  - `Logger` interface with `debug/info/warn/error(msg: string, meta?: Record<string, unknown>): void`
  - `createLogger(minLevel?: LogLevel, sink?: (line: string) => void): Logger` from `src/logger.ts`
  - `LogLevel = 'debug' | 'info' | 'warn' | 'error'`

- [ ] **Step 1: Initialise the repository**

This directory is not yet a git repo. Run from `D:\dev\dragonstone`:

```bash
git init
git add xpath.txt resources docs
git commit -m "chore: initial commit with source instructions and plan"
```

- [ ] **Step 2: Create `.gitignore`**

```gitignore
node_modules/
dist/
config.json
*.log
.env
playwright-report/
test-results/
```

- [ ] **Step 3: Create `package.json`**

```json
{
  "name": "dragonstone",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "engines": {
    "node": ">=20"
  },
  "scripts": {
    "start": "tsx src/index.ts",
    "check": "tsx src/index.ts --once",
    "build": "tsc",
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "dependencies": {
    "playwright": "^1.49.0",
    "zod": "^3.24.1"
  },
  "devDependencies": {
    "@types/node": "^22.10.0",
    "tsx": "^4.19.2",
    "typescript": "^5.7.2",
    "vitest": "^2.1.8"
  }
}
```

- [ ] **Step 4: Create `tsconfig.json`**

`lib` must include `DOM` because `evaluateAll` callbacks are typed against browser globals.

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ES2022",
    "moduleResolution": "bundler",
    "lib": ["ES2022", "DOM"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "outDir": "dist",
    "rootDir": ".",
    "types": ["node"]
  },
  "include": ["src/**/*.ts", "tests/**/*.ts"]
}
```

- [ ] **Step 5: Create `vitest.config.ts`**

The 60 s timeout is for the browser-backed tests in Tasks 4 and 5, which include multi-second month-lock holds.

```ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
```

- [ ] **Step 6: Install dependencies and the Chromium browser**

```bash
npm install
npx playwright install chromium
```

- [ ] **Step 7: Write the failing config tests**

Create `tests/config.test.ts`:

```ts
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
    expect(cfg.navigationTimeoutMs).toBe(45_000);
    expect(cfg.monthLockHoldMs).toBe(5000);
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
    const { year, ...noYear } = VALID;
    await expect(loadConfig(await writeConfig(noYear))).rejects.toThrow(/year/);
  });

  it('rejects a month abbreviation the widget would never render', async () => {
    await expect(loadConfig(await writeConfig({ ...VALID, month: 'Augustus' }))).rejects.toThrow(/month/);
    await expect(loadConfig(await writeConfig({ ...VALID, month: 'aug' }))).rejects.toThrow(/month/);
  });
});
```

- [ ] **Step 8: Write the failing logger tests**

Create `tests/logger.test.ts`:

```ts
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
```

- [ ] **Step 9: Run the tests to verify they fail**

Run: `npm test`
Expected: FAIL — both files error with "Failed to resolve import '../src/config.js'" / "'../src/logger.js'".

- [ ] **Step 10: Implement `src/logger.ts`**

```ts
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
```

- [ ] **Step 11: Implement `src/config.ts`**

```ts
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
  navigationTimeoutMs: z.number().int().positive().default(45_000),
  /** Settle time after accepting the consent banner ("WAIT 5s" in xpath.txt). */
  cookieWaitMs: z.number().int().min(0).default(5_000),
  /**
   * How long the month header must continuously read the target month before the
   * grid is trusted. Must exceed the widget's revert delay (~3000 ms measured).
   */
  monthLockHoldMs: z.number().int().min(0).default(5_000),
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
```

- [ ] **Step 12: Create `config.example.json`**

Real target values. Only the Ntfy topic is worth treating as a secret.

```json
{
  "url": "https://public.tiketa.eus/gaztelugatxe/?lang=en",
  "ticketType": "Individual",
  "numberOfTickets": 2,
  "month": "Aug",
  "year": 2026,
  "days": [14, 15, 16],
  "intervalSeconds": 900,
  "jitterSeconds": 120,
  "headless": true,
  "navigationTimeoutMs": 45000,
  "cookieWaitMs": 5000,
  "monthLockHoldMs": 5000,
  "failureAlertThreshold": 3,
  "ntfy": {
    "server": "https://ntfy.sh",
    "topic": "dragonstone-alerts",
    "priority": "high"
  }
}
```

- [ ] **Step 13: Run the tests to verify they pass**

Run: `npm test`
Expected: PASS — 13 tests across `tests/config.test.ts` (9) and `tests/logger.test.ts` (4).

Then run: `npm run typecheck`
Expected: no output, exit code 0.

- [ ] **Step 14: Commit**

```bash
git add .gitignore package.json package-lock.json tsconfig.json vitest.config.ts config.example.json src/config.ts src/logger.ts tests/config.test.ts tests/logger.test.ts
git commit -m "feat: project scaffold with validated config and structured logger"
```

---

## Task 2: Ntfy Notifier

**Files:**
- Create: `src/notifier.ts`
- Test: `tests/notifier.test.ts`

**Interfaces:**
- Consumes: `Config['ntfy']` shape from Task 1.
- Produces:
  - `NtfyPriority = 'min' | 'low' | 'default' | 'high' | 'urgent'`
  - `NtfyOptions { server: string; topic: string; token?: string; priority: NtfyPriority }`
  - `Notification { title: string; message: string; priority?: NtfyPriority; tags?: string[]; clickUrl?: string }`
  - `sendNtfy(opts: NtfyOptions, n: Notification, fetchImpl?: typeof fetch): Promise<void>`

Ntfy carries the title, priority and tags in HTTP **headers**, which are latin-1 and newline-sensitive. Unsanitised titles would permit header injection and would break on any non-ASCII character — and the real site's option labels contain an en dash ("Individual (1–10 people)"). `headerSafe` is part of the contract, not an afterthought.

- [ ] **Step 1: Write the failing tests**

Create `tests/notifier.test.ts`:

```ts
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/notifier.test.ts`
Expected: FAIL — "Failed to resolve import '../src/notifier.js'".

- [ ] **Step 3: Implement `src/notifier.ts`**

```ts
export type NtfyPriority = 'min' | 'low' | 'default' | 'high' | 'urgent';

export interface NtfyOptions {
  server: string;
  topic: string;
  token?: string;
  priority: NtfyPriority;
}

export interface Notification {
  title: string;
  message: string;
  priority?: NtfyPriority;
  tags?: string[];
  clickUrl?: string;
}

/**
 * HTTP header values must be single-line latin-1. Collapse newlines (which would
 * otherwise permit header injection) and replace anything outside printable ASCII —
 * the site's own labels contain an en dash.
 */
function headerSafe(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '?')
    .slice(0, 200);
}

export async function sendNtfy(
  opts: NtfyOptions,
  n: Notification,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const url = `${opts.server.replace(/\/+$/, '')}/${opts.topic}`;

  const headers: Record<string, string> = {
    'Content-Type': 'text/plain; charset=utf-8',
    Title: headerSafe(n.title),
    Priority: n.priority ?? opts.priority,
  };
  if (n.tags && n.tags.length > 0) headers['Tags'] = n.tags.join(',');
  if (n.clickUrl) headers['Click'] = n.clickUrl;
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;

  const res = await fetchImpl(url, { method: 'POST', headers, body: n.message });
  if (!res.ok) {
    throw new Error(`ntfy request to ${url} failed: ${res.status} ${res.statusText}`);
  }
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run tests/notifier.test.ts`
Expected: PASS — 12 tests.

- [ ] **Step 5: Commit**

```bash
git add src/notifier.ts tests/notifier.test.ts
git commit -m "feat: add ntfy notifier with header sanitisation"
```

---

## Task 3: Month Arithmetic and Calendar Parsing (Pure Logic)

**Files:**
- Create: `src/availability.ts`
- Test: `tests/availability.test.ts`

**Interfaces:**
- Consumes: `MonthAbbrev`, `MONTH_ABBREVS` (Task 1).
- Produces:
  - `RawDayCell { text: string; classes: string[]; disabledAttr: string | null }` — the shape `selectors.extractDayCells` returns in Task 4
  - `DayCell { day: number; available: boolean }`
  - `CalendarParseError extends Error` (`name === 'CalendarParseError'`)
  - `daysInMonth(month: MonthAbbrev, year: number): number`
  - `parseDayCells(raw: RawDayCell[]): DayCell[]`
  - `assertPlausibleCalendar(cells: DayCell[], expectedDays: number): void`
  - `findAvailableWantedDays(cells: DayCell[], wanted: number[]): number[]`
  - Constants `CURRENT_MONTH_CLASS = 'bookly-calendar-current-month-mark'`, `DISABLED_CLASS = 'pointer-events-none'`

Two integrity checks live here, both enforcing "silence must never be indistinguishable from breakage":

1. `parseDayCells` cross-checks `pointer-events-none` against the `disabled` attribute. They were perfectly correlated on the live site; if they ever disagree, Bookly changed convention and we must not guess.
2. `assertPlausibleCalendar` takes the **exact** expected day count. This is the primary defence against the month-revert hazard — asking for Aug 2026 (31 days) and receiving September's 30-cell grid fails here.

- [ ] **Step 1: Write the failing tests**

Create `tests/availability.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import {
  CalendarParseError,
  CURRENT_MONTH_CLASS,
  DISABLED_CLASS,
  assertPlausibleCalendar,
  daysInMonth,
  findAvailableWantedDays,
  parseDayCells,
  type DayCell,
  type RawDayCell,
} from '../src/availability.js';

const BASE = ['bookly:h-10', 'bookly:flex'];

/** Mirrors the real DOM: unavailable cells carry the class AND disabled="true". */
function cell(
  text: string,
  opts: { currentMonth?: boolean; disabled?: boolean; disabledAttr?: string | null } = {},
): RawDayCell {
  const classes = [...BASE];
  if (opts.currentMonth !== false) classes.push(CURRENT_MONTH_CLASS);
  if (opts.disabled) classes.push(DISABLED_CLASS);
  const disabledAttr =
    opts.disabledAttr !== undefined ? opts.disabledAttr : opts.disabled ? 'true' : 'false';
  return { text, classes, disabledAttr };
}

/** A full month where only `open` days are bookable. */
function month(length = 31, open: number[] = []): DayCell[] {
  return Array.from({ length }, (_, i) => ({ day: i + 1, available: open.includes(i + 1) }));
}

describe('daysInMonth', () => {
  it('knows August 2026 has 31 days', () => {
    expect(daysInMonth('Aug', 2026)).toBe(31);
  });

  it('knows September 2026 has 30 days', () => {
    expect(daysInMonth('Sep', 2026)).toBe(30);
  });

  it('handles common-year February', () => {
    expect(daysInMonth('Feb', 2026)).toBe(28);
  });

  it('handles leap-year February', () => {
    expect(daysInMonth('Feb', 2028)).toBe(29);
  });

  it('handles the December boundary', () => {
    expect(daysInMonth('Dec', 2026)).toBe(31);
  });
});

describe('parseDayCells', () => {
  it('marks a cell available when the disabled class is absent', () => {
    expect(parseDayCells([cell('14')])).toEqual([{ day: 14, available: true }]);
  });

  it('marks a cell unavailable when the disabled class is present', () => {
    expect(parseDayCells([cell('14', { disabled: true })])).toEqual([{ day: 14, available: false }]);
  });

  it('drops cells from adjacent months', () => {
    const raw = [cell('30', { currentMonth: false }), cell('1'), cell('2')];
    expect(parseDayCells(raw).map((c) => c.day)).toEqual([1, 2]);
  });

  it('drops non-numeric cells such as month-picker entries', () => {
    expect(parseDayCells([cell('Aug'), cell('Aug 2026'), cell('7')])).toEqual([
      { day: 7, available: true },
    ]);
  });

  it('tolerates the whitespace the widget wraps day numbers in', () => {
    expect(
      parseDayCells([{ text: ' \n 4 ', classes: [...BASE, CURRENT_MONTH_CLASS], disabledAttr: 'false' }]),
    ).toEqual([{ day: 4, available: true }]);
  });

  it('accepts a missing disabled attribute', () => {
    expect(parseDayCells([cell('9', { disabledAttr: null })])).toEqual([{ day: 9, available: true }]);
  });

  it('throws when the class and the disabled attribute disagree', () => {
    expect(() => parseDayCells([cell('9', { disabled: true, disabledAttr: 'false' })])).toThrow(
      CalendarParseError,
    );
    expect(() => parseDayCells([cell('9', { disabledAttr: 'true' })])).toThrow(/disagree/i);
  });

  it('returns an empty array for an empty input', () => {
    expect(parseDayCells([])).toEqual([]);
  });
});

describe('assertPlausibleCalendar', () => {
  it('accepts a complete 31-day month', () => {
    expect(() => assertPlausibleCalendar(month(31), 31)).not.toThrow();
  });

  it('accepts a complete 28-day month', () => {
    expect(() => assertPlausibleCalendar(month(28), 28)).not.toThrow();
  });

  it('rejects an empty calendar', () => {
    expect(() => assertPlausibleCalendar([], 31)).toThrow(CalendarParseError);
  });

  it('rejects the exact month-revert signature: 30 cells when 31 were expected', () => {
    expect(() => assertPlausibleCalendar(month(30), 31)).toThrow(/expected 31[\s\S]*found 30/i);
  });

  it('rejects a truncated calendar', () => {
    expect(() => assertPlausibleCalendar(month(31).slice(0, 10), 31)).toThrow(/found 10/);
  });

  it('rejects a calendar with a hole in it', () => {
    const cells = month(31).filter((c) => c.day !== 9);
    expect(() => assertPlausibleCalendar(cells, 30)).toThrow(/day 9/i);
  });

  it('rejects duplicated day numbers', () => {
    const cells = [...month(30), { day: 5, available: true }];
    expect(() => assertPlausibleCalendar(cells, 31)).toThrow(/duplicate/i);
  });
});

describe('findAvailableWantedDays', () => {
  it('returns only the wanted days that are available', () => {
    expect(findAvailableWantedDays(month(31, [14, 16, 20]), [14, 15, 16])).toEqual([14, 16]);
  });

  it('returns an empty array when none of the wanted days are available', () => {
    expect(findAvailableWantedDays(month(31, [1, 2]), [14, 15, 16])).toEqual([]);
  });

  it('returns results in ascending day order regardless of input order', () => {
    expect(findAvailableWantedDays(month(31, [14, 15, 16]), [16, 14, 15])).toEqual([14, 15, 16]);
  });

  it('throws when a configured day does not exist in the month', () => {
    expect(() => findAvailableWantedDays(month(30), [31])).toThrow(CalendarParseError);
    expect(() => findAvailableWantedDays(month(30), [31])).toThrow(/31/);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/availability.test.ts`
Expected: FAIL — "Failed to resolve import '../src/availability.js'".

- [ ] **Step 3: Implement `src/availability.ts`**

```ts
import { MONTH_ABBREVS, type MonthAbbrev } from './config.js';

/** Bookly marks cells belonging to the displayed month with this class. */
export const CURRENT_MONTH_CLASS = 'bookly-calendar-current-month-mark';

/** Bookly disables an unbookable day by adding this class. */
export const DISABLED_CLASS = 'pointer-events-none';

export interface RawDayCell {
  /** Trimmed textContent of the cell, e.g. "14". */
  text: string;
  /** The cell's classList as an array. */
  classes: string[];
  /** The `disabled` attribute, used as an independent cross-check. */
  disabledAttr: string | null;
}

export interface DayCell {
  day: number;
  available: boolean;
}

export class CalendarParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CalendarParseError';
  }
}

export function daysInMonth(month: MonthAbbrev, year: number): number {
  const index = MONTH_ABBREVS.indexOf(month);
  // Day 0 of the following month is the last day of this one.
  return new Date(year, index + 1, 0).getDate();
}

export function parseDayCells(raw: RawDayCell[]): DayCell[] {
  const cells: DayCell[] = [];
  for (const c of raw) {
    if (!c.classes.includes(CURRENT_MONTH_CLASS)) continue;
    const match = c.text.trim().match(/^(\d{1,2})$/);
    if (!match) continue;

    const disabledByClass = c.classes.includes(DISABLED_CLASS);

    // On the live site these two signals were perfectly correlated. If they ever
    // disagree, Bookly changed convention and guessing would risk a false alert.
    if (c.disabledAttr !== null) {
      const disabledByAttr = c.disabledAttr === 'true';
      if (disabledByAttr !== disabledByClass) {
        throw new CalendarParseError(
          `Day ${match[1]}: the "${DISABLED_CLASS}" class (${disabledByClass}) and the disabled attribute ("${c.disabledAttr}") disagree. Bookly's markup convention has changed — update src/availability.ts.`,
        );
      }
    }

    cells.push({ day: Number(match[1]), available: !disabledByClass });
  }
  return cells;
}

/**
 * Guards against reporting "nothing available" — or worse, the wrong month's
 * availability — when the real cause is a failed or stale extraction.
 * `expectedDays` must come from daysInMonth(configured month, configured year).
 */
export function assertPlausibleCalendar(cells: DayCell[], expectedDays: number): void {
  if (cells.length !== expectedDays) {
    throw new CalendarParseError(
      `Calendar grid does not match the requested month: expected ${expectedDays} day cells, found ${cells.length}. The widget may have reverted to a different month, or the layout changed.`,
    );
  }
  const days = new Set(cells.map((c) => c.day));
  if (days.size !== cells.length) {
    throw new CalendarParseError(
      `Calendar contains duplicate day numbers (${cells.length} cells, ${days.size} distinct days). More than one month may have been captured.`,
    );
  }
  for (let d = 1; d <= expectedDays; d += 1) {
    if (!days.has(d)) {
      throw new CalendarParseError(`Calendar is missing day ${d}. The page layout has probably changed.`);
    }
  }
}

export function findAvailableWantedDays(cells: DayCell[], wanted: number[]): number[] {
  const byDay = new Map(cells.map((c) => [c.day, c]));
  const missing = wanted.filter((d) => !byDay.has(d));
  if (missing.length > 0) {
    throw new CalendarParseError(
      `Configured day(s) ${missing.join(', ')} are not present in the displayed month. Check the "days" setting in config.json.`,
    );
  }
  return wanted.filter((d) => byDay.get(d)!.available).sort((a, b) => a - b);
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run tests/availability.test.ts`
Expected: PASS — 24 tests.

- [ ] **Step 5: Commit**

```bash
git add src/availability.ts tests/availability.test.ts
git commit -m "feat: add month arithmetic and calendar parsing with exact-count assertion"
```

---

## Task 4: Offline Fixture Page and the Selector Module

**Files:**
- Create: `tests/fixtures/bookly-page.html`
- Create: `src/selectors.ts`
- Test: `tests/selectors.test.ts`

**Interfaces:**
- Consumes: `MonthAbbrev` (Task 1); `Logger` (Task 1); `RawDayCell`, `CURRENT_MONTH_CLASS`, `DISABLED_CLASS` (Task 3).
- Produces (all from `src/selectors.ts`):
  - `SelectorError extends Error` (`name === 'SelectorError'`)
  - `MonthUnavailableError extends Error` (`name === 'MonthUnavailableError'`)
  - `MonthRevertedError extends Error` (`name === 'MonthRevertedError'`)
  - Constants `BOOKLY_ROOT`, `CALENDAR`, `MONTH_TOGGLE`, `DAY_CELL`, `NEXT_BUTTON`, `COOKIE_CONTAINER`, `COOKIE_SHOW_CLASS`
  - `booklyRoot(page: Page): Locator`
  - `dismissCookieBanner(page: Page, log: Logger, waitMs: number): Promise<boolean>`
  - `visibleSelects(root: Locator): Promise<Locator[]>`
  - `findTicketTypeSelect(root: Locator, needle: string): Promise<{ select: Locator; label: string }>`
  - `findQuantitySelect(root: Locator): Promise<Locator>`
  - `selectQuantity(select: Locator, count: number): Promise<void>`
  - `nextButton(root: Locator): Locator`
  - `monthToggle(root: Locator): Locator`
  - `readMonthHeader(root: Locator): Promise<string>`
  - `openMonthPicker(root: Locator): Promise<void>`
  - `clickMonth(root: Locator, month: MonthAbbrev): Promise<void>`
  - `holdMonth(root: Locator, expectedHeader: string, holdMs: number): Promise<void>`
  - `extractDayCells(root: Locator): Promise<RawDayCell[]>`

The fixture replicates every measured quirk so selector logic is TDD-able without touching the live site: the hashed `bookly-form-*` id alongside the stable `.bookly-form` class, hidden/visible select pairs (with the hidden ones deliberately baited to catch naive scans), day cells whose unavailable variants have **no `role`** plus `disabled="true"`, the `bookly-calendar-*-mark` hooks, and a configurable **month revert** that reproduces the ~3 s snap-back.

- [ ] **Step 1: Create the fixture page**

Create `tests/fixtures/bookly-page.html`:

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Bookly fixture</title>
  </head>
  <body>
    <!-- Consent banner: the SHOW class sits on the CHILD div, as measured. -->
    <div id="cmplz-cookiebanner-container">
      <div class="cmplz-cookiebanner banner-1 optin cmplz-bottom-right cmplz-show">
        <div class="title">Cookie Policy</div>
        <div class="body">Some text.</div>
        <div class="categories"></div>
        <div class="details"></div>
        <div class="spacer"></div>
        <div class="buttons">
          <button type="button" id="cmplz-accept">Accept</button>
          <button type="button" id="cmplz-prefs">View preferences</button>
        </div>
      </div>
    </div>

    <div id="bookly-form-abc123def4567" class="bookly-form" data-form_id="abc123def4567" aria-live="polite">
      <div id="screen-form">
        <label>Reservation type</label>
        <!-- Hidden decoy: matches "individual" but must NOT be chosen. -->
        <select id="bookly-rnd-decoy1" style="display: none">
          <option>Select a reservation type</option>
          <option>Reserva individual</option>
        </select>
        <select id="type-visible">
          <option value="">Select reservation type</option>
          <option value="i">Individual (1–10 people)</option>
          <option value="g">Group (11–20 people)</option>
        </select>

        <label>People</label>
        <!-- Hidden decoy: all-numeric but must NOT be chosen. -->
        <select id="bookly-rnd-decoy2" style="display: none">
          <option>1</option><option>2</option><option>3</option><option>40</option>
        </select>
        <select id="qty-visible">
          <option>1</option><option>2</option><option>3</option><option>4</option><option>10</option>
        </select>

        <button type="button" class="bookly-right bookly-js-mobile-next-step" style="display: none">Next</button>
        <button type="button" class="bookly-next-step bookly-js-next-step bookly-btn">NEXT</button>
      </div>

      <div id="screen-calendar" style="display: none">
        <div class="bookly:input-wrap bookly-slot-calendar bookly-js-slot-calendar">
          <div class="bookly-calendar-controls-mark">
            <div class="bookly-calendar-left-button-mark" role="button" tabindex="0" disabled="false"></div>
            <div class="bookly-calendar-middle-button-mark" role="button" tabindex="0" disabled="false">
              <span>Sep 2026</span>
            </div>
            <div class="bookly-calendar-right-button-mark" role="button" tabindex="0" disabled="false"></div>
          </div>
          <div id="month-picker" style="display: none"></div>
          <div id="day-grid"></div>
        </div>
      </div>
    </div>

    <script>
      (function () {
        var MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        var BTN = 'bookly:h-10 bookly:flex bookly:items-center bookly:cursor-pointer';

        // Test-injected configuration (see page.addInitScript in the tests).
        var F = window.__FIXTURE__ || {};
        var availableDays = new Set(F.availableDays || []);
        var enabledMonths = new Set(F.enabledMonths || MONTHS);
        var startMonth    = F.startMonth || 'Sep';
        var year          = F.year || 2026;
        var nextDelayMs   = F.nextDelayMs || 0;
        // Reproduces the live widget snapping back to another month.
        var revertToMonth = F.revertToMonth || null;
        var revertAfterMs = F.revertAfterMs || 3000;

        var toggle = document.querySelector('.bookly-calendar-middle-button-mark');
        var picker = document.getElementById('month-picker');
        var grid = document.getElementById('day-grid');
        var revertTimer = null;

        document.getElementById('cmplz-accept').addEventListener('click', function () {
          document.querySelector('#cmplz-cookiebanner-container .cmplz-show').classList.remove('cmplz-show');
        });

        document.querySelector('.bookly-js-next-step').addEventListener('click', function () {
          setTimeout(function () {
            document.getElementById('screen-form').style.display = 'none';
            document.getElementById('screen-calendar').style.display = 'block';
          }, nextDelayMs);
        });

        toggle.addEventListener('click', function () {
          picker.style.display = 'block';
          toggle.innerHTML = '<span>' + year + '</span>';
        });

        MONTHS.forEach(function (m) {
          var enabled = enabledMonths.has(m);
          var d = document.createElement('div');
          d.className = BTN + (enabled ? '' : ' pointer-events-none');
          d.setAttribute('disabled', enabled ? 'false' : 'true');
          // Measured convention: disabled entries carry NO role attribute.
          if (enabled) {
            d.setAttribute('role', 'button');
            d.setAttribute('tabindex', '0');
            d.addEventListener('click', function () {
              picker.style.display = 'none';
              renderMonth(m);
              if (revertToMonth && m !== revertToMonth) {
                clearTimeout(revertTimer);
                revertTimer = setTimeout(function () { renderMonth(revertToMonth); }, revertAfterMs);
              }
            });
          }
          d.innerHTML = '<span>' + m + '</span>';
          picker.appendChild(d);
        });

        function daysIn(abbrev) {
          return new Date(year, MONTHS.indexOf(abbrev) + 1, 0).getDate();
        }

        function dayCell(day, currentMonth, isAvailable) {
          var el = document.createElement('div');
          el.className =
            BTN +
            (currentMonth ? ' bookly-calendar-current-month-mark' : '') +
            (isAvailable ? '' : ' pointer-events-none');
          el.setAttribute('disabled', isAvailable ? 'false' : 'true');
          if (isAvailable) {
            el.setAttribute('role', 'button');
            el.setAttribute('tabindex', '0');
          }
          el.innerHTML = '<span><span class="bookly:text-sm">' + day + '</span></span>';
          return el;
        }

        function renderMonth(abbrev) {
          toggle.innerHTML = '<span>' + abbrev + ' ' + year + '</span>';
          grid.innerHTML = '';
          // Trailing days of the previous month carry no current-month marker.
          [29, 30].forEach(function (d) { grid.appendChild(dayCell(d, false, false)); });
          var n = daysIn(abbrev);
          for (var d = 1; d <= n; d += 1) {
            grid.appendChild(dayCell(d, true, availableDays.has(d)));
          }
        }

        renderMonth(startMonth);
      })();
    </script>
  </body>
</html>
```

- [ ] **Step 2: Write the failing selector tests**

Create `tests/selectors.test.ts`:

```ts
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLogger } from '../src/logger.js';
import * as sel from '../src/selectors.js';

const FIXTURE = pathToFileURL(resolve('tests/fixtures/bookly-page.html')).href;
const silentLog = createLogger('error', () => {});

interface FixtureOpts {
  availableDays?: number[];
  enabledMonths?: string[];
  startMonth?: string;
  nextDelayMs?: number;
  revertToMonth?: string | null;
  revertAfterMs?: number;
}

let browser: Browser;
let page: Page;

async function openFixture(opts: FixtureOpts = {}): Promise<Page> {
  const p = await browser.newPage();
  await p.addInitScript((o) => {
    (window as unknown as { __FIXTURE__: unknown }).__FIXTURE__ = o;
  }, opts);
  await p.goto(FIXTURE);
  return p;
}

/** Advances past the form screen to the calendar. */
async function toCalendar(p: Page): Promise<void> {
  await sel.dismissCookieBanner(p, silentLog, 20);
  await sel.nextButton(sel.booklyRoot(p)).click();
  await sel.monthToggle(sel.booklyRoot(p)).waitFor({ state: 'visible' });
}

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
});

afterEach(async () => {
  if (page && !page.isClosed()) await page.close();
});

describe('booklyRoot', () => {
  it('finds the form by its stable class, not the hashed id', async () => {
    page = await openFixture();
    expect(await page.locator(sel.BOOKLY_ROOT).count()).toBe(1);
    expect(await sel.booklyRoot(page).getAttribute('id')).toMatch(/^bookly-form-/);
  });
});

describe('dismissCookieBanner', () => {
  it('clicks accept and reports that it acted', async () => {
    page = await openFixture();
    expect(await sel.dismissCookieBanner(page, silentLog, 20)).toBe(true);
    expect(await page.locator('#cmplz-cookiebanner-container .cmplz-show').count()).toBe(0);
  });

  it('is a no-op when the banner is already dismissed', async () => {
    page = await openFixture();
    await sel.dismissCookieBanner(page, silentLog, 20);
    expect(await sel.dismissCookieBanner(page, silentLog, 20)).toBe(false);
  });

  it('is a no-op when the banner element is absent entirely', async () => {
    page = await openFixture();
    await page.evaluate(() => document.getElementById('cmplz-cookiebanner-container')?.remove());
    expect(await sel.dismissCookieBanner(page, silentLog, 20)).toBe(false);
  });
});

describe('visibleSelects', () => {
  it('returns only the two visible selects, skipping the hidden decoys', async () => {
    page = await openFixture();
    const selects = await sel.visibleSelects(sel.booklyRoot(page));
    expect(selects).toHaveLength(2);
    expect(await selects[0]!.getAttribute('id')).toBe('type-visible');
    expect(await selects[1]!.getAttribute('id')).toBe('qty-visible');
  });
});

describe('findTicketTypeSelect', () => {
  it('picks the visible select, not the hidden Spanish decoy that also matches', async () => {
    page = await openFixture();
    const { select, label } = await sel.findTicketTypeSelect(sel.booklyRoot(page), 'Individual');
    expect(await select.getAttribute('id')).toBe('type-visible');
    expect(label).toBe('Individual (1–10 people)');
  });

  it('matches case-insensitively', async () => {
    page = await openFixture();
    const { label } = await sel.findTicketTypeSelect(sel.booklyRoot(page), 'iNdIvIdUaL');
    expect(label).toBe('Individual (1–10 people)');
  });

  it('throws a SelectorError naming the needle when nothing matches', async () => {
    page = await openFixture();
    await expect(sel.findTicketTypeSelect(sel.booklyRoot(page), 'Submarine')).rejects.toThrow(
      sel.SelectorError,
    );
    await expect(sel.findTicketTypeSelect(sel.booklyRoot(page), 'Submarine')).rejects.toThrow(/Submarine/);
  });
});

describe('findQuantitySelect / selectQuantity', () => {
  it('picks the visible numeric select, not the hidden all-numeric decoy', async () => {
    page = await openFixture();
    const q = await sel.findQuantitySelect(sel.booklyRoot(page));
    expect(await q.getAttribute('id')).toBe('qty-visible');
  });

  it('selects the exact numeric option', async () => {
    page = await openFixture();
    const q = await sel.findQuantitySelect(sel.booklyRoot(page));
    await sel.selectQuantity(q, 2);
    expect(await q.inputValue()).toBe('2');
  });

  it('does not settle for a substring match such as 10 when asked for 1', async () => {
    page = await openFixture();
    const q = await sel.findQuantitySelect(sel.booklyRoot(page));
    await sel.selectQuantity(q, 1);
    expect(await q.inputValue()).toBe('1');
  });

  it('throws when the requested quantity is unavailable', async () => {
    page = await openFixture();
    const q = await sel.findQuantitySelect(sel.booklyRoot(page));
    await expect(sel.selectQuantity(q, 9)).rejects.toThrow(sel.SelectorError);
  });
});

describe('nextButton', () => {
  it('resolves the visible NEXT button by its stable hook class', async () => {
    page = await openFixture();
    const btn = sel.nextButton(sel.booklyRoot(page));
    expect(await btn.count()).toBe(1);
    expect((await btn.textContent())?.trim()).toBe('NEXT');
  });
});

describe('readMonthHeader / openMonthPicker / clickMonth', () => {
  it('reads the month header from the middle-button hook', async () => {
    page = await openFixture({ startMonth: 'Sep' });
    await toCalendar(page);
    expect(await sel.readMonthHeader(sel.booklyRoot(page))).toBe('Sep 2026');
  });

  it('selects an enabled month and updates the header', async () => {
    page = await openFixture({ startMonth: 'Sep' });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await sel.openMonthPicker(root);
    await sel.clickMonth(root, 'Aug');
    expect(await sel.readMonthHeader(root)).toBe('Aug 2026');
  });

  it('refuses to click a month that is disabled', async () => {
    page = await openFixture({ startMonth: 'Sep', enabledMonths: ['Jul', 'Sep', 'Oct'] });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await sel.openMonthPicker(root);
    await expect(sel.clickMonth(root, 'Aug')).rejects.toThrow(sel.MonthUnavailableError);
  });

  it('throws a SelectorError when the month is not in the picker at all', async () => {
    page = await openFixture({ startMonth: 'Sep' });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await sel.openMonthPicker(root);
    await page.evaluate(() => {
      const picker = document.getElementById('month-picker')!;
      Array.from(picker.children).forEach((c) => {
        if (c.textContent?.trim() === 'Aug') c.remove();
      });
    });
    await expect(sel.clickMonth(root, 'Aug')).rejects.toThrow(sel.SelectorError);
  });
});

describe('holdMonth — the anti-revert guard', () => {
  it('resolves when the header stays put', async () => {
    page = await openFixture({ startMonth: 'Sep' });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await sel.openMonthPicker(root);
    await sel.clickMonth(root, 'Aug');
    await expect(sel.holdMonth(root, 'Aug 2026', 1500)).resolves.toBeUndefined();
  });

  it('throws MonthRevertedError when the widget snaps back, as the live site does', async () => {
    page = await openFixture({ startMonth: 'Sep', revertToMonth: 'Sep', revertAfterMs: 800 });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await sel.openMonthPicker(root);
    await sel.clickMonth(root, 'Aug');
    await expect(sel.holdMonth(root, 'Aug 2026', 3000)).rejects.toThrow(sel.MonthRevertedError);
  });

  it('names both the expected and the actual month in the error', async () => {
    page = await openFixture({ startMonth: 'Sep', revertToMonth: 'Sep', revertAfterMs: 500 });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await sel.openMonthPicker(root);
    await sel.clickMonth(root, 'Aug');
    await expect(sel.holdMonth(root, 'Aug 2026', 2500)).rejects.toThrow(/Aug 2026[\s\S]*Sep 2026/);
  });

  it('would have passed a naive short wait — proving the hold duration matters', async () => {
    page = await openFixture({ startMonth: 'Sep', revertToMonth: 'Sep', revertAfterMs: 1500 });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await sel.openMonthPicker(root);
    await sel.clickMonth(root, 'Aug');
    await expect(sel.holdMonth(root, 'Aug 2026', 300)).resolves.toBeUndefined();
    await expect(sel.holdMonth(root, 'Aug 2026', 2500)).rejects.toThrow(sel.MonthRevertedError);
  });
});

describe('extractDayCells', () => {
  it('returns unavailable cells too, even though they have no role attribute', async () => {
    page = await openFixture({ startMonth: 'Aug', availableDays: [14, 16] });
    await toCalendar(page);
    const cells = await sel.extractDayCells(sel.booklyRoot(page));
    const currentMonth = cells.filter((c) => c.classes.includes('bookly-calendar-current-month-mark'));
    expect(currentMonth).toHaveLength(31);
  });

  it('would under-count if it selected on [role=button] — regression guard', async () => {
    page = await openFixture({ startMonth: 'Aug', availableDays: [14, 16] });
    await toCalendar(page);
    const roleOnly = await page.locator('#day-grid [role="button"]').count();
    expect(roleOnly).toBe(2);
    const cells = await sel.extractDayCells(sel.booklyRoot(page));
    expect(cells.filter((c) => c.classes.includes('bookly-calendar-current-month-mark'))).toHaveLength(31);
  });

  it('reports the disabled attribute alongside the classes', async () => {
    page = await openFixture({ startMonth: 'Aug', availableDays: [14] });
    await toCalendar(page);
    const cells = await sel.extractDayCells(sel.booklyRoot(page));
    const day14 = cells.find((c) => c.text === '14')!;
    const day15 = cells.find((c) => c.text === '15')!;
    expect(day14.disabledAttr).toBe('false');
    expect(day15.disabledAttr).toBe('true');
  });

  it('excludes adjacent-month cells from the current-month set', async () => {
    page = await openFixture({ startMonth: 'Aug', availableDays: [] });
    await toCalendar(page);
    const cells = await sel.extractDayCells(sel.booklyRoot(page));
    expect(cells.length).toBeGreaterThan(31);
    expect(cells.filter((c) => c.classes.includes('bookly-calendar-current-month-mark'))).toHaveLength(31);
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npx vitest run tests/selectors.test.ts`
Expected: FAIL — "Failed to resolve import '../src/selectors.js'".

- [ ] **Step 4: Implement `src/selectors.ts`**

```ts
import type { Locator, Page } from 'playwright';
import type { MonthAbbrev } from './config.js';
import { CURRENT_MONTH_CLASS, DISABLED_CLASS, type RawDayCell } from './availability.js';
import type { Logger } from './logger.js';

export class SelectorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SelectorError';
  }
}

/** The requested month exists in the picker but Bookly has disabled it. */
export class MonthUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MonthUnavailableError';
  }
}

/** The widget snapped back to a different month after we selected ours. */
export class MonthRevertedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MonthRevertedError';
  }
}

// Stable Bookly hook classes. The form's id contains a per-render hash and must
// never be used. See "Verified DOM Facts" in the plan.
export const BOOKLY_ROOT = '.bookly-form';
export const CALENDAR = '.bookly-js-slot-calendar';
export const MONTH_TOGGLE = '.bookly-calendar-middle-button-mark';
export const DAY_CELL = `.${CURRENT_MONTH_CLASS}`;
export const NEXT_BUTTON = '.bookly-js-next-step';
export const COOKIE_CONTAINER = '#cmplz-cookiebanner-container';
export const COOKIE_SHOW_CLASS = 'cmplz-show';

export function booklyRoot(page: Page): Locator {
  return page.locator(BOOKLY_ROOT).first();
}

/** xpath.txt step 1. Returns true only if the banner was actually shown and accepted. */
export async function dismissCookieBanner(page: Page, log: Logger, waitMs: number): Promise<boolean> {
  const shown = page.locator(
    `${COOKIE_CONTAINER}.${COOKIE_SHOW_CLASS}, ${COOKIE_CONTAINER} .${COOKIE_SHOW_CLASS}`,
  );
  if ((await shown.count()) === 0) {
    log.debug('consent banner not shown, skipping');
    return false;
  }
  const accept = page.locator(COOKIE_CONTAINER).getByRole('button', { name: /accept|agree|allow/i });
  if ((await accept.count()) === 0) {
    throw new SelectorError('Consent banner is shown but no accept button could be found.');
  }
  await accept.first().click();
  if (waitMs > 0) await page.waitForTimeout(waitMs);
  log.info('accepted consent banner');
  return true;
}

/**
 * The form renders each control twice — a stale hidden native select plus the visible
 * one. The hidden reservation-type select is in Spanish and still matches "individual",
 * so every select lookup must be restricted to what the user can actually see.
 */
export async function visibleSelects(root: Locator): Promise<Locator[]> {
  const all = root.locator('select');
  const count = await all.count();
  const out: Locator[] = [];
  for (let i = 0; i < count; i += 1) {
    const s = all.nth(i);
    if (await s.isVisible()) out.push(s);
  }
  return out;
}

/** xpath.txt step 2. Returns the select plus the full label to pass to selectOption. */
export async function findTicketTypeSelect(
  root: Locator,
  needle: string,
): Promise<{ select: Locator; label: string }> {
  const wanted = needle.toLowerCase();
  for (const select of await visibleSelects(root)) {
    const labels = (await select.locator('option').allTextContents()).map((l) => l.trim());
    const label = labels.find((l) => l.toLowerCase().includes(wanted));
    if (label) return { select, label };
  }
  throw new SelectorError(
    `No visible <select> in the Bookly form has an option containing "${needle}".`,
  );
}

/** xpath.txt step 3. The quantity select is the visible one whose options are all numeric. */
export async function findQuantitySelect(root: Locator): Promise<Locator> {
  for (const select of await visibleSelects(root)) {
    const labels = (await select.locator('option').allTextContents())
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (labels.length > 0 && labels.every((l) => /^\d+$/.test(l))) return select;
  }
  throw new SelectorError('No visible all-numeric quantity <select> found in the Bookly form.');
}

export async function selectQuantity(select: Locator, count: number): Promise<void> {
  const labels = (await select.locator('option').allTextContents()).map((l) => l.trim());
  const wanted = String(count);
  const chosen = labels.find((l) => l === wanted);
  if (!chosen) {
    throw new SelectorError(`Quantity ${count} is not offered. Available options: ${labels.join(' | ')}`);
  }
  await select.selectOption({ label: chosen });
}

/** xpath.txt step 4. Two hidden mobile variants share the class, so filter to visible. */
export function nextButton(root: Locator): Locator {
  return root.locator(`${NEXT_BUTTON}:visible`);
}

export function monthToggle(root: Locator): Locator {
  return root.locator(MONTH_TOGGLE).first();
}

export async function readMonthHeader(root: Locator): Promise<string> {
  return (await monthToggle(root).innerText()).trim();
}

/** xpath.txt step 5, first click. */
export async function openMonthPicker(root: Locator): Promise<void> {
  await monthToggle(root).click();
}

/**
 * xpath.txt step 5, second click. Disabled month entries carry no `role`
 * attribute on the live site, so absence of the role is the availability signal.
 */
export async function clickMonth(root: Locator, month: MonthAbbrev): Promise<void> {
  const entry = root.locator(`${CALENDAR} div:has(> span:text-is("${month}"))`).first();
  if ((await entry.count()) === 0) {
    throw new SelectorError(`Month "${month}" is not present in the calendar's month picker.`);
  }
  const role = await entry.getAttribute('role');
  const classes = (await entry.getAttribute('class')) ?? '';
  if (role !== 'button' || classes.includes(DISABLED_CLASS)) {
    throw new MonthUnavailableError(
      `Month "${month}" is disabled in the picker — the widget is offering no slots for it.`,
    );
  }
  await entry.click();
}

/**
 * Defence 2 of the month-lock protocol. The live widget displays the selected
 * month for ~3 s and then reverts, so a short wait is not evidence of anything.
 * Poll the header for the whole hold window and fail on the first divergence.
 */
export async function holdMonth(root: Locator, expectedHeader: string, holdMs: number): Promise<void> {
  const deadline = Date.now() + holdMs;
  for (;;) {
    const actual = await readMonthHeader(root);
    if (actual !== expectedHeader) {
      throw new MonthRevertedError(
        `Calendar did not stay on "${expectedHeader}" — it now reads "${actual}". The widget reverts when the requested month has no bookable slots.`,
      );
    }
    if (Date.now() >= deadline) return;
    await root.page().waitForTimeout(250);
  }
}

/**
 * xpath.txt step 6. Collects every numeric-looking cell in the calendar; the pure
 * parser filters to the current month. Deliberately does NOT select on
 * [role="button"] — unavailable cells have no role and would silently vanish.
 */
export async function extractDayCells(root: Locator): Promise<RawDayCell[]> {
  return root.locator(`${CALENDAR} div`).evaluateAll((els) =>
    els
      .filter((el) => /^\s*\d{1,2}\s*$/.test(el.textContent ?? ''))
      .map((el) => ({
        text: (el.textContent ?? '').trim(),
        classes: Array.from(el.classList),
        disabledAttr: el.getAttribute('disabled'),
      })),
  );
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run tests/selectors.test.ts`
Expected: PASS — 22 tests. Allow ~30 s; the `holdMonth` tests deliberately wait out multi-second windows.

- [ ] **Step 6: Commit**

```bash
git add tests/fixtures/bookly-page.html src/selectors.ts tests/selectors.test.ts
git commit -m "feat: add Bookly selectors on stable hook classes with anti-revert month lock"
```

---

## Task 5: The Booking-Flow Scraper

**Files:**
- Create: `src/scraper.ts`
- Test: `tests/scraper.test.ts`

**Interfaces:**
- Consumes: `Config` (Task 1), `Logger` (Task 1), `RawDayCell` (Task 3), everything from `src/selectors.ts` (Task 4).
- Produces:
  - `StaleCalendarError extends Error` (`name === 'StaleCalendarError'`)
  - `runBookingFlow(page: Page, cfg: Config, log: Logger): Promise<RawDayCell[]>` — takes an already-navigated page; the testable half.
  - `scrapeAvailability(cfg: Config, log: Logger): Promise<RawDayCell[]>` — owns browser launch/close; matches `RunnerDeps['scrape']` in Task 6.

This task implements the month-lock protocol end to end. Defences 2, 3 and 4 live here; defence 1 (the exact day count) is applied by the runner in Task 6 via `assertPlausibleCalendar`.

- [ ] **Step 1: Write the failing tests**

Create `tests/scraper.test.ts`:

```ts
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLogger } from '../src/logger.js';
import {
  assertPlausibleCalendar,
  daysInMonth,
  findAvailableWantedDays,
  parseDayCells,
} from '../src/availability.js';
import { runBookingFlow } from '../src/scraper.js';
import { MonthRevertedError, MonthUnavailableError } from '../src/selectors.js';
import type { Config } from '../src/config.js';

const FIXTURE = pathToFileURL(resolve('tests/fixtures/bookly-page.html')).href;
const silentLog = createLogger('error', () => {});

const CFG: Config = {
  url: FIXTURE,
  ticketType: 'Individual',
  numberOfTickets: 2,
  month: 'Aug',
  year: 2026,
  days: [14, 15, 16],
  intervalSeconds: 900,
  jitterSeconds: 0,
  headless: true,
  navigationTimeoutMs: 15_000,
  cookieWaitMs: 20,
  monthLockHoldMs: 1_000,
  failureAlertThreshold: 3,
  ntfy: { server: 'https://ntfy.sh', topic: 'dragonstone-alerts', priority: 'high' },
};

interface FixtureOpts {
  availableDays?: number[];
  enabledMonths?: string[];
  startMonth?: string;
  nextDelayMs?: number;
  revertToMonth?: string | null;
  revertAfterMs?: number;
}

let browser: Browser;
let page: Page;

async function openFixture(opts: FixtureOpts = {}): Promise<Page> {
  const p = await browser.newPage();
  await p.addInitScript(
    (o) => {
      (window as unknown as { __FIXTURE__: unknown }).__FIXTURE__ = o;
    },
    { startMonth: 'Sep', ...opts },
  );
  await p.goto(FIXTURE);
  return p;
}

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
});

afterEach(async () => {
  if (page && !page.isClosed()) await page.close();
});

describe('runBookingFlow — happy path', () => {
  it('walks the whole flow and returns a parseable 31-day August', async () => {
    page = await openFixture({ availableDays: [14, 16] });
    const cells = parseDayCells(await runBookingFlow(page, CFG, silentLog));
    expect(() => assertPlausibleCalendar(cells, daysInMonth('Aug', 2026))).not.toThrow();
    expect(cells).toHaveLength(31);
  });

  it('reports exactly the days that are open', async () => {
    page = await openFixture({ availableDays: [14, 16] });
    const cells = parseDayCells(await runBookingFlow(page, CFG, silentLog));
    expect(findAvailableWantedDays(cells, CFG.days)).toEqual([14, 16]);
  });

  it('reports no wanted days when the month is fully booked', async () => {
    page = await openFixture({ availableDays: [] });
    const cells = parseDayCells(await runBookingFlow(page, CFG, silentLog));
    expect(findAvailableWantedDays(cells, CFG.days)).toEqual([]);
  });

  it('ignores availability outside the configured days', async () => {
    page = await openFixture({ availableDays: [1, 2, 3, 30] });
    const cells = parseDayCells(await runBookingFlow(page, CFG, silentLog));
    expect(findAvailableWantedDays(cells, CFG.days)).toEqual([]);
  });

  it('dismisses the consent banner as part of the flow', async () => {
    page = await openFixture({ availableDays: [14] });
    await runBookingFlow(page, CFG, silentLog);
    expect(await page.locator('#cmplz-cookiebanner-container .cmplz-show').count()).toBe(0);
  });

  it('selects the configured ticket type and quantity', async () => {
    page = await openFixture({ availableDays: [14] });
    await runBookingFlow(page, CFG, silentLog);
    expect(await page.locator('#type-visible').inputValue()).toBe('i');
    expect(await page.locator('#qty-visible').inputValue()).toBe('2');
  });

  it('waits for the calendar instead of sleeping a fixed interval', async () => {
    page = await openFixture({ availableDays: [15], nextDelayMs: 2_000 });
    const cells = parseDayCells(await runBookingFlow(page, CFG, silentLog));
    expect(findAvailableWantedDays(cells, CFG.days)).toEqual([15]);
  });
});

describe('runBookingFlow — month-revert defences', () => {
  it('throws MonthRevertedError rather than returning the wrong month', async () => {
    page = await openFixture({ availableDays: [14, 15, 16], revertToMonth: 'Sep', revertAfterMs: 400 });
    await expect(runBookingFlow(page, { ...CFG, monthLockHoldMs: 2_000 }, silentLog)).rejects.toThrow(
      MonthRevertedError,
    );
  });

  it('never reports September availability as August', async () => {
    // September is fully open; if the guard failed we would see [14,15,16] for August.
    page = await openFixture({
      startMonth: 'Sep',
      availableDays: [14, 15, 16],
      revertToMonth: 'Sep',
      revertAfterMs: 400,
    });
    await expect(runBookingFlow(page, { ...CFG, monthLockHoldMs: 2_000 }, silentLog)).rejects.toThrow(
      /Aug 2026[\s\S]*Sep 2026/,
    );
  });

  it('throws MonthUnavailableError when the picker has the month disabled', async () => {
    page = await openFixture({ enabledMonths: ['Jul', 'Sep', 'Oct'], availableDays: [14] });
    await expect(runBookingFlow(page, CFG, silentLog)).rejects.toThrow(MonthUnavailableError);
  });

  it('catches a revert that happens after the hold window via the post-read check', async () => {
    // The hold passes, then the widget flips while/just after we extract.
    page = await openFixture({ availableDays: [14], revertToMonth: 'Sep', revertAfterMs: 1_200 });
    await expect(runBookingFlow(page, { ...CFG, monthLockHoldMs: 800 }, silentLog)).rejects.toThrow(
      /Sep 2026/,
    );
  });
});

describe('runBookingFlow — failures', () => {
  it('throws a SelectorError naming the ticket type when it is not offered', async () => {
    page = await openFixture({ availableDays: [14] });
    await expect(runBookingFlow(page, { ...CFG, ticketType: 'Submarine' }, silentLog)).rejects.toThrow(
      /Submarine/,
    );
  });

  it('throws when the requested quantity is not offered', async () => {
    page = await openFixture({ availableDays: [14] });
    await expect(runBookingFlow(page, { ...CFG, numberOfTickets: 99 }, silentLog)).rejects.toThrow(/99/);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/scraper.test.ts`
Expected: FAIL — "Failed to resolve import '../src/scraper.js'".

- [ ] **Step 3: Implement `src/scraper.ts`**

```ts
import { chromium, type Page } from 'playwright';
import type { Config } from './config.js';
import type { Logger } from './logger.js';
import type { RawDayCell } from './availability.js';
import * as sel from './selectors.js';

/** The month header changed while we were reading the grid. */
export class StaleCalendarError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleCalendarError';
  }
}

/**
 * Executes the ordered flow described in xpath.txt against an already-navigated page,
 * applying the month-lock protocol. Kept separate from browser lifecycle so it can be
 * exercised against the local fixture.
 */
export async function runBookingFlow(page: Page, cfg: Config, log: Logger): Promise<RawDayCell[]> {
  // Step 1: consent banner. It overlaps the NEXT button, so this is not optional.
  await sel.dismissCookieBanner(page, log, cfg.cookieWaitMs);

  const root = sel.booklyRoot(page);
  await root.waitFor({ state: 'visible' });

  // Step 2: reservation type (visible select only).
  const { select: typeSelect, label } = await sel.findTicketTypeSelect(root, cfg.ticketType);
  await typeSelect.selectOption({ label });
  log.debug('selected reservation type', { label });

  // Step 3: number of people (visible select only).
  const qtySelect = await sel.findQuantitySelect(root);
  await sel.selectQuantity(qtySelect, cfg.numberOfTickets);
  log.debug('selected quantity', { quantity: cfg.numberOfTickets });

  // Step 4: NEXT, then wait for the calendar rather than sleeping.
  await sel.nextButton(root).click();
  await sel.monthToggle(root).waitFor({ state: 'visible' });

  // Step 5: month picker. Defence 4 — refuse a disabled month.
  const expectedHeader = `${cfg.month} ${cfg.year}`;
  await sel.openMonthPicker(root);
  await sel.clickMonth(root, cfg.month);

  // Defence 2 — the header must hold past the widget's revert delay.
  await sel.holdMonth(root, expectedHeader, cfg.monthLockHoldMs);
  log.debug('month locked', { month: expectedHeader, holdMs: cfg.monthLockHoldMs });

  // Step 6: read the grid, then re-read the header.
  const cells = await sel.extractDayCells(root);

  // Defence 3 — read-verify-read. A revert around extraction invalidates the data.
  const headerAfter = await sel.readMonthHeader(root);
  if (headerAfter !== expectedHeader) {
    throw new StaleCalendarError(
      `Calendar changed from "${expectedHeader}" to "${headerAfter}" while the grid was being read. Discarding this check rather than risk reporting the wrong month.`,
    );
  }

  log.debug('extracted candidate cells', { count: cells.length, month: expectedHeader });
  return cells;
}

/** Launches a browser, runs one flow, and always closes the browser. */
export async function scrapeAvailability(cfg: Config, log: Logger): Promise<RawDayCell[]> {
  const browser = await chromium.launch({ headless: cfg.headless });
  try {
    const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
    const page = await context.newPage();
    page.setDefaultTimeout(cfg.navigationTimeoutMs);
    page.setDefaultNavigationTimeout(cfg.navigationTimeoutMs);
    log.debug('navigating', { url: cfg.url });
    await page.goto(cfg.url, { waitUntil: 'domcontentloaded' });
    return await runBookingFlow(page, cfg, log);
  } finally {
    await browser.close();
  }
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run tests/scraper.test.ts`
Expected: PASS — 13 tests.

- [ ] **Step 5: Run the whole suite and typecheck**

Run: `npm test && npm run typecheck`
Expected: PASS, exit code 0.

- [ ] **Step 6: Commit**

```bash
git add src/scraper.ts tests/scraper.test.ts
git commit -m "feat: add booking-flow scraper with month-lock and read-verify-read"
```

---

## Task 6: Failure Tracker and Check Runner

**Files:**
- Create: `src/failureTracker.ts`, `src/runner.ts`
- Test: `tests/failureTracker.test.ts`, `tests/runner.test.ts`

**Interfaces:**
- Consumes: `Config`, `Logger` (Task 1); `NtfyOptions`, `Notification` (Task 2); `parseDayCells`, `assertPlausibleCalendar`, `findAvailableWantedDays`, `daysInMonth`, `RawDayCell` (Task 3).
- Produces:
  - `FailureTracker` class: `constructor(threshold: number)`, `recordSuccess(): boolean`, `recordFailure(): boolean`, `get consecutiveFailures(): number`
  - `RunnerDeps { scrape: (cfg: Config, log: Logger) => Promise<RawDayCell[]>; notify: (opts: NtfyOptions, n: Notification) => Promise<void>; log: Logger; tracker: FailureTracker }`
  - `runCheck(cfg: Config, deps: RunnerDeps): Promise<void>` — never throws.

`runCheck` never throwing is deliberate: the scheduler loop must survive any single failure. Notification failures are logged, not counted as scrape failures, so a dead Ntfy server cannot masquerade as a broken scraper.

- [ ] **Step 1: Write the failing failure-tracker tests**

Create `tests/failureTracker.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { FailureTracker } from '../src/failureTracker.js';

describe('FailureTracker', () => {
  it('starts at zero consecutive failures', () => {
    expect(new FailureTracker(3).consecutiveFailures).toBe(0);
  });

  it('does not alert before the threshold is reached', () => {
    const t = new FailureTracker(3);
    expect(t.recordFailure()).toBe(false);
    expect(t.recordFailure()).toBe(false);
  });

  it('alerts exactly at the threshold', () => {
    const t = new FailureTracker(3);
    t.recordFailure();
    t.recordFailure();
    expect(t.recordFailure()).toBe(true);
  });

  it('re-alerts every `threshold` further failures, not on every one', () => {
    const t = new FailureTracker(3);
    const alerts = Array.from({ length: 9 }, () => t.recordFailure());
    expect(alerts).toEqual([false, false, true, false, false, true, false, false, true]);
  });

  it('resets the streak on success', () => {
    const t = new FailureTracker(2);
    t.recordFailure();
    t.recordSuccess();
    expect(t.consecutiveFailures).toBe(0);
    expect(t.recordFailure()).toBe(false);
  });

  it('reports recovery only when the alerting threshold had been crossed', () => {
    const t = new FailureTracker(2);
    expect(t.recordSuccess()).toBe(false);
    t.recordFailure();
    expect(t.recordSuccess()).toBe(false);
    t.recordFailure();
    t.recordFailure();
    expect(t.recordSuccess()).toBe(true);
  });

  it('honours a threshold of 1', () => {
    const t = new FailureTracker(1);
    expect(t.recordFailure()).toBe(true);
    expect(t.recordFailure()).toBe(true);
  });
});
```

- [ ] **Step 2: Write the failing runner tests**

Create `tests/runner.test.ts`:

```ts
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/logger.js';
import { FailureTracker } from '../src/failureTracker.js';
import { runCheck, type RunnerDeps } from '../src/runner.js';
import { CURRENT_MONTH_CLASS, DISABLED_CLASS, type RawDayCell } from '../src/availability.js';
import type { Config } from '../src/config.js';
import type { Notification, NtfyOptions } from '../src/notifier.js';

const CFG: Config = {
  url: 'https://public.tiketa.eus/gaztelugatxe/?lang=en',
  ticketType: 'Individual',
  numberOfTickets: 2,
  month: 'Aug',
  year: 2026,
  days: [14, 15, 16],
  intervalSeconds: 900,
  jitterSeconds: 0,
  headless: true,
  navigationTimeoutMs: 15_000,
  cookieWaitMs: 0,
  monthLockHoldMs: 0,
  failureAlertThreshold: 3,
  ntfy: { server: 'https://ntfy.sh', topic: 'dragonstone-alerts', priority: 'high' },
};

/** Builds a `length`-day month where `open` days are bookable. */
function rawMonth(open: number[], length = 31): RawDayCell[] {
  return Array.from({ length }, (_, i) => {
    const day = i + 1;
    const isOpen = open.includes(day);
    const classes = ['bookly:h-10', CURRENT_MONTH_CLASS];
    if (!isOpen) classes.push(DISABLED_CLASS);
    return { text: String(day), classes, disabledAttr: isOpen ? 'false' : 'true' };
  });
}

function makeDeps(overrides: Partial<RunnerDeps> = {}): RunnerDeps & {
  sent: { opts: NtfyOptions; n: Notification }[];
  lines: string[];
} {
  const sent: { opts: NtfyOptions; n: Notification }[] = [];
  const lines: string[] = [];
  return {
    scrape: vi.fn(async () => rawMonth([])),
    notify: vi.fn(async (opts: NtfyOptions, n: Notification) => {
      sent.push({ opts, n });
    }),
    log: createLogger('debug', (l) => lines.push(l)),
    tracker: new FailureTracker(CFG.failureAlertThreshold),
    ...overrides,
    sent,
    lines,
  };
}

describe('runCheck — availability path', () => {
  it('sends no notification when no wanted day is open', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => rawMonth([1, 2, 30])) });
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(0);
  });

  it('notifies once listing every open wanted day', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => rawMonth([14, 16])) });
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(1);
    expect(deps.sent[0]!.n.title).toContain('Aug 2026');
    expect(deps.sent[0]!.n.title).toContain('14');
    expect(deps.sent[0]!.n.title).toContain('16');
    expect(deps.sent[0]!.n.clickUrl).toBe(CFG.url);
  });

  it('notifies again on the next poll while the date stays open', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => rawMonth([15])) });
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(2);
  });

  it('passes the configured ntfy options through', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => rawMonth([14])) });
    await runCheck(CFG, deps);
    expect(deps.sent[0]!.opts).toEqual(CFG.ntfy);
  });
});

describe('runCheck — failure path', () => {
  it('never throws when the scrape throws', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => { throw new Error('boom'); }) });
    await expect(runCheck(CFG, deps)).resolves.toBeUndefined();
  });

  it('stays quiet below the failure threshold', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => { throw new Error('boom'); }) });
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(0);
  });

  it('sends a low-priority alert once the threshold is reached', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => { throw new Error('boom'); }) });
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(1);
    expect(deps.sent[0]!.n.priority).toBe('low');
    expect(deps.sent[0]!.n.message).toContain('boom');
  });

  it('rejects a 30-day grid for a 31-day month — the month-revert signature', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => rawMonth([14, 15, 16], 30)) });
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(0);
    expect(deps.tracker.consecutiveFailures).toBe(1);
  });

  it('treats an implausible calendar as a failure rather than "nothing available"', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => rawMonth([]).slice(0, 5)) });
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(1);
    expect(deps.sent[0]!.n.title).toMatch(/failing/i);
  });

  it('sends a recovery notice after a run of alerting failures succeeds', async () => {
    const scrape = vi
      .fn<RunnerDeps['scrape']>()
      .mockRejectedValueOnce(new Error('a'))
      .mockRejectedValueOnce(new Error('b'))
      .mockRejectedValueOnce(new Error('c'))
      .mockResolvedValueOnce(rawMonth([]));
    const deps = makeDeps({ scrape });
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(2);
    expect(deps.sent[1]!.n.title).toMatch(/recovered/i);
  });

  it('does not count a notifier outage as a scrape failure', async () => {
    const deps = makeDeps({
      scrape: vi.fn(async () => rawMonth([14])),
      notify: vi.fn(async () => { throw new Error('ntfy down'); }),
    });
    await runCheck(CFG, deps);
    expect(deps.tracker.consecutiveFailures).toBe(0);
    expect(deps.lines.some((l) => l.includes('ntfy down'))).toBe(true);
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npx vitest run tests/failureTracker.test.ts tests/runner.test.ts`
Expected: FAIL — imports of `../src/failureTracker.js` and `../src/runner.js` cannot be resolved.

- [ ] **Step 4: Implement `src/failureTracker.ts`**

```ts
/**
 * Counts consecutive failures and decides when to alert. Alerts fire at the
 * threshold and then every `threshold` further failures, so a permanently broken
 * site nags occasionally rather than continuously.
 */
export class FailureTracker {
  private consecutive = 0;

  constructor(private readonly threshold: number) {}

  get consecutiveFailures(): number {
    return this.consecutive;
  }

  /** Returns true if we had previously alerted, i.e. a recovery notice is warranted. */
  recordSuccess(): boolean {
    const wasAlerting = this.consecutive >= this.threshold;
    this.consecutive = 0;
    return wasAlerting;
  }

  /** Returns true if this failure should trigger an alert. */
  recordFailure(): boolean {
    this.consecutive += 1;
    if (this.consecutive < this.threshold) return false;
    return (this.consecutive - this.threshold) % this.threshold === 0;
  }
}
```

- [ ] **Step 5: Implement `src/runner.ts`**

```ts
import type { Config } from './config.js';
import type { Logger } from './logger.js';
import type { Notification, NtfyOptions } from './notifier.js';
import {
  assertPlausibleCalendar,
  daysInMonth,
  findAvailableWantedDays,
  parseDayCells,
  type RawDayCell,
} from './availability.js';
import type { FailureTracker } from './failureTracker.js';

export interface RunnerDeps {
  scrape: (cfg: Config, log: Logger) => Promise<RawDayCell[]>;
  notify: (opts: NtfyOptions, n: Notification) => Promise<void>;
  log: Logger;
  tracker: FailureTracker;
}

/** Notification delivery must never derail the check loop or the failure counter. */
async function safeNotify(deps: RunnerDeps, cfg: Config, n: Notification): Promise<void> {
  try {
    await deps.notify(cfg.ntfy, n);
    deps.log.debug('notification sent', { title: n.title });
  } catch (err) {
    deps.log.error('notification failed', { error: (err as Error).message, title: n.title });
  }
}

/** Runs exactly one check. Never throws. */
export async function runCheck(cfg: Config, deps: RunnerDeps): Promise<void> {
  const monthLabel = `${cfg.month} ${cfg.year}`;
  try {
    const raw = await deps.scrape(cfg, deps.log);
    const cells = parseDayCells(raw);

    // Defence 1 of the month-lock protocol: the grid must be the right size for
    // the month we asked for. A 30-cell grid for August means we are looking at
    // some other month and must not report its availability.
    assertPlausibleCalendar(cells, daysInMonth(cfg.month, cfg.year));

    const availableDays = findAvailableWantedDays(cells, cfg.days);

    if (deps.tracker.recordSuccess()) {
      await safeNotify(deps, cfg, {
        title: 'Ticket checker recovered',
        message: 'The checker is reading the calendar again after a run of failures.',
        priority: 'low',
        tags: ['white_check_mark'],
      });
    }

    if (availableDays.length === 0) {
      deps.log.info('no wanted dates available', { month: monthLabel, wanted: cfg.days });
      return;
    }

    const daysText = availableDays.join(', ');
    deps.log.info('wanted dates available', { month: monthLabel, days: availableDays });
    await safeNotify(deps, cfg, {
      title: `Tickets available: ${monthLabel} — ${daysText}`,
      message:
        `${cfg.numberOfTickets} x "${cfg.ticketType}" appears bookable on ${monthLabel}: ${daysText}.\n` +
        `Open the booking page to grab them.`,
      priority: cfg.ntfy.priority,
      tags: ['tada', 'ticket'],
      clickUrl: cfg.url,
    });
  } catch (err) {
    const error = err as Error;
    const shouldAlert = deps.tracker.recordFailure();
    deps.log.error('check failed', {
      error: error.message,
      name: error.name,
      month: monthLabel,
      consecutiveFailures: deps.tracker.consecutiveFailures,
    });
    if (shouldAlert) {
      await safeNotify(deps, cfg, {
        title: 'Ticket checker is failing',
        message: `${deps.tracker.consecutiveFailures} consecutive failed checks.\nLatest error (${error.name}): ${error.message}`,
        priority: 'low',
        tags: ['warning'],
      });
    }
  }
}
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx vitest run tests/failureTracker.test.ts tests/runner.test.ts`
Expected: PASS — 7 + 12 = 19 tests.

- [ ] **Step 7: Commit**

```bash
git add src/failureTracker.ts src/runner.ts tests/failureTracker.test.ts tests/runner.test.ts
git commit -m "feat: add check runner with exact-day-count guard and failure alerting"
```

---

## Task 7: Scheduler and Entrypoint

**Files:**
- Create: `src/scheduler.ts`, `src/index.ts`
- Test: `tests/scheduler.test.ts`

**Interfaces:**
- Consumes: `Config`, `Logger` (Task 1); `sendNtfy` (Task 2); `scrapeAvailability` (Task 5); `FailureTracker`, `runCheck`, `RunnerDeps` (Task 6).
- Produces:
  - `SchedulerDeps { sleep: (ms: number) => Promise<void>; random: () => number; log: Logger }`
  - `runForever(cfg: Config, runOnce: () => Promise<void>, deps: SchedulerDeps, signal: AbortSignal): Promise<void>`
  - `createAbortableSleep(signal: AbortSignal): (ms: number) => Promise<void>`
  - `src/index.ts` — executable entrypoint; supports `--once` and an optional config path argument.

- [ ] **Step 1: Write the failing scheduler tests**

Create `tests/scheduler.test.ts`:

```ts
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/logger.js';
import { createAbortableSleep, runForever, type SchedulerDeps } from '../src/scheduler.js';
import type { Config } from '../src/config.js';

const CFG = {
  intervalSeconds: 900,
  jitterSeconds: 0,
} as unknown as Config;

function deps(random = () => 0): SchedulerDeps & { slept: number[] } {
  const slept: number[] = [];
  return {
    sleep: async (ms: number) => { slept.push(ms); },
    random,
    log: createLogger('error', () => {}),
    slept,
  };
}

/** Aborts the controller after `n` invocations so the loop terminates. */
function runOnceAfter(controller: AbortController, n: number) {
  let calls = 0;
  return vi.fn(async () => {
    calls += 1;
    if (calls >= n) controller.abort();
  });
}

describe('runForever', () => {
  it('runs the check immediately without sleeping first', async () => {
    const c = new AbortController();
    const d = deps();
    const run = runOnceAfter(c, 1);
    await runForever(CFG, run, d, c.signal);
    expect(run).toHaveBeenCalledTimes(1);
    expect(d.slept).toEqual([]);
  });

  it('sleeps the configured interval between checks', async () => {
    const c = new AbortController();
    const d = deps();
    await runForever(CFG, runOnceAfter(c, 3), d, c.signal);
    expect(d.slept).toEqual([900_000, 900_000]);
  });

  it('adds jitter drawn from random()', async () => {
    const c = new AbortController();
    const d = deps(() => 0.5);
    await runForever({ ...CFG, jitterSeconds: 120 } as Config, runOnceAfter(c, 2), d, c.signal);
    expect(d.slept).toEqual([960_000]);
  });

  it('does not run at all when already aborted', async () => {
    const c = new AbortController();
    c.abort();
    const run = vi.fn(async () => {});
    await runForever(CFG, run, deps(), c.signal);
    expect(run).not.toHaveBeenCalled();
  });

  it('keeps looping when runOnce rejects', async () => {
    const c = new AbortController();
    let calls = 0;
    const run = vi.fn(async () => {
      calls += 1;
      if (calls >= 3) c.abort();
      throw new Error('should not stop the loop');
    });
    await expect(runForever(CFG, run, deps(), c.signal)).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledTimes(3);
  });
});

describe('createAbortableSleep', () => {
  it('resolves after the delay', async () => {
    const c = new AbortController();
    const start = Date.now();
    await createAbortableSleep(c.signal)(60);
    expect(Date.now() - start).toBeGreaterThanOrEqual(45);
  });

  it('resolves immediately when aborted mid-sleep', async () => {
    const c = new AbortController();
    const start = Date.now();
    const p = createAbortableSleep(c.signal)(10_000);
    c.abort();
    await p;
    expect(Date.now() - start).toBeLessThan(1_000);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/scheduler.test.ts`
Expected: FAIL — "Failed to resolve import '../src/scheduler.js'".

- [ ] **Step 3: Implement `src/scheduler.ts`**

```ts
import type { Config } from './config.js';
import type { Logger } from './logger.js';

export interface SchedulerDeps {
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  log: Logger;
}

/** A sleep that returns early when the process is asked to shut down. */
export function createAbortableSleep(signal: AbortSignal): (ms: number) => Promise<void> {
  return (ms: number) =>
    new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      signal.addEventListener('abort', finish, { once: true });
    });
}

/**
 * Runs `runOnce` immediately and then every intervalSeconds (+ up to jitterSeconds).
 * A rejection from `runOnce` is swallowed so a single bad iteration cannot kill the loop.
 */
export async function runForever(
  cfg: Config,
  runOnce: () => Promise<void>,
  deps: SchedulerDeps,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await runOnce();
    } catch (err) {
      deps.log.error('unhandled error in check', { error: (err as Error).message });
    }
    if (signal.aborted) break;

    const jitter = Math.floor(deps.random() * (cfg.jitterSeconds + 1));
    const seconds = cfg.intervalSeconds + jitter;
    deps.log.info('sleeping until next check', { seconds });
    await deps.sleep(seconds * 1000);
  }
  deps.log.info('scheduler stopped');
}
```

- [ ] **Step 4: Run the scheduler tests to verify they pass**

Run: `npx vitest run tests/scheduler.test.ts`
Expected: PASS — 7 tests.

- [ ] **Step 5: Implement `src/index.ts`**

```ts
import { loadConfig } from './config.js';
import { createLogger, type LogLevel } from './logger.js';
import { sendNtfy } from './notifier.js';
import { scrapeAvailability } from './scraper.js';
import { FailureTracker } from './failureTracker.js';
import { runCheck, type RunnerDeps } from './runner.js';
import { createAbortableSleep, runForever } from './scheduler.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const once = args.includes('--once');
  const configPath = args.find((a) => !a.startsWith('--')) ?? 'config.json';

  const level = (process.env.LOG_LEVEL as LogLevel | undefined) ?? 'info';
  const log = createLogger(level);

  const cfg = await loadConfig(configPath);

  const controller = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      log.info('shutdown requested', { signal: sig });
      controller.abort();
    });
  }

  const deps: RunnerDeps = {
    scrape: scrapeAvailability,
    notify: sendNtfy,
    log,
    tracker: new FailureTracker(cfg.failureAlertThreshold),
  };

  log.info('starting ticket monitor', {
    url: cfg.url,
    ticketType: cfg.ticketType,
    numberOfTickets: cfg.numberOfTickets,
    month: `${cfg.month} ${cfg.year}`,
    days: cfg.days,
    intervalSeconds: cfg.intervalSeconds,
    jitterSeconds: cfg.jitterSeconds,
    headless: cfg.headless,
    once,
  });

  if (once) {
    await runCheck(cfg, deps);
    return;
  }

  await runForever(
    cfg,
    () => runCheck(cfg, deps),
    { sleep: createAbortableSleep(controller.signal), random: Math.random, log },
    controller.signal,
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
```

- [ ] **Step 6: Verify the entrypoint's error handling end to end**

Run: `npm run check -- ./no-such-config.json`
Expected: prints `Config file ./no-such-config.json not found...` and exits non-zero. Confirm with `echo $?` (bash) or `$LASTEXITCODE` (PowerShell) — should be `1`.

- [ ] **Step 7: Run the full suite and typecheck**

Run: `npm test && npm run typecheck`
Expected: PASS across all seven test files, exit code 0.

- [ ] **Step 8: Commit**

```bash
git add src/scheduler.ts src/index.ts tests/scheduler.test.ts
git commit -m "feat: add jittered scheduler and CLI entrypoint with graceful shutdown"
```

---

## Task 8: Live Calibration and Documentation

**Files:**
- Create: `README.md`
- Create (locally, gitignored): `config.json`
- Modify (only if calibration finds mismatches): `src/selectors.ts`, `src/availability.ts`, `src/runner.ts`

**Interfaces:**
- Consumes: everything from Tasks 1–7.
- Produces: a verified-working configuration and operator documentation. No new code interfaces.

The DOM facts in this plan were measured on 2026-07-26 using **synthetic pointer events**, not a real mouse. This task confirms them with a genuine headed browser and resolves the one open question: whether August 2026 truly has no availability, or whether the revert was an artefact of the probe.

- [ ] **Step 1: Create the real config**

```bash
cp config.example.json config.json
```

`config.example.json` already carries the real URL and the `dragonstone-alerts` topic. For this calibration run only, set `"headless": false`.

Consider changing the Ntfy topic to something less guessable before running long-term: anyone who knows a topic name can subscribe to it and read your alerts.

- [ ] **Step 2: Verify Ntfy delivery before touching the site**

Subscribe to the topic in the Ntfy app or at `https://ntfy.sh/dragonstone-alerts`, then:

```bash
curl -H "Title: Dragonstone test" -d "If you can read this, alerting works." https://ntfy.sh/dragonstone-alerts
```

Expected: the notification arrives on your device. Fix this first — a working scraper with broken alerting is useless.

- [ ] **Step 3: Run one headed check against the live site**

```bash
LOG_LEVEL=debug npm run check
```

PowerShell: `$env:LOG_LEVEL = 'debug'; npm run check`

Watch the headed browser: consent banner accepted, reservation type and people set, NEXT clicked, month picker opened, August clicked.

- [ ] **Step 4: Resolve the August question**

This is the decisive observation. After the run, look at the logged error `name`:

| Observed | Meaning |
|---|---|
| `MonthRevertedError` | The header snapped back. Combined with the calendar opening on September, this confirms **August 2026 has no bookable slots**. Correct behaviour, not a bug — but see Step 5 for the noise it causes. |
| `MonthUnavailableError` | August is greyed out in the picker. Same conclusion, cleaner signal. |
| A successful read of 31 cells | August is live and the earlier revert was a probe artefact. Nothing to change. |
| `CalendarParseError` "expected 31 … found 30" | The header held but the grid did not update. The defences worked; consider raising `monthLockHoldMs`. |

Cross-check by hand in the same browser: open the month picker yourself, click August, and watch for at least five seconds. Record what you see — this is the ground truth the rest of the task depends on.

- [ ] **Step 5: Decide how to handle a persistently empty August**

If Step 4 confirmed August is empty, a `MonthRevertedError` on every poll means a failure alert every 3 checks — noise that trains you to ignore alerts.

Pick one:

- **Preferred:** treat "month not yet open" as a normal state. In `src/runner.ts`, catch `MonthRevertedError` and `MonthUnavailableError` specifically, log at `info` as `configured month not open yet`, call `deps.tracker.recordSuccess()`, and return without notifying. Add a test to `tests/runner.test.ts` asserting no notification is sent and `consecutiveFailures` stays 0. Genuine breakage (`SelectorError`, `TimeoutError`, `CalendarParseError`) still alerts.
- **Simpler:** raise `failureAlertThreshold` and rely on logs.

Do not simply widen the guards — that is how the false-alert bug this plan exists to prevent gets reintroduced.

- [ ] **Step 6: Diagnose any other failure using the logged error name**

| Logged `name` | Meaning | Fix |
|---|---|---|
| `SelectorError` | An element could not be found. The message names it. | Inspect in DevTools. Update the corresponding function in `src/selectors.ts`, mirror the change in `tests/fixtures/bookly-page.html`, add a test. |
| `MonthUnavailableError` | The month is disabled in the picker. | Not a bug. See Step 5. |
| `MonthRevertedError` | Header snapped back within the hold window. | Not a bug. See Step 5. |
| `StaleCalendarError` | Header changed around extraction. | Not a bug — the read was correctly discarded. Frequent occurrences suggest raising `monthLockHoldMs`. |
| `CalendarParseError` "expected N … found M" | Grid size does not match the requested month. | The anti-revert guard fired. Check `year` in config, then `monthLockHoldMs`. |
| `CalendarParseError` "disagree" | `pointer-events-none` and `disabled` no longer agree. | Bookly changed convention. Re-measure, then update `parseDayCells`. |
| `CalendarParseError` "duplicate day numbers" | Two months rendered at once. | Narrow the `CALENDAR` scope in `extractDayCells`. |
| `CalendarParseError` "not present in the displayed month" | A configured day exceeds the month's length. | Fix `days` in `config.json`. |
| `TimeoutError` | A wait never satisfied. | Raise `navigationTimeoutMs`; if it persists, treat as `SelectorError`. |

After any change to `src/selectors.ts` or `src/availability.ts`, re-run `npm test` before re-running the live check. **The fixture must be updated to match reality**, or the offline suite stops being evidence of anything.

- [ ] **Step 7: Force a positive alert to prove the end-to-end path**

Temporarily set `month`/`year`/`days` in `config.json` to a month and day you can see is genuinely bookable — from the probe, `"month": "Sep", "year": 2026, "days": [14, 15, 16]` was open. Then:

```bash
npm run check
```

Expected: an Ntfy notification titled `Tickets available: Sep 2026 — 14, 15, 16` arrives, and tapping it opens the booking page. Restore the real target afterwards.

This step matters: it is the only proof that a *positive* result reaches your phone. Every other test proves the negative path.

- [ ] **Step 8: Set production settings and start the loop**

Set `"headless": true`, keep `intervalSeconds` at 900 with `jitterSeconds` 120, then:

```bash
npm start
```

Expected: a `starting ticket monitor` line, a check, then `sleeping until next check`. Press Ctrl+C and confirm `shutdown requested` followed by `scheduler stopped` and a clean exit.

- [ ] **Step 9: Write `README.md`**

````markdown
# Dragonstone Ticket Monitor

Polls the Gaztelugatxe Bookly booking widget and sends an [Ntfy](https://ntfy.sh) push
alert when any of the configured dates becomes bookable.

Target: <https://public.tiketa.eus/gaztelugatxe/?lang=en>

## Requirements

- Node.js 20 or newer
- Chromium, installed via `npx playwright install chromium`

## Setup

```bash
npm install
npx playwright install chromium
cp config.example.json config.json
# edit config.json — at minimum review the ntfy topic
```

## Running

```bash
npm start          # loop forever, Ctrl+C to stop
npm run check      # single check, then exit — use this when debugging
npm test           # full offline test suite
```

`LOG_LEVEL=debug` turns on per-step tracing. Logs are newline-delimited JSON on stdout.

## Configuration

| Key | Type | Default | Meaning |
|---|---|---|---|
| `url` | string | — | Page hosting the Bookly widget |
| `ticketType` | string | — | Case-insensitive substring of the reservation-type option label |
| `numberOfTickets` | number | — | Value chosen in the people dropdown |
| `month` | enum | — | `Jan`…`Dec`, exactly as the widget renders it |
| `year` | number | — | Required — the anti-revert guard needs the month's true length |
| `days` | number[] | — | Day numbers to watch |
| `intervalSeconds` | number | — | Base delay between checks (minimum 60) |
| `jitterSeconds` | number | `0` | Random 0..N seconds added to each delay |
| `headless` | boolean | `true` | Set false to watch the browser |
| `navigationTimeoutMs` | number | `45000` | Playwright default timeout |
| `cookieWaitMs` | number | `5000` | Settle time after accepting the consent banner |
| `monthLockHoldMs` | number | `5000` | How long the month header must hold before the grid is trusted |
| `failureAlertThreshold` | number | `3` | Consecutive failures before a failure alert |
| `ntfy.server` | string | `https://ntfy.sh` | Ntfy server base URL |
| `ntfy.topic` | string | — | Topic to publish to — **treat as a secret** |
| `ntfy.token` | string | — | Optional bearer token; `NTFY_TOKEN` env var wins |
| `ntfy.priority` | enum | `high` | `min`/`low`/`default`/`high`/`urgent` |

## Alerting behaviour

- **Availability:** alerts on *every* poll while a wanted date is open. Stop the process
  once you have booked, or you will keep being notified.
- **Failures:** alerts after `failureAlertThreshold` consecutive failures, then again every
  `failureAlertThreshold` further failures. A recovery notice follows the next success.
- The checker never reports "nothing available" when it could not read the calendar.

## Why this is not just a few XPaths

The booking widget has three traps, all found by measurement and all defended against:

1. **The form's id contains a per-render hash** (`bookly-form-6a66826a89cfd`), different on
   every load. The stable anchors are `.bookly-form` and Bookly's `*-mark` / `bookly-js-*`
   hook classes.
2. **Every control is rendered twice** — a stale hidden `<select>` and the visible one.
   The hidden reservation-type select is in Spanish and still matches "individual", so all
   select lookups filter to visible first.
3. **The calendar reverts.** Selecting a month with no slots shows that month's name for
   about three seconds, then snaps back — while the day grid never changes. Reading the
   grid during that window yields *another month's* availability. `src/scraper.ts`
   therefore requires the header to hold for `monthLockHoldMs`, re-checks it after
   extraction, and `assertPlausibleCalendar` demands the exact day count for the
   configured month and year.

## When the site changes

All DOM knowledge lives in `src/selectors.ts`; the two class names the calendar logic
depends on are constants at the top of `src/availability.ts`.
`tests/fixtures/bookly-page.html` is an offline replica reproducing all three traps above —
update it alongside any selector change so the test suite keeps catching regressions.
The original hand-captured instructions are in `xpath.txt`; `resources/PROMPT.md` records
the measured DOM facts and why each selector was chosen.
````

- [ ] **Step 10: Final verification and commit**

```bash
npm test && npm run typecheck
git add README.md
git commit -m "docs: add setup, configuration and troubleshooting guide"
git log --oneline
```

Expected: all tests pass, typecheck clean, eight commits.

---

## Post-Implementation Notes

**Running it durably on Windows.** The plan produces a foreground process. To keep it running across logouts, wrap `npm start` with [NSSM](https://nssm.cc/) or a Task Scheduler task set to "Run whether user is logged on or not", action `node`, arguments `--import tsx src/index.ts`, working directory the project root. Deliberately left out of the build: get the checker correct first, then decide how to host it.

**If you later want to watch several months.** The month-lock protocol is per-month by construction, so scanning Aug *and* Sep means running the flow twice, or clicking through months within one session and re-locking each time. Do not try to read two months from one grid — the duplicate-day check in `assertPlausibleCalendar` will reject it, correctly.

**Deliberate non-goals.** No state file (alerting on every poll was the chosen behaviour), no multi-month scanning, no auto-booking, no failure screenshots. Failure screenshots would slot cleanly into the `catch` in `scrapeAvailability` and are the most useful next addition if selectors start drifting.
