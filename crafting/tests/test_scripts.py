"""The monitor and the research scripts are valid Python. Their own tests go beside this file."""
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


class Scripts(unittest.TestCase):
    def test_every_script_compiles(self):
        scripts = [p for d in ("monitor", "research") for p in sorted((ROOT / d).glob("*.py"))]
        self.assertIn(ROOT / "monitor" / "poe2_monitor.py", scripts)
        for p in scripts:
            with self.subTest(p.name):
                compile(p.read_text(encoding="utf-8"), str(p), "exec")


if __name__ == "__main__":
    unittest.main()
