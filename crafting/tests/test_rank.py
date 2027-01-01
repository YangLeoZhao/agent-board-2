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


class Rank(unittest.TestCase):
    def setUp(self):
        d = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, d)
        for sub, name in (("monitor", "poe2_monitor.py"), ("research", "rank.py")):
            (d / sub).mkdir()
            shutil.copy(ROOT / sub / name, d / sub / name)
        data = d / "monitor" / "data"
        data.mkdir()
        (data / "items.json").write_text(json.dumps(ITEMS))
        (data / "state.json").write_text(json.dumps(STATE))
        (data / "events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in EVENTS))
        self.saved = {p.name: p.read_text() for p in data.iterdir()}
        self.data, self.out = data, d / "ranking.txt"

        def refuse(*a, **k):
            raise AssertionError("a test tried to make a request")
        spec = importlib.util.spec_from_file_location("rank_copy", d / "research" / "rank.py")
        self.rank = importlib.util.module_from_spec(spec)
        with mock.patch.object(urllib.request, "urlopen", refuse), mock.patch.object(socket.socket, "connect", refuse), \
                mock.patch.object(sys, "argv", ["rank.py"]), contextlib.redirect_stdout(io.StringIO()):
            spec.loader.exec_module(self.rank)
        self.rank.m.LOG.close()
        self.text = self.out.read_text()

    def test_writes_ranking(self):
        self.assertTrue(self.text.startswith("PoE2 craft ranking - written "))
        self.assertIn("== 1. CRAFTS WITH A COST MODEL ==", self.text)
        self.assertIn("== 2. EVERY SEARCH, FASTEST SELLING FIRST ==", self.text)

    def test_median_of_a_class_with_two_sales(self):
        self.assertEqual(self.rank.class_price("2 top flats"), (120.0, "median of 2 sold"))
        row = next(l for l in self.text.splitlines() if l.startswith("  2 top flats "))
        self.assertEqual(row.split()[3:], ["3", "2", "100,", "140", "480"])   # tracked, sold, sold at, cheapest asks: the relisted glove is listed again

    def test_relisted_glove_is_not_a_sale(self):
        label = self.rank.m.BYKEY[KEY]["label"]
        row = next(l for l in self.text.splitlines() if l.startswith("  " + label))
        listed, sold, chk, rate, median = row[2 + 78:].split()[:5]
        self.assertEqual((listed, sold, chk, median), ("40", "2", "0", "120"))
        self.assertEqual(self.rank.items["relisted"]["fate"], "relisted")

    def test_saved_data_is_left_alone(self):
        now = {p.name: p.read_text() for p in self.data.iterdir() if p.is_file() and p.name != "run.log"}
        self.assertEqual(now, self.saved)


if __name__ == "__main__":
    unittest.main()
