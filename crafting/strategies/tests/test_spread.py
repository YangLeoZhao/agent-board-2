"""The chance that one item makes a profit: against made-up crafts with every outcome added up, and against separate code for the gloves."""
import json
import unittest
from collections import defaultdict
from types import SimpleNamespace

from poestrat import planner as L, prices as P, routes as R, strategy as S
from poestrat.play import Player
from poestrat.spread import spread
from poecalc.data import ModData
from poecalc.solve import Step
from poerules import Tables


def prices(base, scrap, **sales):
    return SimpleNamespace(base=base, scrap=scrap, currency={"orb": 1, "omen": 3}, sales=sales)


def added_up(start, steps, prices, most=4000):
    """Every cost and its chance, for crafts where all prices are whole numbers."""
    now, done = {(start, prices.base): 1.0}, defaultdict(float)
    while now:
        later = defaultdict(float)
        for (item, cost), chance in now.items():
            if steps[item] is None:
                if item[0] == "done":
                    done[item[1], cost] += chance
                else:
                    later[start, cost + prices.base - prices.scrap] += chance
                continue
            cost += sum(prices.currency[n] * a for n, a in steps[item].uses.items())
            for result, p in steps[item].results.items():
                if chance * p > 1e-12 and cost < most:
                    later[result, cost] += chance * p
        now = later
    return done


GOOD, BEST, BAD = ("done", "T2"), ("done", "T1"), ("scrap", "")
ENDS = {GOOD: None, BEST: None, BAD: None}


class MadeUp(unittest.TestCase):
    def both(self, steps, money):
        steps, costs = {**steps, **ENDS}, None
        ours, costs = spread("a", steps, money), added_up("a", steps, money)
        self.assertAlmostEqual(sum(costs.values()), 1, places=6)
        return ours, sum(p for (name, cost), p in costs.items() if cost < money.sales[name]), costs

    def test_one_click_a_base(self):
        """A profit means a hit within three bases: 1 - .8 ** 3. A smooth curve alone would miss these steps."""
        ours, exact, _ = self.both({"a": Step("click", {"orb": 2}, {GOOD: .2, BAD: .8})}, prices(1, 0, T2=10, T1=10))
        self.assertAlmostEqual(exact, 1 - .8 ** 3)
        self.assertAlmostEqual(ours.profits, exact, places=6)

    def test_loops_and_two_results(self):
        steps = {"a": Step("roll", {"orb": 1}, {"a": .9, "b": .1}),
                 "b": Step("slam", {"orb": 5, "omen": 1}, {"c": .3, "a": .3, BAD: .4}),
                 "c": Step("bone", {"omen": 2}, {BEST: .1, GOOD: .3, "b": .6})}
        for sale in (60, 120, 250):
            ours, exact, costs = self.both(steps, prices(4, 1, T2=sale, T1=3 * sale))
            self.assertAlmostEqual(ours.profits, exact, delta=.015)
        self.assertAlmostEqual(sum(p for (_, cost), p in costs.items() if cost > ours.dear), .1, delta=.01)
        self.assertAlmostEqual(sum(p for (_, cost), p in costs.items() if cost < ours.half), .5, delta=.02)

    def test_no_luck_in_it(self):
        steps = {"a": Step("click", {"orb": 2}, {GOOD: 1})}
        self.assertEqual(self.both(steps, prices(1, 0, T2=4, T1=4))[0].profits, 1)
        self.assertEqual(self.both(steps, prices(1, 0, T2=2, T1=2))[0].profits, 0)

    def test_a_result_without_a_price(self):
        self.assertIsNone(spread("a", {"a": Step("click", {"orb": 2}, {GOOD: .5, BEST: .5}), **ENDS}, prices(1, 0, T2=4)).profits)


class TheGloves(unittest.TestCase):
    def test_against_the_whole_distribution(self):
        """Separate code with numpy and scipy, 2027-01-01, costs on a grid of half a div: 79.5% make a profit, half below 179, one in ten above 337.5."""
        goal = L.target("melee-crit-gloves")
        plan = json.loads((L.PLANS / goal["id"] / "2026-12-31.json").read_text(encoding="utf-8"))
        route = next(r for done in plan["rounds"] for r in done["routes"] if r["name"] == "t3-up-reroll-below-t2")
        strategy = L.build(goal, route)
        money = R.worth(Player(strategy, ModData("2026-12-14"), Tables.load(), must=S.conditions(goal["must"], goal["mods"])),
                        P.load(goal["id"], "2027-01-01", "2027-01-01", start=strategy.start_mods))
        self.assertAlmostEqual(money.spread.profits, .795, delta=.005)
        self.assertAlmostEqual(money.spread.half, 179, delta=2)
        self.assertAlmostEqual(money.spread.dear, 337.5, delta=2)


if __name__ == "__main__":
    unittest.main()
