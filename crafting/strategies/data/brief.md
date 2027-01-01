# Task: propose crafting routes for one Path of Exile 2 item

You propose routes. A deterministic calculator then checks every click against the game's rules, works out the exact expected cost and sale price, and
ranks the routes by profit per finished item. Never state a cost, a chance or a profit: they would be ignored. You get two rounds of up to <<most>>
routes. After the first you see the scores and the refusals. The goal is the one route with the most profit.

Try routes that differ in what they gamble on, not eight versions of one idea. <<bases rule>>

## Target, approved
<<target>>

## How a route is written
A route picks one opening and one finish from the library and fills in every {place}. The rows are read from the top, the opening's first: the first
row whose `when` fits the item gives the click, then the rows are read again. If no row fits an item, the route is refused.

- Condition: counts mods, compared with =, <, >, <= or >=. What it counts is `mods`, `prefixes`, `suffixes` or a name, if wanted after `fractured`,
  `desecrated`, `crafted`, `unrevealed` or `forgemark`. Several are joined by `;` and all must hold: `some name = 1; prefixes = 2`.
- Name: stands for one or more mods down to a worst tier. The target's names are above. Define more in `names`, to set your own cut-offs: each has a
  list of mod texts from the facts and a worst tier, "T1", "T5" or "any". You cannot redefine the target's names.
- Choice, for a reveal: names from the best down, `a > b`. Within a name the better tier is taken. Omen of Abyssal Echoes rerolls all three options
  once when none of the names is offered. With `a > reroll > b` it also rerolls when only b is offered, and takes b only from the new options.
  `a > not b` as the end of a choice: when nothing wanted is offered, take a mod that is not of the same type as b.
- The base is bought, one of those with a price below. Most are magic items with one mod, and an opening turns them into what a finish needs. A rare base
  can come with `fractured` mods: `["fractured a", "fractured b", "c"]`. A route from such a base leaves `opening` out when the finish fits at once.
  A rare base with any mods has `start` [].

## Openings
<<openings>>

## Finishes
<<finishes>>

## Limits
- Only the currencies and omens listed with a price below.
- An item has at most 3 prefixes and 3 suffixes, and one crafted mod, which an essence adds.
- Exalt adds a random mod by weight. Greater and Perfect orbs only add mods from the level in brackets up.
- Chaos removes one random mod and adds one. Fracturing Orb locks one random mod of four for good.
- A forgemark takes the place of a mod, never on an item with a fractured mod. Reforging turns each mark into a random fractured mod of its side, by
  weight, from the mark's level up. A mod whose top tier is below that level can still come, at its top tier.
- A bone adds an unrevealed mod. The reveal offers three different mods, by weight, with an Ancient bone only from level 40 up. <<abyss>>

## Facts
<<facts>>

## Answer
Only a JSON list, nothing else. Every route has these keys and no others; `names` may be left out,
and so may `opening` on a rare base, or `finish` after an opening that ends the craft itself:

{"name": "short and unique", "why": "one sentence, the reason to try it", "start": ["the mod on the base, one entry for each"],
 "names": {"my name": {"mods": ["exact mod text"], "tier": "T3"}},
 "opening": {"name": "...", "every place": "..."}, "finish": {"name": "...", "every place": "..."}}
