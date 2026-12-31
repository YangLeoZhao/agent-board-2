"""Items listed on the trade site, crafted step by step here and in Craft of Exile's own code."""
import unittest

from tests.real_items import table

EXPLAINED = {"same", "their lord omen slip", "their missing Hysteria values", "they ignore the omen for an alloy"}


class RealItems(unittest.TestCase):
    def test_every_step_agrees_or_is_a_listed_difference(self):
        for line, verdicts, chance in table():
            with self.subTest(line.split("|")[:5]):
                self.assertLessEqual(set(verdicts), EXPLAINED)
                self.assertGreater(chance, 0)


if __name__ == "__main__":
    unittest.main()
