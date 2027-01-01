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


TOOLS = ("poecalc", "poestrat", "poerules")


def run_rank(d, *args):
    """Run the copy of rank.py in d as a script would. Returns the module and the ranking it wrote."""
    def refuse(*a, **k):
        raise AssertionError("a test tried to make a request")
    spec = importlib.util.spec_from_file_location("rank_copy", d / "research" / "rank.py")
    rank = importlib.util.module_from_spec(spec)
    path, calc = sys.path[:], {n: sys.modules.pop(n) for n in list(sys.modules) if n.split(".")[0] in TOOLS}
    try:
        with mock.patch.object(urllib.request, "urlopen", refuse), mock.patch.object(socket.socket, "connect", refuse), \
                mock.patch.object(sys, "argv", ["rank.py", *args]), contextlib.redirect_stdout(io.StringIO()):
            spec.loader.exec_module(rank)
    finally:
        rank.m.LOG.close()
        sys.path[:] = path
        for n in [n for n in sys.modules if n.split(".")[0] in TOOLS]:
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
        row = next(l for l in self.text.splitlines() if l.startswith("  2 top flats "))
        self.assertEqual(row.split()[3:], ["3", "2", "100,", "140", "480"])   # tracked, sold, sold at, cheapest asks: the relisted glove is listed again

    def test_relisted_glove_is_not_a_sale(self):
        listed, sold, chk, rate, median = row(self.text, KEY, self.rank)[:5]
        self.assertEqual((listed, sold, chk, median), ("40", "2", "0", "120"))
        self.assertEqual(self.rank.items["relisted"]["fate"], "relisted")

    def test_saved_data_is_left_alone(self):
        now = {p.name: p.read_text() for p in self.data.iterdir() if p.is_file() and p.name != "run.log"}
        self.assertEqual(now, self.saved)


# searches whose cost is worked out in section 1, or not at all; nothing of theirs has gone yet
COSTED = {"g_cd_phys": "gloves", "g_cd_light": "gloves", "a_spirit_life": "amulet", "a_plus4_life": None, "r_six": None}
STATE_COSTED = {**STATE, **{k: {"ids": [], "cohort": {}, "total": 5, "ts": T0 + 9000, "last": {}} for k in COSTED}}
SIM = ("rank.py", "amulet_sim.py", "amulet_pool.json")
# The made-up data has no amulets to fit prices to, so the simulation runs on its own default multipliers.
HEDONIC_STUB = 'def main():\n    print("no fit: made-up data")\n'
DAY = "2027-01-01"


def tools(d, amulet_base=None):
    """The calculator, the rules and the strategies beside the ranking, to change at will. amulet_base: div on DAY."""
    for name in ("calculator", "rules", "strategies"):
        shutil.copytree(ROOT / name, d / name, ignore=shutil.ignore_patterns("tests", "tools", "plans", "__pycache__"))
    if amulet_base:
        file = d / "strategies" / "prices" / "melee-spirit-amulet" / (DAY + ".json")
        file.write_text(json.dumps({"base": {"mod": "melee", "div": amulet_base, "source": "made up"}}))


class RankWithPrices(unittest.TestCase):
    """Costs and profits are the strategies' and the calculator's, at the prices of one day."""

    @classmethod
    def setUpClass(cls):
        d = folder(cls.addClassCleanup, STATE_COSTED, SIM)
        (d / "research" / "amulet_hedonic.py").write_text(HEDONIC_STUB)
        tools(d, amulet_base=20)
        cls.rank, cls.text = run_rank(d, "--prices", DAY)
        cls.lines = cls.text.splitlines()

    def block(self, start):
        """The lines of one craft in section 1."""
        first = next(n for n, l in enumerate(self.lines) if l.startswith(start))
        return self.lines[first:self.lines.index("", first)]

    def test_gloves_as_poestrat_gives_them(self):
        for name in (self.rank.QUICK, self.rank.THREE):
            with self.subTest(name):
                _, _, money = self.rank.GLOVES[name][0]
                self.assertGreater(money.cost, 0)
                self.assertIn("  Cost %.1f div, average sale %.1f -> profit %+.1f, " % (money.cost, money.sale, money.sale - money.cost), self.block(name + ": ")[1])
        self.assertIn("  Cost 117.4 div, average sale 165.5 -> profit +48.1, return 41%", self.block(self.rank.QUICK + ": ")[1])
        self.assertIn("  Cost 288.2 div, average sale 385.9 -> profit +97.7, return 34%", self.block(self.rank.THREE + ": ")[1])

    def test_every_price_has_its_date(self):
        for start in (self.rank.QUICK + ": ", self.rank.THREE + ": ", "+4 Melee amulet"):
            lines = [l for l in self.block(start) if " x " in l and " div " in l]
            with self.subTest(start):
                self.assertGreater(len(lines), 5)
                self.assertEqual([l for l in lines if not l.endswith("price of " + DAY)], [])

    def test_amulet_has_a_cost_and_no_profit(self):
        block = self.block("+4 Melee amulet")
        self.assertRegex(block[0], r": \d+\.\d div to make$")
        self.assertTrue(any("catalyst boost x1.2" in l and "No profit is given" in l for l in block))
        self.assertNotIn("-> profit", "\n".join(block))

    def test_search_costs(self):
        costs = {"gloves": "%.0f" % self.rank.QUICK_COST, "amulet": "%.0f" % self.rank.AMULET.cost, None: "-"}
        for key, craft in COSTED.items():
            with self.subTest(key):
                self.assertEqual(row(self.text, key, self.rank)[5:7], [costs[craft], "-%"])


class RankWithoutFreshPrices(unittest.TestCase):
    """The ranking is still written, with no cost, no profit and the reason."""

    def ranking(self, change, *args, day=DAY):
        d = folder(self.addCleanup, STATE_COSTED)
        tools(d, amulet_base=20)
        change(d)
        with mock.patch("time.strftime", lambda form, *a: day if form == "%Y-%m-%d" else "now"):
            return run_rank(d, *args)

    def check(self, rank, text, *reasons):
        for reason in reasons:
            self.assertIn(reason, text)
        self.assertNotIn("-> profit", text)
        self.assertIn("== 2. EVERY SEARCH, FASTEST SELLING FIRST ==", text)
        self.assertEqual(row(text, KEY, rank)[:5], ["40", "2", "0", "-%", "120"])
        for key in COSTED:
            with self.subTest(key):
                self.assertEqual(row(text, key, rank)[5], "-")

    def test_prices_from_before_yesterday(self):
        rank, text = self.ranking(lambda d: None, day="2027-01-09")
        self.check(rank, text, "prices are from ", " days old: look them up again")

    def test_prices_dated_after_today(self):
        rank, text = self.ranking(lambda d: None, day="2026-12-31")
        self.check(rank, text, "prices are dated 2027-01-01, after 2026-12-31: the file has a wrong date")

    def test_a_missing_currency_price(self):
        def change(d):
            file = d / "calculator" / "data" / "prices" / (DAY + ".json")
            raw = json.loads(file.read_text())
            del raw["prices"]["Chaos Orb"]
            file.write_text(json.dumps(raw))
        self.check(*self.ranking(change, "--prices", DAY), "no cost and no profit. DataError: no price for 'Chaos Orb' in the 2027-01-01 snapshot")

    def test_no_tools_at_all(self):
        rank, text = self.ranking(lambda d: [shutil.rmtree(d / n) for n in ("calculator", "strategies")])
        self.check(rank, text, "no cost and no profit. no strategies in ", "no cost and no profit. no calculator in ")


if __name__ == "__main__":
    unittest.main()
