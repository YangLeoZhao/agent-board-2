"""Playing a strategy: against the calculator's own plan, against the trial, and every way it must fail."""
import importlib.util
import subprocess
import sys
import tempfile
import unittest
from dataclasses import replace
from multiprocessing import Pool
from pathlib import Path

from poestrat import HOME, play, prices, strategy
from poestrat.play import Player
from poestrat.strategy import StrategyError, load

from poecalc.bench import Item, Mod  # noqa: E402
from poecalc.crafts import MeleeCritGloves  # noqa: E402
from poecalc.data import Assumptions, ModData  # noqa: E402
from poecalc.solve import solve  # noqa: E402
from poerules import Tables  # noqa: E402

from .test_strategy import changed

DATA, TABLES, HERE = ModData("2026-12-14"), Tables.load(), Path(__file__).parent / "tables"
GLOVES, AMULET = load("melee-crit-gloves"), load("projectile-spirit-amulet")
CURRENCY = prices.Currency("2026-12-26")
CRIT, MELEE, DAMAGE, LIFE = "5074", "5072", "5075", "5042"
SUFFIXES = Mod(CRIT, 4, fractured=True), Mod(MELEE, 1), Mod(DAMAGE, 0, crafted=True)
READY = Item("rare", SUFFIXES)  # the suffixes are done, no prefixes yet


def player(s, **settings):
    return Player(s, DATA, TABLES, **settings)


def cost(uses):
    return sum(amount * CURRENCY[name] for name, amount in uses.items())


def without(job):
    """What happens to a strategy when one row is missing: the same, different, or refused."""
    name, step = job
    s = load(name)
    try:
        played = player(replace(s, rows=tuple(r for r in s.rows if r.step != step))).play()
    except StrategyError:
        return job, "refused"
    whole = player(s).play()
    same = abs(cost(played.uses) - cost(whole.uses)) < 1e-9 and played.results.keys() == whole.results.keys()
    return job, "same" if same else "different"


class AgainstTheCalculator(unittest.TestCase):
    def test_its_own_glove_plan_written_as_a_table(self):
        """The calculator's plan is code, worked out and checked apart from this. Same start, same clicks, same results."""
        craft = MeleeCritGloves(DATA, Assumptions())
        start = Item("rare", (Mod(MELEE, 1, fractured=True), Mod(LIFE, 0)))
        theirs = solve(start, craft.plan)
        ours = player(load(HERE / "calculator-gloves")).play(start)
        self.assertEqual({k for k, v in theirs.uses.items() if v}, set(ours.uses))
        for name, amount in ours.uses.items():
            self.assertAlmostEqual(amount, theirs.uses[name], 6, name)
        top = lambda labels: sum(p for label, p in ours.results.items() if label.split().count("T1") + label.split().count("T2") >= labels)
        for wanted in (1, 2, 3):
            self.assertAlmostEqual(top(wanted), theirs.chance(lambda i: sum(m.id in ("5045", "5046", "5047", "5048") and m.tier >= 7 for m in i.mods) >= wanted), 6)

    def test_items_become_the_same_for_the_checker(self):
        """Our translation against the one the rules tests use for their three million clicks."""
        spec = importlib.util.spec_from_file_location("against", HOME.parent / "rules" / "tests" / "against.py")
        against = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(against)
        p = player(GLOVES)
        for mod_id, tiers in p.bench._tiers.items():
            for tier in range(len(tiers)):
                for flags in ({}, {"fractured": True}, {"desecrated": True}, {"crafted": True}):
                    item = Item("rare", (Mod(mod_id, tier, **flags),))
                    self.assertEqual(p.translate.item(p.bench, item), against.ours(p.bench, GLOVES.kind, item))
        hidden = Item("rare", (Mod("?prefix", desecrated=True),))
        self.assertEqual(p.translate.item(p.bench, hidden), against.ours(p.bench, GLOVES.kind, hidden))


class TheGloves(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.played = player(GLOVES).play()

    def test_the_trial_found_the_same(self):
        """233 cost, 387 sale and 154 profit, from separate code (value iteration), with bases at 10 div and scraps at 0."""
        money = prices.money(self.played, prices.load("melee-crit-gloves", "2026-12-30", "2026-12-26", base=10, scrap=0))
        self.assertAlmostEqual(money.cost, 233, delta=.5)
        self.assertAlmostEqual(money.sale, 387, delta=.5)
        self.assertAlmostEqual(money.profit, 154, delta=.5)

    def test_leos_craft_as_described(self):
        """The trial said 271 to 272. It took the better of two ways after a gamble that goes wrong; the table has one."""
        played = player(load(HERE / "as-described")).play()
        self.assertAlmostEqual(cost(played.uses) + 10 * played.bases, 272, delta=2)

    def test_what_can_be_worked_out_by_hand(self):
        clicks = self.played.clicks
        self.assertAlmostEqual(self.played.bases, 4)   # one fracture in four hits the crit
        self.assertAlmostEqual(self.played.scraps, 3)
        self.assertAlmostEqual(clicks["Fracture"], 4)
        self.assertAlmostEqual(clicks["Swap in crit damage"], 1)
        self.assertAlmostEqual(clicks["Desecrate"], clicks["Clear a missed reveal"] + 1)
        self.assertAlmostEqual(sum(self.played.results.values()), 1)

    def test_every_click_was_allowed(self):
        self.assertEqual(set(self.played.checks), {"yes"})
        self.assertGreater(self.played.checks["yes"], 30_000)

    def test_every_finished_glove_follows_the_three_rules(self):
        for result in self.played.results:
            tiers = sorted(int(t[1]) for t in result.split())
            self.assertEqual(len(tiers), 3)
            self.assertLessEqual(tiers[1], 2, result)  # the revealed flat and one of the pair are T2 or better


class TheAmulet(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.played = player(AMULET).play()

    def test_what_can_be_worked_out_by_hand(self):
        clicks, bench = self.played.clicks, player(AMULET).bench
        self.assertAlmostEqual(self.played.bases, 4)
        self.assertAlmostEqual(clicks["Swap in defences"], 1, delta=.02)
        self.assertAlmostEqual(clicks["Desecrate the last prefix"], clicks["Clear a missed reveal"] + 1)
        # T1 spirit out of everything an amulet with a +level mod can still get; a few hit it before the Chaos
        level_mods = bench.families(Mod("5073", 2))
        open_weight = sum(w for side in ("prefix", "suffix") for tiers in bench._pool[side] for m, _, w in tiers if not bench.families(m) & level_mods)
        self.assertAlmostEqual(clicks["Chaos for spirit"], open_weight / 400, delta=.05 * open_weight / 400)

    def test_every_click_was_allowed(self):
        self.assertEqual(set(self.played.checks), {"yes"})
        self.assertGreater(self.played.checks["yes"], 30_000)

    def test_every_finished_amulet_has_one_wanted_last_prefix(self):
        self.assertEqual(set(self.played.results), {"item rarity T1", *(f"{n} T{t}" for n in ("life", "max ES") for t in (1, 2, 3))})
        self.assertAlmostEqual(sum(self.played.results.values()), 1)

    def test_no_sale_price_means_no_profit(self):
        money = prices.money(self.played, prices.load("projectile-spirit-amulet", "2026-12-30", "2026-12-30"))
        self.assertAlmostEqual(money.cost, 126, delta=.5)
        self.assertIsNone(money.profit)


class ANewItem(unittest.TestCase):
    def test_a_ring_without_steps_of_its_own(self):
        """The amulet's opening and finish with prefix and suffix swapped, on another kind of item."""
        ring = load(HERE / "ring")
        self.assertFalse((HERE / "ring" / "steps.csv").exists())
        p = player(ring)
        played = p.play()
        self.assertEqual(set(played.checks), {"yes"})
        self.assertAlmostEqual(played.bases, 4)
        self.assertAlmostEqual(played.clicks["Desecrate the last suffix"], played.clicks["Clear a missed reveal"] + 1)
        self.assertAlmostEqual(sum(played.results.values()), 1)
        for result in played.results:  # one resistance from the bone, two good flats or life from the slams
            self.assertEqual((result.count("resistance"), result.count("good flat")), (1, 2))
        # T1 rarity out of everything the ring can still get, prefix rarity being a different mod
        taken = p.bench.families(p.start().mods[0])
        pool = [(m, w) for side in ("prefix", "suffix") for tiers in p.bench._pool[side] for m, _, w in tiers if not p.bench.families(m) & taken]
        wanted = sum(w for m, w in pool if "suffix rarity" in p.names(m))
        self.assertAlmostEqual(played.clicks["Chaos for suffix rarity"], sum(w for _, w in pool) / wanted, delta=.05 * sum(w for _, w in pool) / wanted)


class EveryRow(unittest.TestCase):
    def test_no_row_can_go(self):
        jobs = [(s.name, r.step) for s in (GLOVES, AMULET) for r in s.rows]
        with Pool() as pool:
            found = dict(pool.map(without, jobs, 1))
        self.assertNotIn("same", found.values(), found)
        self.assertEqual(len(found), len(jobs))


class Merging(unittest.TestCase):
    def test_counting_alike_items_as_one_changes_nothing(self):
        small = load(HERE / "small")
        merged, apart = player(small).play(), player(small, merge=False).play()
        self.assertLess(merged.items, apart.items / 2)
        for a, b in ((merged.uses, apart.uses), (merged.clicks, apart.clicks), (merged.results, apart.results), ({"": merged.bases}, {"": apart.bases})):
            self.assertEqual(a.keys(), b.keys())
            for name in a:
                self.assertAlmostEqual(a[name], b[name], 9, name)


class MustFail(unittest.TestCase):
    def test_wrong_clicks_are_refused(self):
        """Each change makes a click the game would not take, or a table that has no way on."""
        with tempfile.TemporaryDirectory() as folder:
            for file, old, new, says in [
                ("opening", "mods = 3,Greater Exalted Orb", "mods = 3,Fracturing Orb", "Exalt to four: the rules checker says no"),
                ("opening", "Regal,rarity = magic; mods = 2,Perfect Regal Orb", "Regal,rarity = magic; mods = 2,Chaos Orb", "Regal: the rules checker says no"),
                ("finish", "{side}es = 0,{slam},Omen of Greater Exaltation", "{side}es = 0,{slam},Omen of Dextral Exaltation", "Double slam: the rules checker says no"),
                ("finish", "Orb of Annulment,Omen of Light", "Ancient Rib,", "Clear a missed reveal: the rules checker says no"),
                ("opening", "Swap in {swapped in},{swapped in} = 0", "Swap in {swapped in},{swapped in} < 5", "Swap in crit damage: the rules checker says no"),
                ("finish", "Clear bad {side}es,{side}es > 0", "Clear bad {side}es,{side}es > 3", "no row fits"),
                ("finish", "Orb of Annulment,Omen of {omen} Annulment", "Orb of Annulment,Omen of {omen} Annulment+Omen of Whittling", "cannot use Omen of Whittling yet"),
                ("finish", "Orb of Annulment,Omen of {omen} Annulment", "Vaal Orb,Omen of {omen} Annulment", "cannot use Vaal Orb yet"),
                ("opening", "Chaos Orb", "Chaos Orbs", "no currency called"),
                ("strategy.json", "Ancient Rib", "Gnawed Rib", "only use Ancient"),
                ("finish", "{bone},", "{bone},Omen of Abyssal Echoes", "belongs on the reveal"),
                ("finish", "Omen of Abyssal Echoes,{take}", ",{take} > reroll > good flat", "reroll needs Omen")]:
                with self.subTest(new), self.assertRaisesRegex(StrategyError, says):
                    p = player(changed(folder, file, old, new))
                    early = old.startswith(("mods = 3", "Regal", "Swap"))
                    p.play() if early else p.play(READY)

    def test_a_loop_without_a_way_out(self):
        rows = tuple(r for r in load(HERE / "small").rows if r.step not in ("Finished", "Sell a life glove"))
        s = replace(load(HERE / "small"), rows=(*rows, strategy.Row("Never", (strategy.Condition("", "mods", ">", 5),), "", (), (), "done")))
        with self.assertRaisesRegex(StrategyError, "cannot be played to the end"):
            player(s).play()

    def test_a_tier_the_base_does_not_have(self):
        with tempfile.TemporaryDirectory() as folder, self.assertRaisesRegex(StrategyError, "no tier T9"):
            player(changed(folder, "mods.csv", "Melee Skills,T1", "Melee Skills,T9"))


class Money(unittest.TestCase):
    def setUp(self):
        self.played = play.Played(GLOVES, {}, {"Chaos Orb": 10.0}, 4.0, 3.0, {"T1 T1 T1": .25, "T2 T2 T2": .75}, 1, {})
        self.prices = prices.load("melee-crit-gloves", "2026-12-30", "2026-12-26", base=5, scrap=2)

    def test_by_hand(self):
        money = prices.money(self.played, self.prices)
        self.assertAlmostEqual(money.cost, 4 * 5 - 3 * 2 + 10 * CURRENCY["Chaos Orb"])
        self.assertAlmostEqual(money.sale, .25 * 1222 + .75 * 381)
        self.assertAlmostEqual(money.profit, money.sale - money.cost)

    def test_a_missing_sale_price_gives_no_profit(self):
        money = prices.money(self.played, replace(self.prices, sales={"T1 T1 T1": 1222}))
        self.assertIsNone(money.profit)
        self.assertEqual(money.unpriced, ("T2 T2 T2",))

    def test_bad_prices(self):
        for settings in ({"base": -1}, {"scrap": float("nan")}, {"date": "1999-01-01"}):
            with self.subTest(settings), self.assertRaises(StrategyError):
                prices.load("melee-crit-gloves", **settings)

    def test_every_result_has_a_price(self):
        self.assertEqual(len(self.prices.sales), 20)


class TheCode(unittest.TestCase):
    def test_the_command_line_prints_a_report(self):
        run = subprocess.run([sys.executable, "-m", "poestrat", "projectile-spirit-amulet"], cwd=HOME, capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("Per finished item", run.stdout)

    def test_no_network_clock_or_chance(self):
        for file in (HOME / "poestrat").glob("*.py"):
            for word in ("random", "urllib", "requests", "socket", "import time", "datetime"):
                self.assertNotIn(word, file.read_text(encoding="utf-8"), file.name)

    def test_no_currency_is_named_in_the_price_or_reading_code(self):
        for file in ("strategy.py", "prices.py", "translate.py"):
            text = (HOME / "poestrat" / file).read_text(encoding="utf-8")
            self.assertEqual([n for n in TABLES.currencies if n in text], [])


if __name__ == "__main__":
    unittest.main()
