"""research/glove_sales.py on made-up gloves. No requests."""
import importlib.util
import unittest
from itertools import combinations_with_replacement
from pathlib import Path

spec = importlib.util.spec_from_file_location("glove_sales", Path(__file__).resolve().parent.parent / "research" / "glove_sales.py")
G = importlib.util.module_from_spec(spec)
spec.loader.exec_module(G)
REST = "S1 +2 to Level of all Melee Skills; S1 32% increased Critical Hit Chance; S1/C 28% increased Critical Damage Bonus"


def glove(tiers, div, **more):
    flats = "; ".join(f"P{t} Adds 1 to 2 {kind} Damage to Attacks" for t, kind in zip(tiers, ("Physical", "Fire", "Cold")))
    return {"keys": ["g_cd"], "div": div, "mods": f"{flats}; {REST}", "first_seen": 1, "gone_at": 2, "base": f"{tiers}", "ilvl": 82, **more}


class GloveSales(unittest.TestCase):
    def test_prices_that_follow_the_rule_come_back(self):
        worth = {1: 4, 2: 3, 3: 2, 4: 1.5, 5: 1, 6: 1}
        price = lambda t: 50 * worth[t[0]] * worth[t[1]] * worth[t[2]] * (2 if t == (1, 1, 1) else 1) if len(t) == 3 else 20 * (1, 3, 5)[len(t)] * __import__("math").prod(worth[x] for x in t)
        mixes = [t for n in range(4) for t in combinations_with_replacement(range(1, 7), n)]
        table = G.sales(G.gloves({str(t): glove(t, price(t)) for t in mixes}))
        for t in mixes:
            self.assertAlmostEqual(table[" ".join(f"T{x}" for x in t) or "none"], price(t), delta=.51)

    def test_too_few_gloves_are_refused(self):
        some = [((1,), 100, True), ((2, 3), 90, False)]
        for rows in ([], some, [((1, 1, 1), 900, True)]):
            with self.subTest(rows), self.assertRaisesRegex(SystemExit, "too few gloves"):
                G.sales(rows)

    def test_who_counts(self):
        items = {"a": glove((1,), 100), "listed": glove((2,), 100, gone_at=None), "relisted": glove((3,), 100, fate="relisted"),
                 "corrupted": glove((4,), 100, corrupted=True), "a again": glove((1,), 90, first_seen=5, fate="sold"), "other": glove((2, 3), 7, keys=["x"])}
        self.assertEqual(G.gloves(items), [((1,), 90, True)])


if __name__ == "__main__":
    unittest.main()
