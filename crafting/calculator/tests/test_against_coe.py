"""Every currency on every item type must give exactly the odds Craft of Exile's own code gives."""
import json
import unittest
from fractions import Fraction
from pathlib import Path

from poecalc.bench import Bench, Item, Mod
from tests.coe_sweep import DATA, LEVEL, RARE, digest, sweep

SAVED = json.loads((Path(__file__).parent / "coe_fixtures.json").read_text(encoding="utf-8"))


class AgainstCraftOfExile(unittest.TestCase):
    def test_every_currency_on_every_item_type(self):
        verdicts = sweep()
        self.assertEqual([line for line, verdict in verdicts if verdict == "DIFFERENT"], [])
        self.assertEqual({line.split("|")[0] for line, _ in verdicts}, ({base["name"] for base in DATA.bases.values()} | set(DATA.special_bases)) - set(DATA.own_bases))
        self.assertGreater(sum(verdict in ("same", LEVEL, RARE) for _, verdict in verdicts), 10000)

    def test_alchemy(self):
        """Tiers of a mod are merged here: with them there are millions of results."""
        for base, level, results, theirs in SAVED["alchemy"]:
            with self.subTest(base, level=level):
                odds = Bench(DATA, base, level).alchemy(Item("normal"), alike=lambda m: Mod(m.id))
                self.assertEqual(len(odds), results)
                self.assertEqual(digest(odds, tiers=False)[:16], theirs)

    def test_alchemy_omens(self):
        for base, side, results, theirs in SAVED["alchemy_omens"]:
            with self.subTest(base, side=side):
                odds = Bench(DATA, base, 1).alchemy(Item("normal"), lambda m: Mod(m.id), side)
                self.assertEqual((len(odds), digest(odds, tiers=False)[:16]), (results, theirs))


if __name__ == "__main__":
    unittest.main()
