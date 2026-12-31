# poerules

The crafting rules of PoE2 as plain tables, and one checker that reads them. Give it an item, a currency and any omens. It answers yes, no with
the reasons, or unsure when nobody knows.

    python3 -m poerules                       check the tables and write data/rules.sqlite
    python3 -m poerules Omen of Light         what is known about one currency
    python3 -m unittest                       all checks, about two minutes; needs the calculator beside this folder

    from poerules import Checker, Item, Tables
    check = Checker(Tables.load()).check
    print(check(Item("Gloves (STR/DEX)", 82, "rare"), "Perfect Exalted Orb", ["Omen of Greater Exaltation"]))

Plain Python 3.9 or newer, nothing to install, no network. The design: https://claude.ai/artifact/N5WgbQbJ2My4QTdYJqSahN

## The tables, in `data/PATCH-DATE/`

| Table | One row is | Kept by |
| --- | --- | --- |
| `currencies` | one of the 744 names on the trade site: its action and its settings | hand |
| `actions` | one step of a click | hand |
| `rules` | one thing a click must obey, or one number or choice in it | hand |
| `rule_changes` | one change to one rule, carried by a currency or by a mod | hand |
| `sources` | where a fact comes from | hand |
| `item_kinds`, `mods`, `mod_weights`, `currency_mods` | a kind, a mod tier, its weight on a kind, a mod that an essence or emotion adds on a kind | `tools/import_calculator.py` |

- An action's own rule takes the place of the shared rule with the same name.
- Changes apply in this order: set, add, narrow, open, remove, replace. A need that an omen adds is checked like a rule.
- `when` names a setting: the rule only counts for a currency that has it.
- `$x` is a setting of the currency, `@x` another rule's number, `#x` something about the item.
- `becomes` is what a currency turns something into, or the extra mark on the mod it adds.
- Status: settled, likely, unsure. An answer is "unsure" only when nothing but unsure rules is in the way.

## Rules for the code

1. A rule changes in the table, with its source, before any code changes.
2. The checker knows step words. No currency's name appears in its code; a test looks for them.
3. It must agree with the calculator on every click. There are no accepted differences; answers of "unsure" are not compared, and the test lists which rules may give them.
4. Every row of the small tables must matter: the test takes each out in turn and has to notice.
5. Never weaken a rule to make a test pass.
6. No network, no clock and no chance in `poerules/`.

## What the checks do not show

- Agreement with the calculator is not agreement with the game. Both were written from the same sources.
- They compare what a click may do and what it changes, not the odds. Weights are compared with the calculator's snapshots; the arithmetic stays there.
- Runes that share all their rules are tried once for each set of rules.

## A new patch

1. Give the calculator its new snapshots, then copy the newest folder in `data/` to a new name that sorts last.
2. `python3 tools/import_calculator.py ../calculator data/NEW` writes the four big tables.
3. Add or change rows in the other five by hand, each with a source. The tests say what no longer fits.
