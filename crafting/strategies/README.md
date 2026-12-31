# poestrat

Crafting strategies as plain tables, played click by click to the exact expected cost, results and profit. The rules checker (`../rules`) must
say yes to every click, and the calculator (`../calculator`) gives its odds. Same tables, same prices, same answer.

    python3 -m poestrat                          the melee crit gloves, newest prices
    python3 -m poestrat projectile-spirit-amulet
    python3 -m poestrat --base 8 --scrap 1       with today's price for the base and the scraps, in div
    python3 -m unittest                          all checks, about five minutes

Plain Python 3.9 or newer, nothing to install, no network. The design: https://claude.ai/artifact/8PiKXYr4fVQdUMgXtw5sEK

## What is stored and what is looked up

| Where | What | Changes |
| --- | --- | --- |
| `data/patterns/PATTERN.csv` | steps that several crafts share, with `{places}` for what differs | when the shared steps change |
| `data/STRATEGY/steps.csv` | the craft's own steps, after those of its pattern, read from the top: the first row that fits the item gives the click, then read again | when the craft changes |
| `data/STRATEGY/mods.csv` | names for mods, with the worst tier that still counts: `top flat` is T2 or better | when the cut-offs change |
| `data/STRATEGY/strategy.json` | item kind and level, the item to buy, the pattern and what goes in its places, the mods that set the sale price | rarely |
| `prices/STRATEGY/DATE.json` | base, scrap and sale prices, each with its source | every time they are looked up |
| `../calculator/data/prices/DATE.json` | currency prices | every time they are looked up |

A strategy never holds a price or a chance; a test looks for them. A new price is a new dated file, so old answers can be repeated.

## Writing steps

- `when`: conditions joined by `;`, all must hold. Each counts mods: `mods`, `prefixes`, `suffixes` or a name from `mods.csv`, if wanted after
  `fractured`, `desecrated`, `crafted` or `unrevealed`. Compare with `=`, `<`, `>`, `<=`, `>=`. Also `rarity = magic`.
- `use`: a currency, or `reveal` for the Well of Souls. `omens`: joined by `+`.
- `choose`: only on a reveal, names from the best down: `top flat > good flat`. Within a name the better tier is taken.
  With Omen of Abyssal Echoes, options that fit no name are rerolled once.
- `end`: `done` is a finished item, `scrap` is sold for scraps and a new base is bought. A row can click once more and then end.

## The pattern both crafts follow

`fracture-and-swap`: buy a magic item with the key mod, fill it to four mods, fracture, sell a miss for scraps. On a hit, annul to two mods, Chaos for
the second mod, then Exalt a throwaway mod and swap it for an essence mod with a Crystallisation omen.

| Place | Melee crit gloves | Projectile spirit amulet |
| --- | --- | --- |
| `key` | crit chance | +3 Projectile |
| `second` | +2 Melee | T1 spirit |
| `swapped in` | crit damage, Essence of Hysteria | global defences, Perfect Essence of Enhancement |
| `side` thrown away | prefix, Sinistral omens | suffix, Dextral omens |

## Rules for the code

1. A click the rules checker does not say yes to stops the run. "Unsure" stops it too.
2. No currency is named in the code that reads strategies and prices. What the player cannot play yet is refused by name, never guessed.
3. Items are counted as one only when nothing can tell them apart; a test compares with every item kept apart.
4. Every row of a stored strategy must matter: the test takes each out in turn.
5. No network, no clock and no chance in `poestrat/`.

## What was checked

- The calculator's own glove plan, which is code and was compared with Craft of Exile, written as a table: same clicks, uses and results to 6 decimals.
- Leo's gloves against the design trial, separate code: 233 div cost, 387 sale, 154 profit at the same prices.
- 11 wrong tables are refused for the right reason, and 17 that cannot be read.
- The gloves give the same numbers from the pattern as from the full table they were first written in.
- The amulet has no second source. Its bases, reveals and Chaos count agree with a calculation by hand, and every click passes the rules checker.

## What it does not do yet

- Work out the best cut-offs for today's prices. They are what `mods.csv` and the steps say.
- The spread of costs: it gives the average per glove, not the chance that one glove loses money.
- Whittling, Vaal Orbs, catalysts, sockets, runes, other bones than Ancient, lord omens, homogenising omens and Putrefaction inside a strategy.
- Sockets: the gloves need two on the base, and no step here touches them, so nothing checks them.
