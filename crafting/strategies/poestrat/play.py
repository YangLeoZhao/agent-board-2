"""Play a strategy to the end. The rules checker says whether each click is allowed, the calculator gives its odds.

The first row that fits the item gives the click; then the table is read again. Items that no row and no later click
can tell apart are counted as one, which changes no number (tests/test_play.py compares both ways).
"""
from collections import defaultdict
from dataclasses import dataclass, replace
from fractions import Fraction

from poecalc import currencies
from poecalc.bench import Bench, CraftError, Item, Mod
from poecalc.solve import PlanError, Step, solve
from poerules import Checker

from .strategy import BENCHES, FRACTURED, SIDES, StrategyError
from .translate import Translator

# What this version can play. In all of these the tier of a mod without a name changes nothing, except its level with Whittling.
ACTIONS = {"transmute", "augment", "regal", "exalt", "annul", "chaos", "fracture", "essence", "essence swap", "desecrate", "forgemark"}
OMENS = {"Greater Exaltation", "Light", "Whittling", "Putrefaction", "Abyssal Echoes", *(f"{side} {kind}" for side in ("Sinistral", "Dextral")
         for kind in ("Exaltation", "Annulment", "Erasure", "Crystallisation", "Necromancy", "Coronation"))}

REMOVES = {"annul": "Annulment", "chaos": "Erasure", "essence swap": "Crystallisation", "desecrate": "Necromancy"}  # action -> the omen that keeps it to one side
BONES = ("Preserved ", "Ancient ")


def limit(name, currency):
    """Why a strategy cannot use this currency yet, or nothing. `currency` is its row in the rules tables."""
    if currency["action"] not in ACTIONS:
        return f"strategies cannot use {name} yet"
    if currency["action"] == "desecrate" and not name.startswith(BONES):
        return "strategies can only use Preserved and Ancient bones for now"
    return ""


@dataclass
class Played:
    """All numbers are per finished item, failed bases included."""
    strategy: object
    clicks: dict    # step -> expected clicks
    uses: dict      # currency -> expected amount
    bases: float    # bases bought
    scraps: float   # items sold for scraps
    results: dict   # tiers of the mods it is sold by, such as "T1 T2 T2" -> chance
    items: int      # different items met
    checks: dict    # "yes" -> clicks the rules checker was asked about


class Player:
    def __init__(self, strategy, data, tables, merge=True, must=()):
        """must: Conditions that every finished item has to meet."""
        self.s, self.data, self.merge, self.must = strategy, data, merge, must
        self.bench = Bench(data, strategy.kind, strategy.level)
        self.translate = Translator(tables, data, strategy.kind)
        self.tables, self.check = tables, Checker(tables).check
        self.named, self.alike, self.checks = {}, {}, defaultdict(int)
        ids, abyssal = {}, {}
        for mod_id in self.bench._tiers:
            info = data.mods[mod_id]  # a text that is both a prefix and a suffix can be told apart by "(prefix)" after it
            for text in (info["name"], f"{info['name']} ({info['side']})"):
                (abyssal if info["group"] == "desecrated" else ids).setdefault(text, []).append(mod_id)
        ids = {**abyssal, **ids}  # a text that both have means the normal mod
        self.covers = {}
        for n in strategy.mods.values():
            for text in n.texts:
                if text not in ids:
                    raise StrategyError(f"mods.csv: no mod {text!r} on {strategy.kind}")
            self.covers[n.name] = {i for text in n.texts for i in ids[text]}
            if all(n.tier > len(self.bench._tiers[i]) for i in self.covers[n.name]):
                raise StrategyError(f"mods.csv: {n.name!r} has no tier T{n.tier}")
        self._supported()
        self.fillers = {side: self._fillers(side) for side in ("prefix", "suffix")}
        self.closed = {side: self.fillers[side] for side in {"prefix", "suffix"} - self._open()}
        self.levels = set()  # the sides where the level of every mod matters, because Whittling takes the lowest
        for row in strategy.rows:
            if "Omen of Whittling" in row.omens:
                self.levels |= {"prefix"} if "Omen of Sinistral Erasure" in row.omens else {"suffix"} if "Omen of Dextral Erasure" in row.omens else {"prefix", "suffix"}
        bones = {row.use.split(" ")[0].lower() for row in strategy.rows if row.use.startswith(BONES) and tables.currencies[row.use]["action"] == "desecrate"}
        if len(bones) > 1:  # an unrevealed mod does not show which bone made it
            raise StrategyError("all bones of a strategy must be of one grade")
        self.bone = bones.pop() if bones else "ancient"

    def _supported(self):
        for row in self.s.rows:
            if not row.use:
                continue
            if row.use not in self.tables.currencies and row.use not in BENCHES:
                raise StrategyError(f"{row.step}: no currency called {row.use!r}")
            problem = "" if row.use in BENCHES else limit(row.use, self.tables.currencies[row.use])
            if problem:
                raise StrategyError(f"{row.step}: {problem}")
            if any(c in SIDES for c in row.choose) != (row.use not in BENCHES and self.tables.currencies[row.use]["action"] == "forgemark"):
                raise StrategyError(f"{row.step}: a forgemark needs a side to go on, prefixes or suffixes, and nothing else takes one")
            for omen in row.omens:
                if omen.removeprefix("Omen of ") not in OMENS:
                    raise StrategyError(f"{row.step}: strategies cannot use {omen} yet" if omen in self.tables.currencies else f"{row.step}: no omen called {omen!r}")
            if row.use != "reveal" and "Omen of Abyssal Echoes" in row.omens:
                raise StrategyError(f"{row.step}: Omen of Abyssal Echoes belongs on the reveal")
            if row.at_once < len(row.choose) and "Omen of Abyssal Echoes" not in row.omens:
                raise StrategyError(f"{row.step}: a choice with reroll needs Omen of Abyssal Echoes")

    # ---- reading an item
    def tier(self, mod):
        """1 is the best the kind has, whatever the item level."""
        return len(self.bench._tiers[mod.id]) - mod.tier

    def names(self, mod):
        key = mod.id, mod.tier
        if key not in self.named:
            self.named[key] = frozenset(n.name for n in self.s.mods.values() if mod.id in self.covers[n.name] and (not n.tier or self.tier(mod) <= n.tier))
        return self.named[key]

    def count(self, item, condition):
        if condition.what == "rarity":
            return item.rarity
        found = item.mods
        if condition.mark == "unrevealed":
            found = [m for m in found if m.id[0] == "?"]
        elif condition.mark == "forgemark":
            found = [m for m in found if m.id[0] == "#"]
        elif condition.mark:
            found = [m for m in found if getattr(m, condition.mark)]
        if condition.what in SIDES:
            return sum(self.bench.side(m) == SIDES[condition.what] for m in found)
        return len(found) if condition.what == "mods" else sum(condition.what in self.names(m) for m in found)

    def row(self, item):
        for row in self.s.rows:
            if all(c.holds(self.count(item, c)) for c in row.when):
                return row
        raise StrategyError(f"no row fits this item: {self.show(item)}")

    def show(self, item):
        marks = lambda m: "".join(f"{f} " for f in ("fractured", "crafted", "desecrated") if getattr(m, f))
        return f"{item.rarity}, " + ("; ".join(marks(m) + self.bench.name(m) + ("" if m.id[0] in "?#" else f" T{self.tier(m)}") for m in item.mods) or "no mods")

    def label(self, item):
        """What the finished item is sold as."""
        several = len(self.s.sold_by) > 1
        found = [(n, self.tier(m)) for n in self.s.sold_by for m in item.mods if n in self.names(m)]
        return (" + " if several else " ").join(f"{n} T{t}" if several else f"T{t}" for n, t in sorted(found, key=lambda f: (self.s.sold_by.index(f[0]), f[1]))) or "none"

    def simpler(self, item):
        """The item with every difference dropped that cannot matter: a tier within the same names, and a nameless mod's
        identity when another shuts out exactly the same mods. With Whittling, mods of another level are never the same."""
        if not self.merge:
            return item
        item = replace(item, mods=tuple(map(self._simpler, item.mods)))
        corrupted = bool(item.corrupted)  # then nothing but a reveal changes it
        for side, fillers in (self.fillers if corrupted else self.closed).items():  # the side is full for good: which nameless mods fill it changes nothing
            here = [m for m in item.mods if self.bench.side(m) == side]
            plain = [m for m in here if m.id[0] not in "?#" and not (m.fractured or m.desecrated and not corrupted or m.crafted or self.names(m) or self._crosses(m))]
            if item.rarity == "rare" and len(here) == 3 and plain:
                taken = {family for m in here if m not in plain for family in self.data.mods[m.id]["families"]} if all(m.id[0] not in "?#" for m in here) else None
                free = [replace(f, desecrated=corrupted) for f in fillers if taken is not None and not taken.intersection(self.data.mods[f.id]["families"])]
                if len(free) >= len(plain):
                    item = replace(item, mods=tuple(sorted([*(m for m in item.mods if m not in plain), *free[:len(plain)]])))
        return item

    def _open(self):
        """Sides a row can take a mod from."""
        open_sides = set()
        for row in self.s.rows:
            action = "" if not row.use or row.use in BENCHES else self.tables.currencies[row.use]["action"]
            if action == "forgemark":
                open_sides.add(SIDES[row.choose[0]])
            elif action in REMOVES and "Omen of Light" not in row.omens:  # Light only takes what a desecrate row put there
                kept = {side for word, side in (("Sinistral", "prefix"), ("Dextral", "suffix")) if f"Omen of {word} {REMOVES[action]}" in row.omens}
                open_sides |= kept or {"prefix", "suffix"}
        return open_sides

    def _fillers(self, side):
        """Nameless mods of different types, to stand for any on a side that is full for good."""
        out, seen = [], set()
        for mod_id in sorted(self.bench._tiers):
            mod, families = Mod(mod_id, 0), set(self.data.mods[mod_id]["families"])
            if self.bench.side(mod) == side and self.data.mods[mod_id]["group"] == "base" and not seen & families and not any(mod_id in ids for ids in self.covers.values()) and not self._crosses(mod):
                out.append(mod)
                seen |= families
        return out

    def _crosses(self, mod):
        """Whether it can keep a mod off the other side."""
        info, families, tags = self.data.mods[mod.id], set(), set()
        if info.get("blocks_tags"):
            return True
        for other in self.bench._tiers:
            if self.data.mods[other]["side"] != info["side"]:
                families.update(self.data.mods[other]["families"])
        return bool(families.intersection(info["families"]))

    def _simpler(self, mod):
        if mod.id[0] in "?#":
            return mod
        key = mod.id, mod.tier
        if key not in self.alike:
            names, levels = self.names(mod), self.bench.side(mod) in self.levels
            if names.intersection(self.s.sold_by) or names and levels:
                like = key
            elif names:
                like = mod.id, min(t for t in range(mod.tier + 1) if self.names(Mod(mod.id, t)) == names)
            else:
                info = self.data.mods[mod.id]
                shuts = self.bench.side(mod), frozenset(info["families"]), frozenset(info.get("blocks_tags", ())), levels and self.bench.level(mod)
                like = self.alike.setdefault(shuts, (mod.id, mod.tier if levels else 0))
            self.alike[key] = like
        return replace(mod, id=self.alike[key][0], tier=self.alike[key][1])

    # ---- playing
    def start(self):
        mods = []
        for name in self.s.start_mods:
            fractured, name = name.startswith(FRACTURED), name.removeprefix(FRACTURED)
            mod_id = sorted(self.covers[name])[0]
            usable = [t for t, info in enumerate(self.bench._tiers[mod_id]) if name in self.names(Mod(mod_id, t)) and info[0] <= self.s.level]
            if not usable:
                raise StrategyError(f"the start item cannot have {name!r} at item level {self.s.level}")
            mods.append(Mod(mod_id, usable[0], fractured=fractured))
        return Item(self.s.rarity, tuple(mods))

    def click(self, item, row):
        """{item after the click: chance}, once the rules checker has said yes."""
        verdict = self.check(self.translate.item(self.bench, item), row.use, row.omens)
        self.checks[verdict.answer] += 1
        if verdict.answer != "yes":
            raise StrategyError(f"{row.step}: the rules checker says {verdict}\n  on {self.show(item)}")
        if row.end:
            return {}
        try:
            if row.use == "reveal":
                worth = {name: len(row.choose) - n for n, name in enumerate(row.choose)}

                avoid = {family for i in self.covers.get(row.avoid, ()) for family in self.data.mods[i]["families"]}

                def value(mod):  # the first choice that fits, then the better tier
                    best = max((worth[n] for n in self.names(mod) if n in worth), default=0)
                    return best * 100 - self.tier(mod) if best else -bool(avoid.intersection(self.data.mods[mod.id]["families"]))
                enough = (len(row.choose) - row.at_once) * 100 + 1  # the least a mod is worth that is taken at once
                results = self.bench.reveal(item, value, self.bone, reroll_below=enough if "Omen of Abyssal Echoes" in row.omens else None)
            elif row.use == "reforge":
                results = currencies.use(self.bench, item, "Reforging Bench", row.omens, alike=self._simpler if self.merge else lambda mod: mod)
            elif row.choose:
                results = currencies.use(self.bench, item, row.use, row.omens, mod=self.marked(item, row))
            else:
                results = currencies.use(self.bench, item, row.use, row.omens)
        except CraftError as problem:
            raise StrategyError(f"{row.step}: the calculator refuses, {problem}\n  on {self.show(item)}")
        out = defaultdict(Fraction)
        for result, chance in results.items():
            out[self.simpler(result)] += chance
        return dict(out)

    def marked(self, item, row):
        """The mod a forgemark takes the place of: on its side, one without a name before one with a name."""
        found = [m for m in item.mods if self.bench.side(m) == SIDES[row.choose[0]] and m.id[0] not in "?#"]
        if not found:
            raise StrategyError(f"{row.step}: no mod on that side to put the mark on: {self.show(item)}")
        return min(found, key=lambda m: (bool(self.names(m)), m))

    def plan(self, item):
        if isinstance(item, tuple):  # an ending: (done or scrap, what it is sold as)
            return None
        row = self.row(item)
        uses = dict.fromkeys(row.omens, 1)
        if row.use and row.use not in BENCHES:
            uses[row.use] = 1
        results = self.click(item, row) if row.use else {}
        if row.end == "done" and not all(c.holds(self.count(item, c)) for c in self.must):
            raise StrategyError(f"{row.step}: finishes an item that is not the target: {self.show(item)}")
        if row.end:
            results = {(row.end, self.label(item) if row.end == "done" else ""): Fraction(1)}
        return Step(row.step, uses, results)

    def play(self, start=None, max_items=400_000, max_loop=1000):
        """start: an item to begin from instead of the strategy's own."""
        seen = 0

        def plan(item):
            nonlocal seen
            seen += not isinstance(item, tuple)
            self.moves[item] = self.plan(item)
            return self.moves[item]
        self.moves, self.first = {}, self.simpler(start or self.start())
        try:
            result = solve(self.first, plan, max_items, max_loop)
        except PlanError as problem:
            raise StrategyError(f"the strategy cannot be played to the end: {problem}")
        done = result.chance(lambda end: end[0] == "done")
        if done < 1e-9:
            raise StrategyError("the strategy never finishes an item")
        # A scrapped item means a new base and the same table from the top, so everything is shared by the items that finish.
        results = {label: p / done for (end, label), p in sorted(result.outcomes.items()) if end == "done"}
        return Played(self.s, {k: v / done for k, v in result.clicks.items()}, {k: v / done for k, v in result.uses.items()},
                      1 / done, 1 / done - 1, results, seen, dict(self.checks))
