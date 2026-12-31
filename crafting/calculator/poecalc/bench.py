"""Every currency as one exact step: an item goes in, every possible result and its probability comes out.

The rules follow Craft of Exile's PoE2 emulator, which tests/ checks them against. Probabilities are
fractions, so nothing is rounded and nothing is random.
"""
from collections import defaultdict
from dataclasses import dataclass, replace
from fractions import Fraction
from math import ceil
from statistics import median

from .data import Assumptions

PREFIX, SUFFIX = "prefix", "suffix"
SIDES = (PREFIX, SUFFIX)
MIN_LEVEL = {  # minimum modifier level by grade
    "magic": {"normal": 0, "greater": 44, "perfect": 70},
    "rare": {"normal": 0, "greater": 35, "perfect": 50},
}
NOT_SHARED = {"drop"}  # tags the homogenising omens ignore
BONE_LEVEL = {"gnawed": 0, "preserved": 0, "ancient": 40}
ABYSS_OPTIONS = {1: Fraction(80, 100), 2: Fraction(15, 100), 3: Fraction(5, 100)}  # how many of the three reveals are abyss-only
FRACTURED_BY_ESSENCE = {"Essence of the Breach"}  # Leo, 2026-12-26: since 1.0 its mod is fractured. Craft of Exile says it is not.
RUNE_POOLS = {"Kolr's Hunt": "Marksman", "Katla's Gloom": "Decay", "Uhtred's Sidereus": "Chronomancy", "Vorana's Carnage": "Berserking",
              "Medved's Tending": "Soul", "Thrud's Might": "Destruction"}  # rune: the mods it lets the item roll
LORD_GROUPS = {"jewellery", "one-handed weapon", "two-handed weapon"}  # and quivers: where the lord omens work
ABYSS_MARK = "Bears the Mark of the Abyssal Lord"  # from Essence of the Abyss; a bone always takes its place
NEVER_RARE = {"flask", "charm"}
LORD_TAG = {"amanamu": "amanamu_mod", "kurgal": "kurgal_mod", "ulaman": "ulaman_mod"}  # Liege, Blackblooded, Sovereign


class CraftError(Exception):
    """The currency cannot be used on this item."""


@dataclass(frozen=True, order=True)
class Mod:
    id: str
    tier: int = 0  # 0 is the lowest tier
    fractured: bool = False
    desecrated: bool = False
    crafted: bool = False
    marked: bool = False  # carries an Upgrading Forgemark

    def __str__(self):
        return f"{self.id}:{self.tier}{'f' * self.fractured}{'d' * self.desecrated}{'c' * self.crafted}"


# Ids of mods that are not a named mod yet: "?prefix" unrevealed, "#prefix" a Forgemark, "*prefix" some other mod.
UNNAMED = ("?", "#", "*")
UNREVEALED = {side: Mod("?" + side, desecrated=True) for side in SIDES}
UNREVEALED_LEVEL = 1  # Whittling removes it first: tested in game by Leo (2026-12-31)


@dataclass(frozen=True)
class Item:
    """Rarity is normal, magic or rare. Outside the mod currencies also unique, gem, augment, or destroyed."""
    rarity: str
    mods: tuple = ()
    quality: int = 0
    quality_type: str = ""  # the catalyst, e.g. "Flesh"
    sockets: int = 0
    augments: tuple = ()    # runes, soul cores, idols
    enchants: tuple = ()    # corruption enchantments, by id
    corrupted: int = 0      # 2 is twice corrupted
    level: int = 0          # of a gem, or the tier of a waystone
    notes: tuple = ()       # everything else that happened, in words

    def __post_init__(self):
        for name in ("mods", "augments", "enchants", "notes"):
            object.__setattr__(self, name, tuple(sorted(getattr(self, name))))

    def plus(self, mod):
        return replace(self, mods=self.mods + (mod,))

    def minus(self, mod):
        mods = list(self.mods)
        mods.remove(mod)
        return replace(self, mods=tuple(mods))


def then(dist, step):
    """Apply `step` to every outcome of `dist` and merge equal results."""
    out = defaultdict(Fraction)
    for item, p in dist.items():
        for result, q in step(item).items():
            out[result] += p * q
    return dict(out)


def uniform(options):
    options = list(options)
    out = defaultdict(Fraction)
    for o in options:
        out[o] += Fraction(1, len(options))
    return dict(out)


class Bench:
    """The currencies, for one base type at one item level."""

    def __init__(self, data, base, item_level, guesses=None, game_limits=True):
        """game_limits=False lets currencies onto items below their level and makes charms rare, as Craft of Exile does.
        Only for comparing with it."""
        self.game_limits = game_limits
        self.data = data
        self.guess = guesses or Assumptions()
        self.item_level = item_level
        self.base, slots = data.find_base(base)
        self.base_name = data.bases[self.base]["name"]
        if self.base in data.refused:
            raise CraftError(f"crafts on {self.base_name} are refused for now: {data.refused[self.base]}")
        self.group = data.bases[self.base]["group"]
        self.slots = {"normal": (0, 0), "magic": (1, 1), "rare": slots}
        self.can_be_rare = self.group not in NEVER_RARE
        self._tiers = data.bases[self.base]["mods"]
        self._pool = {PREFIX: [], SUFFIX: []}
        self._abyss = {PREFIX: [], SUFFIX: []}
        self._rune_pools = {}
        for mod_id, tiers in self._tiers.items():
            info = data.mods[mod_id]
            if info["group"] == "desecrated":
                self._abyss[info["side"]].append((Mod(mod_id, 0), tiers[0][1]))
            elif info["group"] == "base":
                usable = [(Mod(mod_id, i), level, w) for i, (level, w, _) in enumerate(tiers) if level <= item_level and w]
                if usable:
                    self._pool[info["side"]].append(usable)

    # ---- looking at items
    def mod(self, name, tier=-1, **flags):
        """Find a mod by its text, e.g. mod('+# to Spirit', tier=-1 for the best one this item level allows)."""
        for mod_id, tiers in self._tiers.items():
            if self.data.mods[mod_id]["name"] == name and self.data.mods[mod_id]["group"] != "desecrated":
                usable = [i for i, t in enumerate(tiers) if t[0] <= self.item_level]
                return Mod(mod_id, usable[tier], **flags)
        raise CraftError(f"no mod {name!r} on {self.data.bases[self.base]['name']}")

    def side(self, mod):
        return mod.id[1:] if mod.id[0] in UNNAMED else self.data.mods[mod.id]["side"]

    def name(self, mod):
        if mod.id[0] in UNNAMED:
            return {"?": "unrevealed ", "#": "Forgemark on a ", "*": "some other "}[mod.id[0]] + mod.id[1:]
        return self.data.mods[mod.id]["name"]

    def level(self, mod):
        return UNREVEALED_LEVEL if mod.id[0] == "?" else self._tier(mod)[0]

    def _tier(self, mod):
        """[level, weight, values]. Mods from runes, Bloodvials and so on are not in the base's own table."""
        return (self._tiers.get(mod.id) or self.data.mods[mod.id]["tiers"])[mod.tier]

    def values(self, mod):
        """The (low, high) range of each number on the mod."""
        return [tuple(v) if isinstance(v, list) else (v, v) for v in self._tier(mod)[2] or []]

    def families(self, mod):
        return frozenset() if mod.id[0] in UNNAMED else frozenset(self.data.mods[mod.id]["families"])

    def blocks(self, mods):
        """A test for mods that cannot join `mods`: same family, or a tag one of them shuts out (wands, staves, jewels)."""
        families = frozenset().union(*map(self.families, mods))
        tags = {t for m in mods if m.id[0] not in UNNAMED for t in self.data.mods[m.id].get("blocks_tags", ())}

        def blocked(mod_id):
            info = self.data.mods[mod_id]
            return bool(families.intersection(info["families"])
                        or tags.intersection(info["tags"]) and not info.get("ignores_tag_blocks"))
        return blocked

    def on_side(self, item, side):
        return [m for m in item.mods if self.side(m) == side]

    def open_sides(self, item, only=None):
        return [s for s in SIDES if only in (None, s) and len(self.on_side(item, s)) < self.room(item, s)]

    def room(self, item, side):
        """Mods allowed on a side: the base's own number, Serle's Triumph, and jewel mods such as '+1 Suffix Modifier allowed'."""
        extra = sum(self.data.mods[m.id]["name"] == f"+1 {side.capitalize()} Modifier allowed" for m in item.mods if m.id[0] not in UNNAMED)
        if side == SUFFIX and "Serle's Triumph" in item.augments:
            extra += 1
        return self.slots[item.rarity][SIDES.index(side)] + (extra if item.rarity != "normal" else 0)

    def pool(self, item, side):
        """The mods that can roll: the base's own, and those a rune such as Kolr's Hunt adds."""
        return self._pool[side] + [tiers for rune in item.augments if rune in RUNE_POOLS for tiers in self._rune_pool(rune)[side]]

    def _rune_pool(self, rune):
        """Nobody publishes these weights. The guess: each tier weighs as much as the middle tier of the base's own mods."""
        if rune not in self._rune_pools:
            weight = median(w for side in SIDES for tiers in self._pool[side] for *_, w in tiers) * Fraction(str(self.guess["rune_pool_weight"]))
            pool = {PREFIX: [], SUFFIX: []}
            for mod_id in self.data.special[RUNE_POOLS[rune]]:
                info = self.data.mods[mod_id]
                usable = [(Mod(mod_id, i), level, weight) for i, (level, *_) in enumerate(info["tiers"]) if level <= self.item_level]
                if usable:
                    pool[info["side"]].append(usable)
            self._rune_pools[rune] = pool
        return self._rune_pools[rune]

    # ---- adding and removing one mod
    def roll(self, item, min_level=0, side=None, boost=None, tags=None, sides=None, allowed=None):
        """Add one random mod by weight. `boost` is (tags, factor), for catalysts. `tags`: only mods with one of them.
        sides: use these even when full. allowed(info): only mods that pass."""
        self._modifiable(item)
        blocked = self.blocks(item.mods)
        weights = {}
        for s in sides or self.open_sides(item, side):
            for tiers in self.pool(item, s):
                info = self.data.mods[tiers[0][0].id]
                if blocked(info["id"]) or tags is not None and not tags.intersection(info["tags"]) or allowed and not allowed(info):
                    continue
                factor = boost[1] if boost and set(boost[0]) & set(info["tags"]) else 1
                top = tiers[-1][0]
                for mod, level, weight in tiers:
                    if level >= min_level or mod is top:  # a family always keeps its top tier
                        weights[mod] = weight * Fraction(factor)
        if not weights:
            raise CraftError("no open slot or no mod left to add")
        total = sum(weights.values())
        return {item.plus(mod): w / total for mod, w in weights.items()}

    def remove(self, item, side=None, among=lambda mod: True):
        """Remove one random mod. Fractured mods are never removed."""
        self._modifiable(item)
        options = [m for m in item.mods if not m.fractured and side in (None, self.side(m)) and among(m)]
        if not options:
            raise CraftError("no mod that can be removed")
        return uniform(item.minus(m) for m in options)

    @staticmethod
    def _modifiable(item):
        locked = "corrupted" if item.corrupted else next((n for n in ("sanctified", "mirrored") if n in item.notes), None)
        if locked:
            raise CraftError(f"the item is {locked}")

    def _need(self, item, rarity):
        self._modifiable(item)
        if item.rarity != rarity:
            raise CraftError(f"needs a {rarity} item, got {item.rarity}")

    def _floor(self, level):
        """A currency with a minimum modifier level cannot be used on an item of a lower level (the game's own text)."""
        if self.game_limits and self.item_level < level:
            raise CraftError(f"the item level is {self.item_level}, below the minimum modifier level of {level}")
        return level

    def _become_rare(self):
        if self.game_limits and not self.can_be_rare:
            raise CraftError(f"a {self.group} cannot be rare")

    # ---- basic orbs
    def transmute(self, item, grade="normal"):
        self._need(item, "normal")
        return self.roll(replace(item, rarity="magic"), self._floor(MIN_LEVEL["magic"][grade]))

    def augment(self, item, grade="normal"):
        self._need(item, "magic")
        return self.roll(item, self._floor(MIN_LEVEL["magic"][grade]))

    def regal(self, item, grade="normal", side=None, homogenise=False):
        """side: Sinistral or Dextral Coronation. homogenise: Homogenising Coronation."""
        self._need(item, "magic")
        self._become_rare()
        return self.roll(replace(item, rarity="rare"), self._floor(MIN_LEVEL["rare"][grade]), side, tags=self._shared(item, homogenise))

    def alchemy(self, item, alike=lambda mod: mod, side=None):
        """Four mods at once is millions of items, so `alike(mod)` should merge the tiers you do not care about.
        side: Sinistral or Dextral Alchemy, as many mods as fit on that side and the rest on the other."""
        if item.rarity not in ("normal", "magic"):
            raise CraftError("needs a normal or magic item")
        self._modifiable(item)
        self._become_rare()
        blank = replace(item, rarity="rare", mods=())
        full = min(4, self.room(blank, side)) if side else 0
        sides = [side] * full + [None if not side else SIDES[side == PREFIX]] * (4 - full)
        return self._fill(blank, sides, alike)

    def _fill(self, item, sides, alike, **limits):
        """Roll one mod per entry of `sides`, merging with `alike` after each."""
        merge = lambda i: {replace(i, mods=tuple(map(alike, i.mods))): Fraction(1)}
        dist = {item: Fraction(1)}
        for side in sides:
            dist = then(then(dist, lambda i: self.roll(i, side=side, **limits)), merge)
        return dist

    def exalt(self, item, grade="normal", side=None, count=1, boost=None, homogenise=False):
        """side: Sinistral or Dextral Exaltation. count=2: Greater Exaltation. boost: Catalysing Exaltation.
        homogenise: Homogenising Exaltation, a mod that shares a tag with one the item has."""
        self._need(item, "rare")
        floor = self._floor(MIN_LEVEL["rare"][grade])
        dist = {item: Fraction(1)}
        for _ in range(count):
            dist = then(dist, lambda i: self.roll(i, floor, side, boost, self._shared(item, homogenise)))
        return dist

    def _shared(self, item, homogenise):
        """The tags a homogenising omen allows: those of the mods on the item. None is any."""
        if not homogenise:
            return None
        return {t for m in item.mods if m.id[0] not in UNNAMED for t in self.data.mods[m.id]["tags"]} - NOT_SHARED or None

    def annul(self, item, side=None, light=False, count=1):
        """side: Sinistral or Dextral Annulment. light: Omen of Light, only the desecrated mod. count=2: Greater Annulment."""
        dist = {item: Fraction(1)}
        for _ in range(count):
            dist = then(dist, lambda i: self.remove(i, side, (lambda m: m.desecrated) if light else (lambda m: True)))
        return dist

    def chaos(self, item, grade="normal", side=None, whittling=False):
        """side: Sinistral or Dextral Erasure. It limits what is removed; the new mod can land on any open side."""
        self._need(item, "rare")
        floor = self._floor(MIN_LEVEL["rare"][grade])
        among = lambda mod: True
        if whittling:
            loose = [m for m in item.mods if not m.fractured and side in (None, self.side(m))]
            if any(m.id[0] in UNNAMED and m.id[0] != "?" for m in loose):
                raise CraftError("nobody knows what level a Forgemark counts as for Whittling")
            lowest = min((self.level(m) for m in loose), default=None)
            among = lambda m: m in loose and self.level(m) == lowest
        return then(self.remove(item, side, among), lambda i: self.roll(i, floor))

    def fracture(self, item):
        self._need(item, "rare")
        if any(m.fractured for m in item.mods):
            raise CraftError("already has a fractured mod")
        options = [m for m in item.mods if not m.desecrated and m.id[0] not in UNNAMED]
        if len(options) < 4:
            raise CraftError("needs four mods that can be fractured")
        return uniform(item.minus(m).plus(replace(m, fractured=True)) for m in options)

    # ---- essences and alloys
    def essence(self, item, name, side=None):
        """side: Sinistral or Dextral Crystallisation, the side the essence removes a mod from."""
        spec = self.data.essences.get(name)
        if spec is None or self.base not in spec["mods"]:
            raise CraftError(f"{name} does nothing on {self.data.bases[self.base]['name']}")
        self._crafted_room(item)
        blocked = frozenset().union(*map(self.families, item.mods))
        dist = {item: Fraction(1)}
        flags = {"crafted": True, "fractured": name in FRACTURED_BY_ESSENCE}
        for choices in spec["mods"][self.base]:  # one entry per mod the essence adds
            if self.game_limits and min(level for _, level in choices) > self.item_level:  # Leo, 2026-12-30: likely, no source found
                raise CraftError(f"the item level is {self.item_level}, below the level of the essence's mod")
            added = [self._at_level(mod_id, level, **flags) for mod_id, level in choices]
            added = [m for m in added if not self.families(m) & blocked]
            if not added:
                raise CraftError("the item already has a mod of this type")
            dist = then(dist, lambda i: self._place(i, added, spec["replaces_a_mod"], side))
        return dist

    @staticmethod
    def _crafted_room(item):
        if sum(m.crafted for m in item.mods) > ("Astrid's Creativity" in item.augments):
            raise CraftError("already has a crafted mod")

    def _place(self, item, choices, replaces, side):
        """Make room, then add one of `choices` that fits. Without an omen, a full side loses one of its own mods."""
        self._need(item, "rare" if replaces else "magic")
        placed = []
        for mod in choices:
            target = self.side(mod)
            if replaces:
                make_room = target if side is None and not self.open_sides(item, target) else side
                if not any(not m.fractured and make_room in (None, self.side(m)) for m in item.mods):
                    continue  # another of the choices may still fit
                before = self.remove(item, make_room)
            else:
                before = {replace(item, rarity="rare"): Fraction(1)}
            if all(self.open_sides(i, target) for i in before):
                placed.append({i.plus(mod): p for i, p in before.items()})
        if not placed:
            raise CraftError("no room for the essence mod, or no mod that can be removed")
        return then(uniform(range(len(placed))), lambda n: placed[n])

    def _at_level(self, mod_id, level, **flags):
        tiers = self._tiers.get(mod_id) or mod_id.startswith("x:") and self.data.mods[mod_id]["tiers"]
        if not tiers:
            raise CraftError(f"Craft of Exile has no data for mod {mod_id} on {self.data.bases[self.base]['name']}")
        for tier, (tier_level, *_) in enumerate(tiers):
            if tier_level == level:
                return Mod(mod_id, tier, **flags)
        raise CraftError(f"mod {mod_id} has no tier at level {level}")

    # ---- desecration
    def desecrate(self, item, side=None):
        """Add an unrevealed mod. side: Sinistral or Dextral Necromancy. A full item loses a mod first.
        On an item with the Mark of the Abyssal Lord, the unrevealed mod takes the place of the Mark."""
        self._need(item, "rare")
        if any(m.desecrated for m in item.mods):
            raise CraftError("already has a desecrated mod")
        mark = next((m for m in item.mods if self.name(m) == ABYSS_MARK), None)
        if mark:
            if side not in (None, self.side(mark)):
                raise CraftError(f"the Mark of the Abyssal Lord is a {self.side(mark)}; whether this omen can move it is not known")
            return {item.minus(mark).plus(UNREVEALED[self.side(mark)]): Fraction(1)}
        if self.open_sides(item, side):
            dist = {item: Fraction(1)}
        else:
            dist = self.remove(item, side)
        return then(dist, lambda i: uniform(i.plus(UNREVEALED[s]) for s in self.open_sides(i, side)))

    def needs_lord_kind(self):
        if self.group not in LORD_GROUPS and self.base_name != "Quiver":
            raise CraftError(f"the lord omens do not work on {self.base_name}")

    def reveal_options(self, item, bone="ancient", lord=None, alike=None, otherworldly=0):
        """The three mods offered at the Well of Souls, as {(mod, mod, mod): probability}.

        lord: Liege, Blackblooded or Sovereign, as 'amanamu', 'kurgal' or 'ulaman'.
        alike(mod): mods of one family with the same value are merged, which keeps the list short.
        otherworldly: the chance that one of the three comes from the Altered Collarbone's own mods.
        """
        hidden = next((m for m in item.mods if m.id[0] == "?"), None)
        if hidden is None:
            raise CraftError("nothing to reveal")
        if lord:
            self.needs_lord_kind()
        side, taken = self.side(hidden), frozenset().union(*map(self.families, item.mods))
        abyss = [(m, self.families(m), w) for m, w in self._abyss[side]]
        lords = [x for x in abyss if LORD_TAG[lord] in self.data.mods[x[0].id]["tags"]] if lord else abyss
        regular = [(m, self.families(m), w) for tiers in self._pool[side] for m, level, w in tiers
                   if level >= BONE_LEVEL[bone] or m is tiers[-1][0]]
        abyss, lords, regular = (self._merge(pool, alike) for pool in (abyss, lords, regular))
        out = defaultdict(Fraction)

        def pick(picked, blocked, pools, p):
            if len(picked) == 3:
                out[tuple(sorted(picked))] += p
                return
            options = [o for o in pools[0] if not o[1] & blocked] if pools else []
            if not options:
                if pools and pools[0] is not regular:  # out of abyss mods: regular ones fill the rest
                    return pick(picked, blocked, [regular] * (3 - len(picked)), p)
                out[tuple(sorted(picked))] += p
                return
            total = sum(w for _, _, w in options)
            for mod, families, w in options:
                pick(picked + (mod,), blocked | families, pools[1:], p * Fraction(w, total))

        for n, p in ABYSS_OPTIONS.items():
            pick((), taken, [lords] + [abyss] * (n - 1) + [regular] * (3 - n), p * (1 - otherworldly))
            if otherworldly:
                other = [(Mod(i), self.families(Mod(i)), 1) for i in self.data.special_pool(self.base_name, "otherworldly") if self.data.mods[i]["side"] == side]
                pick((), taken, [self._merge(other, alike)] + [abyss] * (n - 1) + [regular] * (3 - n), p * otherworldly)
        return dict(out)

    @staticmethod
    def _merge(pool, alike):
        if alike is None:
            return pool
        merged = {}
        for mod, families, w in pool:
            first = merged.setdefault((families, alike(mod)), [mod, families, 0])
            first[2] += w
        return [tuple(x) for x in merged.values()]

    def reveal(self, item, value, bone="ancient", lord=None, reroll_below=None, otherworldly=0):
        """Reveal and take the most valuable option. reroll_below: use Abyssal Echoes when the best is worth less."""
        best = defaultdict(Fraction)
        for options, p in self.reveal_options(item, bone, lord, value, otherworldly).items():
            best[max(options, key=lambda m: (value(m), m))] += p
        if reroll_below is not None:
            missed = sum((p for m, p in best.items() if value(m) < reroll_below), Fraction(0))
            best = {m: p * missed + (p if value(m) >= reroll_below else 0) for m, p in best.items()}
        hidden = next(m for m in item.mods if m.id[0] == "?")
        return {item.minus(hidden).plus(replace(m, desecrated=True)): p for m, p in best.items() if p}

    # ---- values
    def chance_at_least(self, mod, threshold, number=0):
        """Chance that a Divine Orb rolls the mod's value to `threshold` or more. Decimals roll in steps of 0.01."""
        low, high = self.values(mod)[number]
        step = 1 if low == int(low) and high == int(high) else 100
        low, high, wanted = round(low * step), round(high * step), ceil(round(threshold * step, 6))
        return Fraction(min(max(high - wanted + 1, 0), high - low + 1), high - low + 1)

    def sanctified_at_least(self, value, threshold):
        """Chance that sanctifying turns a value into `threshold` or more: it is multiplied by 0.78 to 1.22.
        The guess: every hundredth is equally likely. The result is rounded to a whole number."""
        if value != int(value):
            raise CraftError("sanctifying values with decimals is not modelled")
        return Fraction(sum((int(value) * f + 50) // 100 >= threshold for f in range(78, 123)), 45)
