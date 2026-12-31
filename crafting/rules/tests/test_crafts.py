"""Walk both whole crafts through the checker: every item they can lead to, every click of the plan on it."""
import unittest
from dataclasses import replace

from poerules import Checker
from tests import against as A  # finds the calculator, so it comes before poecalc

from poecalc import crafts  # noqa: E402
from poecalc.data import Assumptions, ModData  # noqa: E402

CHECK = Checker(A.TABLES).check


def walk(craft, kind):
    """(items seen, clicks checked, [clicks that are refused], steps of the plan that are not one click)"""
    seen, todo, clicks, refused, skipped = {craft.start}, [craft.start], 0, [], set()

    def click(item, use, omens=()):
        nonlocal clicks
        clicks += 1
        verdict = CHECK(A.ours(craft.bench, kind, item), use, omens)
        if verdict.answer != "yes":
            refused.append((use, omens, str(item), str(verdict)))
    while todo:
        item = todo.pop()
        step = craft.plan(item)
        if step is None:
            continue
        names = [n for n in step.uses if n in A.TABLES.currencies]
        omens = tuple(n for n in names if A.TABLES.currencies[n]["use"] == "omen")
        used = [n for n in names if n not in omens]
        if len([n for n in used if not n.endswith("Catalyst")]) == 1 and names == list(step.uses):
            main = next(n for n in used if not n.endswith("Catalyst"))
            ready = item
            for catalyst in (n for n in used if n.endswith("Catalyst")):
                click(item, catalyst)
                ready = replace(item, quality=20, quality_type=catalyst.removesuffix(" Catalyst"))
            click(ready, main, omens)
            if main.startswith("Ancient"):
                for result in A.C.use(craft.bench, item, main, [o for o in omens if "Echoes" not in o]):
                    click(result, "reveal", tuple(o for o in omens if "Echoes" in o))
        else:
            skipped.add(step.name)
        for result in step.results:
            if result not in seen:
                seen.add(result)
                todo.append(result)
    return len(seen), clicks, refused, skipped


class WholeCrafts(unittest.TestCase):
    def test_melee_crit_gloves(self):
        craft = crafts.MeleeCritGloves(ModData(), Assumptions())
        items, clicks, refused, skipped = walk(craft, "Gloves (STR/DEX)")
        self.assertEqual(refused, [])
        self.assertEqual(skipped, {"Fracture +2 Melee"})  # click by click below
        self.assertGreater(items, 900)
        self.assertGreater(clicks, 700)

    def test_melee_spirit_amulet(self):
        items, clicks, refused, skipped = walk(crafts.MeleeSpiritAmulet(ModData(), Assumptions()), "Amulet")
        self.assertEqual(refused, [])
        self.assertEqual(skipped, {"Buy a base"})
        self.assertGreater(clicks, 100)

    def test_making_the_glove_base(self):
        """Regal, Exalt, fracture and Annul, one click at a time. The plan above counts them as one step."""
        bench, kind = A.Bench(A.DATA, "Gloves (STR/DEX)", 82), "Gloves (STR/DEX)"
        melee, life = A.TheirMod(crafts.MELEE, 1), A.TheirMod(crafts.LIFE, 0)
        magic = A.TheirItem("magic", (melee, life))
        three = A.TheirItem("rare", (*magic.mods, A.TheirMod("5043", 0)))
        four = three.plus(A.TheirMod("5038", 0))
        done = four.minus(melee).plus(replace(melee, fractured=True))
        for item, use, answer in [(magic, "Regal Orb", "yes"), (three, "Exalted Orb", "yes"), (three, "Fracturing Orb", "no"), (four, "Fracturing Orb", "yes"), (done, "Orb of Annulment", "yes"), (done, "Fracturing Orb", "no")]:
            with self.subTest(use, mods=len(item.mods)):
                self.assertEqual(CHECK(A.ours(bench, kind, item), use).answer, answer)


if __name__ == "__main__":
    unittest.main()
