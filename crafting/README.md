# PoE2 crafting

Set up by Claude on 2026-12-24 at Leo's request. The knowledge base is the "PoE2 crafting playbook" doc; this folder holds the tools.

The copy that runs is `~/poe2-crafting` on Leo's Mac, imported here on 2026-12-31. A merge here does not change that copy: it has to be copied over. `monitor/data/` (the saved listings, which hold seller names) and one-off research files are not in this repository, so `research/rank.py` needs the Mac's data to rank anything.

Tests, in each of `calculator/`, `rules/`, `strategies/` and `tests/` (the monitor and research scripts): `python3 -m unittest`.

## monitor/ : listing monitor

Measures which crafted items actually sell. It tracks 54 craft hypotheses (trade searches for instant-buyout listings) and, for each one, follows a sample of its 20 cheapest listings, looking ten of them up at each check to see which are gone.

**Sold or relisted.** A listing that disappears counts as sold unless the same item (same base, item level and mods) is listed again by the same seller. The monitor records each listing's seller (since midday 2026-12-25), and at the end of each run it checks up to four of the dearest gone listings with a search restricted to their seller, three hours or more after they went. The dashboard shows `gone: relisted, sold (checked)` for every search, and `sold?` in its log means the seller has not been checked yet, or has more than ten listings of that base and the ten looked up did not include the item. The seller search has no stat filters (the site refuses searches with more than about seven), only the category, the base and the seller.

**Ranking file.** After every run the monitor runs `research/rank.py`, which rewrites `ranking.txt` in this folder from the saved data (no trade requests): first the crafts that have a cost model, then every search ordered by how fast its followed listings sell. Run `python3 research/rank.py` to rebuild it by hand. If `monitor/data/notify_ranking_on` holds a date, the first run after 09:00 on that date shows one macOS notification and deletes the file.

- `monitor/poe2_monitor.py` is the script. The hypotheses are the `HYP` list near the top; add a line to track another item.
- `monitor/data/summary.txt` is the dashboard, rewritten after every run. Older copies are in `monitor/data/summaries/`.
- `monitor/data/run.log` shows each run and any rate-limit back-offs.
- Each run checks one of four rotating groups (14 hypotheses), so every hypothesis is checked about every three and a half hours.

It only reads public listings. It does not log in, message anyone or buy anything.

It shares the trade site's request limit with your own trade browsing, because the limit is per internet address. The site blocks well below the limits it advertises, so do not speed this up: it makes one lookup every 45 seconds and at most 26 per run (a pace that ran clean all night; a faster pace was blocked on 2026-12-25). It reads the site's own lookup counter after every lookup and stops looking up for the run as soon as it sees lookups that are not its own (you browsing trade). It stops a run immediately if the site says the limit was exceeded.

### Schedule

macOS starts it 30 minutes after the previous run ends (a run takes 15 to 30 minutes) through a launch agent:
`~/Library/LaunchAgents/local.poe2-listing-monitor.plist`

Pause without removing it (runs are skipped while this file exists):

```bash
touch ~/poe2-crafting/monitor/data/PAUSE
```

Resume:

```bash
rm ~/poe2-crafting/monitor/data/PAUSE
```

Remove the schedule completely:

```bash
launchctl bootout gui/501/local.poe2-listing-monitor
```

```bash
rm ~/Library/LaunchAgents/local.poe2-listing-monitor.plist
```

Run by hand:

```bash
python3 ~/poe2-crafting/monitor/poe2_monitor.py
```

Other modes: `--all` checks every hypothesis (about 40 minutes), `--report` rewrites the dashboard without any requests, `--validate` checks that the site accepts each search.

## research/

- `amulet_hedonic.py`: fits what each mod adds to the price of a +4 Melee amulet from the monitor's saved listings (no requests); writes `amulet_hedonic.json`.
- `amulet_sim.py` with `amulet_pool.json`: simulates the +4 Melee amulet craft on a cheap fractured base and prices each result with those multipliers. Currency prices are hard-coded with their date: re-pull them first.
- `rank.py`: rebuilds `../ranking.txt` (see above). It plays the two stored glove strategies and takes the amulet's cost from the calculator, and prints every price with its date. Without a base or currency price from today or yesterday it leaves out the cost and the profit and says why. `--prices DATE` looks back at one day's prices. The amulet's sale is a simulation, so it gets no profit.
- `glove_sales.py`: fits the gloves' sale prices to the monitor's saved listings, for the price files in `strategies/prices/`.

## calculator/ : exact craft costs

`calculator/` works out the exact cost and results of the gloves and the amulet from saved Craft of Exile weights and saved prices. Run `cd ~/poe2-crafting/calculator && python3 -m poecalc`. Its own README says what was checked against Craft of Exile and what is still a guess. `research/rank.py` takes the amulet's cost from it.

## rules/ : what every currency may do

`rules/` holds the crafting rules as tables: the 744 currency names, what each click does, what it needs and what changes that. One checker reads them. Give it an item, a currency and omens, and it answers yes, no with the reason, or unsure. Run `cd ~/poe2-crafting/rules && python3 -m poerules Omen of Light` to see one currency. Its tests compare it with `calculator/`, so keep the two folders side by side.

## strategies/ : crafts as step tables

`strategies/` holds crafts as fixed steps, with prices kept apart as dated files. Run `cd ~/poe2-crafting/strategies && python3 -m poestrat` for the melee crit gloves, or add `--base 8 --scrap 1` for today's prices. It uses `calculator/` for the odds and `rules/` to check every click, so keep the three folders side by side.
