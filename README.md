# Dragonstone Ticket Monitor

Polls the Gaztelugatxe (San Juan de Gaztelugatxe) Bookly booking widget and sends an
[Ntfy](https://ntfy.sh) push alert when any of the configured dates becomes bookable.

Target: <https://public.tiketa.eus/gaztelugatxe/?lang=en>

---

## Requirements

- **Node.js 20 or newer** (`node --version`)
- **Chromium**, installed through Playwright

## Install

```bash
git clone <this repo>
cd dragonstone

npm install
npx playwright install chromium     # ~150 MB, one time

cp config.example.json config.json  # then edit config.json
```

`config.json` is gitignored — your topic and settings stay local.

## Configure

`config.example.json` already points at the real booking page. At minimum, review
`ntfy.topic`, and set `month` / `year` / `days` to what you want to watch.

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
  "ntfy": { "topic": "dragonstone-alerts", "priority": "high" }
}
```

> **Pick a private topic.** Ntfy topics are unauthenticated by default — anyone who
> guesses the name can read your alerts. Treat the topic like a password, e.g.
> `dragonstone-7f3a9c21b4`.

### Every option

| Key | Type | Default | Meaning |
|---|---|---|---|
| `url` | string | *required* | Page hosting the Bookly widget |
| `ticketType` | string | *required* | Case-insensitive substring of the reservation-type option (e.g. `Individual` matches `Individual (1–10 people)`) |
| `numberOfTickets` | number | *required* | Value chosen in the people dropdown |
| `month` | `Jan`…`Dec` | *required* | Month abbreviation exactly as the widget renders it |
| `year` | number | *required* | Needed to know the month's true length — see [Why](#why-this-is-more-than-a-few-xpaths) |
| `days` | number[] | *required* | Day numbers to watch |
| `intervalSeconds` | number | *required* | Base delay between checks (minimum 60) |
| `jitterSeconds` | number | `0` | Random 0..N seconds added to each delay |
| `headless` | boolean | `true` | Set `false` to watch the browser work |
| `navigationTimeoutMs` | number | `60000` | Playwright default timeout |
| `cookieWaitMs` | number | `5000` | Settle time after accepting the consent banner |
| `monthSettleMs` | number | `8000` | How long to let the calendar apply the clicked month before judging it |
| `monthLockHoldMs` | number | `8000` | How long the month header must then hold before the grid is trusted |
| `failureAlertThreshold` | number | `3` | Consecutive failures before a failure alert |
| `ntfy.server` | string | `https://ntfy.sh` | Ntfy server base URL |
| `ntfy.topic` | string | *required* | Topic to publish to — **treat as a secret** |
| `ntfy.token` | string | — | Optional bearer token; the `NTFY_TOKEN` env var overrides the file |
| `ntfy.priority` | enum | `high` | `min` / `low` / `default` / `high` / `urgent` |

## Usage

```bash
npm start          # poll forever on the configured interval; Ctrl+C to stop
npm run check      # run exactly one check, print the result, exit
npm test           # full offline test suite (no network, no live site)
npm run typecheck  # tsc --noEmit
```

Point at a different config file by passing a path:

```bash
npm start -- ./configs/september.json
npm run check -- ./configs/september.json
```

### Verify your setup

**1. Prove alerting works before trusting the scraper.** Subscribe to your topic in the
[Ntfy app](https://ntfy.sh/app) or at `https://ntfy.sh/<your-topic>`, then:

```bash
curl -H "Title: Dragonstone test" -d "Alerting works." https://ntfy.sh/<your-topic>
```

**2. Watch one real check.** Set `"headless": false` in `config.json`, then:

```bash
# bash
LOG_LEVEL=debug npm run check
# PowerShell
$env:LOG_LEVEL = 'debug'; npm run check
```

**3. Prove a positive alert reaches your phone.** Temporarily set `month`/`year`/`days`
to a date you can see is genuinely bookable, run `npm run check`, and confirm the
notification arrives. Then restore your real target. This is the only step that
exercises the success path end to end — everything else proves the negative path.

## Logging

Newline-delimited JSON on stdout. `LOG_LEVEL=debug` adds per-step tracing.

```bash
npm start | tee -a monitor.log          # keep a log
npm start | jq -r '"\(.ts) \(.msg)"'    # readable stream
```

## What it does on each poll

1. Accepts the consent banner if shown (it overlaps the NEXT button, so this is required)
2. Selects the reservation type and number of people
3. Clicks NEXT and waits for the calendar
4. Selects the configured month and **verifies the calendar stays there**
5. Reads every day cell and matches against your configured days
6. Sends an Ntfy alert if any wanted day is bookable

### Alerting behaviour

- **Availability:** alerts on *every* poll while a wanted date is open. Stop the process
  once you have booked, or you will keep being notified.
- **Month not open yet:** the widget refuses to stay on a month that has no slots. This
  is treated as a normal "nothing available" result — logged, never alerted.
- **Failures:** genuine breakage (selectors gone, timeouts, unparseable calendar) alerts
  after `failureAlertThreshold` consecutive failures, then every `failureAlertThreshold`
  after that. A recovery notice follows the next success.
- The checker **never** reports "nothing available" when it could not actually read the
  calendar.

## Why this is more than a few XPaths

The widget has three traps, all found by measuring the live site and all defended
against in code:

1. **The form's id contains a per-render hash** — `bookly-form-6a66826a89cfd` on one
   load, `bookly-form-6a6682a810f3e` on the next. The stable anchors are the
   `.bookly-form` class and Bookly's own `bookly-js-*` / `*-mark` hook classes.
2. **Every control is rendered twice** — a stale hidden `<select>` plus the visible one.
   The hidden reservation-type select is in Spanish and *still matches* "individual", so
   all select lookups filter to visible first.
3. **The calendar reverts.** Choosing a month with no slots displays that month's name
   for about three seconds and then snaps back — while the day grid never changes.
   Reading the grid in that window yields **another month's** availability. Since the
   fallback month often has your dates open, a naive scraper would fire a false
   "available!" alert on every single poll.

Defences against (3), in `src/scraper.ts` and `src/availability.ts`:

- a month the picker has disabled is never clicked
- the calendar is given `monthSettleMs` to actually apply the month, so a slow
  render is not mistaken for a revert
- the header must then hold the target month for `monthLockHoldMs`
- the header is re-read *after* extraction and must still match
- the day count must equal the true length of the requested month (hence `year`)

A header that never becomes a month view at all is treated as **breakage and
raised**, not as "no availability" — otherwise a click that silently stopped
working would look exactly like a sold-out month, forever.

Measured on the live site: a slotless month reverts after ~2.8–3.2 s, while
months with slots hold indefinitely. The 8 s defaults sit well clear of both.
Polling every 15 minutes, the extra seconds cost nothing.

## Project layout

| Path | Responsibility |
|---|---|
| `src/config.ts` | Zod schema, config loading, `NTFY_TOKEN` override |
| `src/logger.ts` | Structured JSON logging |
| `src/notifier.ts` | Ntfy client + HTTP header sanitisation |
| `src/availability.ts` | **Pure** — month arithmetic, cell parsing, calendar assertions |
| `src/selectors.ts` | **All** DOM knowledge — hook-class locators, month-lock |
| `src/scraper.ts` | Browser lifecycle + the ordered booking flow |
| `src/failureTracker.ts` | **Pure** — consecutive-failure counting |
| `src/runner.ts` | One check: scrape → parse → match → notify |
| `src/scheduler.ts` | Interval loop with jitter, abortable sleep |
| `src/index.ts` | Entrypoint, signal handling |
| `tests/fixtures/bookly-page.html` | Offline replica reproducing all three traps |

## Troubleshooting

Each failure logs an error `name`. Use it:

| `name` | Meaning | What to do |
|---|---|---|
| `MonthUnavailableError` | Month greyed out in the picker | Nothing — no slots that month |
| `MonthRevertedError` | Calendar snapped back to another month | Nothing — no slots that month |
| `SelectorError` | An element could not be found | The site changed. Fix `src/selectors.ts`, mirror it in the fixture, add a test |
| `CalendarParseError` *expected N found M* | Grid size ≠ requested month | Check `year`; then raise `monthLockHoldMs` |
| `CalendarParseError` *disagree* | `pointer-events-none` and `disabled` no longer agree | Bookly changed convention — re-measure before trusting results |
| `CalendarParseError` *duplicate day numbers* | Two months rendered at once | Narrow the calendar scope in `extractDayCells` |
| `CalendarParseError` *not present* | A configured day exceeds the month's length | Fix `days` |
| `TimeoutError` | A wait never satisfied | Raise `navigationTimeoutMs` |

## When the site changes

All DOM knowledge lives in `src/selectors.ts`, and the two class names the calendar logic
depends on are constants at the top of `src/availability.ts`.
`tests/fixtures/bookly-page.html` is an offline replica of the widget — **update it
alongside any selector change**, or the test suite stops being evidence of anything.

The original hand-captured instructions are in `xpath.txt`; `resources/PROMPT.md` records
the measured DOM facts and the reasoning behind each selector choice.

## Running it durably (Windows)

`npm start` is a foreground process. To survive logout/reboot, wrap it with
[NSSM](https://nssm.cc/) or a Task Scheduler entry set to "Run whether user is logged on
or not": action `node`, arguments `--import tsx src/index.ts`, working directory the
project root.

## Note

Be considerate: the default 15-minute interval with jitter is deliberate. Don't lower
`intervalSeconds` into the seconds range.
