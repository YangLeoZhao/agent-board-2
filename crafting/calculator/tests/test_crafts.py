"""The solver, the two crafts end to end, and what happens on bad input."""
import json
import random
import subprocess
import sys
import unittest
from collections import Counter
from fractions import Fraction
from pathlib import Path

from poecalc.bench import Bench, CraftError, Item, Mod
from poecalc.crafts import CRAFTS
from poecalc.data import Assumptions, DataError, ModData, Prices
from poecalc.estimate import estimate
from poecalc.solve import PlanError, Step, solve

ROOT = Path(__file__).resolve().parent.parent
SAVED = json.loads((Path(__file__).parent / "coe_fixtures.json").read_text(encoding="utf-8"))
DATA = ModData(SAVED["mods"])
HALF = Fraction(1, 2)


def craft(name, **overrides):
    return CRAFTS[name](DATA, Assumptions(**overrides))


class Solver(unittest.TestCase):
    def test_retry_until_hit(self):
        result = solve("try", {"try": Step("roll", {"orb": 1}, {"hit": Fraction(1, 5), "try": Fraction(4, 5)}), "hit": None}.get)
        self.assertAlmostEqual(result.uses["orb"], 5)

    def test_loop_that_falls_back(self):
        plan = {"a": Step("a", {"x": 1}, {"b": 1}), "b": Step("b", {"y": 1}, {"a": HALF, "win": HALF / 2, "lose": HALF / 2}), "win": None, "lose": None}
        result = solve("a", plan.get)
        self.assertAlmostEqual(result.uses["x"], 2)
        self.assertAlmostEqual(result.outcomes["win"], 0.5)

    def test_loop_with_no_way_out(self):
        with self.assertRaises(PlanError):
            solve("a", {"a": Step("a", {}, {"b": 1}), "b": Step("b", {}, {"a": 1})}.get)

    def test_too_many_items(self):
        with self.assertRaises(PlanError):
            solve(0, lambda n: Step("next", {}, {n + 1: 1}), max_states=50)

    def test_same_answer_as_walking_the_plan(self):
        """Play each craft with dice. The averages must land on the solved numbers."""
        rng = random.Random(1)
        for name, runs in (("gloves", 3000), ("amulet", 1500)):
            c, walked, squares = craft(name), Counter(), Counter()
            solved, memo = solve(c.start, c.plan), {}
            for _ in range(runs):
                item, clicks = c.start, Counter()
                while True:
                    if item not in memo:
                        step = c.plan(item)
                        memo[item] = step and (step.name, list(step.results), [float(p) for p in step.results.values()])
                    if memo[item] is None:
                        break
                    step_name, results, odds = memo[item]
                    clicks[step_name] += 1
                    item = rng.choices(results, odds)[0]
                walked.update(clicks)
                squares.update({k: v * v for k, v in clicks.items()})
            for step_name, expected in solved.clicks.items():
                mean = walked[step_name] / runs
                error = ((squares[step_name] / runs - mean ** 2) / runs) ** 0.5
                with self.subTest(craft=name, step=step_name):
                    self.assertLess(abs(mean - expected), 4 * error + 1e-9)


class FullCrafts(unittest.TestCase):
    def test_against_craft_of_exile(self):
        """Both crafts were also worked out from Craft of Exile's odds alone, with its own catalyst boost."""
        for name, overrides in (("gloves", {}), ("amulet", {"catalyst_boost": 1.2})):
            c, theirs = craft(name, **overrides), SAVED["whole_crafts"][name]
            result = solve(c.start, c.plan)
            for step, clicks in theirs["clicks"].items():
                with self.subTest(craft=name, step=step):
                    self.assertAlmostEqual(result.clicks[step], clicks, places=6)
            for grade, chance in theirs["grades"].items():
                with self.subTest(craft=name, grade=grade):
                    self.assertAlmostEqual(result.chance(lambda item: c.grade(item) == grade), chance, places=9)

    def test_estimate_as_values(self):
        """What research/rank.py reads: the same cost and results as the report prints, and the dates they rest on."""
        mods = ModData()
        for name, cost in (("gloves", 72.4), ("amulet", 144.5)):
            with self.subTest(name):
                e, c = estimate(name, mods, "2026-12-30"), craft(name)
                result = solve(c.start, c.plan)
                self.assertEqual((e.prices, e.mods), ("2026-12-30", mods.version))
                self.assertEqual(round(e.cost, 1), cost)
                self.assertAlmostEqual(sum(e.chances.values()), 1)
                for grade, chance in e.chances.items():
                    self.assertAlmostEqual(result.chance(lambda item: c.grade(item) == grade), chance)
        self.assertEqual(estimate("amulet", mods, "2026-12-30").guesses["catalyst_boost"][0], Assumptions()["catalyst_boost"])
        self.assertLess(estimate("amulet", mods, "2026-12-30", catalyst_boost=4).cost, 144.5)

    def test_same_input_same_answer(self):
        first, second = (solve(c.start, c.plan) for c in (craft("gloves"), craft("gloves")))
        self.assertEqual(first, second)


class BadInput(unittest.TestCase):
    def setUp(self):
        self.gloves = Bench(DATA, "Gloves (STR/DEX)", 82)
        self.melee = Item("rare", (Mod("5072", 1, fractured=True),))

    def breach_only(self):
        amulet = Bench(DATA, "Amulet", 81)
        [item] = amulet.essence(Item("rare", (Mod("5072", 2, fractured=True), Mod("5033", 0))), "Essence of the Breach", side="suffix")
        return item

    def test_currencies_that_cannot_be_used(self):
        b, melee = self.gloves, self.melee
        for name, use in {
            "exalt a magic item": lambda: b.exalt(Item("magic")),
            "annul only a fractured mod": lambda: b.annul(melee),
            "Omen of Light with nothing desecrated": lambda: b.annul(melee, light=True),
            "fracture twice": lambda: b.fracture(melee),
            "unknown essence": lambda: b.essence(melee, "Essence of Nothing"),
            "reveal nothing": lambda: b.reveal_options(melee),
            "remove the mod from Essence of the Breach": lambda: b.chaos(self.breach_only()),
            "desecrate twice": lambda: b.desecrate(melee.plus(Mod("5048", 7, desecrated=True))),
        }.items():
            with self.subTest(name), self.assertRaises(CraftError):
                use()

    def test_missing_data(self):
        for name, use in {
            "price": lambda: Prices()["Orb of Nothing"],
            "price date": lambda: Prices("1999-01-01"),
            "mod date": lambda: ModData("1999-01-01"),
            "base": lambda: Bench(DATA, "Hat", 82),
            "assumption": lambda: Assumptions(luck=9),
            "a boost below zero": lambda: Assumptions(catalyst_boost=-1),
            "a boost that is not a number": lambda: Assumptions(catalyst_boost=float("nan")),
        }.items():
            with self.subTest(name), self.assertRaises(DataError):
                use()

    def test_command_line_explains_itself(self):
        for args, said in ((["boots"], "unknown craft"), (["gloves", "--prices", "1999-01-01"], "no prices snapshot"),
                           (["gloves", "--set", "luck=9"], "unknown assumption"), (["gloves", "--set", "luck"], "expected name=")):
            with self.subTest(args):
                ran = subprocess.run([sys.executable, "-m", "poecalc", *args], cwd=ROOT, capture_output=True, text=True)
                self.assertNotEqual(ran.returncode, 0)
                self.assertIn(said, ran.stderr)
                self.assertNotIn("Traceback", ran.stderr)


if __name__ == "__main__":
    unittest.main()
