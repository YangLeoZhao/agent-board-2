# poecalc

Exact expected cost and results of a PoE2 craft. No dice: the same mods, prices and guesses always give the same answer.

    python3 -m poecalc                              both crafts, newest prices
    python3 -m poecalc amulet --set catalyst_boost=2
    python3 -m poecalc gloves --prices 2026-12-30
    python3 -m poecalc.currencies                   every currency in the game and what the calculator does with it
    python3 -m unittest                             all checks, about two minutes

Plain Python 3.9 or newer, nothing to install, no network.

## How it fits together

| File | Job |
| --- | --- |
| `poecalc/bench.py` | Every currency as one step: item in, every possible result and its exact chance out |
| `poecalc/currencies.py` | Every currency by its own name, `use(bench, item, "Vaal Orb", ["Omen of Corruption"])`, and the list of what is supported |
| `poecalc/solve.py` | Follows a plan to the end, loops included, and adds up cost and results |
| `poecalc/crafts.py` | The crafts, each a plan: look at the item, say what to click next |
| `poecalc/estimate.py` | A craft's expected cost, chance of each result, and every price with its date, as values, for `research/rank.py` |
| `poecalc/data.py` | Loads the dated files in `data/` |
| `data/mods/`, `data/prices/` | Craft of Exile's mods and weights, and poe.ninja prices, one file per date |
| `data/extra/` | What Craft of Exile lacks, from poe2db: corruption, Bloodvials, emotions, rune mods, Diamonds, Time-Lost jewels, traps |
| `data/currencies/` | Every currency-like name on the trade site: its exchange list, and what only its item list has |
| `data/assumptions.json` | Every guess, each with its reason |
| `../strategies/prices/` | Prices of bases, one file per date. One more than a day from the currency prices is refused |

A new craft is a new class in `crafts.py` with `start`, `plan` and `grade`, added to `CRAFTS`.
New prices or a new patch are a new dated file; old files stay, so old answers can be repeated.

## What was checked against Craft of Exile (2026-12-26)

Craft of Exile's own emulator code was run through every possible roll, which gives the exact odds of every result.
`python3 -m tests.coe_sweep` compares them with ours and prints a table by item type.

- **Every currency on all 91 item types**: 10,377 uses with random items, omens, catalysts, essences, alloys and reveals.
  8,759 are identical to the last digit, and 1,358 more once we switch off the two limits it does not have (item level, rare charms).
  The other 260 all come from the differences listed below.
- **Alchemy** on 85 item types, exact, and its two omens in 20 cases, with the tiers of each mod merged, mostly at item level 1 or 8 to keep the lists short.
  Not on the three jewels, whose lists are too long. Flasks and charms cannot be rare.
- **Whole crafts**: the gloves and the amulet, worked out separately from Craft of Exile's odds alone, omens, catalysts and
  reveals included. Every step's average clicks and every result agree to 6 decimals or more.

- **210 real items** from the trade site: see below.

Craft of Exile's random number helper never rolls the very last unit of a weight range (1 in several thousand). The
comparison treats that as rounding and uses the full range.

### 210 real items

Rare items listed on the trade site on 2026-12-26, 120 of them at 50 div or more, from 3 exalts to a mirror, 57 item types.
Each one was crafted from a white base, mod by mod, in both calculators (`python3 -m tests.real_items` prints the table).
Of the 1,310 steps, 1,255 are identical. The other 55 are Craft of Exile's: it has no values for Hysteria on gloves, it ignores
the Crystallisation omen for an Alloy, and the lord omen slip, all listed below. With those corrected, every step agrees.

- The route is one that can make the item, not the cheapest one, so its odds are not an estimate of its cost.
- Craft of Exile has no forgemarks, so an Exalt with the same side and minimum level stands in for one.
- 35 items also carry a Bloodvial mod, a step Craft of Exile does not have, so that step was not compared.
- Items with a mod that comes from a rune or an emotion were left out, because Craft of Exile does not have those mods.
- Nothing at 5 div or more was listed for axes and flails (48 listings in all, at any price) and no claw was listed at all, so those are only covered
  by the item type sweep. Boots (STR/DEX, STR/INT), helmets (DEX, STR/INT), body armour (DEX, DEX/INT), Dusk Rings and Lament Amulets
  were checked with items under 50 div, although dearer ones are listed.
- Fifteen more items (3 Diamonds, 12 Time-Lost jewels) were made here only, because Craft of Exile does not have those jewels. Their odds are unchecked.
- Two-hand swords were compared on Craft of Exile's own equal weights. The mace weights we normally use for them are an assumption.

## Every difference from Craft of Exile

Where we follow the game and Craft of Exile does not:

- **Essence of the Breach** adds a fractured mod since 1.0, so nothing can remove it. Craft of Exile leaves it unfractured.
- **Fracturing a desecrated mod** is allowed by Craft of Exile. Since 1.0 such mods say they cannot be fractured.
- **A second crafted mod** is allowed by Craft of Exile. The game's text: "An item can only have one Crafted Modifier". Mods from Lesser,
  normal and Greater Essences count too. Astrid's Creativity in a socket allows a second one, and that rune can never be taken out or
  replaced. Of 290 expensive listings read on 2026-12-26, all 17 items with two crafted mods carried the rune.
- **Essence of the Abyss with a Crystallisation omen, or with one side full of fractured mods.** Craft of Exile picks prefix or suffix
  first and fails when that side is full. In the game the mark goes to the side with room.
- **Items below a currency's level.** Craft of Exile allows a Greater or Perfect orb on an item below its minimum modifier level. The game
  does not ([its text](https://poe2db.tw/us/Minimum_Modifier_Level)), so we refuse; that goes for Ancient bones, forgemarks and Bloodvials too.
  Essences below their mod's level are refused as well: that one is likely, on Leo's word (2026-12-30), and no page was found.
  With the limit switched off, the odds agree in all 1,355 cases.
- **Regal Orb on a Charm.** Craft of Exile makes it rare. Flasks and charms are never rare, so we refuse.
- **A bone on the Mark of the Abyssal Lord** always takes its place. Which side the new mod lands on is not published; we keep the Mark's side.
- **An Alloy with a Crystallisation omen.** Craft of Exile ignores the omen and removes any mod. The omen's own text covers "your next
  Alloy, Perfect or Corrupted Essence", so we remove only from the side it names.
- **Vaal Orb.** Both give each result the same chance. Craft of Exile offers an extra socket on amulets, rings and belts, rerolls
  every mod instead of one to three, and swaps the implicit for the enchantment. In the game jewellery gets no socket, so it has
  three results, and the enchantment comes on top (maxroll and conquestcapped agree; GGG has not published odds). Wands, staves and
  sceptres can get a socket ([patch notes 0.2.0g](https://www.pathofexile.com/forum/view-thread/3774660)): 25% of the time is Leo's estimate,
  `caster_socket_chance` in `data/assumptions.json`. An Atziri soul core (Devotion, Vitality, Alacrity, Inoculation) rules out "nothing".
  With the mod of Essence of Insanity an enchantment result gives two; whether it also forces that result is not published.
- **Nothing to add or remove**, such as Dextral Erasure on an item without suffixes, or a Regal Orb on a full Charm. Craft of
  Exile goes ahead and does half the job. The game does not let you use it at all (Leo, 2026-12-26), so we refuse and count no cost.

Mistakes in Craft of Exile's code or data (`tools/coe_emulator.js` corrects the first three to compare, and then we agree):

- **Omens of the Liege, Blackblooded and Sovereign.** After picking the lord's mod it removes the wrong entry from the list
  (`varr.splice(k,1)` uses a position from another list). Up to 0.2 percentage points per mod on amulets.
- **Greater Exaltation and Alchemy on wands, staves and jewels.** When a mod blocks a tag, it blocks the wrong mods for the next.
- **Missing tags or families.** Lord omens crash it on wands, and any craft on a Dagger does.
- **No values** for Essence of Hysteria on gloves and the Essences of Sorcery on wands, staves and foci: it adds nothing, or
  crashes. Ours come from six sites that agree (exiledb, pathofmuffins, topmeta and conquestcapped have both): Hysteria 25 to
  29%, and Sorcery the normal "% more Spell Damage" prefix. Lesser, normal and Greater give 24-26, 32-36, 42-46 on a wand,
  38-43, 51-57, 67-76 on a staff, and 13-15, 16-17, 18-19 on a focus. Everything else about these essences agrees.
- **Whittling with nothing to remove** crashes it.

Not known which is right:

- **Whittling on an unrevealed mod.** It is removed first, as Leo tested in game (2026-12-31), so we count it as level 1. Not known: what
  happens beside another level 1 mod. We call that an even chance.

- **Corruption enchantments.** The lists agree on every type but these: Craft of Exile adds a bleeding chance on two-handed maces and
  axes, and lacks the gold one on gloves. We follow poe2db.

- **Catalyst boost.** Craft of Exile's calculator and emulator both use 1 + quality, so 1.2 times the weight at 20%, and it
  does not model the Omen of Catalysing Exaltation at all. We use the same 1.2 for the omen, as the cautious guess, until
  Leo's own results show the real figure. nightbreak measured about 4 times. The "1 + 0.2 per % (5 times at 20%)" formula that
  other sites credit to Craft of Exile is not in its code (read 2026-12-26).

## Not certain, or not covered

- The 40+ spirit roll and Abyssal Echoes rerolls are our own arithmetic on top of the checked odds.
- Odds nobody publishes are marked in `python3 -m poecalc.currencies`; the numbers we assume are in `data/assumptions.json`.
- Diamonds, Time-Lost jewels and traps are not in Craft of Exile, so they cannot be compared. Jewel mods all weigh the same there, so
  ours do too. Trap mods borrow the weights of the same mods on two-handed weapons; the trap-only ones are guesses.
- Which unique comes out of a Chance Orb, an Omen of the Ancients or a Vaal Cultivation Orb. Nobody publishes it.
- A flux on an item that already has the resistance it would turn into: we allow it, no source says.
- The recombinator, which is a bench and not a currency. poe2source says it is switched off.
- **Refused for now: every item type without real mod weights.** Daggers, claws, flails, axes and one-hand swords (Leo, 2026-12-26), and for the
  same reason jewels, tablets, waystones and the Grasping Mail. Craft of Exile gives every mod on them the same placeholder weight, or does not
  have them (Diamonds, Time-Lost jewels). The list is `refused_bases` in `data/assumptions.json`; take a name out once it has real weights.
- **Two-hand swords use the weights of two-hand maces instead**, a stand-in Leo accepts. Dexterity, damaging ailment magnitude and the Frenzy
  Charge mod are not on maces and have their own guess: `borrowed_weights` in `data/assumptions.json`. The checks against Craft of
  Exile use its own weights and skip the refusal (`ModData(borrow=False)`).
- Whether currency works on Trial of the Sekhemas relics. No source found says so; the calculator does not cover them.

## New patch or new weights

1. Save the new mod tables as `data/mods/DATE.json`, in the same form as the current file.
2. Follow the top of `tools/coe_emulator.js` to play everything again in Craft of Exile, and save the lines in
   `tests/coe_sweep.txt`. `tools/coe_crafts.js` does the same for the whole crafts, `tools/coe_real_items.js` for the real items.
3. Set the new date in `tests/coe_sweep.py` and in `tests/coe_fixtures.json`, whose samples belong to the old weights, and run the tests.
