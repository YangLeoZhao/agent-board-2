"""The checker against the calculator, against rules that were settled by hand, and what each click does."""
import unittest

from poerules import Checker, Item, Mod, TableError
from tests import against as A
from tests.against import C, TABLES

CHECK = Checker(TABLES).check
SETTLED_BY_NOBODY = {"every level is known", "not mirrored", "not sanctified", "one desecrated mod", "step"}
RARE = Item("Gloves (STR/DEX)", 82, "rare")


def mod(tier, *marks):
    return Mod(tier, frozenset(marks))


class AgainstTheCalculator(unittest.TestCase):
    def test_same_answer_on_every_click(self):
        count, unsure, differ = A.everything()
        self.assertEqual(differ, {})
        self.assertGreater(count, 3_000_000)
        self.assertLessEqual({rule for rule, _ in unsure}, SETTLED_BY_NOBODY)

    def test_omens_change_the_same_things(self):
        """Every omen's changes in the table, against the settings the calculator gives the same omen."""
        side = lambda s: s
        said = {"count": lambda v, k: {("add how many" if k == "exalt" else "remove how many", str(v))}, "whittling": lambda v, k: {("remove which", "lowest level")},
                "side": lambda v, k: {("add which", ("most " if k == "alchemy" else "") + side(v)) if k in ("exalt", "regal", "bone", "alchemy") else ("remove which", side(v))},
                "homogenise": lambda v, k: {("add which", "shares tag")}, "light": lambda v, k: {("remove which", "desecrated")}, "lord": lambda v, k: {("reveal which", f"lord: {v}")},
                "without": lambda v, k: {("remove how many", "all"), ("add which", f"without {v}")}, "echoes": lambda v, k: {("rerolls allowed", "1")},
                "putrefy": lambda v, k: {("results", "putrefaction"), ("one desecrated mod", "0")}, "change": lambda v, k: {("results", "nothing")}, "implicit": lambda v, k: {("reroll which", "implicit")},
                "sanctify": lambda v, k: {("results", "sanctify")}, "keep": lambda v, k: {("results", "chance without loss")}, "random_unique": lambda v, k: {("results", "random unique")},
                "catalysing": lambda v, k: {("weights", "catalyst type x1.2"), ("quality spent", "yes")}}
        for omen, (kind, settings) in C.OMENS.items():
            with self.subTest(omen):
                wanted = set().union(*(said[name](value, kind) for name, value in settings.items()))
                self.assertEqual({(r["rule"], r["value"]) for r in TABLES.changes[omen] if r["change"] != "add need"}, wanted)
                self.assertEqual({r["lasts"] for r in TABLES.changes[omen]}, {"next click"})
        opened = {r["carried_by"]: r["value"] for r in TABLES.rows["rule_changes"] if r["change"] == "open"}
        self.assertEqual(opened, A.bench_module.RUNE_POOLS)
        always = {r["carried_by"] for r in TABLES.rows["rule_changes"] if (r["rule"], r["value"], r["lasts"]) == ("results", "nothing", "while on the item")}
        self.assertEqual(always, C.BONDED_CORES)

    def test_each_click_does_the_same(self):
        """What changes on the item, over everything that can come out, for each action on a few items."""
        covered, wrong = A.effects()
        self.assertEqual(wrong, [])
        self.assertEqual(set(TABLES.steps) - covered, {"reveal"})  # revealing is checked for yes or no only


class SettledRules(unittest.TestCase):
    def answer(self, item, use, omens=(), **choice):
        return CHECK(item, use, omens, **choice).answer

    def test_worked_example_of_the_design(self):
        """A Perfect Exalted Orb with Greater and Sinistral Exaltation needs two open prefixes."""
        two = ["Omen of Greater Exaltation", "Omen of Sinistral Exaltation"]
        item = Item(RARE.kind, 82, "rare", (mod("5042@1"),))
        self.assertEqual(self.answer(item, "Perfect Exalted Orb", two), "yes")
        full = Item(RARE.kind, 82, "rare", (mod("5042@1"), mod("5045@1")))
        self.assertEqual(CHECK(full, "Perfect Exalted Orb", two).reasons[0][0], "there is room or are mods for only part of it")

    def test_leos_rulings(self):
        hidden = Item(RARE.kind, 82, "rare", (Mod("", frozenset({"desecrated"}), "prefix"), mod("5042@1")))
        for use in ("Exalted Orb", "Orb of Annulment", "Vaal Orb"):
            self.assertEqual(self.answer(hidden, use), "yes")
        self.assertEqual(self.answer(Item(RARE.kind, 82, "rare", hidden.mods, corrupted=1), "reveal"), "yes")
        hidden = Item(RARE.kind, 82, "rare", (hidden.mods[0], mod("5042@80")))
        whittled = CHECK(hidden, "Chaos Orb", ["Omen of Whittling"])
        self.assertEqual(whittled.answer, "yes")
        click = Checker(TABLES).click(hidden, "Chaos Orb", ["Omen of Whittling"])
        self.assertEqual(click._removable(hidden.mods), [hidden.mods[0]])
        fractured = Item("Amulet", 82, "rare", (mod("5042@1", "fractured"), mod("5043@1"), mod("5037@1")))
        self.assertEqual(self.answer(fractured, "Essence of the Breach"), "yes")
        self.assertEqual(self.answer(fractured, "Fracturing Orb"), "no")
        low = CHECK(Item(RARE.kind, 44, "rare", (mod("5042@1"),)), "Essence of Hysteria")
        self.assertEqual((low.answer, low.reasons[0][1]), ("no", "likely"))
        for kind, most in (("Wand", 1), ("Staff", 2), ("Sceptre", 0)):
            self.assertEqual([self.answer(Item(kind, 82, "rare", sockets=n), "Artificer's Orb") for n in range(3)], ["yes"] * most + ["no"] * (3 - most))
            self.assertIn("socket", CHECK(Item(kind, 82, "rare"), "Vaal Orb").results)

    def test_changes_that_stay_on_the_item(self):
        crafted = (mod("5042@1", "crafted"), mod("5043@1"), mod("5037@1"))
        self.assertEqual(self.answer(Item(RARE.kind, 82, "rare", crafted), "Essence of Hysteria"), "no")
        self.assertEqual(self.answer(Item(RARE.kind, 82, "rare", crafted, sockets=1, augments=("Astrid's Creativity",)), "Essence of Hysteria"), "yes")
        self.assertEqual(self.answer(Item(RARE.kind, 82, "rare", quality=20), "Armourer's Scrap"), "no")
        self.assertEqual(self.answer(Item(RARE.kind, 82, "rare", quality=20, sockets=1, augments=("Legacy of Serle's Grit",)), "Armourer's Scrap"), "yes")
        self.assertNotIn("nothing", CHECK(Item(RARE.kind, 82, "rare", sockets=1, augments=("Atziri's Soul Core of Vitality",)), "Vaal Orb").results)

    def test_what_nobody_knows(self):
        done = Item(RARE.kind, 82, "rare", (mod("5042@1", "desecrated"), mod("5043@1")))
        one = Item(RARE.kind, 82, "rare", (mod("5042@1"),))
        for item, use, omens in [(done, "Preserved Rib", ["Omen of Putrefaction"]), (one, "Orb of Annulment", ["Omen of Greater Annulment"]),
                                 (one, "Exalted Orb", ["Omen of Sinistral Exaltation", "Omen of Dextral Exaltation"]),
                                 (Item("Ring", 82, "rare", (mod("5042@1"),), corrupted=1, states=frozenset({"mirrored"})), "Vaal Siphoner", ())]:
            with self.subTest(use, omens=omens):
                self.assertEqual(self.answer(item, use, omens), "unsure")

    def test_an_omen_is_not_a_click(self):
        self.assertEqual(self.answer(RARE, "Omen of Light"), "no")
        self.assertEqual(self.answer(RARE, "Exalted Orb", ["Omen of Light"]), "no")
        self.assertEqual(self.answer(RARE, "Simulacrum"), "no")
        with self.assertRaises(TableError):
            CHECK(RARE, "Orb of Wishes")


if __name__ == "__main__":
    unittest.main()
