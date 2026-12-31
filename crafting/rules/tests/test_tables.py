"""The tables add up, hold what the calculator's snapshots hold, and are refused when they do not."""
import csv
import importlib.util
import sqlite3
import tempfile
import unittest
from pathlib import Path

from poerules import TableError, Tables
from poerules.tables import COLUMNS, DATA
from tests.against import C, CALCULATOR, TABLES

ROOT = Path(__file__).resolve().parent.parent
FOLDER = sorted(p for p in DATA.iterdir() if p.is_dir())[-1]


class TheTables(unittest.TestCase):
    def test_every_name_on_the_trade_site(self):
        self.assertEqual({r["name"] for r in TABLES.rows["currencies"]}, set(C.CATALOGUE))
        self.assertEqual(len(TABLES.rows["currencies"]), 744)
        self.assertEqual({r["name"] for r in TABLES.rows["currencies"] if r["use"] == "item"}, set(C.HANDLERS) - {"Reforging Bench"})
        self.assertEqual({r["name"] for r in TABLES.rows["currencies"] if r["use"] == "omen"}, set(C.OMENS))

    def test_big_tables_are_the_calculators_snapshots(self):
        """Every mod, weight and item kind. A row lost or changed by hand shows up here."""
        spec = importlib.util.spec_from_file_location("importer", ROOT / "tools" / "import_calculator.py")
        importer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(importer)
        for name, (head, rows) in importer.tables(CALCULATOR).items():
            with self.subTest(name):
                with open(FOLDER / f"{name}.csv", newline="", encoding="utf-8") as f:
                    saved = list(csv.reader(f))
                self.assertEqual(saved[0], head)
                self.assertTrue(saved[1:] == [[str(c) for c in row] for row in rows], f"{name}.csv is not what the snapshots give")

    def test_sqlite_holds_the_same(self):
        with tempfile.TemporaryDirectory() as folder:
            db = sqlite3.connect(TABLES.write_sqlite(Path(folder) / "rules.sqlite"))
            for name in COLUMNS:
                self.assertEqual(db.execute(f'SELECT * FROM "{name}"').fetchall(), [tuple(r.values()) for r in TABLES.rows[name]])
            db.close()

    def test_mistakes_are_refused(self):
        def broken(table, index, **cells):
            rows = [dict(r) for r in TABLES.rows[table]]
            rows[index].update(cells)
            return {**TABLES.rows, table: rows}
        for table, index, cells in [("currencies", 0, {"action": "polish"}), ("currencies", 0, {"kinds": "hat"}), ("rules", 0, {"source": ""}), ("rules", 0, {"source": "a friend"}),
                                    ("rules", 0, {"status": "maybe"}), ("rule_changes", 0, {"carried_by": "Omen of Nothing"}), ("rule_changes", 0, {"rule": "add who"}),
                                    ("actions", 0, {"step": "polish"}), ("mod_weights", 0, {"tier": "0@0"}), ("item_kinds", 1, {"kind": "Ring"}), ("currency_mods", 0, {"kind": "Hat"})]:
            with self.subTest(table, **cells), self.assertRaises(TableError):
                Tables(broken(table, index, **cells))

    def test_no_odds_on_placeholder_weights(self):
        self.assertEqual(TABLES.weights("Gloves (STR/DEX)")["5074@58"], 1000)
        self.assertEqual(TABLES.weights("Gloves (DEX)")["5074@58"], 250)
        with self.assertRaises(TableError):
            TABLES.weights("Dagger")

    def test_code_names_no_currency(self):
        """The checker knows step words. A currency's name in it would be a rule that is not in the tables."""
        for file in (ROOT / "poerules").glob("*.py"):
            text = file.read_text(encoding="utf-8")
            self.assertEqual([n for n in TABLES.currencies if n in text], [], file.name)


if __name__ == "__main__":
    unittest.main()
