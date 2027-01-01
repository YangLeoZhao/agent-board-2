# poestrat

Crafting strategies as plain tables, played click by click to the exact expected cost, results and profit. The rules checker (`../rules`) must
say yes to every click, and the calculator (`../calculator`) gives its odds. Same tables, same prices, same answer.

    python3 -m poestrat                          the melee crit gloves, newest prices
    python3 -m poestrat projectile-spirit-amulet
    python3 -m poestrat --base 8 --scrap 1       with today's price for the base and the scraps, in div
    python3 -m poestrat.routes                   several routes to the gloves, ranked by profit, half a minute
    python3 -m poestrat.planner brief melee-crit-gloves     what an LLM needs to propose routes itself, see below
    python3 -m unittest                          all checks, about seven minutes; test classes can run side by side

Plain Python 3.9 or newer, nothing to install, no network. The design: https://claude.ai/artifact/8PiKXYr4fVQdUMgXtw5sEK

## What is stored and what is looked up

| Where | What | Changes |
| --- | --- | --- |
| `data/openings/NAME.csv`, `data/finishes/NAME.csv` | the shared steps, with `{places}` for what differs. Read from the top, opening first: the first row that fits the item gives the click, then read again | when the shared steps change |
| `data/STRATEGY/steps.csv` | only for a craft with steps no finish has; they come after the finish | when the craft changes |
| `data/STRATEGY/mods.csv` | names for mods, with the worst tier that still counts: `top flat` is T2 or better | when the cut-offs change |
| `data/STRATEGY/strategy.json` | item kind and level, the item to buy, the opening and the finish with what goes in their places, the mods that set the sale price | rarely |
| `data/openings/NAME.md`, `data/finishes/NAME.md` | what the pattern does and what goes in each place, for the planner's brief | with the pattern |
| `targets/NAME.json` | an item to plan: kind, level, must-have mods, who approved them | when the must-haves change |
| `plans/TARGET/PLAN.json` | routes an LLM proposed, with their reasons, scores and refusals | never, a new plan is a new file |
| `prices/STRATEGY/DATE.json` | base, scrap and sale prices, each with its source | every time they are looked up |
| `../calculator/data/prices/DATE.json` | currency prices | every time they are looked up |

A strategy never holds a price or a chance; a test looks for them. A new price is a new dated file, so old answers can be repeated.

## Writing steps

- `when`: conditions joined by `;`, all must hold. Each counts mods: `mods`, `prefixes`, `suffixes` or a name from `mods.csv`, if wanted after
  `fractured`, `desecrated`, `crafted` or `unrevealed`. Compare with `=`, `<`, `>`, `<=`, `>=`. Also `rarity = magic`.
- `use`: a currency, or `reveal` for the Well of Souls. `omens`: joined by `+`.
- `choose`: only on a reveal, names from the best down: `top flat > good flat`. Within a name the better tier is taken.
  With Omen of Abyssal Echoes, options that fit no name are rerolled once. `top flat > reroll > good flat` also rerolls when only a good flat is
  offered, and takes a good flat only from the new options. The reroll is a full fresh look: it can offer nothing again.
- `end`: `done` is a finished item, `scrap` is sold for scraps and a new base is bought. A row can click once more and then end.

## Openings and finishes

A new item needs no steps of its own: name its mods in `mods.csv`, pick an opening and a finish, and fill in their places.
`tests/tables/ring` does that for a made-up ring.

**Opening `fracture-and-swap`**: buy a magic item with the key mod, fill it to four mods, fracture, sell a miss for scraps. On a hit, annul to two
mods, Chaos for the second mod, then Exalt a throwaway mod and swap it for an essence mod with a Crystallisation omen. It leaves three mods.

| Place | Melee crit gloves | Projectile spirit amulet |
| --- | --- | --- |
| `key` | crit chance | +3 Projectile |
| `second` | +2 Melee | T1 spirit |
| `swapped in` | crit damage, Essence of Hysteria | global defences, Perfect Essence of Enhancement |
| `side` thrown away | prefix, Sinistral omens | suffix, Dextral omens |

| Finish | Fits when the opening leaves | What it does | Used by |
| --- | --- | --- | --- |
| `slam-then-bone` | three mods on one side, none on the other | double slam the empty side, desecrate the third, Omen of Light on a miss | gloves |
| `bone-then-slam` | two mods on one side, one on the other | desecrate the side with two, then slam the other until both are good | amulet |

A finish that does not fit is refused: no row fits the item, or the rules checker says no.

## Comparing routes

A route is a stored strategy with changes. `routes/NAME.json` holds the strategy, what every finished item must have, and the routes:

| Key | What it changes |
| --- | --- |
| `name`, `why` | nothing: its name and the reason to try it, both needed |
| `start` | the mod on the base; its price must be under `other bases` in the price file |
| `opening`, `finish` | with a `name`, another one, all places filled in; without, only the places given |
| `tiers` | a cut-off in `mods.csv`, but never one of the target's |
| `change`, `drop`, `add` | steps after the opening, to try by hand what no finish does yet |

- A route is refused, with the reason, when a click breaks a rule, when it can finish an item that is not the target, or when its base has no price.
- They are ranked by profit per finished item. The ranking is repeated with sales 25% lower; if another route wins then, it says too close to call.
- No winner when nothing makes a profit, or when some result has no sale price.
- "Best" means best of the routes tried. The design: https://claude.ai/artifact/HHFtRff36Hcrri6nTCQnpN

## Letting an LLM propose the routes

The code never calls an LLM. A Claude that sees nothing but the brief writes the answer to a file:

    python3 -m poestrat.planner brief TARGET                       hand this to a fresh Claude
    python3 -m poestrat.planner score TARGET PLAN ROUTES.json      score its answer, up to 8 routes; hand it the result
    python3 -m poestrat.planner score TARGET PLAN ROUTES2.json     the second and last round
    python3 -m poestrat.planner again TARGET PLAN                  the same routes at the newest prices, no LLM

- A route holds `name`, `why`, `start`, `names`, `opening` and `finish`, and nothing else. `names` are its own cut-offs. It cannot write steps, change
  the target's mods or state a price.
- The first round must try more than one base when more than one has a price.
- Both rounds use the prices of the first. The plan keeps every route, refused ones with the reason.
- A target needs `approved` filled in, or nothing is planned or priced.
- The price file is `prices/TARGET/DATE.json`; `mod` under `base` says which must-have mod that base has.

## Rules for the code

1. A click the rules checker does not say yes to stops the run. "Unsure" stops it too.
2. No currency is named in the code that reads strategies and prices. What the player cannot play yet is refused by name, never guessed.
3. Items are counted as one only when nothing can tell them apart; a test compares with every item kept apart.
4. Every row of a stored strategy must matter: the test takes each out in turn.
5. No network, no clock and no chance in `poestrat/`.

## What was checked

- The calculator's own glove plan, which is code and was compared with Craft of Exile, written as a table: same clicks, uses and results to 6 decimals.
- Leo's gloves against the design trial, separate code: 233 div cost, 387 sale, 154 profit at the same prices.
- 12 wrong tables are refused for the right reason, and 21 that cannot be read.
- Splitting the steps into openings and finishes left every row of both crafts and all 11 glove routes the same.
- The 11 glove routes against the design trial, separate code: same cost, sale, profit and order at two dates' prices.
- The Abyssal Echoes reroll against the three options counted by hand, and three planned routes against the trials' separate code.
- A fresh Claude with only the brief, 2026-12-31: 16 routes, none refused, and in its second round it found the route that rerolls below T2 (76.9 profit).
- The amulet has no second source. Its bases, reveals and Chaos count agree with a calculation by hand, and every click passes the rules checker.

## What it does not do yet

- Work out the best cut-offs for today's prices. They are what `mods.csv` and the steps say, or a route's changes.
- Plan an item whose mods fit no opening and finish; it needs a new pattern first.
- The spread of costs: it gives the average per glove, not the chance that one glove loses money.
- Whittling, Vaal Orbs, catalysts, sockets, runes, other bones than Ancient, lord omens, homogenising omens and Putrefaction inside a strategy.
- Sockets: the gloves need two on the base, and no step here touches them, so nothing checks them.
