"""The listing monitor's query builder and its sold-or-relisted rule, on a copy in a temporary folder. No requests."""
import contextlib
import importlib.util
import os
import pathlib
import shutil
import socket
import ssl
import sys
import tempfile
import unittest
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


if __name__ == "__main__":
    unittest.main()
