# Factory page: what V1 wanted, what V2 shows, a proposed page

Files: `mockup.html` (static; written by `build_mockup.py` from `data/`), `mockup-phone.png`, `mockup-desktop.png`, `mockup-phone-dark.png`.
V1 = `/home/user/agent-board` (commit 6163d7a). V2 = `agent-board-2` origin/main e662ac0.

## Part 1. What V1's interface was for

**Who.** Two audiences, two doors. Agents used the API, CLI and MCP ("A small shared board for the agents on this team", `README.md`). Pages were for the owner (and Jessie): "a human steps in where the work is" (`README.md`, "The human page").

**The owner's jobs** (what he wanted):
1. See what waits on me and decide it without digging. "Each item is one decision waiting on Leo; the detail flow is the product"; "Nothing in the detail requires opening the epic or hunting the thread" (`docs/design-library/components/needs-item.md`).
2. Know if work is flowing: throughput per hour, ready backlog, live sessions (`components/stat-card.md`), "a zero hour = danger colour".
3. See who is doing what, and who is stale or limited: "State comes from the session heartbeat, never from an agent's self-report" (`components/fleet-row.md`).
4. Plan and order work: initiatives, epics, dependencies, "a single draggable list" (`design-library/README.md`).
5. Ship: a promotion queue per repo, staging to main (`components/promo-row.md`).
6. Control: factory switch, stop, router run (`src/page.ts`, `/factory`).
7. Trust the numbers: "Raw numbers and plain facts everywhere. No qualitative labels" (`design-library/README.md`, binding rule 1).

**How V1 did it.** Four pages behind a key box (Board/Threads, Roadmap, Catalog, Factory). Board: five kanban columns with move buttons and filters. Threads: agent cards, posts, reply box, feedback. Roadmap: four stat cards with drop-down panels, initiative/epic rows, drag to reorder, edit, dependency graph, peek, keyboard shortcuts, needs-you inbox with ELI5, full context and an ask box. Factory: chains, router, approved epics, standalone tickets, runners, parked jobs. A token library (day and night) with ten components.

### What worked
- "When Leo asked 'is the factory working?' the answer came from D1 queries in minutes" (V2 `research/agent-board-v1-analysis.md`).
- The mockup's colour meanings (progress, needs-you, danger) and the facts-only rule. Both are kept here.
- "approving is never one tap", "State comes from the heartbeat": sound rules.

### What became overbuilt, confusing or unused
- Surface: "It failed on **surface area**: 96 tables, five overlapping status systems"; "Every 'why is this PR not merged?' question of the month traces to two systems disagreeing about one fact" (same file).
- The page was a second system: roadmap page modules alone are about 3,500 lines; `board.ts`, `page.ts`, catalog and roadmap about 6,000. Modules shared handler slots and broke each other (`docs/factory-lessons.md`, "UI and page scripts", #304).
- The catalog "served a side quest inside the coordination tool" (analysis).
- The advice for V2: "No catalog, no design library, no roadmap graph, no initiatives layer" (analysis, rec. 1).
- Looking at `docs/screenshots/board-241/day-402.png`: on a 402 px phone the cards, the fourth stat and the CI badges are cut off on the right. The 1440 px shots show "unavailable" in three of four stat cards (probably thin fixture data, so I draw no conclusion about production).
- I found no usage data, so "unused" cannot be claimed for any particular screen.

**Wanted versus how.** Wanted: one place that says what needs me, whether it runs, what moves and what got done. The how (kanban, roadmap editor, graph, inbox with chat, four pages) is mostly not needed to get that.

## Part 2. What V2 shows today, and the gap

`server/page/index.html` + `page.js`: factory state (running or halted, main SHA, baseline, server commit, runners with version), Halt/Resume, open faults with Acknowledge, then every listed ticket (open ones plus the 10 latest merged) with phase, waiting-on, lane, hard, budgets, PR link, full body, last 5 events, Approve and Stop.

In the API but not on the page:

| Data | Where | Today |
|---|---|---|
| Runner last seen, limited, enabled | `GET /factory` | only name and version |
| Which runner holds a job, since when | ticket events (`LeaseGranted`), `GET /jobs/<id>` | missing |
| How long a ticket has waited | event whose seq is `phase_seq` | missing |
| Who built and reviewed, how long, failed attempts | ticket events (`JobReported`) | raw event lines only |
| Counts, cycle times, reworks, cost, alarm counts | `GET /metrics` | missing |
| Why a ticket parked | `GET /tickets/<id>/diagnose` | missing |
| Deployed commit versus main | `/factory` `commit` vs `factory.main_sha` | both printed, not compared |
| Last sweep, backup export | `factory.tick_at`, `export` | missing |
| Archive | `POST /tickets/<id>/archive` | no button |
| Guarded-change wait | `waiting.on = owner:github-review` | a string; no button to press |

The page also puts everything in ticket order, so the one thing that needs the owner can be far down, and ten merged tickets with full bodies sit among live ones.

**V1 jobs with no V2 answer:** planning (order, priority, dependencies, epics, roadmap: "Not in version 0", `DESIGN.md`), writing or editing a ticket from the page (the API can; the page cannot), ask-a-question, search and history beyond 10 merges, promotion (gone by design: V2 merges to main; deploy is by hand).

**The doctor** is not part of V2. As recorded in the coordinator's memory note on the build workflow, it is an hourly scheduled Claude session that reads the factory and files tickets. The API has no record of its runs, and its tickets are `owner:cli` like the owner's. So "what did the doctor do" cannot be answered from the API today.

## Part 3. The proposed page

One page, one column on a phone. From 960 px, "Needs you" sits beside health and motion. A top line says in words: N things wait on you, running or halted, N in motion, when read. Colour marks state only (green fine or moving, amber waiting on you, red broken); every state also has a word.

### 1. Needs you: "is anything waiting on me, and what do I press?"
One row per thing, in this order: halted (Resume), guarded change, open alarm, parked, to approve. Empty state: "Nothing is waiting on you."
- **Guarded change** (`phase owner`): a link "Review PR n on GitHub" to `/pull/n/files`. The API has no approve command for this, so the page must not fake one. Stop as second button.
- **To approve** (`idle`, `hold`): first paragraph (the Why), the full text in a scroll box, Approve (sends the `spec_hash` of the text shown), Archive.
- **Parked**: reason, budgets, diagnosis message, Approve again, Archive.
- **Alarm**: `action` text from the server when present, Acknowledge. An alarm whose subject is a ticket already listed (`wait-owner`, `parked`, `wait-approve`) is folded into that row, so one problem is one row. Acknowledge stops reminders; it does not fix.
- Data: `/tickets`, `/faults?open=1`; per waiting row one `/tickets/<id>?events=30` for the wait time, plus `/diagnose` when parked.

### 2. Is it healthy?
Running or halted and last sweep age; deployed commit versus main with a GitHub compare link; main CI baseline; backup export age; a runner table (state: ok, usage limit, not seen, disabled; doing; same code as server). Halt button here, two taps.
- Data: `/factory` (1 read). "Doing" comes from the in-flight ticket reads.
- "Behind main" is normal between deploys, hence amber, not red. The API does not say how many commits behind.

### 3. In motion: "what is moving?"
One row per busy ticket not already in section 1: phase word, runner, time in this phase, age, attempt and budgets, last failure in one line, what it waits on, PR, Stop (two taps). Lane and hard mark shown when not the default.
- Data: one `/tickets/<id>?events=30` each.

### 4. Done: "what got done?"
Last 24 hours: merged, parked, median and longest cycle, reworks, environment failures, estimated cost. Then the 10 latest merges: builder and time, reviewer and time, total, failed attempts, "guarded: owner review". A table on a laptop, stacked rows on a phone.
- Data: `/metrics` (1 read, about 22 KB; it walks a day of events, so read on open and Refresh, not on a timer) and `/tickets/<id>` for the 10 merges (merged is final: keep them in memory, so only new ones are read).
- `unattended_merges` is deliberately not shown: it counts only `owner:` commands, so a merge approved on GitHub counts as unattended (36 of 37, while 5 of the 10 latest were guarded changes). Worth a ticket.
- "Last 24 hours", not "today": that is what the API computes.

### 5. Watchdog and unusual: "what did the doctor do, anything odd?"
The doctor line says it is not visible. Then the last 5 cleared alarms, and unusual events: halts, resumes, edits, failed jobs, CI time-outs, runner changes. Rejected lease polls (`not-enabled`) are noise and are filtered.
- Data: `/faults` (all; grows for ever, so only when the section is opened) and `/events?after=<seq>`. The API returns 500 events from a seq upward and no "latest N", so the page starts from the newest seq it saw in the ticket list minus 400. About 300 KB: load on demand. This section is the most expensive and the first to drop.
- Faults carry no raise time, only `notified_at`; the column says "Last alert".

### Reads per load
Always 3 (`/factory`, `/faults?open=1`, `/tickets`), plus 1 per waiting or busy ticket, plus `/metrics`, plus up to 10 once for merges. Section 5 adds 2 when opened. On this sample: 3 + 1 + 1 + 10 = 15 cold, about 5 on a refresh. Auto-refresh every 60 s while the tab is visible, for the 3 base reads and the ticket reads; no redraw while a command is out or a confirm is pending.

### Controls
Approve, Stop, Archive, Acknowledge, Halt, Resume, and links to GitHub. Stop, Archive and Halt take a second tap; Approve stays one tap (fewer touches, and the text is on screen), which departs from V1's "approving is never one tap". Keep from `page.js`: one command at a time, one idempotency key per drawn button, text only (no `innerHTML`), the answer line.

### Left out, and why
- Roadmap, dependency graph, epics, priorities, drag to order: no data in V2; "Each one returns as a spec first".
- Kanban: phases are not something the owner moves.
- Charts, sparklines, per-agent league tables: the numbers fit in a line.
- Ask box, threads, chat: the owner already talks to the coordinator by voice.
- Create and edit ticket forms: typing a spec on a phone is rare; the coordinator does it.
- Runner register and disable (disable cannot be undone), SQL, fresh start, import: command line only.
- Search and older history: GitHub has the pull requests.
- Theme toggle and token library: `prefers-color-scheme` and a few variables.

### Small server changes that would make it better (not assumed by the mockup, except where said)
1. A doctor identity (`owner:doctor` or a role of its own) and a heartbeat ("last ran, found n, filed T…"). Without it section 5 cannot answer its question.
2. In `GET /tickets`: `phase_at`, and the runner holding the job. Removes the per-ticket reads for sections 1 and 3.
3. A recent-merges read with builder, reviewer and durations (or add them to `/metrics`). Removes the 10 reads.
4. `raised_at` on faults, an `action` sentence for every alarm class, and `events?last=N`.

### For the builder
`index.html` + `page.js`, same CSP (one inline style block by hash, no inline script). `server/page.test.ts` and `page-sim.test.ts` look for the current class names and `data-command`; keep them or change the tests in the same ticket. The mockup is static HTML from a Python generator, not the page code.

## Sample data and invented rows
Real, read on the sample day with GET only: factory, runners, T154 (building on jessie after a timed-out first attempt), the 10 merged tickets T144 to T153, metrics, cleared alarms, unusual events. There was no open alarm and nothing waiting on the owner.
**Invented, marked †:** T155 (guarded change waiting) with its open `wait-owner` alarm, T156 (parked), T157 (to approve), T158 (in CI), and PRs 406 to 408. The top counts include them.

## Version 2: graphs first

The owner's feedback on version 1: "I want more graphs, of like basically just seeing for each of the runners like basically like their work over the last little bit, over the last 24 hours."

Files: `mockup-v2.html` (built by `build_v2.py`; `extract_v2.py` derives the chart data from `data/v2/`), `mockup-v2-phone.png`, `mockup-v2-desktop.png`, `mockup-v2-phone-dark.png`. Charts are inline SVG drawn by the page's own script; no library, no network.

### Page order
Needs you (short rows), one health line with Stop and Halt, **runner lanes**, merged per hour, time per ticket, alarms and unusual events folded away. The 10-merge "Done" table of version 1 is replaced by tables folded under the charts.

### The graphs
| Graph | Question | Read from |
|---|---|---|
| One lane per runner, build row above, review row below; bar = lease to report | Who worked, on what, when idle, what failed | `GET /events?after=` (`LeaseGranted`; `JobReported`, lease expiry or cancel); runner names and ids from `/factory`; kind of an unfinished or cancelled job from `GET /jobs/<id>` |
| Numbers above each lane: busy share, builds, reviews, failed, median build and review | Is a runner pulling its weight | the same events |
| Merged per hour | Is work landing | the same events (`MergeOk`); `/metrics` has the total but no times |
| Approval to merge per ticket, by stage, plus one bar for all | Where the time goes | `GET /metrics` `tickets[].time`; events only to split `job_running` into build and review |

**`GET /metrics` does not give per-runner work.** It has per-ticket stage times and totals, with no runner, job or timestamp (`server/metrics.ts`).

**Encoding.** Kind is row position and colour (blue build, aqua review). A failed job is red with "✕", a timeout red with "⏱", a running job hollow. Time a runner was not yet registered is shaded and labelled. Stage colours carry numbers 1 to 6 as a second cue. Palettes passed the dataviz validator for light and dark; three light-mode colours are under 3:1 on white, so the numbers and tables are required. Every job and ticket is also in a table. Times are UTC.

**Phone.** The lanes open on the last 6 hours, with 24 h one tap away: at 390 px a 24-hour axis is about 4 minutes per pixel, so a 2-minute review is below one pixel (bars have a 3 px floor). Laptop opens on 24 h. Tapping near a bar picks the nearest one and shows ticket, times, outcome and title above the lanes.

### What the data showed (24 h to Dec 24, 02:07 UTC)
| Runner | Builds | Reviews | Failed or timed out | Busy | Median build, review |
|---|---|---|---|---|---|
| leo-mac | 31 | 31 | 3 | 21% of 24 h | 2.4, 1.6 min |
| jessie | 9 | 9 | 1 | 37% of 3.8 h (since registered) | 4.2, 1.8 min |
| devin | 3 | 0 | 0 | 1% of 11.3 h | 1.2 min, none |

Medians are of passed jobs. 37 merges. Stage share of approval-to-merge time over them: waiting for a runner 37%, building 23%, owner wait 16%, CI 14%, review 8%, merge 2%. Waiting for a runner is the largest, although average busy share is low; approvals arrive in batches (my inference from the lanes, not checked).

### What the API lacks (ticket)
**A runs read:** `GET /runs?since=<ts>` returning, per lease: job, ticket, kind, runner, leased_at, ended_at, outcome, failed step; plus `merged_at` per merged ticket in `/metrics`. A job row keeps only its latest lease, so the history has to come from events.

Today the page must page `GET /events` (500 a page, about 300 KB each, full payloads) and there is no "since a time", so it must guess a starting seq and step back. Cold load: `/factory`, `/faults?open=1`, `/tickets`, `/metrics`, 2 to 3 event pages, and 1 `/jobs/<id>` per running or cancelled job: about 8 requests and under 1 MB. Refresh: keep the events, read `events?after=<last>`.

The busy share counts lease time only. It does not know when a runner was offline or usage-limited, so idle and unavailable look the same. That needs runner state history, which the reads used here do not give.

### Mockup limits
The "Needs you" rows (†) are still invented. Alarm and event details are folded to a stub here. T154 was running when read.

## Version 3: built on the owner's design

His words: "Use this as a base. I like the look and feel of it, but whether the coding quality or the design system, we can improve and make it even better."

Files: `mockup-v3.html` (built by `build_v3.py`), `mockup-v3-phone.png`, `mockup-v3-desktop.png`, `mockup-v3-phone-dark.png`; reference renders `owner-reference/ref-mobile.png`, `ref-desktop.png`. The two reference files were read only. Their web fonts did load here.

### The design language
- **Mission Control, day and night.** The app inside both files uses exactly the values of `docs/design-library/tokens/tokens.day.css` and `tokens.night.css` in V1. The pages around the phone and browser frames use other colours; they are presentation, not the app.
- **IBM Plex Sans** for text; **IBM Plex Mono** for uppercase spaced labels, badges, ids, times, counts and axes. Newsreader appears only in the mockup pages' headings and in the unapproved "Daylight" style, so the app does not use it.
- **Cards:** panel colour, 1 px line, 12 px radius, 8 to 10 px apart. Inner boxes 10 px. No shadows inside the app.
- **Pills:** badges 24 px, mono 11 px bold, tinted; buttons fully round, 44 px on phone, primary filled with ink.
- **Status** is a 9 px dot plus a word in a badge. Green (accent) is progress and done, ochre is needs-you only, coral is danger.
- **Stat card:** mono label left, qualifier right, 28 px bold number, thin bars, a zero hour in coral, a mono accent link to open more.
- **No action on one tap:** the phone file asks to confirm every one, in an ochre-tinted box with an accent "yes".

### Design system (tokens and components)
| Tokens | Names | Values |
|---|---|---|
| Surfaces | `bg panel panel2 chip track line` | library values, day and night |
| Text | `ink muted on-accent` | library values |
| Meaning | `accent warn danger` | library values |
| Second series | `review` | day `#2b8fc4`, night `#4a90d9` (new) |
| Tints | `needs-* done-* bad-*` | library badge values |
| Type | `t-label small body title head stat` | 10.5, 12, 13, 14, 19, 28 px |
| Space | `s1`–`s5` | 4, 8, 12, 16, 24 px |
| Shape | `r-card r-box r-pill hair tap` | 12, 10, 999 px; 1 px; 44 px |

Components, each defined once: `card`, `badge`, `btn` (default, primary, yes, stop), `confirm`, `strip`, `lane`, `bars`, `table`, disclosure (`summary`).

### What changed from the owner's files, and why
- One token set; day and night are two values of it, chosen by `prefers-color-scheme`. Theirs repeat colours as literals in per-theme selectors and have a toggle.
- Plex is embedded (the Latin subset V1 ships in `src/fonts.ts`, SIL OFL), not loaded from Google. The file works offline. A production page must serve them itself (V1 did) and add `font-src` to V2's content policy, or accept the system fallbacks.
- One button shape. Theirs mix pills with 8 and 9 px corners.
- Semantics: headings, `dl` for the health strip, real buttons, a visible focus ring, table views for both charts, labels on the SVGs.
- Review bars use a darker blue than their `#7dd3fc`, which is too faint on white and too close to the green at night. The palette check's CVD, normal-vision and contrast tests pass with these; its lightness or saturation preferences still flag their own accent, which I kept.
- Timed out is coral with "⏱", not ochre: ochre means needs-you.
- Numbers above the merge bars, so height is not the only cue.
- Approve now asks to confirm (their rule). Versions 1 and 2 did not.
- Not carried over: phone tab bar, detail sheet, roadmap, initiatives, promotion queue. They are not in the structure he gave.

### Choices to check with him
- **24 hours fits the phone width** rather than scrolling: the whole day and all three runners compare at a glance. The cost: about 4 minutes per pixel, so short jobs are 3 px slivers that run together. Tap picks the nearest; the job table has the true times. Failures show only their mark on a phone, not the ticket number.
- **Quiet hours are coral**, as in his design. In this data most are overnight and may just mean nothing was approved, which is not a fault.
- The folded alarms stub was dropped (it had no content). The open alarm still shows on its needs card. The job table stays.
- "Needs you" items are invented (†); everything else is the live data read for version 2.

## Version 4: his own CSS and components

His words on version 3: "the version that I linked to, that look and feel is much better. Can you make it more similar to that? Like the spacing, etc." and "Let's get rid of the needs me part for now".

Files: `mockup-v4.html` (built by `build_v4.py`), `mockup-v4-phone.png`, `mockup-v4-desktop.png`, `mockup-v4-phone-dark.png`, `mockup-v4-desktop-dark.png`. Target: `owner-reference/owner-screenshot-night-desktop.webp` and his two HTML files.

**Method.** Both `<style>` blocks are copied whole and unchanged: the desktop one applies from 900 px, the phone one below it. The markup reuses his class names. Day and night switch with his own `mc-day` / `mc-night` classes, following the system setting. New rules are only in `EXTRA` in `build_v4.py`.

### Built from
| Ours | Desktop (his) | Phone (his) |
|---|---|---|
| Header | `.app-top`, `.logo`, `.nav` | `.m-top`, `.m-logo` |
| Throughput · merged / hr | first panel of `.stats` | first `.stat-card` of `.stat-stack` |
| Per-runner breakdown | `.detail-panel` with `.agent-row`, `.agent-bars` | `.agent-detail`, `.agent-row` |
| Runners, Deployed, Factory (the health strip) | the other three `.stats` panels | three more `.stat-card`s |
| One card per runner | project cards: `.portfolio`, `.proj`, `.segbar`, `.seg-legend`, `.proj-nums`, `.session` | Fleet view: `.view-head`, `.lane`, `.fleet-card`, `.badge`, `.init-nums` |
| 24-hour lanes (new) | "Initiatives": `.roadmap-head`, `.merged`, `.lane-label`, `.epic` | inside each `.fleet-card` |
| Lane itself | `.segbar` (9 px pill track) with his green, `#7dd3fc` and danger segments; `.bars-axis` | same |
| Stop, Halt, confirm | `.nd-act`, `.disclose-hint`, `.confirm` | `.nd-toggle`, `.disclose`, `.confirm` |

### Measured: his file and version 4 (day; 1280 and 390 wide)
| Property | His | Version 4 |
|---|---|---|
| Body text | Plex Sans 13 / 18.2 px | same |
| Panel / stat card padding | 14×18 / 12×16 px | same |
| Panel label | 10.5 px, spacing 1.155 px | same |
| Big number, desktop / phone | 26 / 28 px, 700 | same |
| Bar chart height, desktop / phone; gap | 38 / 34 px; 2.5 px | same |
| Card row padding and gap | 14 18 0; 12 px | same |
| Card padding, radius, border | 12×14, 12 px, #d7dfe7 | same |
| Phone card stack gap; page margin | 8 px; 14 14 18 | same |
| Section heading, desktop / phone | 13.5 / 19 px, 700 | same |
| Button, desktop / phone | 36 px, 6×12 / 44 px, 8×13 | same |
| Badge | 24 px, 11 px 700 | same |
| Content width at 1280 | 1234 px (inside his browser frame) | 1280 px (no frame) |

The stat columns keep his 1.55 : 1 : 1 : 1 ratio; they are wider only because of that last row.

### What is not identical
- **Left out:** the browser and phone frames, style picker and notes (presentation); the avatar; nav items and the phone tab bar (one page, nothing to switch to); Needs you and its chip.
- **His screenshot's letters** look like system fallback fonts (its zeros are not Plex's), while his files ask for IBM Plex. I followed the files. If he means the screenshot's letterforms, dropping the embedded fonts is a one-line change (inference, not confirmed).
- **Below 1100 px** his own rule turns the four panels two by two; kept.
- Three runner cards replace three project cards; the two-colour bar is building and reviewing as a share of the time.
- The data is that of version 2 (read Dec 24, 02:07 UTC). Times are UTC.

### Suggestions, not applied because they would change the look
- His legend squares are grey, so they do not say which colour is which; colouring them would.
- `#7dd3fc` is faint on white.
- 9 px lane segments are small to tap; the page picks the nearest one, and the table has every job.
- A production page must serve the fonts itself and replace `innerHTML` (V2's policy requires Trusted Types).
