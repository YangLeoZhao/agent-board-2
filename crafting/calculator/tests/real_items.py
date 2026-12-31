"""Real items from the trade site, crafted step by step in both calculators. `python3 -m tests.real_items` prints the table.

real_items.txt, one item per line, the last field from Craft of Exile's own code (tools/coe_emulator.js):
    listing | base | kind | item level | price | steps | steps only we can do | results and hash per step
A step is a letter, a grade (n, g, p) where it has one, and the mod it lands as id:tier.
    t transmute   u augment   r regal   x exalt with a side omen   c chaos with an erasure omen /the mod it removes
    f fracture   a annul with a side omen   d desecrate with a side omen and reveal: minimum level . lord . mod
    e essence on a magic item, E essence, alloy or corrupted essence with a crystallisation omen: number . type . mod /the mod it removes
    k forgemark reforged; Craft of Exile has no forgemarks, so its exalt with the same side and minimum level stands in
A result with four parts has the count and hash twice: from their code as it is, and with a listed mistake in it corrected.
"""
import hashlib
from collections import Counter, defaultdict
from dataclasses import replace
from fractions import Fraction
from pathlib import Path

from poecalc.bench import MIN_LEVEL, Bench, Item, Mod
from poecalc.currencies import MARKS, item_class
from poecalc.currencies import use as use_by_name
from tests.coe_sweep import DATA, key, use

GRADE = {"n": "normal", "g": "greater", "p": "perfect"}
ESSENCE = {"e": "poe2_lesser_essence", "se": "poe2_essence", "r": "poe2_greater_essence", "a": "poe2_alloy", "p": "poe2_perfect_essence"}
HYSTERIA, HYSTERIA_CRIT = " 4072 ", "5075"  # Craft of Exile has no values for it on gloves; with ours typed in, it can go on
BREACH = "7028"  # its mod is fractured in the game and not in Craft of Exile, see README.md


def mod(text):
    mod_id, tier = text.split(":")
    return Mod(mod_id, int(tier))


def digest(dist):
    """Like coe_sweep.digest, but both sides start each step from the item as the game has it, with a fractured Breach mod."""
    odds = defaultdict(Fraction)
    for result, p in dist.items():
        odds[key(result, breach=BREACH + ":0f")] += p
    lines = sorted(f"{result}={p.numerator}/{p.denominator}" for result, p in odds.items())
    return str(len(lines)), hashlib.sha256("\n".join(lines).encode()).hexdigest()[:16]


def swap(item, old, new):
    return item.minus(old).plus(new)


def steps(bench, route):
    """[(item, what it is, odds, the result that is on the way to the item)]"""
    item = Item("normal")
    omen = lambda m: "sinistral" if bench.side(m) == "prefix" else "dextral"
    for token in route.split():
        kind, rest = token[0], token[1:]
        if kind in "turx":
            m = mod(rest[1:])
            name = {"t": "transmute", "u": "augmentation", "r": "regal", "x": "exalted"}[kind]
            act = f"currency {name} {GRADE[rest[0]]} {omen(m) + '_exaltation' if kind == 'x' else ''} "
            wanted = Item({"t": "magic", "u": "magic"}.get(kind, "rare"), item.mods + (m,))
            yield item, act, use(bench, item, act), wanted
        elif kind == "c":
            m, gone = map(mod, rest[1:].split("/"))
            act, wanted = f"currency chaos {GRADE[rest[0]]} {omen(m)}_erasure ", item.plus(m)
            yield item, act, use(bench, item.plus(gone), act), wanted
        elif kind == "f":
            wanted = swap(item, mod(rest), replace(mod(rest), fractured=True))
            yield item, "currency fracturing", use(bench, item, "currency fracturing   "), wanted
        elif kind == "a":
            act, wanted = f"currency annul normal {omen(mod(rest))}_annulment ", item.minus(mod(rest))
            yield item, act, use(bench, item, act), wanted
        elif kind in "eE":
            number, group, rest = rest.split(".")
            m, *gone = map(mod, rest.split("/"))
            crafted = replace(m, crafted=True, fractured=m.id == BREACH)
            if gone and gone[0] not in item.mods:
                item = item.plus(gone[0])
            act = f"{ESSENCE[group]} {number}  {omen(m) + '_crystallisation' if gone else ''} "
            wanted = Item("rare", item.minus(gone[0]).mods + (crafted,) if gone else item.mods + (crafted,))
            dist = use(bench, item, act)
            if m.id == BREACH:
                dist = {swap(i, crafted, replace(crafted, fractured=False)): p for i, p in dist.items()}
                yield item, act, dist, swap(wanted, crafted, replace(crafted, fractured=False))
            else:
                yield item, act, dist, wanted
        elif kind == "k":
            m, level = mod(rest[1:]), MIN_LEVEL["rare"][GRADE[rest[0]]]
            where = {"quiver": "weapon", "belt": "armour", "amulet": "jewellery", "ring": "jewellery"}.get(item_class(bench), item_class(bench))
            name = next(n for n, mark in MARKS.items() if mark == (where, level))
            odds = use_by_name(bench, item.plus(Mod("#" + bench.side(m), level)), "Reforging Bench")
            wanted = item.plus(replace(m, fractured=True))
            plain = lambda i: Item("rare", item.mods + tuple(replace(x, fractured=False) for x in (Counter(i.mods) - Counter(item.mods))))
            yield item, f"{name}, reforged", {plain(i): p for i, p in odds.items()}, plain(wanted)
        elif kind == "d":
            level, lord, rest = rest.split(".")
            m = replace(mod(rest), desecrated=True)
            act = f"poe2_desecration ancient_ribs  {omen(m)}_necromancy "
            yield item, act, use(bench, item, act), None
            yield item, f"reveal {bench.side(m)}", use(bench, item, f"reveal {bench.side(m)} {level} {lord} "), mod(rest)
            wanted = item.plus(m)
        item = wanted


def check(line):
    """(verdict per step, chance of the whole route)"""
    listing, base, kind, level, price, route, ours_only, theirs = line.split("|")
    chance, verdicts = Fraction(1), []
    bench = Bench(DATA, kind, int(level))
    for (item, act, dist, wanted), theirs_step in zip(steps(bench, route), theirs.split(" "), strict=True):
        if isinstance(wanted, Mod):
            chance *= sum(p for shown, p in dist.items() if wanted in shown)
        elif wanted is not None:
            chance *= dist[wanted]
        count, hashed, *corrected = theirs_step.split(",")
        mine = digest(dist)
        if mine == (count, hashed):
            verdicts.append("same")
        elif mine == tuple(corrected):
            verdicts.append("their missing Hysteria values" if HYSTERIA in act or any(m.id == HYSTERIA_CRIT for m in item.mods) else "their lord omen slip")
        elif act.startswith("poe2_alloy") and digest(use(bench, item, act.split("  ")[0] + "   ")) == (count, hashed):
            verdicts.append("they ignore the omen for an alloy")
        else:
            verdicts.append(f"DIFFERENT: {act}")
    return verdicts, chance


def table():
    lines = (Path(__file__).parent / "real_items.txt").read_text(encoding="utf-8").split("\n")
    return [(line, *check(line)) for line in lines if line]


if __name__ == "__main__":
    for line, verdicts, chance in table():
        listing, base, kind, level, price, route, ours_only, _ = line.split("|")
        note = "; ".join(sorted(set(verdicts) - {"same"}))
        extra = f"; only here: {ours_only}" if ours_only else ""
        print(f"{base:28} {kind:22} {price:>14}  {len(verdicts):2} steps  1 in {float(1 / chance):.3g}  {note or 'identical'}{extra}")
