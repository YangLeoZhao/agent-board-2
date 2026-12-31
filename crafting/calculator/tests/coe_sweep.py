"""Every currency on every item type, compared with Craft of Exile. `python3 -m tests.coe_sweep` prints the table.

coe_sweep.txt holds Craft of Exile's side, one use per line, made by tools/coe_emulator.js:
    base | item level | rarity | mods | mode action sub omens catalyst | results | hash of the odds
"""
import hashlib
from collections import Counter, defaultdict
from fractions import Fraction
from multiprocessing import Pool
from pathlib import Path

from poecalc.bench import UNREVEALED, Bench, CraftError, Item, Mod, then
from poecalc.data import ModData

DATA = ModData("2026-12-14", borrow=False)  # their own weights, also where those are placeholders
ESSENCES = {number: name for name, number in DATA.essence_ids.items()}
LORDS = {"39": "amanamu", "40": "kurgal", "41": "ulaman"}
# The mods of these essences have no values in Craft of Exile (Hysteria only on gloves), so ours come from other sites.
NO_VALUES = {"Essence of Hysteria": "5075", "Lesser Essence of Sorcery": "7095", "Essence of Sorcery": "7095", "Greater Essence of Sorcery": "7095"}

# Why a line may differ. Each is explained in README.md.
SLIP = "slip in its code, identical once corrected"
MISSING = "it has no values for the essence, the rest agrees"
CRASH = "its emulator crashes"
NOTHING = "it goes ahead with nothing to add or remove, we refuse"
LEVEL = "it allows it on an item below the currency's level, we refuse; the odds agree"
RARE = "it makes a charm rare, we refuse; the odds agree"
ABYSS = "Essence of the Abyss with a Crystallisation omen, or with one side full of fractured mods"


def parse(text):
    mod_id, rest = text.split(":")
    return Mod(mod_id, int(rest.rstrip("fd")), "f" in rest, "d" in rest)


def key(result, breach="7028:0"):
    if isinstance(result, tuple):  # three revealed options
        return "/".join(sorted(f"{m.id}:{m.tier}" for m in result))
    # Known difference: Craft of Exile does not fracture the Essence of the Breach mod (README.md).
    return ",".join(sorted(m.id if m.id[0] == "?" else str(m).rstrip("c").replace("7028:0f", breach) for m in result.mods))


def digest(dist, tiers=True):
    name = key if tiers else lambda item: ",".join(sorted(m.id for m in item.mods))
    odds = defaultdict(Fraction)
    for result, p in dist.items():
        odds[name(result)] += p
    lines = sorted(f"{result}={p.numerator}/{p.denominator}" for result, p in odds.items())
    return hashlib.sha256("\n".join(lines).encode()).hexdigest()


def use(bench, item, act):
    """One use, described the way Craft of Exile names it."""
    mode, action, sub, omens, catalyst = (act.split(" ") + [""] * 5)[:5]
    omens = set(filter(None, omens.split("+")))
    side = next((s for omen in omens for word, s in (("sinistral", "prefix"), ("dextral", "suffix")) if omen.startswith(word)), None)
    alike = any(omen.startswith("homogenising") for omen in omens)
    if mode == "reveal":
        bone, lord = "ancient" if sub == "40" else "preserved", LORDS.get(next(iter(omens), ""))
        return then({item.plus(UNREVEALED[action]): Fraction(1)}, lambda i: bench.reveal_options(i, bone=bone, lord=lord))
    if mode == "poe2_desecration":
        return bench.desecrate(item, side)
    if mode != "currency":
        return bench.essence(item, ESSENCES[action], side)
    if action == "transmute":
        return bench.transmute(item, sub)
    if action == "augmentation":
        return bench.augment(item, sub)
    if action == "regal":
        return bench.regal(item, sub, side, alike)
    if action == "exalted":
        # Craft of Exile: 1.2 times the weight at 20% quality
        boost = (DATA.catalysts[catalyst], Fraction(6, 5)) if catalyst else None
        return bench.exalt(item, sub, side, 2 if "greater_exaltation" in omens else 1, boost, alike)
    if action == "chaos":
        return bench.chaos(item, sub, side, "whittling" in omens)
    if action == "annul":
        return bench.annul(item, side, "light" in omens, 2 if "greater_annulment" in omens else 1)
    if action == "fracturing":
        return bench.fracture(item)
    raise ValueError(act)


def compare(line):
    """'same', one of the reasons above, or 'DIFFERENT'."""
    base, level, rarity, mods, act, results, theirs = line.split("|")
    item = Item(rarity, tuple(map(parse, filter(None, mods.split(",")))))
    essence = ESSENCES.get(act.split(" ")[1])
    refusal, agreed = None, "same"
    try:
        dist = use(Bench(DATA, base, int(level)), item, act)
    except CraftError as error:
        refusal = str(error)
    limit = refusal and next((why for text, why in (("the item level is", LEVEL), ("cannot be rare", RARE)) if text in refusal), None)
    if limit and results != "refused":
        refusal, agreed = None, limit
        try:
            dist = use(Bench(DATA, base, int(level), game_limits=False), item, act)
        except CraftError as error:
            refusal = str(error)
    if results == "refused" or refusal:
        if results == "refused" and refusal:
            return "same"
        if results == "no data":
            return CRASH
        if refusal and ("no open slot" in refusal or "can be removed" in refusal):
            return NOTHING
        return "DIFFERENT"
    if results == "no data":
        return MISSING if essence in NO_VALUES else CRASH
    if digest(dist)[:16] == theirs:
        return agreed
    if essence in NO_VALUES:  # Craft of Exile goes through with it but adds no mod
        dist = then(dist, lambda i: {Item(i.rarity, tuple(m for m in i.mods if m.id != NO_VALUES[essence])): Fraction(1)})
        return MISSING if digest(dist)[:16] == theirs else "DIFFERENT"
    bench = Bench(DATA, base, int(level))
    stuck = any(on and all(m.fractured for m in on) and len(on) == bench.room(item, s) for s in ("prefix", "suffix") for on in [bench.on_side(item, s)])
    if essence == "Essence of the Abyss" and ("crystallisation" in act or stuck):
        return ABYSS
    return "DIFFERENT"


def sweep():
    """[(line, verdict)] for the whole file."""
    lines = (Path(__file__).parent / "coe_sweep.txt").read_text(encoding="utf-8").split("\n")
    lines = [line for line in lines if line]
    with Pool() as pool:
        verdicts = pool.map(compare, lines, 16)
    fixed = {tuple(line.replace(" fixed|", "|").split("|")[:5]) for line, v in zip(lines, verdicts) if " fixed|" in line and v in ("same", LEVEL, RARE)}
    return [(line, SLIP if v == "DIFFERENT" and tuple(line.split("|")[:5]) in fixed else v) for line, v in zip(lines, verdicts)]


if __name__ == "__main__":
    table = defaultdict(Counter)
    for line, verdict in sweep():
        table[line.split("|")[0]][verdict] += 1
        if verdict == "DIFFERENT":
            print("DIFFERENT:", line)
    for base, counts in sorted(table.items()):
        others = "; ".join(f"{n} {why}" for why, n in counts.most_common() if why != "same")
        print(f"{base:30} {counts['same']:4} of {sum(counts.values()):4} identical{'. ' + others if others else ''}")
    total = sum(table.values(), Counter())
    print(f"\n{len(table)} item types, {sum(total.values())} uses:", dict(total))
