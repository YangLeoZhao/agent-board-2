"""The same click in both: the checker on the tables, and the calculator's own code. Used by the tests; needs the calculator beside this folder.

    python3 -m tests.against        every item kind at three item levels, three minutes; the unit test does the most telling part of it
"""
import os
import sys
from collections import Counter
from dataclasses import replace
from functools import lru_cache
from multiprocessing import Pool
from pathlib import Path

CALCULATOR = Path(os.environ.get("POECALC", Path(__file__).resolve().parents[2] / "calculator"))
sys.path.append(str(CALCULATOR))  # after this folder: a worker process must find our `tests`, not the calculator's

from poecalc import bench as bench_module  # noqa: E402
from poecalc import currencies as C  # noqa: E402
from poecalc.bench import SIDES, UNREVEALED, Bench, CraftError  # noqa: E402
from poecalc.bench import Item as TheirItem  # noqa: E402
from poecalc.bench import Mod as TheirMod  # noqa: E402
from poecalc.data import ModData  # noqa: E402

from poerules import Checker, Item, Mod, Tables  # noqa: E402

TABLES = Tables.load()
DATA = ModData(borrow=False)
KINDS = ["Ring", "Amulet", "Belt", "Quiver", "Bow", "Two Hand Mace", "One Hand Mace", "Spear", "Wand", "Staff", "Sceptre", "Focus", "Body Armour (STR)", "Gloves (STR/DEX)",
         "Boots (INT)", "Helmet (STR/INT)", "Shield (STR)", "Charm", "Life Flask", "Ruby", "Time-Lost Diamond", "Top Tier (11-15)", "Precursor Tablet", "Penumbra Ring"]
FLAGS = {"?": {"desecrated"}, "#": {"forgemark"}}


@lru_cache(None)
def tier_names(kind):
    """{(mod, place in the calculator's list): name in the mods table}"""
    base = DATA.find_base(kind)[0]
    names = {}
    by = {}
    for r in TABLES.rows["mods"]:
        by.setdefault((r["mod"], int(r["level"]), r["values"]), r["tier"])
    show = lambda values: "; ".join(f"{v[0]:g}-{v[1]:g}" if isinstance(v, list) else f"{v:g}" for v in values or [])
    for mod_id, info in DATA.mods.items():
        for n, (level, _, values) in enumerate(DATA.bases[base]["mods"].get(mod_id) or info.get("tiers") or []):
            name = by.get((mod_id, level, show(values)))
            if name:
                names[mod_id, n] = name
    return names


def ours(bench, kind, item):
    """The calculator's item in the checker's words."""
    if item is None:
        return None
    if item.rarity in ("gem", "augment"):
        return Item("Gem" if item.rarity == "gem" else "Soul Core", 0, "", quality=item.quality, sockets=item.sockets, corrupted=item.corrupted,
                    gem_level=item.level, states=frozenset(item.notes) & {"mirrored", "sanctified"})
    return Item(kind, bench.item_level, item.rarity, tuple(our_mod(kind, m) for m in item.mods), item.quality, item.quality_type, item.sockets, item.augments, item.enchants,
                item.corrupted, frozenset(item.notes) & {"mirrored", "sanctified"})


def our_mod(kind, m):
    marks = {f for f in ("fractured", "desecrated", "crafted") if getattr(m, f)} | ({"upgrading"} if m.marked else set())
    if m.id[0] in "?#*":
        return Mod("", frozenset(marks | ({"bloodmark"} if m.id[0] == "#" and m.tier < 0 else FLAGS.get(m.id[0], set()))), m.id[1:])
    return Mod(tier_names(kind)[m.id, m.tier], frozenset(marks))


def filled(bench, count=None, prefer="Resistance"):
    """A rare item with ordinary mods on it, lowest tiers first."""
    item = TheirItem("rare")
    for mod_id in sorted(bench._tiers, key=lambda i: (prefer not in DATA.mods[i]["name"], i)):
        mod = TheirMod(mod_id, 0)
        if DATA.mods[mod_id]["group"] == "base" and bench._tiers[mod_id][0][1] and bench.side(mod) in bench.open_sides(item) and not bench.blocks(item.mods)(mod_id) \
                and bench.level(mod) <= bench.item_level and (count is None or len(item.mods) < count):
            item = item.plus(mod)
    return item


def items(kind, bench):
    """Items in many states, for one kind at one item level."""
    changers = [r["carried_by"] for r in TABLES.rows["rule_changes"] if r["lasts"] == "while on the item" and r["carrier"] == "currency"]
    has_sockets = "weapon" in bench.group or C.item_class(bench) == "armour"
    full, part, one = filled(bench), filled(bench, 3), filled(bench, 1)
    yield from (TheirItem("normal"), TheirItem("normal", quality=20), TheirItem("magic", full.mods[:1]), TheirItem("magic"), TheirItem("magic", full.mods[:1], corrupted=1))
    side = lambda i, s: [m for m in i.mods if bench.side(m) == s]
    yield TheirItem("magic", tuple(side(full, "prefix")[:1] + side(full, "suffix")[:1]))
    if has_sockets:
        yield from (replace(one, sockets=1, augments=(name,)) for name in changers)
    enchants = [c["id"] for c in DATA.pools.get(bench.base_name, {}).get("corrupted", []) if c["level"] <= bench.item_level][:2]
    if bench.can_be_rare:
        lopsided = [replace(full, mods=tuple(side(full, s))) for s in SIDES]
        for base in (full, part, one, TheirItem("rare"), *lopsided):
            yield base
            for note in ("mirrored", "sanctified"):
                yield replace(base, notes=(note,))
                yield replace(base, notes=(note,), corrupted=1)
            for quality, catalyst in ((20, ""), (12, "Flesh"), (20, "Flesh"), (30, ""), (40, "Flesh")):
                yield replace(base, quality=quality, quality_type=catalyst)
            for sockets, augments in () if not has_sockets else ((1, ()), (2, ()), (1, ("Lesser Iron Rune",)), (1, ("Perfect Iron Rune",)), (1, ("Astrid's Creativity",)), (2, ("Serle's Triumph",)), (1, ("Kolr's Hunt",)),
                                      (1, ("Atziri's Soul Core of Vitality",)), (1, ("Legacy of Serle's Grit",)), (1, ("Thane Myrk's Gaze",)) if "Thane Myrk's Gaze" in C.CATALOGUE else (1, ())):
                yield replace(base, sockets=sockets, augments=augments)
            for quality in (20, 40, 50) if has_sockets else ():
                yield replace(base, quality=quality, sockets=1, augments=("Legacy of Serle's Grit",))
            if has_sockets:
                yield replace(base, sockets=1, augments=("Lesser Iron Rune",), corrupted=1)
                yield replace(base, sockets=1, corrupted=1)
            yield replace(base, corrupted=1)
            higher = replace(base, mods=tuple(replace(m, tier=1) if len(bench._tiers[m.id]) > 1 and bench._tiers[m.id][1][0] <= bench.item_level else m for m in base.mods), corrupted=1)
            yield higher
            for e in enchants:
                yield replace(base, corrupted=1, enchants=(e,))
                yield replace(base, corrupted=2, enchants=(e,))
            yield replace(base, corrupted=1, enchants=tuple(enchants))
            if not base.mods:
                continue
            for m in {base.mods[0], base.mods[-1]}:
                for flags in ({"fractured": True}, {"desecrated": True}, {"crafted": True}, {"crafted": True, "fractured": True}, {"marked": True}):
                    marked = base.minus(m).plus(replace(m, **flags))
                    yield marked
                    if "crafted" in flags and has_sockets:
                        yield replace(marked, sockets=1, augments=("Astrid's Creativity",))
                yield base.minus(m).plus(UNREVEALED[bench.side(m)])
                yield replace(base.minus(m).plus(UNREVEALED[bench.side(m)]), corrupted=1)
                yield base.minus(m).plus(TheirMod("#" + bench.side(m), 0))
            yield replace(base, mods=tuple(replace(m, fractured=True) for m in base.mods))
            yield replace(base, mods=(replace(base.mods[0], crafted=True), *base.mods[1:]))
            for s in side(base, "suffix")[:bench.item_level >= 65 and (has_sockets or bench.group == "jewellery")]:
                yield base.minus(s).plus(TheirMod("#suffix", -1))
            for essence in ("Essence of the Breach", "Essence of the Abyss", "Essence of Insanity"):
                made = made_by(kind, bench, base, essence)
                yield from made
                yield from (replace(i, quality=q, quality_type="Flesh") for i in made if "Breach" in essence for q in (20, 39, 40, 50))
    if bench.group == "jewel":
        yield from made_by(kind, bench, part, "Potent Liquid Contempt")
    yield from (TheirItem("unique"), TheirItem("unique", corrupted=1))
    if has_sockets:
        yield from (TheirItem("unique", sockets=1), TheirItem("unique", sockets=1, augments=("Lesser Iron Rune",)))


def made_by(kind, bench, item, essence):
    """What an essence makes of the item, on a base of high enough level."""
    try:
        by_mod = {next((m.id for m in i.mods if m.crafted), ""): i for i in C.use(Bench(DATA, kind, 82), item, essence)}  # one for each mod it can add
        return list(by_mod.values())
    except CraftError:
        return []


OTHERS = [None, TheirItem("gem", level=1, sockets=2), TheirItem("gem", level=20, sockets=5, quality=20), TheirItem("gem", level=1, corrupted=1), TheirItem("gem", level=1, corrupted=2),
          TheirItem("gem", level=1, notes=("mirrored",)), TheirItem("augment", augments=("Soul Core of Tacati",))]


def allowed(bench, name, omens, item):
    """Does the calculator let you? Tries every choice the player has."""
    if item is None:
        return name.startswith("Uncut")
    if name == "reveal":
        try:
            return bool(bench.reveal_options(item, alike=lambda m: 0))
        except CraftError:
            return False
    choices = [{}]
    if C.HANDLERS[name][0] == "mark":
        choices = [{"mod": m} for m in item.mods] or [None]
    elif name == "Masterwork Rune":
        choices = [{"rune": r} for r in item.augments] or [None]
    elif C.HANDLERS[name][0] == "socket" and item.augments:
        choices += [{"replacing": r} for r in item.augments]
    for choice in choices:
        try:
            if choice is not None and C.use(bench, item, name, omens, **choice) is not None:
                return True
        except CraftError:
            pass
        except (AttributeError, TypeError) as e:
            if item is not None and "argument" not in str(e):
                raise
    return False


def uses():
    """Every currency once, and runes with the same rules once for each set of rules."""
    seen, out = set(), []
    for r in TABLES.rows["currencies"]:
        if r["use"] != "item":
            continue
        same = (r["action"], r["kinds"], r["limit_group"], r["socket_bound"]) if r["action"] in ("fill socket",) else r["name"]
        if same not in seen:
            seen.add(same)
            out.append(r["name"])
    return [*out, "Reforging Bench", "reveal"]


OMENS_ON = {"chaos": "Chaos Orb", "exalt": "Exalted Orb", "regal": "Regal Orb", "annul": "Orb of Annulment", "vaal": "Vaal Orb", "divine": "Divine Orb",
            "chance": "Orb of Chance", "alchemy": "Orb of Alchemy"}


def clicks(kind, bench, level):
    """(currency, omens) worth trying on this kind."""
    for name in uses():
        yield name, ()
        kind_of = C.HANDLERS[name][0] if name in C.HANDLERS else ""
        mine = [o for o, (k, _) in C.OMENS.items() if k == kind_of]
        if name == OMENS_ON.get(kind_of) or kind_of == "bone" and bench.group and name.startswith(("Gnawed", "Ancient")) or name in ("Essence of Hysteria", "Runic Alloy", "Essence of the Breach"):
            for omen in mine:
                yield name, (omen,)
            pairs = {"exalt": [("Omen of Greater Exaltation", "Omen of Sinistral Exaltation"), ("Omen of Greater Exaltation", "Omen of Homogenising Exaltation")],
                     "chaos": [("Omen of Whittling", "Omen of Dextral Erasure")], "annul": [("Omen of Greater Annulment", "Omen of Sinistral Annulment")],
                     "bone": [("Omen of the Liege", "Omen of Dextral Necromancy")]}.get(kind_of, [])
            yield from ((name, p) for p in pairs)


def quick(rolls_only=False):
    """The calculator's slow odds are not needed here, only whether it refuses. rolls_only leaves what comes out as it is."""
    if rolls_only:
        return _one_tier()
    C._reroll = lambda bench, item, alike: {item: 1} if any(not m.fractured for m in item.mods) else None

    def fill(self, item, sides, alike, **limits):
        if len(sides) > sum(max(0, self.room(item, s) - len(self.on_side(item, s))) for s in SIDES):
            raise CraftError("no room")
        return {item: 1}
    Bench._fill = fill
    bench_module.ABYSS_OPTIONS = {1: 1}
    _one_tier()


def _one_tier():
    if hasattr(Bench.roll, "light"):
        return
    weigh = Bench.roll

    def roll(self, item, min_level=0, side=None, boost=None, tags=None, sides=None, allowed=None):
        """One tier of each mod instead of all, by hiding the others from the calculator's own roll."""
        key = (self, "one tier")
        if key not in light:
            light[key] = {s: [tiers[-1:] for tiers in self._pool[s]] for s in SIDES}
        whole, self._pool = self._pool, light[key]
        try:
            return weigh(self, item, min_level, side, boost, tags, sides, allowed)
        finally:
            self._pool = whole
    light = roll.light = {}
    Bench.roll = roll


def compare(job):
    """All clicks on one kind at one level: how many, and [(what differs, example)]."""
    kind, level = job
    quick()
    bench, checker = Bench(DATA, kind, level), Checker(TABLES)
    count, unsure, differ, states = 0, Counter(), {}, list(dict.fromkeys(items(kind, bench)))
    states = [(i, ours(bench, kind, i)) for i in states + (OTHERS if kind == "Ring" and level == 82 else [])]
    for name, omens in clicks(kind, bench, level):
        act = "reforge" if name == "Reforging Bench" else name
        for item, mine in states:
            other = item is None or item.rarity in ("gem", "augment")
            if name == "reveal" and (other or item.rarity != "rare"):
                continue
            verdict = checker.check(mine, act, omens)
            count += 1
            theirs = allowed(bench, name, omens, item)
            if verdict.answer == "unsure":
                unsure[verdict.reasons[0][2], theirs] += 1
            elif (verdict.answer == "yes") != theirs:
                why = "; ".join(r[2] for r in verdict.reasons)
                key = (verdict.answer, verdict.action, why, omens)
                n, *example = differ.get(key, (0, name, kind, level, str(item)))
                differ[key] = (n + 1, *example)
    return count, unsure, differ


# ---- what a click does, in words both sides can say
NOTE = {"mirrored": "copied", "sanctified": "sanctified", "foreseen": "next result shown", "notable from emotions": "notable from emotions", "skills at level 20": "gem changed",
        "other values raised": None, "jewel socket": "jewel socket", "extra mods past the limit": "waystone changed", "up to 10 more uses": "more uses",
        "another type of tablet with new mods": "another item", "random unique of the class": "another item", "up to two mods replaced": "another item",
        "values between 0.78 and 1.22 of normal": None}


def seen(bench, name, omens, item):
    """Everything the calculator's results change on the item, all results together."""
    out, most = set(), Counter()
    choice = {}
    if C.HANDLERS[name][0] == "mark":
        choice = {"mod": next(m for m in item.mods if m.id[0] not in "?#*" and (not name.startswith("Bloodvial") or bench.side(m) == "suffix"))}
    elif name == "Masterwork Rune":
        choice = {"rune": item.augments[0]}
    elif C.HANDLERS[name][0] == "socket" and item.augments and len(item.augments) >= item.sockets:
        choice = {"replacing": item.augments[0]}
    for i, chance in C.use(bench, item, name, omens, **choice).items():
        if i.rarity == C.DESTROYED:
            out |= {"destroyed"} | ({"runes back"} if i.augments else set())
            continue
        if item is None:
            return {"gem made"}
        if item.rarity == "augment":
            out.add("copied" if len(i.augments) == 2 else "another item")
            continue
        if item.rarity == "unique" and i.rarity == "augment":
            out.add("another item")
            continue
        out |= {f"rarity {i.rarity}"} if i.rarity != item.rarity else set()
        gem = item.rarity == "gem"
        plain = lambda m: replace(m, fractured=False, desecrated=False, crafted=False, marked=False)
        new, old = list((Counter(i.mods) - Counter(item.mods)).elements()), list((Counter(item.mods) - Counter(i.mods)).elements())
        for m in list(new):  # the same mod with another mark on it
            same = next((o for o in old if plain(o) == plain(m) and m.id[0] not in "?#*"), None)
            if same and (m.fractured, m.marked) != (same.fractured, same.marked) and m.crafted == same.crafted:
                out |= {"marked " + ("fractured" if m.fractured else "upgrading")} if m.fractured or m.marked else set()
                new.remove(m)
                old.remove(same)
        most["added"], most["removed"] = max(most["added"], len(new)), max(most["removed"], len(old))
        for m in new:
            out |= {f"new {mark}" for mark in our_mod_marks(m)}
        out |= {"corrupted twice"} if i.corrupted == 2 > item.corrupted else {"corrupted"} if i.corrupted > item.corrupted else set()
        if gem:
            out |= {"gem changed"} if (i.level, i.sockets) != (item.level, item.sockets) or i.corrupted > item.corrupted else {"quality raised"} if i.quality > item.quality else set()
        elif i.sockets != item.sockets and "jewel socket" not in i.notes:
            out.add("sockets +1")
        if i.level != item.level and not gem:
            out.add("waystone changed")
        out |= set() if gem else {"quality spent"} if i.quality < item.quality and not i.quality_type else {"quality raised"} if i.quality != item.quality or i.quality_type != item.quality_type else set()
        out |= {"augment in"} if Counter(i.augments) - Counter(item.augments) else set()
        out |= {f"enchantments +{len(i.enchants) - len(item.enchants)}"} if len(i.enchants) > len(item.enchants) else {"enchantment upgraded"} if i.enchants != item.enchants else set()
        out |= {NOTE[n] for n in set(i.notes) - set(item.notes)}
        if replace(i, corrupted=item.corrupted) == item and C.HANDLERS[name][0] in ("vaal", "chance") and chance > 0.1:  # a reroll can bring the same mods back, rarely
            out.add("nothing else")
    return (out | {f"mods {k} {n}" for k, n in most.items() if n}) - {None}


def our_mod_marks(m):
    return {f for f in ("fractured", "desecrated", "crafted") if getattr(m, f)} | ({"bloodmark" if m.tier < 0 else "forgemark"} if m.id[0] == "#" else set())


def said(click, verdict):
    """The same words, from the steps in the table."""
    out, item, most, steps = set(), click.item, Counter(), click.plan()
    for result, step, what, mark, count, which in steps:
        if what == "another type of tablet":
            most["removed"] = len(item.mods)
        if result and result not in verdict.results and click.item:
            continue
        if step in ("add mod", "remove mod"):
            verb = "added" if step == "add mod" else "removed"
            loose = sum(all(f not in m.marks for f in ("fractured",)) for m in item.mods)
            if what.startswith("only when full") and "itself" not in which and "mods removed 1" not in full_side(click):
                continue
            if what.startswith("hidden, up to"):
                count = 6
            count = loose if count == "all" or what == "all that can be" else most["removed"] if count == "as removed" else int(count)
            most[verb] = max(most[verb], count)
            out |= {f"new {m}" for m in mark.split(", ") if m}
            if step == "add mod" and what == "own":
                out |= {f"new {m}" for m in click.currency["becomes"].split("; ") if m}
        elif step == "replace mod":
            marks = [m for m in item.mods if m.marks & {"forgemark", "bloodmark"}] if what.startswith("each mark") else [1]
            if what.startswith("up to two"):
                out.add("another item")
            elif marks:
                most["added"], most["removed"] = len(marks), len(marks)
                out.add(f"new {mark}")
        elif step == "reroll some":
            loose = sum("fractured" not in m.marks for m in item.mods)
            most["added"], most["removed"] = max(most["added"], min(3, loose)), max(most["removed"], min(3, loose))
        elif step == "raise tier":
            marks = sum("upgrading" in m.marks and beside(click, m, 1) for m in item.mods)
            most["added"], most["removed"] = most["added"] + marks, most["removed"] + marks
        elif step == "convert mod" or step == "lower tier" and any(beside(click, m, -1) for m in item.mods):
            most["added"], most["removed"] = 1, 1
        elif step == "fill socket":
            out |= {"augment in"} if click.action in ("fill socket", "convert all") else set()
        elif step == "change sockets":
            out.add("jewel socket" if "jewel" in what else "sockets +1")
        elif step == "set quality":
            out |= {"quality raised"} if what != "up to 23" or item.quality < 23 else set()
        elif step == "add enchantment":
            out.add(f"enchantments +{click.value('enchantments') if 'enchantments' in click.rules else 1}")
        elif step == "change waystone" and "all mods" in what:
            most["added"] = most["removed"] = len(item.mods)
        elif step != "lower tier":
            out |= {{"set rarity": f"rarity {what}", "mark mod": f"marked {mark}", "destroy item": "destroyed", "upgrade enchantment": "enchantment upgraded", "replace rune": "augment in",
                     "return runes": "runes back", "change gem": "gem changed", "make item": "gem made", "change waystone": "waystone changed", "change uses": "more uses",
                     "copy item": "copied", "replace item": "another item", "reroll values": None, "no change": "nothing else",
                     "set state": None if what == "identified" or what == "corrupted" and item.corrupted or result and item.quality == click.number("maximum quality") else what}[step]}
    if click.settings().get("quality spent", ("no",))[0] == "yes":
        out.add("quality spent")
    return (out | {f"mods {k} {n}" for k, n in most.items() if n}) - {None}


def beside(click, mod, step):
    """Whether this mod has a better (1) or worse (-1) tier on the item's kind."""
    level = lambda m: click.t.mods[m]["level"]
    return bool(mod.tier) and any(m["mod"] == click.t.mods[mod.tier]["mod"] and (m["level"] - level(mod.tier)) * step > 0 for m in click.t.pool(click.item.kind, "normal"))


def full_side(click):
    """Whether a bone has to take a mod out first."""
    return {"mods removed 1"} if not any(click._open(click.item.mods, s) > 0 for s in click._sides()) else set()


def effects_on(job):
    """The actions looked at on one kind, and every click where the table says something else than the calculator does."""
    quick(rolls_only=True)
    kind, level = job
    bench, checker, covered, wrong = Bench(DATA, kind, level), Checker(TABLES), set(), []
    states = [(i, ours(bench, kind, i)) for i in [*dict.fromkeys(items(kind, bench)), *(OTHERS if kind == "Ring" else [])]]
    done = Counter()
    for name, omens in clicks(kind, bench, level):
        act = "reforge" if name == "Reforging Bench" else name
        for item, mine in states if name != "reveal" else ():
            if done[name, omens] == 3:
                break
            verdict = checker.check(mine, act, omens)
            if verdict.answer != "yes" or done[verdict.action, omens] >= 6:
                continue
            click = checker.click(mine, act, omens, verdict.action)
            table, calculator = said(click, verdict), seen(bench, name, omens, item)
            if table != calculator:
                wrong.append((name, omens, kind, str(item), "only the table says", table - calculator, "only the calculator does", calculator - table))
            done.update([(name, omens), (verdict.action, omens)])
            covered.add(click.rules["results"].get("replace", [verdict.action])[0])
    return covered, wrong


def effects():
    with Pool() as pool:
        found = pool.map(effects_on, [(k, 82) for k in ("Ring", "Wand", "Gloves (STR/DEX)", "Ruby", "Charm", "Top Tier (11-15)", "Precursor Tablet", "Belt", "Spear", "Two Hand Mace", "Amulet")]
                         + [("Ring", 35), ("Spear", 35)], 1)
    return set().union(*(c for c, _ in found)), [w for _, more in found for w in more]


JOBS = [(kind, 82) for kind in KINDS] + [(kind, level) for kind in ("Ring", "Wand", "Gloves (STR/DEX)", "Ruby") for level in (60, 30)]


def everything(jobs=JOBS):
    total, unsure, differ = 0, Counter(), {}
    with Pool() as pool:
        for count, u, d in pool.imap_unordered(compare, jobs, 1):
            total, unsure = total + count, unsure + u
            for key, (n, *example) in d.items():
                differ[key] = (differ.get(key, (0,))[0] + n, *example)
    return total, unsure, differ


if __name__ == "__main__":
    total, unsure, differ = everything([(k, level) for k in (sys.argv[1].split(",") if len(sys.argv) > 1 else KINDS) for level in (82, 60, 30)])
    print(f"{total} clicks, {sum(d[0] for d in differ.values())} differ, {sum(unsure.values())} the checker calls unsure:")
    for key, n in sorted(unsure.items(), key=str):
        print("  unsure:", key[0], "| calculator allows it:", key[1], n)
    for key, value in sorted(differ.items(), key=str):
        print(value[0], key, "\n     ", *value[1:])
