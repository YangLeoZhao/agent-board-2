"""research/rank.py on a few made-up saved gloves, run from copies in a temporary folder. No requests."""
import contextlib
import importlib.util
import io
import json
import pathlib
import shutil
import socket
import sys
import tempfile
import unittest
import urllib.request
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
T0 = 1_800_000_000
KEY = "g_cd"   # a glove search the monitor tracks and rank.py counts as gloves
TOP2 = ("P1 Adds 20 to 35 Physical Damage to Attacks; P2 Adds 15 to 28 Cold Damage to Attacks; S1/F +2 to Level of all Melee Skills; "
        "S2 +35% to Critical Hit Chance; S1/C +30% to Critical Damage Bonus")


def glove(seller, ilvl, div, first, last, gone=None):
    it = {"keys": [KEY], "base": "Vaal Mitts", "ilvl": ilvl, "mods": TOP2, "seller": seller, "div": div, "first_seen": first, "last_seen": last}
    if gone:
        it["gone_at"] = gone
    return it


# Two sales (100 and 140 div) and one glove listed again by its seller (500 div, relisted at 480).
ITEMS = {
    "sold1": glove("alice", 80, 100.0, T0, T0 + 3600, gone=T0 + 7200),
    "sold2": glove("bob", 81, 140.0, T0, T0 + 3600, gone=T0 + 7200),
    "relisted": glove("carol", 82, 500.0, T0, T0 + 3600, gone=T0 + 7200),
    "relisted_again": glove("carol", 82, 480.0, T0 + 7300, T0 + 9000),
}
EVENTS = [{"key": KEY, "id": i, "event": "gone", "div": ITEMS[i]["div"], "sample": True, "ts": T0 + 7200} for i in ("sold1", "sold2", "relisted")]
STATE = {KEY: {"ids": ["relisted_again"], "cohort": {}, "total": 40, "ts": T0 + 9000, "last": {}}}


def folder(cleanup, state=STATE, research=("rank.py",)):
    """A temporary copy of the monitor and the research scripts, with the saved data above. Returns its path."""
    d = pathlib.Path(tempfile.mkdtemp())
    cleanup(shutil.rmtree, d)
    for sub, names in (("monitor", ("poe2_monitor.py",)), ("research", research)):
        (d / sub).mkdir()
        for name in names:
            shutil.copy(ROOT / sub / name, d / sub / name)
    data = d / "monitor" / "data"
    data.mkdir()
    (data / "items.json").write_text(json.dumps(ITEMS))
    (data / "state.json").write_text(json.dumps(state))
    (data / "events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in EVENTS))
    return d


def run_rank(d, *args):
    """Run the copy of rank.py in d as a script would. Returns the module and the ranking it wrote."""
    def refuse(*a, **k):
        raise AssertionError("a test tried to make a request")
    spec = importlib.util.spec_from_file_location("rank_copy", d / "research" / "rank.py")
    rank = importlib.util.module_from_spec(spec)
    path, calc = sys.path[:], {n: sys.modules.pop(n) for n in list(sys.modules) if n.split(".")[0] == "poecalc"}
    try:
        with mock.patch.object(urllib.request, "urlopen", refuse), mock.patch.object(socket.socket, "connect", refuse), \
                mock.patch.object(sys, "argv", ["rank.py", *args]), contextlib.redirect_stdout(io.StringIO()):
            spec.loader.exec_module(rank)
    finally:
        rank.m.LOG.close()
        sys.path[:] = path
        for n in [n for n in sys.modules if n.split(".")[0] == "poecalc"]:
            del sys.modules[n]
        sys.modules.update(calc)
    return rank, (d / "ranking.txt").read_text()


def row(text, key, rank):
    """The section 2 columns of one search: listed, sold, chk, rate, median, cost, ROI."""
    label = rank.m.BYKEY[key]["label"][:78]
    return next(l for l in text.splitlines() if l.startswith("  " + label + " "))[2 + 78:].split()


class Rank(unittest.TestCase):
    def setUp(self):
        d = folder(self.addCleanup)
        self.data = d / "monitor" / "data"
        self.saved = {p.name: p.read_text() for p in self.data.iterdir()}
        self.rank, self.text = run_rank(d)

    def test_writes_ranking(self):
        self.assertTrue(self.text.startswith("PoE2 craft ranking - written "))
        self.assertIn("== 1. CRAFTS WITH A COST MODEL ==", self.text)
        self.assertIn("== 2. EVERY SEARCH, FASTEST SELLING FIRST ==", self.text)

    def test_median_of_a_class_with_two_sales(self):
        self.assertEqual(self.rank.class_price("2 top flats"), (120.0, "median of 2 sold"))
        row = next(l for l in self.text.splitlines() if l.startswith("  2 top flats "))
        self.assertEqual(row.split()[3:], ["3", "2", "100,", "140", "480"])   # tracked, sold, sold at, cheapest asks: the relisted glove is listed again

    def test_relisted_glove_is_not_a_sale(self):
        listed, sold, chk, rate, median = row(self.text, KEY, self.rank)[:5]
        self.assertEqual((listed, sold, chk, median), ("40", "2", "0", "120"))
        self.assertEqual(self.rank.items["relisted"]["fate"], "relisted")

    def test_saved_data_is_left_alone(self):
        now = {p.name: p.read_text() for p in self.data.iterdir() if p.is_file() and p.name != "run.log"}
        self.assertEqual(now, self.saved)


# searches whose cost comes from the calculator, or has no plan there; nothing of theirs has gone yet
COSTED = {"g_cd_phys": "gloves", "g_cd_light": "gloves", "a_spirit_life": "amulet", "a_plus4_life": None, "a_allattr": None}
STATE_COSTED = {**STATE, **{k: {"ids": [], "cohort": {}, "total": 5, "ts": T0 + 9000, "last": {}} for k in COSTED}}
SIM = ("rank.py", "amulet_sim.py", "amulet_pool.json")
# The made-up data has no amulets to fit prices to, so the simulation runs on its own default multipliers.
HEDONIC_STUB = 'def main():\n    print("no fit: made-up data")\n'


class RankWithCalculator(unittest.TestCase):
    """The costs and the glove result chances are the calculator's, with the prices of 2026-12-30."""

    @classmethod
    def setUpClass(cls):
        d = folder(cls.addClassCleanup, STATE_COSTED, SIM)
        (d / "research" / "amulet_hedonic.py").write_text(HEDONIC_STUB)
        (d / "calculator").symlink_to(ROOT / "calculator", target_is_directory=True)
        cls.rank, cls.text = run_rank(d, "--prices", "2026-12-30")
        cls.lines = cls.text.splitlines()

    def line(self, start):
        return next(l for l in self.lines if l.startswith(start))

    def test_costs_and_their_price_date(self):
        self.assertIn("Craft costs and result chances: the calculator", self.lines)
        self.assertTrue(self.line("Melee crit gloves ").endswith(": quick plan: one forced top flat, 72.4 div a glove (currency prices of 2026-12-30)"))
        self.assertTrue(self.line("+4 Melee amulet, spirit 40+ and life 120+ ").endswith(": 144.5 div to make (currency prices of 2026-12-30)"))
        self.assertTrue(self.line("cost = ").startswith("cost = the calculator's (currency prices of 2026-12-30) for "))

    def test_glove_result_chances(self):
        self.assertEqual([(c, round(p, 3)) for c, p in self.rank.ODDS],
                         [("3 top flats", 0.015), ("2 top flats", 0.243), ("1 top flat, two lower flats", 0.048),
                          ("1 top flat, one lower flat", 0.341), ("1 top flat, life 100+", 0.125), ("1 top flat, nothing useful", 0.228)])

    def test_amulet_sale_uses_the_calculators_boost(self):
        self.assertRegex(self.line("  Expected sale"), r"^  Expected sale \d+ \(simulated, catalyst boost x1\.2\) -> profit [+-]\d+, return -?\d+%$")
        self.assertNotIn("loses money", self.text)

    def test_search_costs(self):
        for key, craft in COSTED.items():
            with self.subTest(key):
                cost, roi = row(self.text, key, self.rank)[5:7]
                self.assertEqual(cost, {"gloves": "72", "amulet": "144", None: "-"}[craft])
                self.assertEqual(roi, "-%")


class RankWithBrokenPrices(unittest.TestCase):
    """A price file the calculator cannot use: the ranking is still written, with - for the costs and the reason."""

    def setUp(self):
        d = folder(self.addCleanup, STATE_COSTED)
        shutil.copytree(ROOT / "calculator", d / "calculator", ignore=shutil.ignore_patterns("tests", "tools", "__pycache__"))
        prices = d / "calculator" / "data" / "prices" / "2026-12-30.json"
        raw = json.loads(prices.read_text())
        del raw["prices"]["Chaos Orb"]
        prices.write_text(json.dumps(raw))
        self.rank, self.text = run_rank(d, "--prices", "2026-12-30")
        self.lines = self.text.splitlines()

    def test_dashes_and_the_reason(self):
        self.assertIn("Craft costs: - (the calculator could not run: DataError: no price for 'Chaos Orb' in the 2026-12-30 snapshot)", self.lines)
        self.assertTrue(any(l.endswith(": quick plan: one forced top flat, - div a glove") for l in self.lines))
        self.assertTrue(any(l.startswith("+4 Melee amulet") and l.endswith(": - div to make") for l in self.lines))
        self.assertIn("  Expected sale per glove: - (no result chances without the calculator)", self.lines)
        for key in COSTED:
            with self.subTest(key):
                self.assertEqual(row(self.text, key, self.rank)[5], "-")

    def test_rest_of_the_ranking(self):
        self.assertIn("== 2. EVERY SEARCH, FASTEST SELLING FIRST ==", self.lines)
        self.assertEqual(row(self.text, KEY, self.rank)[:5], ["40", "2", "0", "-%", "120"])


if __name__ == "__main__":
    unittest.main()
