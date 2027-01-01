"""The crafts, written as plans: look at the item, say what to click next.

A plan may treat mods it does not care about as one (`_plain`), which keeps the number of items small.
"""
from dataclasses import replace
from fractions import Fraction

from .bench import PREFIX, SUFFIX, Bench, Item, Mod, then
from .solve import Step

MELEE, CRIT, CRIT_DAMAGE = "5072", "5074", "5075"
LIFE, SPIRIT, BREACH = "5042", "5076", "7028"
FLATS = {"5045", "5046", "5047", "5048"}  # physical, fire, cold, lightning
TOP_FLAT = 7      # tier index: 7 is tier 2, 8 is tier 1
LIFE_100 = 6      # 100 or more
CRIT_30 = 4       # 30% or more, on gloves
LIFE_120 = 7
SPIRIT_43, SPIRIT_38 = 3, 2


def _find(item, mod_id):
    return next((m for m in item.mods if m.id == mod_id), None)


class MeleeCritGloves:
    """Quick plan: one forced top flat. Fractured +2 Melee, Chaos for crit chance, Hysteria, double Perfect Exalt, desecrate a top flat.
    Not Leo's own process, which is in strategies/."""

    name = "gloves"
    title = "+2 Melee crit gloves with a desecrated top flat"
    base = ("Magic +2 Melee gloves", "melee-crit-gloves", "melee")  # its name here, then the price file and the mod there
    guesses = ()

    def __init__(self, data, assume):
        self.bench = Bench(data, "Gloves (STR/DEX)", 82)
        self.start = Item("magic", (Mod(MELEE, 1), Mod(LIFE, 0)))

    def plan(self, item):
        b = self.bench
        if item.rarity == "magic":
            return self._make_base()
        crit = _find(item, CRIT)
        if not crit or crit.tier < CRIT_30:
            return self._step("Chaos for crit chance 30+", {"Chaos Orb": 1}, b.chaos(item))
        if not _find(item, CRIT_DAMAGE):
            if not b.on_side(item, PREFIX):
                return self._step("Exalt a throwaway prefix", {"Exalted Orb": 1, "Omen of Sinistral Exaltation": 1}, b.exalt(item, side=PREFIX))
            return self._step("Essence of Hysteria", {"Essence of Hysteria": 1, "Omen of Sinistral Crystallisation": 1},
                              b.essence(item, "Essence of Hysteria", PREFIX))
        hidden = next((m for m in item.mods if m.desecrated), None)
        if len(b.on_side(item, PREFIX)) == 0:
            return self._step("Double Perfect Exalt", {"Perfect Exalted Orb": 1, "Omen of Greater Exaltation": 1}, b.exalt(item, "perfect", count=2))
        if hidden is None:  # the suffixes are full, so the bone has to add a prefix
            dist = then(b.desecrate(item), lambda i: b.reveal(i, self._is_top, reroll_below=1))
            return self._step("Desecrate", {"Ancient Rib": 1, "Omen of Abyssal Echoes": 1}, dist)
        if not self._is_top(hidden):
            return self._step("Clear a miss", {"Omen of Light": 1, "Orb of Annulment": 1}, b.annul(item, light=True))
        return None

    def _make_base(self):
        """Regal and Exalt to four mods, fracture, and Annul down to the fracture plus one. A miss starts over."""
        b = self.bench
        four = Item("rare", (Mod(MELEE, 1), Mod(LIFE, 0), Mod("5043", 0), Mod("5038", 0)))  # the junk does not matter
        hit = sum(p for i, p in b.fracture(four).items() if _find(i, MELEE).fractured)
        ready = Item("rare", (Mod(MELEE, 1, fractured=True), Mod(LIFE, 0)))
        uses = {self.base[0]: 1, "Regal Orb": 1, "Exalted Orb": 1, "Fracturing Orb": 1, "Orb of Annulment": 2 * float(hit)}
        return Step("Fracture +2 Melee", uses, {ready: hit, self.start: 1 - hit})

    def _step(self, name, uses, dist):
        return Step(name, uses, then(dist, lambda i: {Item(i.rarity, tuple(map(self._plain, i.mods))): Fraction(1)}))

    def _plain(self, mod):
        """Tiers the plan treats alike become one."""
        if mod.id == MELEE:
            return mod
        enough = TOP_FLAT if mod.id in FLATS else {CRIT: CRIT_30, LIFE: LIFE_100}.get(mod.id)
        return replace(mod, tier=enough if enough and mod.tier >= enough else 0)

    @staticmethod
    def _is_top(mod):
        return int(mod.id in FLATS and mod.tier >= TOP_FLAT)

    def grade(self, item):
        flats = [m for m in item.mods if m.id in FLATS]
        top = sum(map(self._is_top, flats))
        low = len(flats) - top
        if top > 1:
            return f"{top} top flats"
        if low:
            return "1 top flat, " + ("two lower flats" if low == 2 else "one lower flat")
        life = _find(item, LIFE)
        return "1 top flat, life 100+" if life and life.tier >= LIFE_100 else "1 top flat, nothing useful"


class MeleeSpiritAmulet:
    """+4 Melee, spirit 40+ and life 120+ on a cheap fractured base, with the last suffix desecrated."""

    name = "amulet"
    title = "+4 Melee amulet with spirit 40+ and life 120+"
    base = ("Fractured +3 Melee amulet", "melee-spirit-amulet", "melee")
    guesses = ("catalyst_boost", "catalysts_per_slam")

    def __init__(self, data, assume):
        self.bench = Bench(data, "Amulet", 81)
        self.boost = (data.catalysts["Flesh"], Fraction(assume["catalyst_boost"]))
        self.catalysts = assume["catalysts_per_slam"]
        self.worth_by_tier = {i: {int(t): w for t, w in tiers.items()} for i, tiers in assume.amulet_suffix_worth.items()}
        self.start = Item("rare")

    def plan(self, item):
        b = self.bench
        if not item.mods:
            uses = {self.base[0]: 1, "Orb of Annulment": 2}  # a four-mod base, down to the fracture plus one
            return Step("Buy a base", uses, {Item("rare", (Mod(MELEE, 2, fractured=True), Mod("5043", 0))): 1})
        prefixes, suffixes = b.on_side(item, PREFIX), b.on_side(item, SUFFIX)
        spirit, breach, life = self._spirit(item), _find(item, BREACH), _find(item, LIFE)
        life = life if life and life.tier >= LIFE_120 else None
        if not breach:  # first, because its mod is fractured and nothing later can remove it
            if len(suffixes) == 1:
                return self._step("Exalt a throwaway suffix", {"Exalted Orb": 1, "Omen of Dextral Exaltation": 1}, b.exalt(item, side=SUFFIX))
            return self._step("Essence of the Breach", {"Essence of the Breach": 1, "Omen of Dextral Crystallisation": 1},
                              b.essence(item, "Essence of the Breach", SUFFIX))
        if not spirit:
            if all(m.fractured for m in item.mods):
                return self._step("Exalt a mod to reroll", {"Exalted Orb": 1}, b.exalt(item))
            return self._step("Chaos for spirit 40+", {"Chaos Orb": 1}, b.chaos(item))
        if len(prefixes) < 3:
            uses = {"Perfect Exalted Orb": 1, "Omen of Catalysing Exaltation": 1, "Omen of Sinistral Exaltation": 1, "Flesh Catalyst": self.catalysts}
            return self._step("Slam life", uses, b.exalt(item, "perfect", PREFIX, boost=self.boost))
        if not life:
            return self._step("Annul a missed slam", {"Orb of Annulment": 1}, b.annul(item))
        if len(suffixes) == 1:
            return self._step("Greater Exalt a suffix", {"Greater Exalted Orb": 1}, b.exalt(item, "greater"))
        if len(suffixes) == 2:
            uses = {"Ancient Collarbone": 1, "Omen of the Blackblooded": 1, "Omen of Abyssal Echoes": 1, "Reaver Catalyst": 34}
            dist = then(b.desecrate(item), lambda i: b.reveal(i, self._worth, lord="kurgal", reroll_below=1.3))
            return self._step("Desecrate, then 34 Reaver Catalysts", uses, dist)
        return None

    def _spirit(self, item):
        mod = _find(item, SPIRIT)
        return mod if mod and mod.tier >= SPIRIT_38 else None

    def _worth(self, mod):
        tiers = self.worth_by_tier.get(mod.id, {})
        return max((w for tier, w in tiers.items() if mod.tier >= tier), default=1)

    def _step(self, name, uses, dist):
        return Step(name, uses, then(dist, self._tidy))

    def _tidy(self, item):
        """Merge tiers the plan treats alike. The 38 to 42 spirit tier counts only when it rolled 40 or more."""
        low = Mod(SPIRIT, SPIRIT_38)
        plain = Item(item.rarity, tuple(m if m == low else self._plain(m) for m in item.mods))
        if low not in plain.mods:
            return {plain: Fraction(1)}
        good = self.bench.chance_at_least(low, 40)
        return {plain.minus(low).plus(Mod(SPIRIT, SPIRIT_43)): good, plain.minus(low).plus(Mod(SPIRIT, 0)): 1 - good}

    def _plain(self, mod):
        if mod.id == MELEE:
            return mod
        steps = sorted(self.worth_by_tier.get(mod.id, ()))
        steps += {SPIRIT: [SPIRIT_43], LIFE: [LIFE_120]}.get(mod.id, [])
        return replace(mod, tier=max((t for t in steps if mod.tier >= t), default=0))

    def grade(self, item):
        worth = 1
        for mod in self.bench.on_side(item, SUFFIX):
            worth *= self._worth(mod)
        return "both suffixes add value" if worth >= 1.8 else "one good suffix" if worth >= 1.3 else "weak suffixes"


CRAFTS = {craft.name: craft for craft in (MeleeCritGloves, MeleeSpiritAmulet)}
