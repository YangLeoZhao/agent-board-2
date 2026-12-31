"""Reading a strategy, and every way it must be refused."""
import csv
import json
import shutil
import tempfile
import unittest
from pathlib import Path

from poestrat import HOME, strategy
from poestrat.strategy import StrategyError, load

GLOVES = HOME / "data" / "melee-crit-gloves"


def changed(folder, file, old, new):
    """A copy of the gloves in `folder` with one text replaced. `file` may be the pattern the gloves follow."""
    target, patterns = Path(folder) / "copy", Path(folder) / "patterns"
    for copy, source in ((target, GLOVES), (patterns, HOME / "data" / "patterns")):
        shutil.rmtree(copy, ignore_errors=True)
        shutil.copytree(source, copy)
    path = patterns / "fracture-and-swap.csv" if file == "pattern" else target / file
    text = path.read_text(encoding="utf-8")
    assert old in text, old
    path.write_text(text.replace(old, new, 1), encoding="utf-8")
    return load(target, patterns)


class Reading(unittest.TestCase):
    def test_every_stored_strategy_loads(self):
        self.assertIn("melee-crit-gloves", strategy.known())
        for name in strategy.known():
            load(name)

    def test_no_price_or_chance_is_stored_in_a_strategy(self):
        for name in strategy.known():
            head = json.loads((strategy.FOLDER / name / "strategy.json").read_text(encoding="utf-8"))
            self.assertEqual(set(head), {"title", "kind", "item_level", "start", "pattern", "sold_by", "source"})
            self.assertEqual({f.name for f in (strategy.FOLDER / name).iterdir()}, {"strategy.json", "steps.csv", "mods.csv"})
            for file in ("steps.csv", "mods.csv"):
                with open(strategy.FOLDER / name / file, newline="", encoding="utf-8") as f:
                    self.assertFalse({"price", "div", "chance", "odds"} & set(csv.DictReader(f).fieldnames))

    def test_both_crafts_follow_one_pattern(self):
        gloves, amulet = load("melee-crit-gloves"), load("projectile-spirit-amulet")
        self.assertEqual([r.step for r in gloves.rows[:6]], [r.step for r in amulet.rows[:6]])
        self.assertEqual([(r.use, r.omens) for r in gloves.rows[8:10]], [("Exalted Orb", ("Omen of Sinistral Exaltation",)), ("Essence of Hysteria", ("Omen of Sinistral Crystallisation",))])
        self.assertEqual([(r.use, r.omens) for r in amulet.rows[8:10]], [("Exalted Orb", ("Omen of Dextral Exaltation",)), ("Perfect Essence of Enhancement", ("Omen of Dextral Crystallisation",))])

    def test_mistakes_are_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            for file, old, new, says in [
                ("steps.csv", "top flat > 0", "top flats > 0", "not a name"),
                ("pattern", "mods = 1", "mods == 1", "cannot read"),
                ("pattern", "mods = 1", "mods = one", "whole number"),
                ("pattern", "rarity = magic", "rarity > magic", "cannot read"),
                ("pattern", "Regal,rarity", "Augment,rarity", "own name"),
                ("steps.csv", ",,,,done", ",,,,sold", "end must be"),
                ("steps.csv", ",,,,done", ",,,,scrap", "no row ends in done"),
                ("steps.csv", "Echoes,top flat,", "Echoes,,", "needs a choice"),
                ("pattern", "Chaos Orb,,,", "Chaos Orb,,flat,", "needs a choice"),
                ("steps.csv", "step,when", "name,when", "columns"),
                ("steps.csv", "Ancient Rib,,,", "Ancient Rib,,,,,", "too many"),
                ("mods.csv", ",T1", ",1", "tier"),
                ("mods.csv", "melee,", "crit,", "taken"),
                ("strategy.json", '"flat"', '"flats"', "not a name"),
                ("strategy.json", '"fracture-and-swap"', '"fracture"', "no pattern"),
                ("strategy.json", '"spare"', '"spares"', "pattern needs 'spare'"),
                ("strategy.json", '"key":', '"colour": "red", "key":', "no place for colour")]:
                with self.subTest(new), self.assertRaisesRegex(StrategyError, says):
                    changed(folder, file, old, new)
        with self.assertRaisesRegex(StrategyError, "no strategy"):
            load("nothing")


if __name__ == "__main__":
    unittest.main()
