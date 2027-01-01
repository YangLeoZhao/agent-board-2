"""Scoring several routes at once: the design trial, broken routes, and how a winner is picked."""
import copy
import unittest
from types import SimpleNamespace

from poestrat import routes as R
from poestrat.strategy import StrategyError

FILE = R.read("melee-crit-gloves")
DATES = {"prices": "2026-12-30", "currency": "2026-12-30", "mods": "2026-12-14"}

# From the trial of 2026-12-31, separate code that wrote each route out as a full table: cost, sale, profit, profit at 25% lower sales.
TRIAL = {
    "any two flats": (260.1, 333.4, 73.3, -10.1), "Chaos on a bad prefix, any two flats": (267.4, 335.3, 67.9, -15.9),
    "any two flats, T3 reveal": (222.3, 290.0, 67.7, -4.8), "as stored": (328.6, 387.1, 58.5, -38.3),
    "Chaos on a bad prefix": (335.6, 386.9, 51.3, -45.4), "T3 reveal": (290.8, 336.3, 45.5, -38.6),
    "+2 Melee base": (358.1, 387.1, 29.1, -67.7), "Greater Exalts, any two flats": (373.9, 335.4, -38.5, -122.3),
    "no single slam": (457.4, 382.4, -75.0, -170.6), "Greater Exalts": (498.3, 388.7, -109.6, -206.8),
    "no Omen of Light": (556.6, 388.6, -168.0, -265.2)}


def fake(name, cost, sale):
    return R.Scored(name, "test", SimpleNamespace(cost=cost, sale=sale, spread=None, unpriced=() if sale is not None else ("T1",)))


class TheTrial(unittest.TestCase):
    def test_same_numbers_order_and_winner(self):
        ranking = R.compare(FILE, **DATES)
        self.assertEqual([s.name for s in ranking.priced], list(TRIAL))
        for s in ranking.priced:
            for ours, theirs in zip((s.money.cost, s.money.sale, s.profit(), s.profit(.75)), TRIAL[s.name]):
                self.assertAlmostEqual(ours, theirs, delta=0.0501, msg=s.name)
        self.assertEqual((ranking.refused, ranking.unpriced), ((), ()))
        self.assertEqual((ranking.winner.name, ranking.rival.name), ("any two flats", "any two flats, T3 reveal"))

    def test_the_winner_changes_with_the_prices(self):
        two = dict(FILE, routes=[r for r in FILE["routes"] if r["name"] in ("as stored", "any two flats")])
        ranking = R.compare(two, **dict(DATES, currency="2026-12-26"))
        self.assertEqual([(s.name, round(s.profit(), 1)) for s in ranking.priced], [("as stored", 171.3), ("any two flats", 159.3)])


class Refused(unittest.TestCase):
    def test_broken_routes_give_their_reason(self):
        for says, route in [
                ("no currency called 'Super Exalted Orb'", {"change": {"Double slam": {"use": "Super Exalted Orb"}}}),
                ("cannot use Omen of the Liege yet", {"change": {"Clear bad prefixes": {"use": "Chaos Orb", "omens": "Omen of the Liege"}}}),
                ("already has its crafted mod", {"add": [{"before": "Double slam", "step": "Second Hysteria", "when": "prefixes = 0", "use": "Essence of Hysteria"}]}),
                ("not the target", {"change": {"Desecrate": {"when": "prefixes = 9"}, "Finished": {"when": "flat = 2"}}}),
                ("no opening 'other'", {"opening": {"name": "other"}}),
                ("needs 'bone side'", {"finish": {"name": "bone-then-slam"}}),
                ("no place for colour", {"finish": {"colour": "red"}}),
                ("no row fits", {"finish": {"name": "bone-then-slam", "bone side": "suffix", "bone omen": "Dextral", "bone": "Ancient Rib", "take": "good flat",
                                            "missed": "good flat = 0", "slam side": "prefix", "slam omen": "Sinistral", "slam": "Perfect Exalted Orb", "good": "good flat"}}),
                ("no price for a base with crit damage", {"start": ["crit damage"]}),
                ("not a step after the opening", {"change": {"Fracture": {"use": "Exalted Orb"}}}),
                ("not a step after the opening", {"drop": ["Regal"]}),
                ("cut-offs of the target", {"tiers": {"crit": "any"}}),
                ("not a name", {"tiers": {"flats": "T1"}}),
                ("only when", {"change": {"Reveal": {"price": "3"}}}),
                ("an added step needs", {"add": [{"step": "Lost", "use": "Exalted Orb"}]}),
                ("cannot have cost", {"cost": 5}),
                ("needs a reason", {"why": ""}), ("needs a reason", {"why": 123}), ("needs a reason", {"why": ["x"]})]:
            with self.subTest(says):
                scored = R.score((FILE, {"name": "broken", "why": "test", **route}, DATES))
                self.assertIsNone(scored.money)
                self.assertIn(says, scored.refused)

    def test_a_route_leaves_the_strategy_as_it_was(self):
        source = R.S.read(FILE["strategy"])
        before = copy.deepcopy(source)
        for route in FILE["routes"]:
            changed = R.apply(source, route)
            self.assertEqual(changed == before, route["name"] == "as stored", route["name"])
        self.assertEqual(source, before)

    def test_unreadable_files(self):
        with self.assertRaisesRegex(StrategyError, "no routes file"):
            R.read("nothing")


class Winner(unittest.TestCase):
    def test_nothing_profitable_means_no_winner(self):
        ranking = R.rank([fake("a", 10, 9), fake("b", 10, 10)])
        self.assertEqual(([s.name for s in ranking.priced], ranking.winner), (["b", "a"], None))
        self.assertIn("Don't craft", R.report(FILE, ranking, ""))

    def test_a_missing_sale_price_means_no_winner(self):
        ranking = R.rank([fake("a", 10, 90), fake("b", 5, None)])
        self.assertIsNone(ranking.winner)
        self.assertIn("No winner", R.report(FILE, ranking, ""))

    def test_a_clear_winner_has_no_rival(self):
        ranking = R.rank([fake("a", 10, 90), fake("b", 10, 80)])
        self.assertEqual((ranking.winner.name, ranking.rival), ("a", None))

    def test_the_order_of_the_routes_does_not_matter(self):
        same = [fake("b", 10, 20), fake("a", 10, 20), fake("c", 5, 30)]
        self.assertEqual(R.rank(same), R.rank(same[::-1]))


if __name__ == "__main__":
    unittest.main()
