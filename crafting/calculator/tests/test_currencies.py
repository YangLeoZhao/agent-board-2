"""Every name on the trade site's list of currencies must work, or say why it does not. The rules of each are checked by hand."""
import unittest
from collections import Counter
from dataclasses import replace
from fractions import Fraction

from poecalc.bench import UNREVEALED, Bench, CraftError, Item, Mod
from poecalc.currencies import CATALOGUE, DESTROYED, HANDLERS, LISTED, OMENS, foresee, use
from poecalc.data import ModData
from tests.coe_sweep import DATA

HALF, QUARTER = Fraction(1, 2), Fraction(1, 4)
TRY_ON = ["Ring", "Amulet", "Belt", "Bow", "Two Hand Mace", "One Hand Sword", "Wand", "Staff", "Sceptre", "Quiver", "Focus", "Body Armour (STR)", "Gloves (DEX)",
          "Boots (INT)", "Helmet (STR/INT)", "Shield (STR)", "Ruby", "Emerald", "Sapphire", "Diamond", "Time-Lost Ruby", "Time-Lost Diamond",
          "Time-Lost Emerald", "Time-Lost Sapphire", "Charm", "Top Tier (11-15)", "Precursor Tablet", "Spear", "Crossbow", "Talisman", "Warstaff", "Flail", "Claw", "Dagger",
          "Shield (DEX)", "Traps", "One Hand Axe", "Two Hand Axe", "Two Hand Sword", "One Hand Mace"]


def filled(bench, count=None):
    """A rare item with ordinary mods on it, lowest tiers first, resistances preferred."""
    item = Item("rare")
    ids = sorted(bench._tiers, key=lambda i: ("Resistance" not in DATA.mods[i]["name"], i))
    for mod_id in ids:
        mod = Mod(mod_id, 0)
        if DATA.mods[mod_id]["group"] == "base" and bench.side(mod) in bench.open_sides(item) and not bench.blocks(item.mods)(mod_id) \
                and bench.level(mod) <= bench.item_level and (count is None or len(item.mods) < count):
            item = item.plus(mod)
    return item


def situations(bench, name):
    """Items worth trying a currency on, with the choices it asks for."""
    full, part, resist = filled(bench), filled(bench, 3), filled(bench, 1)
    enchants = [c["id"] for c in DATA.pools.get(bench.base_name, {}).get("corrupted", [])]
    for item in (Item("normal"), Item("magic"), Item("magic", full.mods[:1]), part, full, resist):
        yield item, {}
        for mod in item.mods:
            yield item, {"mod": mod}
        yield replace(item, sockets=1), {}
        yield replace(item, quality=20), {}
        yield replace(item, corrupted=1), {}
        for e in enchants:
            yield replace(item, corrupted=1, enchants=(e,)), {}
    yield replace(part, sockets=1, augments=("Lesser Iron Rune",)), {"rune": "Lesser Iron Rune"}
    yield replace(part, augments=("Lesser Iron Rune",)), {}
    yield Item("unique", sockets=1), {}
    for gem in (Item("gem", level=1, sockets=2), Item("gem", sockets=2), Item("gem", level=20, sockets=2, corrupted=1)):
        yield gem, {}
    yield None, {}
    yield Item("augment", augments=("Soul Core of Tacati",)), {}


class EveryCurrency(unittest.TestCase):
    def test_list_is_complete(self):
        listed = [n for names in LISTED.values() for n in names]
        self.assertEqual(len(listed), 744)
        self.assertEqual(set(listed), set(CATALOGUE))
        for name, (status, why) in CATALOGUE.items():
            self.assertTrue(status == "supported" or why, name)

    def test_each_one_works_somewhere(self):
        benches = {(base, level): Bench(DATA, base, level) for base in TRY_ON for level in (82, 35)}
        cases = {key: None for key in benches}
        for name in HANDLERS:
            if name == "Reforging Bench":
                continue
            with self.subTest(name):
                self.assertTrue(self.works(name, benches, cases), f"{name} never worked")

    def works(self, name, benches, cases):
        for key, bench in benches.items():
            if cases[key] is None:
                cases[key] = list(situations(bench, name))
            for item, choice in cases[key]:
                try:
                    odds = use(bench, item, name, **choice)
                except (CraftError, AttributeError):
                    continue
                except TypeError as wrong_choice:
                    if "argument" not in str(wrong_choice):
                        raise
                    continue
                self.assertEqual(sum(odds.values()), 1)
                return True
        return False

    def test_each_crafting_omen_works(self):
        on = {"chaos": "Chaos Orb", "exalt": "Exalted Orb", "regal": "Regal Orb", "annul": "Orb of Annulment", "essence": "Runic Alloy",
              "bone": "Preserved Collarbone", "vaal": "Vaal Orb", "divine": "Divine Orb", "chance": "Orb of Chance", "alchemy": "Orb of Alchemy"}
        ring, waystone = Bench(DATA, "Ring", 82), Bench(DATA, "Top Tier (11-15)", 82)
        full = filled(ring)
        for side in ("prefix", "suffix"):  # room on both sides
            full = full.minus(ring.on_side(full, side)[0])
        full = replace(full, quality=20, quality_type="Flesh")
        for omen, (kind, _) in OMENS.items():
            with self.subTest(omen):
                item = {"regal": Item("magic", full.mods[:1]), "chance": Item("normal"), "alchemy": Item("normal")}.get(kind, full)
                if omen == "Omen of Light":
                    item = full.minus(full.mods[0]).plus(replace(full.mods[0], desecrated=True))
                bench = ring
                if "Chaotic" in omen:
                    bench, item = waystone, filled(waystone, 4)
                self.assertEqual(sum(use(bench, item, on[kind], [omen]).values()), 1)

    def test_wrong_use_is_refused(self):
        ring = Bench(DATA, "Ring", 82)
        for name, item, omens in [("Vaal Orb", Item("rare", corrupted=1), ()), ("Exalted Orb", Item("rare", corrupted=1), ()),
                                  ("Chaos Orb", filled(ring), ["Omen of Corruption"]), ("Armourer's Scrap", Item("rare"), ()),
                                  ("Orb of Annulment", Item("rare"), ()), ("Cryptic Key", Item("rare"), ()), ("No such orb", Item("rare"), ()),
                                  ("Preserved Rib", filled(ring), ()), ("Artificer's Orb", Item("rare"), ()),
                                  ("Orb of Annulment", replace(filled(ring), notes=("sanctified",)), ()),
                                  ("Mirror of Kalandra", Item("rare", notes=("mirrored",)), ())]:
            with self.subTest(name), self.assertRaises(CraftError):
                use(ring, item, name, omens)


class Rules(unittest.TestCase):
    def test_vaal_orb_on_a_weapon(self):
        bow = Bench(DATA, "Bow", 82)
        item = filled(bow)
        odds = use(bow, item, "Vaal Orb")
        self.assertAlmostEqual(float(odds[replace(item, corrupted=1)]), 0.25, delta=0.01)  # a reroll can bring the same mods back
        self.assertEqual(odds[replace(item, corrupted=1, sockets=1)], QUARTER)
        enchanted = [p for i, p in odds.items() if i.enchants]
        self.assertEqual((len(enchanted), sum(enchanted)), (11, QUARTER))
        changed = use(bow, item, "Vaal Orb", ["Omen of Corruption"])
        self.assertEqual(changed[replace(item, corrupted=1, sockets=1)], Fraction(1, 3))
        self.assertLess(changed[replace(item, corrupted=1)], Fraction(1, 100))

    def test_vaal_orb_can_add_a_socket_to_caster_weapons(self):
        """Patch notes 0.2.0g. A quarter of the time on a plain use, and more once 'nothing' is ruled out."""
        for base in ("Wand", "Staff", "Sceptre"):
            bench = Bench(DATA, base, 82)
            item = filled(bench)
            for omens, rest in (((), 4), (["Omen of Corruption"], 3)):
                odds = use(bench, item, "Vaal Orb", omens)
                other = Fraction(3, 16)
                self.assertEqual(odds[replace(item, corrupted=1, sockets=1)], QUARTER / (QUARTER + other * rest))
                self.assertEqual(odds[replace(item, corrupted=1, quality=23)], other / (QUARTER + other * rest))
                self.assertEqual(sum(odds.values()), 1)

    def test_atziri_cores_rule_out_no_change(self):
        ring = Bench(DATA, "Bow", 82)
        item = replace(filled(ring), sockets=1, augments=("Atziri's Soul Core of Vitality",))
        self.assertEqual(use(ring, item, "Vaal Orb"), use(ring, item, "Vaal Orb", ["Omen of Corruption"]))

    def test_insanity_gives_two_enchantments(self):
        belt = Bench(DATA, "Belt", 82)
        mad = next(iter(use(belt, filled(belt, 3), "Essence of Insanity")))
        self.assertEqual({len(i.enchants) for i in use(belt, mad, "Vaal Orb")}, {0, 2})
        self.assertEqual({len(i.enchants) for i in use(belt, filled(belt), "Vaal Orb")}, {0, 1})

    def test_artificer_on_caster_weapons(self):
        for base, most in (("Wand", 1), ("Staff", 2), ("Sceptre", 0), ("Two Hand Mace", 2), ("Focus", 1), ("Ring", 0)):
            bench, item = Bench(DATA, base, 82), Item("rare")
            for _ in range(most):
                item, = use(bench, item, "Artificer's Orb")
            self.assertEqual(item.sockets, most)
            with self.subTest(base), self.assertRaises(CraftError):
                use(bench, item, "Artificer's Orb")

    def test_bone_takes_the_place_of_the_abyssal_mark(self):
        """Also with room left, and the crafted slot is free again."""
        ring = Bench(DATA, "Ring", 82)
        for item in (filled(ring), filled(ring, 3)):
            for marked in use(ring, item, "Essence of the Abyss"):
                mark = next(m for m in marked.mods if m.crafted)
                bare, = use(ring, marked, "Preserved Collarbone")
                self.assertEqual(bare.minus(next(m for m in bare.mods if m.desecrated)), marked.minus(mark))
                self.assertEqual({ring.side(m) for m in bare.mods if m.desecrated}, {ring.side(mark)})

    def test_whittling_takes_the_unrevealed_mod(self):
        """It counts as level 1, so it goes first; with an omen for the other side it is out of reach."""
        bench = Bench(DATA, "Gloves (STR/DEX)", 82)
        life, fire = "+# to maximum Life", "+#% to Fire Resistance"
        known, hidden = [bench.mod(life), bench.mod(fire)], UNREVEALED["prefix"]
        item = Item("rare", tuple(known)).plus(hidden)
        self.assertTrue(all(bench.level(m) > 1 for m in known))
        for out in use(bench, item, "Chaos Orb", ["Omen of Whittling"]):
            self.assertNotIn(hidden, out.mods)
            self.assertTrue(set(known) <= set(out.mods))
        for out in use(bench, item, "Chaos Orb", ["Omen of Whittling", "Omen of Dextral Erasure"]):
            self.assertIn(hidden, out.mods)
        level_one = Item("rare", (bench.mod(life, tier=0), hidden))  # another level 1 mod is as likely to go
        self.assertEqual(sum(p for out, p in use(bench, level_one, "Chaos Orb", ["Omen of Whittling"]).items() if hidden not in out.mods), HALF)

    def test_rarity_and_level_limits(self):
        charm, ring, low, bow = Bench(DATA, "Charm", 82), Bench(DATA, "Ring", 82), Bench(DATA, "Ring", 34), Bench(DATA, "Bow", 82)
        magic, mod = Item("magic", filled(bow).mods[:1]), filled(bow).mods[0]
        for bench, item, name, omens, choice in [
                (charm, Item("magic", filled(charm).mods[:1]), "Regal Orb", (), {}), (ring, Item("unique"), "Mirror of Kalandra", (), {}),
                (bow, magic, "Sovereign Iron", (), {"mod": mod}), (bow, magic, "Bloodvial of Komaki", (), {"mod": mod}),
                (low, Item("normal"), "Greater Orb of Transmutation", (), {}), (low, Item("rare"), "Greater Exalted Orb", (), {}),
                (low, filled(low), "Perfect Chaos Orb", (), {}), (low, filled(low), "Auric Gold", (), {"mod": filled(low).mods[0]}),
                (ring, filled(ring), "Vermilion Gold", (), {"mod": filled(ring).mods[0]}), (low, filled(low), "Ancient Collarbone", (), {}),
                (Bench(DATA, "Bow", 64), filled(bow), "Bloodvial of Komaki", (), {"mod": next(m for m in filled(bow).mods if bow.side(m) == "suffix")}), (low, Item("magic"), "Greater Regal Orb", (), {}),
                (low, Item("rare", filled(low).mods[:3]), "Essence of Hysteria", (), {}),
                (Bench(DATA, "Boots (DEX)", 82), Item("rare"), "Preserved Rib", ["Omen of the Liege"], {})]:
            with self.subTest(name), self.assertRaises(CraftError):
                use(bench, item, name, omens, **choice)
        use(Bench(DATA, "Ring", 35), Item("rare"), "Greater Exalted Orb")

    def test_raised_quality_limits(self):
        ring, glove = Bench(DATA, "Ring", 82), Bench(DATA, "Gloves (DEX)", 82)
        breach = next(iter(use(ring, filled(ring, 3), "Essence of the Breach")))
        self.assertEqual(next(iter(use(ring, replace(breach, quality=39, quality_type="Flesh"), "Flesh Catalyst"))).quality, 40)
        grit = Item("rare", quality=20, sockets=1, augments=("Legacy of Serle's Grit",))
        self.assertEqual(next(iter(use(glove, grit, "Armourer's Scrap"))).quality, 21)
        for bench, item, name in [(ring, replace(breach, quality=40, quality_type="Flesh"), "Flesh Catalyst"), (glove, grit, "Vaal Armourer's Infuser")]:
            with self.assertRaises(CraftError):
                use(bench, item, name)

    def test_vaal_orb_on_jewellery_has_three_results(self):
        ring = Bench(DATA, "Ring", 82)
        item = filled(ring)
        self.assertAlmostEqual(float(use(ring, item, "Vaal Orb")[replace(item, corrupted=1)]), 1 / 3, delta=0.01)

    def test_vaal_reroll_keeps_the_fractured_mod_and_the_sides(self):
        ring = Bench(DATA, "Ring", 82)
        item = filled(ring)
        item = item.minus(item.mods[0]).plus(replace(item.mods[0], fractured=True))
        for result in use(ring, item, "Vaal Orb"):
            self.assertTrue(any(m.fractured for m in result.mods))
            self.assertEqual(Counter(map(ring.side, result.mods)), Counter(map(ring.side, item.mods)))

    def test_architect_adds_another_family_or_destroys(self):
        bow = Bench(DATA, "Bow", 82)
        first = next(i for i in use(bow, Item("rare"), "Vaal Orb") if i.enchants)
        odds = use(bow, first, "Architect's Orb")
        self.assertEqual(odds[Item(DESTROYED)], HALF)
        self.assertTrue(all(len(i.enchants) == 2 and i.corrupted == 2 for i in odds if i.rarity == "rare"))

    def test_sacrifice_upgrades_and_removes(self):
        ring = Bench(DATA, "Ring", 82)
        item = replace(filled(ring, 4), corrupted=1, enchants=(DATA.pools["Ring"]["corrupted"][0]["id"],))
        odds = use(ring, item, "Kamasa's Orb of Sacrifice")
        self.assertEqual(sorted(odds.values()), [QUARTER] * 4)
        self.assertTrue(all(len(i.mods) == 3 and i.enchants[0].endswith("+") and i.corrupted for i in odds))

    def test_infuser_risk_grows(self):
        gloves = Bench(DATA, "Gloves (DEX)", 82)
        safe = use(gloves, Item("rare", quality=20), "Vaal Armourer's Infuser")
        self.assertEqual(safe, {Item("rare", quality=21): 1})
        self.assertEqual(use(gloves, Item("rare", quality=24), "Vaal Armourer's Infuser")[Item("rare", quality=25, corrupted=1)], Fraction(1, 5))

    def test_forgemark_becomes_a_fractured_mod_of_the_same_side(self):
        bow = Bench(DATA, "Bow", 82)
        item = filled(bow)
        old = next(m for m in item.mods if bow.side(m) == "prefix")
        marked, = use(bow, item, "Sovereign Iron", mod=old)
        odds = use(bow, marked, "Reforging Bench")
        self.assertEqual(sum(odds.values()), 1)
        kept = set(item.mods) - {old}
        for result in odds:
            new, = set(result.mods) - kept
            self.assertTrue(new.fractured and bow.side(new) == "prefix")
        removed = Item("rare", tuple(kept))
        self.assertEqual({i.minus(next(m for m in i.mods if m.fractured)): 1 for i in odds}, {removed: 1})

    def test_bloodvials_differ_on_amulets(self):
        amulet = Bench(DATA, "Amulet", 82)
        item = filled(amulet)
        suffix = next(m for m in item.mods if amulet.side(m) == "suffix")
        counts = [len(use(amulet, next(iter(use(amulet, item, f"Bloodvial of {who}", mod=suffix))), "Reforging Bench")) for who in ("Rithva", "Sevira")]
        self.assertEqual(counts, [6, 5])

    def test_flux_keeps_the_tier(self):
        ring = Bench(DATA, "Ring", 82)
        cold = ring.mod("+#% to Cold Resistance")
        self.assertEqual(use(ring, Item("rare", (cold,)), "Blazing Flux"), {Item("rare", (ring.mod("+#% to Fire Resistance"),)): 1})
        with self.assertRaises(CraftError):
            use(ring, Item("rare", (cold,)), "Chilling Flux")

    def test_aldur_rune_converts_a_weapon(self):
        bow = Bench(DATA, "Bow", 82)
        fire = bow.mod("Adds # to # Fire Damage")
        result, = use(bow, Item("rare", (fire,), sockets=1), "Breath of Aldur")
        self.assertIn("Cold Damage", bow.name(result.mods[0]))

    def test_runes_that_open_room(self):
        gloves = Bench(DATA, "Gloves (DEX)", 82)
        full = replace(filled(gloves), sockets=1)
        with self.assertRaises(CraftError):
            use(gloves, full, "Exalted Orb")
        more, = use(gloves, full, "Serle's Triumph")
        self.assertTrue(all(len(i.mods) == 7 for i in use(gloves, more, "Exalted Orb")))
        hunter, = use(gloves, replace(filled(gloves, 2), sockets=1), "Kolr's Hunt")
        added = {gloves.name(m) for i in use(gloves, hunter, "Exalted Orb") for m in i.mods}
        self.assertIn("#% increased Projectile Damage", added)

    def test_one_crafted_mod_unless_the_rune_allows_two(self):
        """Lesser, normal and Greater Essences count too: on trade, every item with two crafted mods carries the rune."""
        sword = Bench(DATA, "Two Hand Sword", 82)
        haste, = [i for i in use(sword, Item("magic"), "Greater Essence of Abrasion")]
        self.assertTrue(haste.mods[0].crafted)
        for second in ("Perfect Essence of Battle", "Runic Alloy", "Protective Alloy"):
            with self.assertRaises(CraftError):
                use(sword, haste, second)
        runed, = use(sword, replace(haste, sockets=1), "Astrid's Creativity")
        two = use(sword, runed.plus(sword.mod("#% increased Attack Speed", tier=0)), "Perfect Essence of Battle")
        self.assertEqual({sum(m.crafted for m in i.mods) for i in two}, {1, 2})  # it can also remove the first one
        with self.assertRaises(CraftError):
            use(sword, next(i for i in two if sum(m.crafted for m in i.mods) == 2), "Perfect Essence of Battle")

    def test_limited_augments(self):
        sword = Bench(DATA, "One Hand Sword", 82)
        one, = use(sword, Item("rare", sockets=2), "Legacy of Redbeak")
        with self.assertRaises(CraftError):
            use(sword, one, "Legacy of Bluetongue")
        with self.assertRaises(CraftError):
            use(sword, one, "Astrid's Creativity", replacing="Legacy of Redbeak")
        use(sword, one, "Astrid's Creativity")

    def test_two_hand_swords_borrow_mace_weights(self):
        ours = Bench(ModData(), "Two Hand Sword", 82)
        mace, theirs = Bench(DATA, "Two Hand Mace", 82), Bench(DATA, "Two Hand Sword", 82)
        crit = mace.mod("#% increased Critical Hit Chance", tier=5)
        weight = lambda bench: bench._tiers[crit.id][crit.tier][1]
        self.assertEqual((weight(ours), weight(theirs)), (weight(mace), 1))
        self.assertEqual({t[1] for t in ours._tiers["5034"]}, {1000})  # Dexterity, which maces do not have

    def test_refuses_bases_without_real_weights(self):
        """Every base whose mods all weigh the same, and no other."""
        ours = ModData()
        for key, base in ours.bases.items():
            weights = {t[1] for m, tiers in base["mods"].items() if ours.mods[m]["group"] == "base" or key in ours.own_bases for t in tiers}
            with self.subTest(base["name"]):
                if len(weights) > 1:
                    Bench(ours, base["name"], 82)
                    continue
                with self.assertRaisesRegex(CraftError, "are refused for now: .* no real odds"):
                    Bench(ours, base["name"], 82)
                Bench(DATA, base["name"], 82)  # still there for the comparison with Craft of Exile
        self.assertEqual(len(ours.refused), 28)

    def test_contempt_opens_a_side(self):
        ruby = Bench(DATA, "Ruby", 82)
        for item in use(ruby, filled(ruby), "Potent Liquid Contempt"):
            self.assertEqual(sum(ruby.room(item, s) for s in ("prefix", "suffix")), 5)
            self.assertTrue(next(m for m in item.mods if m.crafted).fractured)

    def test_lock_keeps_the_item_on_a_bad_result(self):
        ring = Bench(DATA, "Ring", 82)
        item = filled(ring)
        locked, = use(ring, item, "Hinekora's Lock")
        gone = item.mods[0]
        odds = foresee(use(ring, locked, "Orb of Annulment"), locked, lambda i: gone not in i.mods)
        self.assertEqual(odds, {item.minus(gone): Fraction(1, 6), item: Fraction(5, 6)})

    def test_values(self):
        ring = Bench(DATA, "Ring", 82)
        life = ring.mod("+#% to Fire Resistance", tier=0)  # 6 to 10
        odds = use(ring, Item("rare", (life,)), "Divine Orb", want=[(life, 9)])
        self.assertEqual(sorted(odds.values()), [Fraction(2, 5), Fraction(3, 5)])
        self.assertEqual(ring.sanctified_at_least(100, 122), Fraction(1, 45))
        self.assertEqual(ring.sanctified_at_least(100, 78), 1)

    def test_catalyst_quality(self):
        ring = Bench(DATA, "Ring", 82)
        self.assertEqual(use(ring, Item("normal", quality=20, quality_type="Neural"), "Flesh Catalyst"), {Item("normal", quality=5, quality_type="Flesh"): 1})

    def test_alchemy_omen_side(self):
        """Three mods on the named side, then one on the other."""
        ring = Bench(DATA, "Ring", 82)
        odds = use(ring, Item("normal"), "Orb of Alchemy", ["Omen of Sinistral Alchemy"])
        self.assertEqual({Counter(map(ring.side, i.mods))["prefix"] for i in odds}, {3})


if __name__ == "__main__":
    unittest.main()
