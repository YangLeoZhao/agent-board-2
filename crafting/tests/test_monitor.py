"""The listing monitor's query builder and its sold-or-relisted rule, on a copy in a temporary folder. No requests."""
import contextlib
import email.message
import email.utils
import importlib.util
import io
import json
import os
import pathlib
import shutil
import socket
import ssl
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
CAFILE = "/etc/ssl/cert.pem"


@contextlib.contextmanager
def no_network():
    """Any attempt to reach the network fails the test."""
    def refuse(*a, **k):
        raise AssertionError("a test tried to make a request")
    with mock.patch.object(urllib.request, "urlopen", refuse), mock.patch.object(socket.socket, "connect", refuse):
        yield


def load_monitor(folder):
    """Import a copy of the monitor from folder/monitor; it creates its data folder beside itself."""
    path = pathlib.Path(folder) / "monitor" / "poe2_monitor.py"
    path.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy(ROOT / "monitor" / "poe2_monitor.py", path)
    spec = importlib.util.spec_from_file_location("poe2_monitor_copy", path)
    mod = importlib.util.module_from_spec(spec)
    with mock.patch.object(sys, "argv", ["x"]):
        spec.loader.exec_module(mod)
    return mod


class MonitorCase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        net = no_network()
        net.__enter__()
        self.addCleanup(net.__exit__, None, None, None)
        self.m = load_monitor(self.dir)
        self.addCleanup(self.m.LOG.close)


class Certificates(unittest.TestCase):
    def load(self, cert_exists):
        real = os.path.exists
        exists = lambda p: cert_exists if p == CAFILE else real(p)
        made = []
        real_ctx = ssl.create_default_context

        def ctx(*a, **k):
            made.append(k.get("cafile"))
            return real_ctx()
        with tempfile.TemporaryDirectory() as d, no_network(), mock.patch("os.path.exists", exists), mock.patch("ssl.create_default_context", ctx):
            m = load_monitor(d)
            m.LOG.close()
        return m, made

    def test_uses_system_default_without_the_mac_bundle(self):
        m, made = self.load(cert_exists=False)
        self.assertEqual(made, [None])
        self.assertIsInstance(m.CTX, ssl.SSLContext)

    def test_uses_the_mac_bundle_when_present(self):
        _, made = self.load(cert_exists=True)
        self.assertEqual(made, [CAFILE])


class Build(MonitorCase):
    def test_price_floor(self):
        m = self.m
        groups = [m.EF(m.PROJ, 2)]
        q = m.build(m.H("t_price", "made up", "armour.gloves", groups, price=15))
        self.assertEqual(q, {
            "query": {"status": {"option": "securable"}, "stats": groups, "filters": {
                "type_filters": {"filters": {"category": {"option": "armour.gloves"}, "rarity": {"option": "nonunique"}}},
                "trade_filters": {"filters": {"price": {"min": 15, "option": "divine"}}}}},
            "sort": {"price": "asc"}})

    def test_item_type(self):
        m = self.m
        groups = [m.AND(m.E(m.RARITY, 30))]
        q = m.build(m.H("t_type", "made up", "accessory.ring", groups, type="Gold Ring"))
        self.assertEqual(q, {
            "query": {"status": {"option": "securable"}, "stats": groups, "type": "Gold Ring", "filters": {
                "type_filters": {"filters": {"category": {"option": "accessory.ring"}, "rarity": {"option": "nonunique"}}}}},
            "sort": {"price": "asc"}})

    def test_item_level(self):
        m = self.m
        groups = [m.EF(m.MELEE, 2)]
        q = m.build(m.H("t_ilvl", "made up", "armour.gloves", groups, ilvl=75))
        self.assertEqual(q, {
            "query": {"status": {"option": "securable"}, "stats": groups, "filters": {
                "type_filters": {"filters": {"category": {"option": "armour.gloves"}, "rarity": {"option": "nonunique"}, "ilvl": {"min": 75}}}}},
            "sort": {"price": "asc"}})


MODS = "P1 Adds 20 to 35 Physical Damage to Attacks; S1/F +2 to Level of all Melee Skills; S2 +35% to Critical Hit Chance; S1/C +30% to Critical Damage Bonus"
T0 = 1_800_000_000


def listing(seller, mods=MODS, ilvl=80, first=T0, last=T0 + 3600, gone=None, div=50.0):
    it = {"keys": ["g_cd"], "base": "Vaal Mitts", "ilvl": ilvl, "mods": mods, "seller": seller, "div": div, "first_seen": first, "last_seen": last}
    if gone:
        it["gone_at"] = gone
    return it


class Settle(MonitorCase):
    def settle(self, items):
        self.m.items = items
        self.m.settle(active=False, record=False)
        return items

    def test_same_seller_lists_it_again_is_relisted(self):
        items = self.settle({"a": listing("alice", gone=T0 + 7200), "b": listing("alice", first=T0 + 7300, last=T0 + 9000)})
        self.assertEqual(items["a"]["fate"], "relisted")
        self.assertNotIn("fate", items["b"])

    def test_another_seller_lists_it_is_sold(self):
        items = self.settle({"a": listing("alice", gone=T0 + 7200), "b": listing("bob", first=T0 + 7300, last=T0 + 9000)})
        self.assertEqual(items["a"]["fate"], "sold")
        self.assertIn("another seller", items["a"]["fate_how"])

    def test_no_twin_gets_no_fate(self):
        other = MODS.replace("35 Physical", "36 Physical")
        items = self.settle({"a": listing("alice", gone=T0 + 7200), "b": listing("alice", mods=other, first=T0 + 7300, last=T0 + 9000),
                             "c": listing("alice", ilvl=81, first=T0 + 7300, last=T0 + 9000)})
        self.assertNotIn("fate", items["a"])

    def test_nothing_is_recorded(self):
        self.settle({"a": listing("alice", gone=T0 + 7200), "b": listing("alice", first=T0 + 7300, last=T0 + 9000)})
        self.assertFalse(os.path.exists(os.path.join(self.m.DIR, "events.jsonl")))
        self.assertFalse(os.path.exists(os.path.join(self.m.DIR, "items.json")))


def stat_filters(groups):
    return [f for g in groups for f in g["filters"]]


class SixModRing(MonitorCase):
    def test_r_six_has_seven_stat_filters_with_elemental_resistance(self):
        m = self.m
        stats = m.build(m.BYKEY["r_six"])["query"]["stats"]
        self.assertEqual(len(stat_filters(stats)), 7)
        self.assertIn(m.P("total_elemental_resistance", 60), stat_filters(stats))
        ids = [f["id"] for f in stat_filters(stats)]
        for res in (m.FIRE_R, m.COLD_R, m.LIGHT_R, m.ALLRES):
            self.assertNotIn("explicit.stat_" + res, ids)
        self.assertIn("elemental resistance 60+", m.BYKEY["r_six"]["label"])


class SellerCheck(MonitorCase):
    """settle(active=True) on one gone listing, with the seller search and the lookup answered in place of the trade site."""
    def run_check(self, result, total, found, search_fails=False):
        """result: the ids the seller search answers, total: its count, found: the id whose lookup is the same item."""
        m = self.m
        m.RELIST_CHECKS = 4   # off by default
        same = [{"description": "+2 to Level of all Melee Skills", "flags": {"fractured": True}, "mods": [{"tier": "S1"}]},
                {"description": "+35% to Critical Hit Chance", "mods": [{"tier": "S2"}]}]
        other = [{"description": "+30% to Critical Hit Chance", "mods": [{"tier": "S3"}]}]
        gone = m.NOW - 4 * 3600
        m.items = {"a": listing("alice", mods=m.short({"explicitMods": same}), first=gone - 7200, last=gone - 3600, gone=gone)}
        calls = []

        def call(url, body=None, pause=None):
            calls.append((url, body, pause))
            if "/fetch/" not in url:
                return None if search_fails else {"result": result, "total": total, "id": "q"}
            ids = url.split("/fetch/")[1].split("?")[0].split(",")
            return {"result": [{"id": j, "listing": {"price": {"amount": 40, "currency": "divine"}, "account": {"name": "alice"}},
                                "item": {"baseType": "Vaal Mitts", "ilvl": 80, "explicitMods": same if j == found else other}} for j in ids]}
        with mock.patch.object(m, "call", call):
            m.settle(active=True, record=True)
        return m.items["a"], calls

    def test_the_search_is_category_base_and_seller_only(self):
        _, calls = self.run_check(["x%d" % n for n in range(3)], 3, None)
        url, body, pause = calls[0]
        self.assertEqual(url, self.m.SEARCH_URL)
        self.assertEqual(pause, self.m.FETCH_PAUSE)
        self.assertEqual(body, {"query": {"status": {"option": "securable"}, "type": "Vaal Mitts", "stats": [], "filters": {
            "type_filters": {"filters": {"category": {"option": "armour.gloves"}}},
            "trade_filters": {"filters": {"account": {"input": "alice"}}}}}, "sort": {"price": "asc"}})
        self.assertEqual(len(calls), 2)   # one search and one lookup, as before

    def test_it_is_off_by_default(self):
        m = self.m
        m.items = {"a": listing("alice", first=m.NOW - 7 * 3600, last=m.NOW - 5 * 3600, gone=m.NOW - 4 * 3600)}
        with mock.patch.object(m, "call") as call:
            m.settle(active=True, record=True)
        call.assert_not_called()
        self.assertNotIn("fate", m.items["a"])

    def test_found_again_is_relisted(self):
        it, calls = self.run_check(["x%d" % n for n in range(25)], 25, "x7")
        self.assertEqual(it["fate"], "relisted")
        self.assertIn("x7", it["fate_how"])
        self.assertEqual(calls[1][0].split("/fetch/")[1].split("?")[0].split(","), ["x%d" % n for n in range(10)])

    def test_not_found_among_ten_or_fewer_is_sold(self):
        it, _ = self.run_check(["x%d" % n for n in range(10)], 10, None)
        self.assertEqual(it["fate"], "sold")
        self.assertEqual(it["fate_how"], "the seller no longer lists it")

    def test_not_found_among_more_than_ten_is_undecided(self):
        it, calls = self.run_check(["x%d" % n for n in range(11)], 11, None)
        self.assertNotIn("fate", it)
        self.assertIn("gone_at", it)
        self.assertEqual(len(calls), 2)

    def test_a_failed_search_decides_nothing(self):
        it, calls = self.run_check([], 0, None, search_fails=True)
        self.assertNotIn("fate", it)
        self.assertEqual(len(calls), 1)
        self.assertIn("seller check failed", pathlib.Path(self.m.DIR, "run.log").read_text())


def fallback_lines(m):
    return [l for l in pathlib.Path(m.DIR, "run.log").read_text().splitlines() if "could not read the price snapshot" in l]


class Rates(MonitorCase):
    """RATE comes from the newest file in calculator/data/prices/ beside the copied monitor."""
    def snapshot(self, name, text):
        prices = pathlib.Path(self.dir) / "calculator" / "data" / "prices"
        prices.mkdir(parents=True, exist_ok=True)
        (prices / name).write_text(text)

    def prices(self, chaos, exalted, mirror):
        return json.dumps({"unit": "divine", "prices": {"Chaos Orb": chaos, "Exalted Orb": exalted, "Mirror of Kalandra": mirror, "Divine Orb": 1}})

    def test_the_newest_snapshot_is_used(self):
        self.snapshot("2026-12-26.json", self.prices(0.05, 0.003, 2033))
        self.snapshot("2026-12-30.json", self.prices(0.06485, 0.002837, 3755))
        before = len(fallback_lines(self.m))
        self.assertEqual(self.m.load_rates(), {"divine": 1.0, "chaos": 0.06485, "exalted": 0.002837, "mirror": 3755.0})
        self.assertEqual(len(fallback_lines(self.m)), before)

    def test_no_snapshot_falls_back_and_logs_once(self):
        # setUp already imported the monitor with no prices folder beside it
        self.assertEqual(self.m.RATE, self.m.FALLBACK_RATE)
        self.assertEqual(len(fallback_lines(self.m)), 1)

    def test_a_broken_newest_snapshot_falls_back_and_logs(self):
        self.snapshot("2026-12-26.json", self.prices(0.05, 0.003, 2033))
        for broken in ("{not json", json.dumps({"unit": "divine", "prices": {"Chaos Orb": 0.06, "Exalted Orb": 0.003}}),
                       self.prices(0.06, 0.003, 0), self.prices(0.06, "0.003", 3755), json.dumps({"unit": "exalted", "prices": {}})):
            self.snapshot("2026-12-30.json", broken)
            before = len(fallback_lines(self.m))
            self.assertEqual(self.m.load_rates(), self.m.FALLBACK_RATE, broken)
            self.assertEqual(len(fallback_lines(self.m)), before + 1, broken)


class Repriced(MonitorCase):
    """check() on one followed listing, with the search and the lookup answered in place of the trade site."""
    def check(self, old_raw, new_amount, new_currency, rate):
        m = self.m
        m.RATE = rate
        m.items = {"a": {"keys": ["t"], "first_seen": T0, "div": 1.04, "raw": old_raw, "base": "Vaal Mitts", "ilvl": 80, "mods": MODS, "seller": "alice"}}
        m.state = {"t": {"cohort": {"a": {"since": T0, "last": T0}}, "ts": T0}}
        listing = {"id": "a", "listing": {"price": {"amount": new_amount, "currency": new_currency}, "indexed": "x", "account": {"name": "alice"}},
                   "item": {"baseType": "Vaal Mitts", "ilvl": 80}}

        def call(url, body=None, pause=None):
            return {"result": [listing]} if "/fetch/" in url else {"result": ["a"], "total": 1, "id": "q"}
        with mock.patch.object(m, "call", call):
            self.assertTrue(m.check(m.H("t", "made up", "armour.gloves", [m.EF(m.PROJ, 2)])))
        p = pathlib.Path(m.DIR, "events.jsonl")
        events = [json.loads(l) for l in p.read_text().splitlines()] if p.exists() else []
        return [e for e in events if e["event"] == "repriced"], m.state["t"]["last"]["repriced"]

    def test_a_new_rate_with_the_same_raw_price_is_not_repriced(self):
        events, count = self.check("25 chaos", 25, "chaos", {"divine": 1.0, "chaos": 0.06485})
        self.assertEqual((events, count), ([], 0))
        self.assertEqual(self.m.items["a"]["div"], 1.62)

    def test_a_new_raw_price_is_repriced(self):
        events, count = self.check("25 chaos", 30, "chaos", {"divine": 1.0, "chaos": 1 / 24.0})
        self.assertEqual(count, 1)
        self.assertEqual([(e["from"], e["to"], e["raw_from"], e["raw_to"]) for e in events], [(1.04, 1.25, "25 chaos", "30 chaos")])


class Sockets(MonitorCase):
    def test_the_number_of_sockets_is_saved_with_each_listing(self):
        """An item without sockets has no such field in the site's answer. Listings looked up before this was saved have no count at all."""
        def listing(i, **item):
            return {"id": i, "listing": {"price": {"amount": 1, "currency": "divine"}, "account": {"name": "alice"}}, "item": {"baseType": "Vaal Mitts", "ilvl": 80, **item}}
        rune = {"group": 0, "type": "rune"}
        answer = {"result": [listing("none"), listing("two", sockets=[rune, rune])]}
        with mock.patch.object(self.m, "call", return_value=answer):
            got = self.m.fetch(["none", "two"], "q")
        self.assertEqual({i: v["sockets"] for i, v in got.items()}, {"none": 0, "two": 2})


class AfterRun(MonitorCase):
    """after_run runs a stand-in research/rank.py beside the copied monitor."""
    def run_with(self, source):
        rank = pathlib.Path(self.dir) / "research" / "rank.py"
        rank.parent.mkdir(exist_ok=True)
        rank.write_text(source)
        self.m.after_run()
        return [l for l in pathlib.Path(self.m.DIR, "run.log").read_text().splitlines() if "ranking step failed:" in l]

    def test_a_crash_is_logged_with_exit_code_and_last_error_line(self):
        lines = self.run_with("raise ValueError('no data ' + 'x' * 300)\n")
        self.assertEqual(len(lines), 1)
        msg = lines[0].split("] ", 1)[1]
        self.assertTrue(msg.startswith("ranking step failed: exit 1: ValueError: no data xxx"))
        self.assertEqual(len(msg), len("ranking step failed: exit 1: ") + 200)

    def test_a_working_ranking_logs_nothing(self):
        self.assertEqual(self.run_with("import sys; print('ranked'); print('warning', file=sys.stderr)\n"), [])

    def test_a_timeout_is_logged(self):
        import subprocess
        def slow(*a, **k):
            raise subprocess.TimeoutExpired(a[0], k.get("timeout"))
        with mock.patch.object(subprocess, "run", slow):
            lines = self.run_with("")
        self.assertEqual(len(lines), 1)
        self.assertIn("TimeoutExpired", lines[0])


class AskedWait(MonitorCase):
    """After a refusal that names a wait, the run stops and later runs make no request until it has passed."""

    def refuse(self, code, **headers):
        """One request that the site refuses with this HTTP code; returns how many requests were made by two calls."""
        m, made = self.m, []
        h = email.message.Message()
        for name, value in headers.items():
            h[name.replace("_", "-")] = value

        def urlopen(req, **k):
            made.append(req.full_url)
            raise urllib.error.HTTPError(req.full_url, code, "refused", h, io.BytesIO(b"no"))
        with mock.patch.object(urllib.request, "urlopen", urlopen), mock.patch.object(m.time, "sleep"), mock.patch.object(m.time, "time", lambda: 1000.0):
            self.assertIsNone(m.call(m.SEARCH_URL, {}))
            self.assertIsNone(m.call(m.SEARCH_URL, {}))
        return len(made)

    def run_main(self, *args):
        """Whether a run got past the wait, with every request refused by the test."""
        m = self.m
        with mock.patch.object(sys, "argv", ["x", "--validate", "r_six", *args]), mock.patch.object(m, "call", return_value=None) as call, contextlib.redirect_stdout(io.StringIO()):
            m.main()
        return call.called

    def until(self):
        return self.m.load("rest.json", None)

    def test_retry_after_stops_the_run_and_the_next_one(self):
        self.assertEqual(self.refuse(429, Retry_After="3600"), 1)
        self.assertEqual(self.until(), {"until": 1000 + 3600 + 60})
        self.m.save("rest.json", {"until": time.time() + 600})
        self.assertFalse(self.run_main())

    def test_the_longest_named_wait_counts(self):
        self.refuse(429, Retry_After="60", X_Rate_Limit_Ip_State="5:10:0,300:21600:7200")
        self.assertEqual(self.until(), {"until": 1000 + 7200 + 60})

    def test_retry_after_as_a_date(self):
        self.refuse(503, Retry_After=email.utils.formatdate(1900, usegmt=True))
        self.assertEqual(self.until(), {"until": 1000 + 900 + 60})

    def test_rate_limit_without_a_wait_stops_only_this_run(self):
        self.assertEqual(self.refuse(429), 1)
        self.assertIsNone(self.until())

    def test_a_plain_refusal_does_not_stop_the_run(self):
        self.assertEqual(self.refuse(400, X_Rate_Limit_Ip_State="5:10:0"), 2)
        self.assertIsNone(self.until())

    def test_runs_without_a_wait_or_after_it(self):
        self.assertTrue(self.run_main())
        self.m.save("rest.json", {"until": time.time() - 1})
        self.assertTrue(self.run_main())


if __name__ == "__main__":
    unittest.main()
