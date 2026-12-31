"""Every currency in the game by its own name: use(bench, item, "Vaal Orb", omens=["Omen of Corruption"]).

The answer is always {item: probability}. CATALOGUE says for each name on the trade site's list what the calculator does with it.
Numbers nobody publishes are in data/assumptions.json, and GUESSES names the currencies that lean on them.
"""
import re
from dataclasses import replace
from fractions import Fraction
from itertools import combinations

from .bench import BONE_LEVEL, LORD_TAG, MIN_LEVEL, PREFIX, SIDES, SUFFIX, UNNAMED, UNREVEALED, CraftError, Item, Mod, then, uniform
from .data import Assumptions, _load

ONE = Fraction(1)
HALF = Fraction(1, 2)
GRADES = {"": "normal", "Greater ": "greater", "Perfect ": "perfect"}
DESTROYED = "destroyed"
BONDED_CORES = {f"Atziri's Soul Core of {x}" for x in ("Devotion", "Vitality", "Alacrity", "Inoculation")}
ALDUR = {"Passion of Aldur": 0, "Breath of Aldur": 1, "Ire of Aldur": 2, "Betrayal of Aldur": 3}  # column in the table of equivalents
SOCKET_BOUND = BONDED_CORES | set(ALDUR) | {
    "Raven-Touched Shard", "Serle's Triumph", "Cadigan's Epiphany", "Astrid's Creativity", "Uhtred's Sidereus", "Kolr's Hunt",
    "Vorana's Carnage", "Thrud's Might", "Medved's Tending", "Katla's Gloom"}  # these cannot be replaced, nor can any Legacy
LIMITED = {"Serle's Triumph", "Cadigan's Epiphany", "Astrid's Creativity", "Uhtred's Sidereus", "Kolr's Hunt", "Vorana's Carnage", "Thrud's Might",
           "Medved's Tending", "Katla's Gloom", "Raven-Touched Shard"}  # one of each per item
FLUXES = {"Blazing Flux": 0, "Chilling Flux": 1, "Crackling Flux": 2, "Void Flux": 3}
MARKS = {  # forgemark: (where it goes, minimum modifier level of the mod it becomes)
    "Crimson Iron": ("weapon", 0), "Sanguine Iron": ("weapon", 35), "Sovereign Iron": ("weapon", 50),
    "Scarlet Hide": ("armour", 0), "Incurable Hide": ("armour", 35), "Undying Hide": ("armour", 50),
    "Vermilion Gold": ("jewellery", 0), "Auric Gold": ("jewellery", 35), "Eternal Gold": ("jewellery", 50), "Raw Bloodstone": ("jewel", 0)}
UPGRADING = {"Sanguar Resin": "weapon", "Sanguar Thread": "armour", "Sanguar Oil": "jewellery"}
VIALS = ["Bloodvial of Komaki", "Bloodvial of Eldra", "Bloodvial of Rithva", "Bloodvial of Sevira"]  # a blood mark's tier is -1 - its place here
VIAL_TAG = {"Bloodvial of Rithva": "conquerors_maraketh_mod", "Bloodvial of Sevira": "conquerors_vampire_mod"}
SACRIFICE = {"Yaomac's Orb of Sacrifice": {"weapon", "quiver"}, "Kopec's Orb of Sacrifice": {"armour"},
             "Kamasa's Orb of Sacrifice": {"amulet", "ring", "belt"}, "Yugul's Orb of Sacrifice": {"jewel"}}
QUALITY = {"Armourer's Scrap": "armour", "Blacksmith's Whetstone": "martial", "Arcanist's Etcher": "caster", "Glassblower's Bauble": "flask"}
INFUSERS = {"Vaal Armourer's Infuser": {"armour"}, "Vaal Blacksmith's Infuser": {"martial"}, "Vaal Arcanist's Infuser": {"caster"},
            "Vaal Catalysing Infuser": {"amulet", "ring"}}
JEWELLERS = {"Lesser Jeweller's Orb": 3, "Greater Jeweller's Orb": 4, "Perfect Jeweller's Orb": 5}
SHARDS = {"Transmutation Shard": "Orb of Transmutation", "Chance Shard": "Orb of Chance", "Regal Shard": "Regal Orb", "Artificer's Shard": "Artificer's Orb"}
ON_OTHERS = {"gem": {"Vaal Orb", "Gemcutter's Prism", "Crystallised Corruption", *JEWELLERS}, "augment": {"Core Destabiliser"}}
CHAOTIC = {"Rarity": "more Rarity of Items found", "Quantity": "more Pack size", "Monsters": "more Magic and Rare Monsters", "Effectiveness": "Effectiveness"}

OMENS = {  # omen: (the currency it changes, what it changes)
    "Omen of Whittling": ("chaos", {"whittling": True}),
    "Omen of Sinistral Erasure": ("chaos", {"side": PREFIX}), "Omen of Dextral Erasure": ("chaos", {"side": SUFFIX}),
    **{f"Omen of Chaotic {k}": ("chaos", {"without": v}) for k, v in CHAOTIC.items()},
    "Omen of Greater Exaltation": ("exalt", {"count": 2}),
    "Omen of Sinistral Exaltation": ("exalt", {"side": PREFIX}), "Omen of Dextral Exaltation": ("exalt", {"side": SUFFIX}),
    "Omen of Homogenising Exaltation": ("exalt", {"homogenise": True}), "Omen of Catalysing Exaltation": ("exalt", {"catalysing": True}),
    "Omen of Homogenising Coronation": ("regal", {"homogenise": True}),
    "Omen of Sinistral Coronation": ("regal", {"side": PREFIX}), "Omen of Dextral Coronation": ("regal", {"side": SUFFIX}),
    "Omen of Sinistral Alchemy": ("alchemy", {"side": PREFIX}), "Omen of Dextral Alchemy": ("alchemy", {"side": SUFFIX}),
    "Omen of Greater Annulment": ("annul", {"count": 2}),
    "Omen of Sinistral Annulment": ("annul", {"side": PREFIX}), "Omen of Dextral Annulment": ("annul", {"side": SUFFIX}),
    "Omen of Light": ("annul", {"light": True}),
    "Omen of Sinistral Crystallisation": ("essence", {"side": PREFIX}), "Omen of Dextral Crystallisation": ("essence", {"side": SUFFIX}),
    "Omen of Sinistral Necromancy": ("bone", {"side": PREFIX}), "Omen of Dextral Necromancy": ("bone", {"side": SUFFIX}),
    "Omen of the Liege": ("bone", {"lord": "amanamu"}), "Omen of the Blackblooded": ("bone", {"lord": "kurgal"}),
    "Omen of the Sovereign": ("bone", {"lord": "ulaman"}), "Omen of Abyssal Echoes": ("bone", {"echoes": True}),
    "Omen of Putrefaction": ("bone", {"putrefy": True}),
    "Omen of Corruption": ("vaal", {"change": True}),
    "Omen of the Blessed": ("divine", {"implicit": True}), "Omen of Sanctification": ("divine", {"sanctify": True}),
    "Omen of Chance": ("chance", {"keep": True}), "Omen of the Ancients": ("chance", {"random_unique": True}),
}


def use(bench, item, name, omens=(), **choice):
    """Use one currency on the item. `choice` is what the player picks: mod=, replace=, value= and so on, see each function."""
    if name not in HANDLERS:
        raise CraftError(CATALOGUE[name][1] if name in CATALOGUE else f"no currency called {name!r}")
    kind, function, fixed = HANDLERS[name]
    for omen in omens:
        if omen not in OMENS:
            raise CraftError(f"{omen} does not change a craft")
        if OMENS[omen][0] != kind:
            raise CraftError(f"{omen} does nothing with {name}")
        clash = set(OMENS[omen][1]) & set(choice)
        if clash:
            raise CraftError(f"two omens or choices for the same thing: {', '.join(sorted(clash))}")
        choice.update(OMENS[omen][1])
    if item and item.rarity in ("gem", "augment") and name not in ON_OTHERS[item.rarity] and not name.startswith(("Uncut", "Thaumaturgic")):
        raise CraftError(f"{name} does nothing on this")
    if item and "foreseen" in item.notes:  # any change removes the foresight
        item = _note(item, drop="foreseen")
    return function(bench, item, **fixed, **choice)


def foresee(dist, item, good):
    """Hinekora's Lock: look at the result of the next currency, and use it only if `good(result)`.
    The rest of the time the item stays as it is, the currency is kept, and the Lock is spent."""
    out = {result: p for result, p in dist.items() if good(result)}
    missed = 1 - sum(out.values())
    if missed:
        plain = _note(item, drop="foreseen")
        out[plain] = out.get(plain, 0) + missed
    return out


# ---- small helpers
def _note(item, *add, drop=None):
    return replace(item, notes=tuple(n for n in item.notes if n != drop) + add)


def item_class(bench):
    """weapon, quiver, armour, amulet, ring, belt, jewel, flask, charm, waystone or tablet."""
    if bench.base_name == "Quiver":
        return "quiver"
    if bench.group == "jewellery":
        return bench.base_name.lower()
    if "weapon" in bench.group:
        return "weapon"
    if bench.group in ("offhand", "body armour", "boots", "gloves", "helmet"):
        return "armour"
    return bench.group


def is_caster(bench):
    return item_class(bench) == "weapon" and any(word in bench.base_name for word in ("Wand", "Staff", "Sceptre")) and bench.base_name != "Warstaff"


def _classes(bench):
    kind = item_class(bench)
    return {kind} | ({"caster" if is_caster(bench) else "martial"} if kind == "weapon" else set())


def _only(bench, allowed, name):
    if not _classes(bench) & set(allowed):
        raise CraftError(f"{name} does not work on {bench.base_name}")


def max_sockets(bench):
    """Artificer's Orb: two on body armour and two-handed weapons, one on other armour and weapons. Never on sceptres.
    Its text names wands and staves; that they follow the one- and two-handed numbers is likely, not published."""
    if not _classes(bench) & {"armour", "weapon"} or bench.base_name == "Sceptre":
        return 0
    return 2 if bench.group in ("body armour", "two-handed weapon") else 1


def max_quality(bench, item):
    """20, or 40 with Legacy of Serle's Grit in a socket, and 20 more with the mod of Essence of the Breach."""
    return (40 if "Legacy of Serle's Grit" in item.augments else 20) + 20 * sum(bench.name(m) == "+#% to Maximum Quality" for m in item.mods)


# ---- the orbs the Bench already has
def _chaos(bench, item, grade, without=None, alike=None, **omens):
    if without is None:
        return bench.chaos(item, grade, **omens)
    _only(bench, {"waystone"}, "a chaotic omen")
    bench._need(item, "rare")
    bench._floor(MIN_LEVEL["rare"][grade])
    kept = [m for m in item.mods if m.fractured]
    sides = [bench.side(m) for m in item.mods if not m.fractured]
    alike = alike or (lambda m: Mod("*" + bench.side(m)))
    return bench._fill(replace(item, mods=tuple(kept)), sides, alike, min_level=MIN_LEVEL["rare"][grade],
                       allowed=lambda info: without not in info["name"])


def _alchemy(bench, item, alike=None, side=None):
    return bench.alchemy(item, alike or (lambda m: Mod("*" + bench.side(m))), side)


def _exalt(bench, item, grade, catalysing=False, **omens):
    if not catalysing:
        return bench.exalt(item, grade, **omens)
    if not item.quality_type or not item.quality:
        raise CraftError("Catalysing Exaltation needs catalyst quality on the item")
    boost = 1 + (Fraction(str(bench.guess["catalyst_boost"])) - 1) * item.quality / 20
    spent = replace(item, quality=0, quality_type="")
    return bench.exalt(spent, grade, boost=(bench.data.catalysts[item.quality_type], boost), **omens)


def _desecrate(bench, item, bone, classes, name, value=None, reroll_below=None, side=None, lord=None, echoes=False, putrefy=False, otherworldly=0):
    """Without `value` the mod stays unrevealed. With it, the most valuable of the three is taken at the Well of Souls;
    reroll_below is when to use Abyssal Echoes."""
    _only(bench, classes, name)
    bench._floor(BONE_LEVEL[bone])
    if bone == "gnawed" and bench.item_level > 64:
        raise CraftError("Gnawed bones need an item of level 64 or less")
    if lord:
        bench.needs_lord_kind()
    if echoes and value is not None and reroll_below is None:
        raise CraftError("say when to reroll: reroll_below=")
    if not echoes:
        reroll_below = None
    if putrefy:
        bench._need(item, "rare")
        kept = tuple(m for m in item.mods if m.fractured)
        blank = replace(item, mods=kept)
        free = [s for s in SIDES if side in (None, s) for _ in range(bench.room(blank, s) - len(bench.on_side(blank, s)))]
        if not free:
            raise CraftError("no room for a desecrated mod")
        count = min(len(free), int(bench.guess["putrefaction_mods"]))
        dist = uniform(sorted({tuple(sorted(c)) for c in combinations(free, count)}))
        dist = {replace(blank, mods=kept + tuple(UNREVEALED[s] for s in c), corrupted=1): p for c, p in dist.items()}
    else:
        dist = bench.desecrate(item, side)
    if value is None:
        return dist
    chance = Fraction(str(bench.guess["otherworldly_chance"])) if otherworldly else 0
    while any(m.id[0] == "?" for i in dist for m in i.mods):
        dist = then(dist, lambda i: bench.reveal(i, value, bone, lord, reroll_below, chance) if any(m.id[0] == "?" for m in i.mods) else {i: ONE})
    return dist


# ---- values
def _divine(bench, item, want=(), implicit=False, sanctify=False, roll=None):
    """want: [(mod, lowest value you accept, which number on the mod)]. The result says whether all of them landed.
    With Omen of the Blessed, roll=(low, high, lowest you accept) for the implicit. Sanctify: want=[(the value now, lowest you accept)]."""
    if sanctify:
        bench._need(item, "rare")
        chance, done = ONE, _note(item, "sanctified")
        for now, lowest in want:
            chance *= bench.sanctified_at_least(now, lowest)
    else:
        bench._modifiable(item)
        chance, done = ONE, item
        if implicit:
            if want:
                raise CraftError("Omen of the Blessed only rerolls the implicit: use roll=")
            if roll:
                low, high, lowest = roll
                chance = Fraction(min(max(high - lowest + 1, 0), high - low + 1), high - low + 1)
        for mod, lowest, *number in want:
            if mod not in item.mods or mod.fractured:
                raise CraftError("a Divine Orb cannot reroll that mod")
            chance *= bench.chance_at_least(mod, lowest, *number)
    if not want and not roll:
        return {done: ONE}
    out = {_note(done, "wanted values"): chance, done: 1 - chance}
    return {i: p for i, p in out.items() if p}


# ---- corruption
def _vaal(bench, item, change=False, alike=None):
    """Four equally likely results on gear and jewels, as Craft of Exile has it and players find. GGG has not published them.
    Wands, staves and sceptres have a fifth, a socket (0.2.0g patch notes); its chance is Leo's estimate, the others share the rest.
    An Atziri soul core in a socket does what Omen of Corruption does: something always changes.
    Mods that get rerolled show as 'some other prefix', unless `alike` says which mods to keep apart (Mod: Mod)."""
    bench._modifiable(item)
    done = replace(item, corrupted=1)
    kind = item_class(bench)
    change = change or bool(BONDED_CORES & set(item.augments))
    socket = None
    if item.rarity == "gem":
        results = _gem_results(done)
    elif kind == "waystone":
        results = _waystone_results(bench, done)
    elif kind == "tablet":
        raise CraftError("tablets are corrupted with an Ancient Infuser")
    elif kind in ("flask", "charm"):
        results = [{replace(done, quality=max(23, item.quality)): ONE}]
    else:
        reroll = {_note(done, "values between 0.78 and 1.22 of normal"): ONE} if item.rarity == "unique" else _reroll(bench, done, alike)
        results = [reroll, _corruption_enchants(bench, done)]
        if kind == "jewel":
            results.append(_add_or_remove(bench, done))
        elif kind in ("weapon", "armour"):
            more_sockets = {replace(done, sockets=item.sockets + 1): ONE}
            if is_caster(bench):
                results.append({replace(done, quality=max(23, item.quality)): ONE})
                socket = more_sockets
            else:
                results.append(more_sockets)
        results = [r for r in results if r]
    if not change:
        results.append({done: ONE})
    odds = uniform(range(len(results)))
    if socket:  # five results in all when nothing is ruled out, so each of the other four has a quarter of the rest
        chance = Fraction(str(bench.guess["caster_socket_chance"]))
        other = (1 - chance) / 4
        total = chance + other * len(results)
        odds = {n: other / total for n in odds} | {len(results): chance / total}
        results.append(socket)
    return then(odds, lambda n: results[n])


def _open(item, function):
    """Run a step on a corrupted item that only the corrupting currencies may take."""
    return {replace(i, corrupted=item.corrupted): p for i, p in function(replace(item, corrupted=0)).items()}


def _reroll(bench, item, alike):
    """One to three mods (equally likely) are replaced by random ones of the same side."""
    loose = [m for m in item.mods if not m.fractured]
    if not loose:
        return None
    alike = alike or (lambda m: m if m in item.mods or m.id[0] in UNNAMED else Mod("*" + bench.side(m)))

    def swap(i, gone):
        kept = i
        for m in gone:
            kept = kept.minus(m)
        return bench._fill(kept, [bench.side(m) for m in gone], alike)
    counts = uniform(range(1, min(3, len(loose)) + 1))
    return _open(item, lambda i: then(counts, lambda n: then(uniform(combinations(loose, n)), lambda gone: swap(i, gone))))


def _enchant(bench, item):
    """A random corruption enchantment, each equally likely, never of a family the item already has as one."""
    pool = bench.data.pools.get(bench.base_name, {}).get("corrupted", [])
    families = {f for c in pool if c["id"] in item.enchants for f in c["families"]}
    fits = [c["id"] for c in pool if c["level"] <= bench.item_level and not families & set(c["families"])]
    return {replace(item, enchants=item.enchants + (c,)): p for c, p in uniform(fits).items()} if fits else None


def _corruption_enchants(bench, item):
    """One enchantment, or two with the mod of Essence of Insanity. The guess: that mod only matters when the result is an enchantment."""
    first = _enchant(bench, item)
    if first and any(bench.name(m) == "On Corruption, Item gains two Enchantments" for m in item.mods):
        return then(first, lambda i: _enchant(bench, i) or {i: ONE})
    return first


def _add_or_remove(bench, item):
    """Jewels: a mod is added, even past the limit, or removed."""
    add = _open(item, lambda i: bench.roll(i, sides=SIDES))
    if not any(not m.fractured for m in item.mods):
        return add
    remove = _open(item, bench.remove)
    return then(uniform("+-"), lambda n: add if n == "+" else remove)


def _gem_results(item):
    return [uniform([replace(item, level=item.level + 1), replace(item, level=max(item.level - 1, 1))]),
            uniform([replace(item, sockets=item.sockets + 1), replace(item, sockets=max(item.sockets - 1, 0))]),
            uniform(replace(item, quality=max(item.quality + q, 0)) for q in range(-7, 4))]


def _waystone_results(bench, item):
    results = [uniform(replace(item, level=min(max(item.level + step, 1), 16)) for step in (1, -1))]
    if item.mods:
        results.append(uniform(replace(item, mods=tuple(Mod("*" + side) for _ in item.mods)) for side in SIDES))
    if item.rarity == "rare":
        results.append({_note(item, "extra mods past the limit"): ONE})
    return results


def _architect(bench, item):
    """Half the time the item is destroyed, otherwise it gets a second enchantment of another family."""
    if item.corrupted != 1:
        raise CraftError("needs an item corrupted once")
    if item.rarity == "gem" or item_class(bench) in ("waystone", "tablet", "flask", "charm"):
        raise CraftError("only works on equipment and jewels")
    better = _enchant(bench, replace(item, corrupted=2))
    if not better:
        raise CraftError("no enchantment left to add")
    return {Item(DESTROYED): HALF, **{i: p / 2 for i, p in better.items()}}


def _crystallised(bench, item):
    if item.rarity != "gem" or item.corrupted != 1:
        raise CraftError("needs a gem corrupted once")
    results = _gem_results(replace(item, corrupted=2))
    return {Item(DESTROYED): HALF, **{i: p / 2 for i, p in then(uniform(range(3)), lambda n: results[n]).items()}}


def _sacrifice(bench, item, classes, name):
    """One of the enchantments is upgraded and one random mod is removed."""
    _only(bench, classes, name)
    if item.rarity != "rare" or not item.corrupted:
        raise CraftError("needs a corrupted rare item")
    usable = [e for e in item.enchants if e in bench.data.upgrades]
    if not usable:
        raise CraftError("no corruption enchantment that can be upgraded")
    lighter = _open(item, bench.remove)

    def upgrade(i, enchant):
        rest = list(i.enchants)
        rest.remove(enchant)
        return replace(i, enchants=tuple(rest) + (enchant + "+",))
    return then(uniform(usable), lambda e: {upgrade(i, e): p for i, p in lighter.items()})


def _siphon(bench, item):
    """A random mod drops a tier; the values of the others go up, to at most 110% of their range."""
    _only(bench, {"amulet", "ring", "belt"}, "Vaal Siphoner")
    if item.rarity != "rare" or not item.corrupted or not item.mods:
        raise CraftError("needs corrupted rare jewellery")
    raised = _note(item, "other values raised")
    return then(uniform(item.mods), lambda m: {raised.minus(m).plus(replace(m, tier=max(m.tier - 1, 0))): ONE})


def _infuse(bench, item, classes, name):
    """+1 quality past the maximum, up to 10 more. The chance to corrupt is 5% for each point already above it."""
    _only(bench, classes, name)
    bench._modifiable(item)
    most = max_quality(bench, item)
    if not most <= item.quality < most + 10:
        raise CraftError(f"needs quality from {most} to {most + 9}")
    corrupt = Fraction(5 * (item.quality - most), 100)
    better = replace(item, quality=item.quality + 1)
    return {i: p for i, p in ((better, 1 - corrupt), (replace(better, corrupted=1), corrupt)) if p}


def _destabilise(bench, item):
    """item: Item("augment", augments=(name,)). A copy, another core, a Thesis, or destroyed. The split is not published."""
    if item.rarity != "augment" or "Soul Core" not in item.augments[0]:
        raise CraftError('needs a soul core: Item("augment", augments=("Soul Core of Tacati",))')
    core = item.augments[0]
    others = [n for n in CATALOGUE if "Soul Core" in n and n != core and n.startswith("Soul Core") == core.startswith("Soul Core")]
    results = [{replace(item, augments=(core, core)): ONE}, uniform(replace(item, augments=(n,)) for n in others),
               uniform(replace(item, augments=(n,)) for n in CATALOGUE if n.endswith("Thesis")), {Item(DESTROYED): ONE}]
    return then(uniform(range(4)), lambda n: results[n])


def _ancient_infuser(bench, item):
    """Destroyed, a mod past the limit, up to 10 more uses, or another type with new mods. The split is not published."""
    _only(bench, {"tablet"}, "Ancient Infuser")
    bench._modifiable(item)
    done = replace(item, corrupted=1)
    results = [{Item(DESTROYED): ONE}, _open(done, lambda i: bench.roll(i, sides=SIDES)),
               {_note(done, "up to 10 more uses"): ONE}, {_note(replace(done, mods=()), "another type of tablet with new mods"): ONE}]
    return then(uniform(range(4)), lambda n: results[n])


# ---- quality, sockets, gems
def _quality(bench, item, wanted, name):
    _only(bench, {wanted, "charm"} if wanted == "flask" else {wanted}, name)
    return _raise_quality(bench, item, bench.guess["quality_per_use"])


def _raise_quality(bench, item, points):
    bench._modifiable(item)
    most = max_quality(bench, item)
    if item.quality >= most:
        raise CraftError("already at the maximum quality")
    return {replace(item, quality=min(item.quality + int(points), most)): ONE}


def _catalyst(bench, item, catalyst, classes, name):
    """+5 on a normal item, +2 on a magic one, +1 on a rare one, as Craft of Exile has it. Another type starts from nothing."""
    _only(bench, classes, name)
    if item.quality_type != catalyst:
        item = replace(item, quality=0, quality_type=catalyst)
    return _raise_quality(bench, item, {"normal": 5, "magic": 2}.get(item.rarity, 1))


def _gemcutter(bench, item):
    if item.rarity != "gem":
        raise CraftError("needs a gem")
    return _raise_quality(bench, item, 5)


def _jeweller(bench, item, sockets):
    bench._modifiable(item)
    if item.rarity != "gem" or item.sockets >= sockets:
        raise CraftError(f"needs a gem with fewer than {sockets} support sockets")
    return {replace(item, sockets=sockets): ONE}


def _gem_level(bench, item, level):
    bench._modifiable(item)
    if item.rarity != "gem" or item.level >= level:
        raise CraftError(f"needs a gem below level {level}")
    return {replace(item, level=level): ONE}


def _cut_gem(bench, item, level):
    """item None: a new gem. Otherwise the gem to raise."""
    return {Item("gem", level=level, sockets=2): ONE} if item is None else _gem_level(bench, item, level)


def _artificer(bench, item):
    bench._modifiable(item)
    if item.sockets >= max_sockets(bench):
        raise CraftError("no more augment sockets fit")
    return {replace(item, sockets=item.sockets + 1): ONE}


def _socket_bound(name):
    return name in SOCKET_BOUND or name.startswith("Legacy of ")


def _limited(name):
    """The 'Limited to: 1' group an augment belongs to, or None."""
    if name.startswith("Legacy of "):
        return "Aldur's Legacy"
    if name.endswith((" Gaze", " Thesis")) or name.startswith(("Emergent ", "Carved ")):
        return "Ancient Augment"
    return name if name in LIMITED else None


def _socket(bench, item, name, replacing=None):
    """Put a rune, soul core or idol in a socket. replacing: the augment it pushes out, when no socket is free."""
    effects = bench.data.augments.get(name)
    if not effects or not any(bench.base_name in bases for bases in effects.values()):
        raise CraftError(f"{name} does nothing on {bench.base_name}")
    if item.corrupted and _socket_bound(name) or set(item.notes) & {"mirrored", "sanctified"}:
        raise CraftError("the item can no longer be changed")
    held = list(item.augments)
    if replacing is not None:
        if replacing not in held or _socket_bound(replacing):
            raise CraftError(f"{replacing} cannot be replaced")
        held.remove(replacing)
    elif len(held) >= item.sockets:
        raise CraftError("no empty augment socket")
    if _limited(name) and _limited(name) in map(_limited, held):
        raise CraftError(f"limited to one: {_limited(name)}")
    placed = replace(item, augments=tuple(held) + (name,))
    if name in ALDUR:
        return _convert_all(bench, placed, ALDUR[name])
    if name == "Cadigan's Epiphany":
        return {_note(replace(item, augments=(), sockets=0), "jewel socket"): ONE}
    if name == "Aldur's Legacy":
        if item.rarity != "unique":
            raise CraftError("needs a Kalguuran or Ezomyte unique")
        return {Item("augment", augments=("Legacy of the unique",)): ONE}
    if name == "Masterwork Rune":
        raise CraftError("say which rune: use(..., 'Masterwork Rune', rune=...)")
    return {placed: ONE}


def _masterwork(bench, item, rune):
    """Lesser to normal to Greater to Perfect, for a rune already in the item."""
    steps = ["Lesser ", "", "Greater ", "Perfect "]
    grade = next((g for g in ("Lesser ", "Greater ", "Perfect ") if rune.startswith(g)), "")
    better = None if grade == "Perfect " else steps[steps.index(grade) + 1] + rune[len(grade):]
    if set(item.notes) & {"mirrored", "sanctified"}:
        raise CraftError("the item can no longer be changed")
    if rune not in item.augments or better not in CATALOGUE:
        raise CraftError(f"{rune} is not in the item or has no better version")
    held = list(item.augments)
    held.remove(rune)
    return {replace(item, augments=tuple(held) + (better,)): ONE}


def _extract(bench, item):
    """The item is destroyed; the augments in it come back, except socket-bound ones."""
    back = tuple(a for a in item.augments if not _socket_bound(a))
    if not back:
        raise CraftError("nothing to get back")
    return {Item(DESTROYED, augments=back): ONE}


# ---- converting mods to another element
def _text(bench, mod):
    """The mod as the game writes it, with the range of its tier: +(6—10)% to Fire Resistance."""
    values = iter(bench._tier(mod)[2] or [])
    show = lambda v: f"({v[0]:g}—{v[1]:g})" if isinstance(v, list) and v[0] != v[1] else f"{v[0] if isinstance(v, list) else v:g}"
    return re.sub("#", lambda _: show(next(values, "#")), bench.data.mods[mod.id]["name"])


def _key(text):
    return re.sub(r"\s", "", text).lower()


def _convertible(bench, item, column, only=""):
    """{mod: the text it turns into} for the mods that are of another element."""
    found = {}
    for mod in item.mods:
        if mod.id[0] in UNNAMED or mod.fractured:
            continue
        row = next((r for r in bench.data.equivalents if _key(_text(bench, mod)) in map(_key, r)), None)
        if row and only in row[0] and _key(row[column]) != _key(_text(bench, mod)) and (column == 3 or _key(row[3]) != _key(_text(bench, mod))):
            found[mod] = row[column]
    return found


def _by_text(bench, text, like):
    """The mod on this base with exactly this text, or one made for it."""
    flags = {"desecrated": like.desecrated, "crafted": like.crafted}
    for mod_id, tiers in bench._tiers.items():
        if bench.data.mods[mod_id]["side"] == bench.side(like):
            for tier in range(len(tiers)):
                if _key(_text(bench, Mod(mod_id, tier))) == _key(text):
                    return Mod(mod_id, tier, **flags)
    info = bench.data.mods[like.id]
    return Mod(bench.data.text_mod(text, info["side"], {"families": info["families"], "tags": info["tags"], "level": bench.level(like)}), 0, **flags)


def _flux(bench, item, column):
    """One random resistance mod becomes the same tier of another resistance."""
    bench._modifiable(item)
    found = _convertible(bench, item, column, only="Resistance")
    if not found:
        raise CraftError("no resistance to convert")
    return then(uniform(found), lambda m: {item.minus(m).plus(_by_text(bench, found[m], m)): ONE})


def _perfect_flux(bench, item):
    """Upgrades the skills on an item to level 20."""
    if item_class(bench) not in ("weapon", "quiver", "armour", "amulet", "ring", "belt"):
        raise CraftError("needs equipment")
    bench._modifiable(item)
    return {_note(item, "skills at level 20"): ONE}


def _convert_all(bench, item, column):
    if item.rarity != "rare" or item_class(bench) != "weapon":
        raise CraftError("needs a rare weapon")
    bench._modifiable(item)
    for mod, text in _convertible(bench, item, column).items():
        item = item.minus(mod).plus(_by_text(bench, text, mod))
    return {item: ONE}


# ---- forgemarks
def _mark_room(bench, item, name, where):
    kinds = {"weapon": {"weapon", "quiver"}, "armour": {"armour", "belt"}, "jewellery": {"amulet", "ring"}, "jewel": {"jewel"}}
    _only(bench, kinds[where], name)
    bench._need(item, "rare")
    if any(m.fractured for m in item.mods):
        raise CraftError("the item has a fractured mod")


def _chosen(item, mod):
    if mod not in item.mods or mod.id[0] in UNNAMED:
        raise CraftError("say which mod of the item: mod=")


def _forgemark(bench, item, name, where, level, mod):
    """mod: the one it takes the place of. Reforging then turns each mark into a random fractured mod."""
    _mark_room(bench, item, name, where)
    bench._floor(level)
    if not level and where != "jewel" and bench.item_level > 64:
        raise CraftError("the lowest forgemarks need an item of level 64 or less")
    _chosen(item, mod)
    return {item.minus(mod).plus(Mod("#" + bench.side(mod), level)): ONE}


def _upgrading_mark(bench, item, name, where, mod):
    _mark_room(bench, item, name, where)
    _chosen(item, mod)
    if bench.item_level > 35:
        raise CraftError("upgrading marks need an item of level 35 or less")
    return {item.minus(mod).plus(replace(mod, marked=True)): ONE}


def _bloodvial(bench, item, name, mod):
    where = {"Bloodvial of Komaki": {"weapon"}, "Bloodvial of Eldra": {"armour"}, "Bloodvial of Rithva": {"amulet", "ring"},
             "Bloodvial of Sevira": {"amulet", "belt"}}[name]
    _only(bench, where, name)
    bench._need(item, "rare")
    bench._floor(65)
    _chosen(item, mod)
    if bench.side(mod) != SUFFIX or any(m.fractured for m in item.mods) or any(m.id == "#suffix" and m.tier < 0 for m in item.mods):
        raise CraftError("takes the place of a suffix, once, on an item without a fractured mod")
    return {item.minus(mod).plus(Mod("#suffix", -1 - VIALS.index(name))): ONE}


def _reforge(bench, item, alike=lambda mod: mod):
    """The Reforging Bench. alike(mod) merges results, worth using with three marks or more."""
    marks = [m for m in item.mods if m.id[0] == "#"]
    if not marks and not any(m.marked for m in item.mods):
        raise CraftError("no forgemark on the item")
    kept = tuple(replace(m, marked=False, tier=min(m.tier + 1, len(bench._tiers[m.id]) - 1)) if m.marked else m
                 for m in item.mods if m.id[0] != "#")
    dist = {replace(item, mods=kept): ONE}
    for mark in sorted(marks):
        def turn(i, mark=mark):
            new = _bloodforged(bench, i, VIALS[-1 - mark.tier]) if mark.tier < 0 else bench.roll(i, mark.tier, bench.side(mark))
            had = set(i.mods)
            out = {}
            for result, p in new.items():
                fresh = alike(replace(next(m for m in result.mods if m not in had), fractured=True))
                key = i.plus(fresh)
                out[key] = out.get(key, 0) + p
            return out
        dist = then(dist, turn)
    return dist


def _bloodforged(bench, item, vial):
    """Each of the base's Bloodforged mods is equally likely."""
    blocked = bench.blocks(item.mods)
    fits = [i for i in bench.data.special_pool(bench.base_name, "bloodmark")
            if VIAL_TAG.get(vial, "") in ["", *bench.data.mods[i]["tags"]] and not blocked(i) and bench.level(Mod(i)) <= bench.item_level]
    if not fits:
        raise CraftError("no Bloodforged mod fits; they need item level 65")
    return uniform(item.plus(Mod(i)) for i in fits)


# ---- emotions, uniques, the rest
def _emotion(bench, item, name):
    """Jewels lose a random mod and gain the emotion's. Amulets get the notable the three emotions spell out."""
    if item_class(bench) == "amulet":
        bench._modifiable(item)
        return {_note(item, "notable from emotions"): ONE}
    choices = bench.data.emotions.get(bench.base_name, {}).get(name)
    if not choices:
        raise CraftError(f"{name} does nothing on {bench.base_name}")
    bench._crafted_room(item)
    blocked = bench.blocks(item.mods)
    mods = [Mod(i, 0, crafted=True, fractured=name.endswith("Contempt")) for i in choices if not blocked(i)]
    if not mods:
        raise CraftError("the item already has a mod of this type")
    return bench._place(item, mods, True, None)


def _chance(bench, item, chance=None, keep=False, random_unique=False):
    """chance: that this base turns unique. Not published; the default is a rough guess."""
    bench._need(item, "normal")
    unique = replace(item, rarity="unique")
    if random_unique:
        return {_note(unique, "random unique of the class"): ONE}
    chance = Fraction(str(chance if chance is not None else bench.guess["unique_chance"]))
    return {unique: chance, item if keep else Item(DESTROYED): 1 - chance}


def _cultivate(bench, item, vaal=False):
    """vaal=True: the item is a corrupted Vaal unique, and up to two of its mods are replaced."""
    if item.rarity != "unique" or vaal and not item.corrupted:
        raise CraftError("needs a unique; a Vaal unique has to be corrupted")
    note = "up to two mods replaced" if vaal else "random unique of the class"
    return {_note(replace(item, corrupted=max(item.corrupted, 1)), note): ONE}


def _mirror(bench, item):
    """The result is the copy; the item itself stays as it was."""
    bench._modifiable(item)
    if item.rarity == "unique":
        raise CraftError("a unique cannot be mirrored")
    return {_note(item, "mirrored"): ONE}


def _lock(bench, item):
    bench._modifiable(item)
    return {_note(item, "foreseen"): ONE}


def _same(bench, item):
    return {item: ONE}


# ---- which name does what
def _handlers():
    table = {}
    for word, grade in GRADES.items():
        table[f"{word}Orb of Transmutation"] = ("transmute", lambda b, i, grade: b.transmute(i, grade), {"grade": grade})
        table[f"{word}Orb of Augmentation"] = ("augment", lambda b, i, grade: b.augment(i, grade), {"grade": grade})
        table[f"{word}Regal Orb"] = ("regal", lambda b, i, grade, **o: b.regal(i, grade, **o), {"grade": grade})
        table[f"{word}Exalted Orb"] = ("exalt", _exalt, {"grade": grade})
        table[f"{word}Chaos Orb"] = ("chaos", _chaos, {"grade": grade})
    table |= {
        "Orb of Alchemy": ("alchemy", _alchemy, {}),
        "Orb of Annulment": ("annul", lambda b, i, **o: b.annul(i, **o), {}),
        "Fracturing Orb": ("fracture", lambda b, i: b.fracture(i), {}),
        "Divine Orb": ("divine", _divine, {}), "Vaal Orb": ("vaal", _vaal, {}), "Orb of Chance": ("chance", _chance, {}),
        "Scroll of Wisdom": ("identify", _same, {}), "Artificer's Orb": ("socket", _artificer, {}),
        "Mirror of Kalandra": ("mirror", _mirror, {}), "Hinekora's Lock": ("lock", _lock, {}), "Gemcutter's Prism": ("gem", _gemcutter, {}),
        "Architect's Orb": ("vaal2", _architect, {}), "Crystallised Corruption": ("vaal2", _crystallised, {}),
        "Core Destabiliser": ("core", _destabilise, {}), "Ancient Infuser": ("tablet", _ancient_infuser, {}),
        "Vaal Siphoner": ("siphon", _siphon, {}), "Orb of Extraction": ("extract", _extract, {}), "Vaal Cultivation Orb": ("unique", _cultivate, {}),
        "Perfect Flux": ("flux", _perfect_flux, {}),
        "Reforging Bench": ("reforge", _reforge, {}),
    }
    table |= {n: ("gem", _jeweller, {"sockets": s}) for n, s in JEWELLERS.items()}
    table |= {n: ("quality", _quality, {"wanted": w, "name": n}) for n, w in QUALITY.items()}
    table |= {n: ("infuse", _infuse, {"classes": c, "name": n}) for n, c in INFUSERS.items()}
    table |= {n: ("sacrifice", _sacrifice, {"classes": c, "name": n}) for n, c in SACRIFICE.items()}
    table |= {n: ("flux", _flux, {"column": c}) for n, c in FLUXES.items()}
    table |= {n: ("mark", _forgemark, {"name": n, "where": w, "level": level}) for n, (w, level) in MARKS.items()}
    table |= {n: ("mark", _upgrading_mark, {"name": n, "where": w}) for n, w in UPGRADING.items()}
    table |= {n: ("mark", _bloodvial, {"name": n}) for n in VIALS}
    bones = {"Jawbone": {"weapon", "quiver"}, "Rib": {"armour"}, "Collarbone": {"amulet", "ring", "belt"}, "Cranium": {"jewel"}, "Vertebrae": {"waystone"}}
    for group, names in LISTED.items():
        for n in names:
            if group == "Abyssal Bones" and n.split()[-1] in bones:
                bone, part = n.split()
                fixed = {"bone": "preserved" if bone == "Altered" else bone.lower(), "classes": bones[part], "name": n}
                table[n] = ("bone", _desecrate, {**fixed, "otherworldly": True} if bone == "Altered" else fixed)
            elif group == "Essences" or n.endswith("Alloy"):
                table[n] = ("essence", lambda b, i, name, **o: b.essence(i, name, **o), {"name": n})
            elif n.endswith("Catalyst"):
                refined = n.startswith("Refined ")
                table[n] = ("catalyst", _catalyst, {"catalyst": n.removeprefix("Refined ").removesuffix(" Catalyst"),
                                                    "classes": {"jewel"} if refined else {"amulet", "ring"}, "name": n})
            elif " Liquid " in " " + n and n != "Liquid Verisium":
                table[n] = ("emotion", _emotion, {"name": n})
            elif n.startswith(("Uncut", "Thaumaturgic")):
                table[n] = ("gem", _cut_gem if n.startswith("Uncut") else _gem_level, {"level": int(re.search(r"\d+", n).group())})
            elif n == "Masterwork Rune":
                table[n] = ("socket", _masterwork, {})
            elif group == "Runes" or "Soul Core" in n or n.endswith(("Thesis", "Gaze")) or n.startswith(("Emergent", "Carved")) \
                    or group == "Ritual" and "Idol" in n or n == "Raven-Touched Shard" or n.startswith("Legacy of "):
                table[n] = ("socket", _socket, {"name": n})
    return table


NOT_CRAFTING = {  # entries on the trade site's list that do nothing to an item you craft
    "Cryptic Key": "opens strongboxes", "Mark of Silas": "used on a castle", "Liquid Verisium": "starts a Remnant encounter",
    "Bloodstone of Sevira": "listed on the trade site, but not in the game's data",
    **dict.fromkeys(["Simulacrum Splinter", "Simulacrum", "Breach Splinter", "Breachstone", "Petition Splinter", "An Audience with the King",
                     "Call of the Shadows", "Head of the King", "Expedition Logbook"], "opens an encounter"),
    "Sacred Bloom": "used on a map",
    "Omen of Recombination": "changes the recombinator, which is a bench and not covered",
    "Albino Rhoa Feather": "no use known", "Rogue's Marker": "pays for services in the Rogue Harbour",
    **dict.fromkeys(["Exotic Coinage", "Broken Circle Artifact", "Black Scythe Artifact", "Order Artifact", "Sun Artifact"], "pays expedition vendors"),
    **dict.fromkeys(["Omen of Refreshment", "Omen of Resurgence", "Omen of Amelioration", "Omen of Answered Prayers", "Omen of the Hunt",
                     "Omen of Reinforcements", "Omen of Secret Compartments", "Omen of Gambling", "Omen of Bartering"], "helps in play, not in crafting"),
}
FIXED_COST = "no chance involved: a fixed recipe at the Verisium Anvil, so it only counts as a price"
PARTLY = {  # what happens is modelled; which unique comes out is not published by anyone
    "Omen of the Ancients": "always a unique, but the odds of each one are not published",
    "Vaal Cultivation Orb": "always a corrupted unique or new mods on a Vaal one, but the odds of each are not published",
}
GUESSES = {  # currencies whose odds nobody publishes, and what is assumed: in words, or its name in data/assumptions.json
    "Architect's Orb": "destroyed half the time, as players report", **{n: "each Bloodforged mod equally likely" for n in VIALS},
    "Vaal Orb": "each result equally likely, as in Craft of Exile, except the socket on wands, staves and sceptres: caster_socket_chance", "Omen of Corruption": "each result equally likely, as in Craft of Exile",
    "Orb of Chance": "unique_chance", "Omen of Chance": "unique_chance", "Core Destabiliser": "each of four results equally likely",
    "Ancient Infuser": "each of four results equally likely", "Altered Collarbone": "otherworldly_chance",
    "Omen of Putrefaction": "putrefaction_mods", "Omen of Catalysing Exaltation": "catalyst_boost",
    "Omen of Sanctification": "0.78 to 1.22 in even steps", "Crystallised Corruption": "half destroyed, the other results equally likely",
    **{n: "quality_per_use" for n in QUALITY}, **{n: "5% more risk per point, from players' counts" for n in INFUSERS},
    **{n: "rune_pool_weight" for n in ("Uhtred's Sidereus", "Kolr's Hunt", "Vorana's Carnage", "Thrud's Might", "Medved's Tending", "Katla's Gloom")},
    **{f"Omen of Chaotic {k}": "as many mods as before" for k in CHAOTIC},
}


def _guess(name):
    text, guesses = GUESSES[name], Assumptions().guesses
    return f"we assume {guesses[text]['value']} for {text}" if text in guesses else f"we assume {text}"


def _catalogue():
    """{name: (status, note)}. Status: supported, supported (odds not published), partly, price only, not a craft."""
    table = {}
    for group, names in LISTED.items():
        for n in names:
            if n in HANDLERS or n in OMENS:
                table[n] = ("supported (odds not published)", _guess(n)) if n in GUESSES else ("partly", PARTLY[n]) if n in PARTLY else ("supported", "")
            elif n in SHARDS:
                table[n] = ("supported", f"ten make one {SHARDS[n]}")
            elif group == "Verisium":
                table[n] = ("not a craft", NOT_CRAFTING[n]) if n in NOT_CRAFTING else ("price only", FIXED_COST)
            elif n in NOT_CRAFTING:
                table[n] = ("not a craft", NOT_CRAFTING[n])
            elif group == "Fragments":
                table[n] = ("not a craft", "opens a boss, a reward or a map")
            elif n.endswith("Saga"):
                table[n] = ("not a craft", "opens an expedition")
            elif n.endswith("Wombgift"):
                table[n] = ("not a craft", "grows a new item; not used on one")
            elif n.startswith("Waystone"):
                table[n] = ("supported", "an item: crafted like any other")
    return table


LISTED = _load("currencies", None)[1]["groups"]
HANDLERS = _handlers()
CATALOGUE = _catalogue()


if __name__ == "__main__":
    for group, names in LISTED.items():
        print(f"\n== {group} ({len(names)}) ==")
        for name in names:
            status, note = CATALOGUE[name]
            print(f"{name:45} {status}{': ' + note if note else ''}")
