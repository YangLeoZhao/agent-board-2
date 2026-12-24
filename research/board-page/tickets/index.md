# The owner's page: 12 tickets

Read at main `e662ac0`; live factory read 2026-12-24 (GET `/factory`, `/metrics`, `/tickets`, `/faults` only).
A complete prototype was built and run in a throwaway worktree. It is in `prototype/` with screenshots; the CSS in the tickets is cut from it, so the parts fit together. It is a reference for reviewing, not something a builder sees.

## Order

| # | Ticket | After | Files |
|---|---|---|---|
| 01 | `GET /day`: every job with runner, times, outcome | - | `server/day.ts`, `owner.ts` |
| 02 | `GET /day`: sums per runner, and since when it could work | 01 | same |
| 03 | `GET /day`: merges per hour | 02 | same |
| 04 | Fonts served by the factory | - | `server/page/fonts.ts`, `page.ts` |
| 05 | New page at `/board`: status line, Needs-you slot, test harness | 02, 04 | `board.html`, `page.ts`, `server/test/board.ts`, `package.json` |
| 06 | Runner card: now, busy bar, numbers | 05 | `board.html` |
| 07 | Timeline, hatching, axis | 06 | `board.html` |
| 08 | Tap to inspect, density strip | 07 | `board.html` |
| 09 | Throughput panel | 08, 03 | `board.html` |
| 10 | Health panel | 09 | `board.html` |
| 11 | Laptop layout and real-browser test | 10 | `board.html`, `board-browser.test.ts` |
| 12 | New page at `/`, old one at `/work` | 11 | `page.ts`, `board.html`, `page.test.ts`, `DESIGN.md` |

Parallel: 04 beside 01, 02 or 03; and 03 beside 05 to 08. Everything from 05 on edits `board.html`, so one at a time ("after" means merged). `/` is unchanged until 12. No ticket touches a guarded path.

## What the page is today

- `server/page.ts` serves `/` (`page/index.html`, 1.5 KB) and `/page.js` (8 KB) as bundled text, to anyone, under a strict content policy; data comes through the owner's door.
- It reads `/factory`, `/faults?open=1`, `/tickets` and one `/tickets/<id>` per ticket. It has the only browser buttons for approve, stop, halt, resume and acknowledge.
- Tests: `server/page.test.ts` and `server/page-sim.test.ts` (Chromium), `server/worker.test.ts` and `server/deploy.test.ts` (no browser).
- `DESIGN.md:137` lists "dashboards" as not in version 0, each returning "as a spec first". This page only reads and has no state transition, so there is nothing to specify; ticket 12 takes the word out.

## Data: what exists

| Need | Today |
|---|---|
| Running or halted, time | Exists: `server/owner.ts:232` (`/factory`) |
| Alarm count | Exists: `server/owner.ts:252` (`/faults?open=1`) |
| Jobs with runner, start, end, outcome | **New (01).** There is a `jobs` table (`schema.sql:158`), but an ended job loses its runner (`schema.sql:182`) and lease time (`core/step.ts:438`). The event log has all of it, reached by the index `ticket_events` (`schema.sql:252`) |
| Runner's current job, busy time | **New (02)**, from the same events |
| Runner seen, enabled, limited | Exists: `schema.sql:226`, `owner.ts:239` |
| When a runner was added | **New (02)**: not in the table; its `RunnerRegistered` event has it |
| When a runner was offline | Not recorded; only the last time seen |
| Merges per hour | **New (03)**: `/metrics` (`owner.ts:153`, `:256`) has only the day's total |
| Deployed commit | Exists: `owner.ts:246` |
| Main's head | Exists: `factory.main_sha` (`schema.sql:21`). The design calls it missing; it is not |
| Main's CI | Exists: `baseline` for `baseline_sha` (`schema.sql:23`); valid only when that is main's head |
| Deploy time, commits behind, CI finish time, check names | Not recorded |
| Doctor | Does not exist |

## Substitutions

- `#404` becomes `T404`; `#` is kept for pull requests, shown beside it.
- "CLAUDE · MAC", "CLOUD · CREDITS" become what the runner can do: "BUILDS FACTORY · REVIEWS", "BUILDS DEVIN".
- "credits low" becomes "paused: usage limit", from `limited`. Devin's credits are not known.
- "of 3.8 h online" becomes "of 3.8 h since added": time offline counts as idle.
- A timeout is a failed job that lasted at least its wall limit. A job that fails for another reason in the last seconds would be shown as a timeout. A vanished runner (`lost`) is striped too; a job the owner stopped is grey and not a failure.
- "Behind by N" becomes a link to GitHub's list of the commits. "deployed 21:02" is dropped.
- "finished 21:05" becomes "as recorded 20:28". Main is read only while a ticket is moving (`server/observer.ts:91`), so with an idle factory main's commit and CI can be hours old, and a push made then is not seen.
- "Toronto time" becomes the viewer's own time zone.
- Merges are the factory's own; a change merged outside it is not counted.

## Limits a builder meets

- Change limit: 60 files, 400,000 bytes (`factory.config.json`). The largest is 04, about 110 KB.
- Tickets 05 to 12 change files that are not `.ts`, so each names its narrow checks. 01 to 04 are plain `.ts`: `--changed` took 8 to 40 seconds here.
- **The sandbox has no browser** (`runner/lima/provision-image.sh`), so existing page tests are skipped there. Hence happy-dom, a new development-only dependency (05), and one browser test with its full code in 11, which passed here on the prototype.
- A new `.js` or font file needs a rule in the guarded `wrangler.toml`. Avoided: the script is inside the HTML, the fonts are base64 in a `.ts` file.
- An existing test, `server/owner.test.ts` "the factory, the faults, and the events after a seq, a page at a time", exceeded its 5 s limit in 2 of 4 `--changed` runs here, once on main with only a comment added. 01 to 03 warn the builder. It deserves its own ticket first.

## How the design reaches a builder

Only through the ticket's text. The runner copies one checkout into the sandbox with a throwaway `.git` (`runner/job.ts`, `keepBuild`), and the network allows only Anthropic and the npm registry (`runner/lima/allowed-hosts.txt`), so a build cannot fetch another branch. No reference file has to be merged.

The design file does **not** embed its fonts: it names `assets/fonts/*.woff2`, which are not on the branch. Ticket 04 takes the same families from npm, with hashes.

## Checked by running

- 01 to 03: the gap confirmed, a prototype read and test written. The tests passed. They failed when jobs ended before the window were kept, `Expire` ignored, no length compared, time counted from before the window, `since` ignored, or the running job left out. The planted fault of 03 (dropping `from`) was not caught by my shorter test; its ticket names the case that catches it, which I did not run.
- Cost: with 30,000 older events, 4 statements and no table scan.
- The whole page in Chromium at 320, 390 and 1280 px, under its content policy: no error, no sideways overflow, all three fonts loaded.
- 12: with the paths swapped, the page, worker and deploy tests pass.
- Not checked: any ticket built by an agent, the planted faults of 04 to 12, arm64, Safari on a phone.

## Questions for the owner

1. The new page has no buttons. May the old page stay at `/work`, with a link, until "Needs you" is designed? (Assumed: yes.)
2. Quiet hours are coral even when nothing was approved, for example overnight. Keep that? (Assumed: yes, as designed.)
3. Each card first shows the runner's latest failure, not the day's first as in the design. All right? (Assumed: yes.)
4. Should the factory start recording when a runner goes offline, so that the page can tell "offline" from "nothing to do"? (Assumed: not now. It is a change to the guarded core.)

## Changes to the design

Made in the tickets:
- A tap picks the nearest job in the half that was tapped: a 3 px mark cannot be hit by a thumb. One Tab stop per timeline, then arrows, instead of about sixty.
- Hour labels stand at their true places. The design puts "21:00" where the window starts at 21:07, and spaces the rest evenly.
- Devin's card is hatched before it was added; the design shows a full day.
- "deployed ≠ main" is not coral: it is normal between deploys, and true now (`243d398` against `e662ac0`).

Suggested, not made:
- `--faint` text is hard to read at 9 to 10 px: contrast 3.4 at night and 3.0 by day, where 4.5 is the usual minimum. Using `--muted` (6.8 and 5.6) for the axis and labels is a one-word change per rule. Coral text by day is 4.0.
