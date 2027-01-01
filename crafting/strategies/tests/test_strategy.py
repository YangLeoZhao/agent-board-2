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
    """A copy of the gloves in `folder` with one text replaced. `file` may be the "opening" or the "finish" they follow."""
    data = Path(folder) / "data"
    shutil.rmtree(data, ignore_errors=True)
    shutil.copytree(strategy.FOLDER, data)
    target = data / GLOVES.name
    path = {"opening": data / "openings" / "fracture-and-swap.csv", "finish": data / "finishes" / "slam-then-bone.csv"}.get(file, target / file)
    text = path.read_text(encoding="utf-8")
    assert old in text, old
    path.write_text(text.replace(old, new, 1), encoding="utf-8")
    return load(target, data)


class Reading(unittest.TestCase):
    def test_every_stored_strategy_loads(self):
        self.assertIn("melee-crit-gloves", strategy.known())
        for name in strategy.known():
            load(name)

    def test_no_price_or_chance_is_stored_in_a_strategy(self):
        for name in strategy.known():
            head = json.loads((strategy.FOLDER / name / "strategy.json").read_text(encoding="utf-8"))
            self.assertEqual(set(head), {"title", "kind", "item_level", "start", "opening", "finish", "sold_by", "source"})
            self.assertEqual({f.name for f in (strategy.FOLDER / name).iterdir()}, {"strategy.json", "mods.csv"})
        for file in strategy.FOLDER.rglob("*.csv"):
            with open(file, newline="", encoding="utf-8") as f:
                self.assertFalse({"price", "div", "chance", "odds"} & set(csv.DictReader(f).fieldnames))

    def test_both_crafts_follow_one_opening(self):
        gloves, amulet = load("melee-crit-gloves"), load("projectile-spirit-amulet")
        self.assertEqual([r.step for r in gloves.rows[:6]], [r.step for r in amulet.rows[:6]])
        self.assertEqual([(r.use, r.omens) for r in gloves.rows[8:10]], [("Exalted Orb", ("Omen of Sinistral Exaltation",)), ("Essence of Hysteria", ("Omen of Sinistral Crystallisation",))])
        self.assertEqual([(r.use, r.omens) for r in amulet.rows[8:10]], [("Exalted Orb", ("Omen of Dextral Exaltation",)), ("Perfect Essence of Enhancement", ("Omen of Dextral Crystallisation",))])

    def test_mistakes_are_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            for file, old, new, says in [
                ("strategy.json", "top flat > 0", "top flats > 0", "not a name"),
                ("opening", "mods = 1", "mods == 1", "cannot read"),
                ("opening", "mods = 1", "mods = one", "whole number"),
                ("opening", "rarity = magic", "rarity > magic", "cannot read"),
                ("opening", "Regal,rarity", "Augment,rarity", "own name"),
                ("finish", ",,,,done", ",,,,sold", "end must be"),
                ("finish", ",,,,done", ",,,,scrap", "no row ends in done"),
                ("strategy.json", '"take": "top flat"', '"take": ""', "needs a choice"),
                ("opening", "Chaos Orb,,,", "Chaos Orb,,flat,", "nothing else takes one"),
                ("finish", "step,when", "name,when", "columns"),
                ("finish", "{bone},,,", "{bone},,,,,", "too many"),
                ("mods.csv", ",T1", ",1", "tier"),
                ("mods.csv", "melee,", "crit,", "taken"),
                ("strategy.json", '"flat"', '"flats"', "not a name"),
                ("strategy.json", '"fracture-and-swap"', '"fracture"', "no opening 'fracture'; known: bought-fractured, forgemark-pair, fracture-and-chaos, fracture-and-swap, ladder, putrefaction"),
                ("strategy.json", '"spare"', '"spares"', "needs 'spare'"),
                ("strategy.json", '"key":', '"colour": "red", "key":', "no place for colour"),
                ("strategy.json", '"take": "top flat"', '"take": "reroll > top flat"', "reroll stands between"),
                ("strategy.json", '"take": "top flat"', '"take": "top flat > reroll"', "reroll stands between"),
                ("strategy.json", '"take": "top flat"', '"take": "top flat > reroll > good flats"', "not a name"),
                ("mods.csv", "good flat,", "reroll,", "taken"),
                ("mods.csv", "good flat,", "not flat,", "taken"),
                ("strategy.json", '"take": "top flat"', '"take": "not top flat"', "name to take before"),
                ("strategy.json", '"take": "top flat"', '"take": "top flat > not flats"', "not a name"),
                ("strategy.json", '"slam-then-bone"', '"bone-then-slam"', "bone-then-slam needs 'bone side'")]:
                with self.subTest(new), self.assertRaisesRegex(StrategyError, says):
                    changed(folder, file, old, new)
        with self.assertRaisesRegex(StrategyError, "no strategy"):
            load("nothing")


if __name__ == "__main__":
    unittest.main()
