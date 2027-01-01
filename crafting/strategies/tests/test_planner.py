"""The planner: the brief, what an LLM's answer may hold, the scores, and the saved plan."""
import copy
import json
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from poestrat import planner as L, routes as R, strategy as S
from poestrat.strategy import StrategyError

from poecalc.bench import Bench, Item, Mod  # after poestrat, which finds the calculator
from poecalc.data import ModData

DATES = {"prices": "2026-12-30", "currency": "2026-12-30", "mods": "2026-12-14"}
GOAL = L.target("melee-crit-gloves")
FLATS = GOAL["mods"]["flat"]["mods"]


def route(name="r", take="high > reroll > solid", enough="solid", **more):
    """Any two flats, one bone after another."""
    return {"name": name, "why": "test", "start": ["crit"], "names": {"high": {"mods": FLATS, "tier": "T2"}, "solid": {"mods": FLATS, "tier": "T3"}},
            "opening": {"name": "fracture-and-swap", "key": "crit", "second": "melee", "swapped in": "crit damage", "essence": "Essence of Hysteria",
                        "side": "prefix", "omen": "Sinistral", "nothing to swap": "prefixes = 0", "spare": "suffixes = 3"},
            "finish": {"name": "slam-then-bone", "side": "prefix", "omen": "Sinistral", "slam": "Perfect Exalted Orb", "worth a bone": "flat = 2",
                       "bone": "Ancient Rib", "take": take, "enough": enough, "keep": "flat"}, **more}


class Scores(unittest.TestCase):
    def test_the_same_numbers_as_separate_code(self):
        """The first two against the trial and the blind test of 2026-12-31, the last against the same route in routes/."""
        first, second, third = L.score_all(GOAL, [route("a"), route("b", take="high", enough="high"), route("c", take="high > solid")], DATES)
        for scored, numbers in ((first, (218.6, 295.5, 76.9)), (second, (243.6, 320.1, 76.5)), (third, (205.7, 278.7, 73.0))):
            self.assertEqual(scored.refused, "")
            for ours, theirs in zip((scored.money.cost, scored.money.sale, scored.profit()), numbers):
                self.assertAlmostEqual(ours, theirs, delta=0.0501)

    def test_the_reroll_is_a_fresh_look_that_can_miss_again(self):
        """By hand from the three options: take a high flat at once, else look again and take a solid one or nothing."""
        data = ModData(DATES["mods"])
        bench = Bench(data, GOAL["kind"], GOAL["item_level"])
        ids = {info["name"]: i for i, info in data.mods.items() if i in bench._tiers and info["group"] == "base"}
        flats = {ids[n] for n in FLATS}
        tier = lambda m: len(bench._tiers[m.id]) - m.tier if m.id in flats else 99
        top = lambda name: Mod(ids[name], len(bench._tiers[ids[name]]) - 1)
        item = Item("rare", (top("#% increased Critical Hit Chance"), top("+# to Level of all Melee Skills"), top(FLATS[0]), top(FLATS[1]), Mod("?prefix", desecrated=True)))
        options = bench.reveal_options(item, alike=lambda m: min(tier(m), 4))
        none = lambda worst: 1 - sum(p for o, p in options.items() if min(map(tier, o)) <= worst)

        strategy = L.build(GOAL, route())
        player = L.Player(strategy, data, L.Tables.load())
        row = next(r for r in strategy.rows if r.use == "reveal")
        self.assertEqual((row.choose, row.at_once), (("high", "solid"), 1))
        results = player.click(item, row)
        missed = sum(p for i, p in results.items() if not any("solid" in player.names(m) for m in i.mods if m.desecrated))
        self.assertEqual(sum(results.values()), 1)
        self.assertEqual(missed, none(2) * none(3))
        self.assertAlmostEqual(float(missed), 0.614, places=3)


class Refused(unittest.TestCase):
    def test_a_bad_route_gives_its_reason(self):
        def broken(part=None, drop=None, **places):
            r = route()
            r[part].update(places) if part else r.update(places)
            r.pop(drop, None)
            return r
        for says, bad in [
                ("cannot redefine the target's flat", broken(names={"flat": {"mods": FLATS, "tier": "T9"}})),
                ("nothing else", broken(cost=5)), ("nothing else", broken(change={})), ("no row ends in done", broken(drop="finish")),
                ("needs a reason", broken(why="")),
                ("needs a reason", broken(why=123)), ("needs a reason", broken(why=["x"])),
                ("no place for price", broken("finish", price="3")),
                ("no finish 'magic'", broken("finish", name="magic")),
                ("needs mods", broken(names={"high": {"mods": FLATS}})),
                ("needs mods", broken(names={"high": "T2"})),
                ("every place a text", broken("finish", bone=5)),
                ("no mod", broken(names={"high": {"mods": ["Adds luck"], "tier": "T2"}, "solid": {"mods": FLATS, "tier": "T3"}})),
                ("list of names", broken(start="crit")), ("no price for a base", broken(start=["crit", "melee"])),
                ("no price for a base", broken(start=["fractured crit"])), ("rules checker says no", broken(drop="opening")),
                ("no price for a base", broken(start=["crit damage"])),
                ("only use Preserved", broken("finish", bone="Gnawed Rib")),
                ("no currency called", broken("finish", slam="Super Exalted Orb"))]:
            with self.subTest(says):
                scored = L.score((GOAL, bad, DATES))
                self.assertIsNone(scored.money)
                self.assertIn(says, scored.refused)

    def test_an_answer_that_breaks_the_rules_of_a_round(self):
        both = [route("a"), route("b", start=["melee"])]
        L.accept(GOAL, both, [])
        L.accept(GOAL, [route("c")], [{"routes": both}])
        for says, routes, earlier in [
                ("at most 8", [route(str(n)) for n in range(9)], []),
                ("more than one base", [route("a")], []),
                ("own name", [route("a"), route("a", start=["melee"])], []),
                ("own name", [route("a")], [{"routes": both}]),
                ("own name", [{**route(), "name": ["x"]}, route("b")], []),
                ("had its 2 rounds", both, [{"routes": []}] * 2),
                ("must be a list", {"routes": both}, []), ("must be a list", [], []), ("must be a list", ["a"], [])]:
            with self.subTest(says), self.assertRaisesRegex(StrategyError, says):
                L.accept(GOAL, routes, earlier)

    def test_a_target_that_is_not_approved(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(L, "TARGETS", Path(folder)):
            (Path(folder) / "ring.json").write_text(json.dumps({**{k: v for k, v in GOAL.items() if k != "id"}, "approved": ""}), encoding="utf-8")
            with self.assertRaisesRegex(StrategyError, "not approved"):
                L.target("ring")
            with self.assertRaisesRegex(StrategyError, "no target"):
                L.target("gloves")


class BoughtWithFractures(unittest.TestCase):
    def test_a_route_from_a_rare_base_needs_no_opening(self):
        cycle = S.read(str(Path(__file__).parent / "tables" / "cycle"))
        goal = {**GOAL, "id": "amulet", "kind": "Amulet", "mods": {m["name"]: {"mods": [m["mod"]], "tier": m["tier"]} for m in cycle.mods},
                "must": "spirit = 1; fractured prefixes = 2", "sold_by": ["spirit"]}
        good = {"name": "cycle", "why": "test", "start": cycle.head["start"]["mods"], "finish": cycle.head["finish"]}
        prices = {"base": {"mod": "proj", "div": 1, "source": ""}, "other bases": {" + ".join(good["start"]): {"div": 50, "source": ""}, "any": {"div": .05, "source": ""}},
                  "scrap": {"div": 0, "source": ""}, "sales": {"source": "", "div": {"T1": 200, "T2": 100}}}
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(L.P, "HOME", Path(folder)):
            (Path(folder) / "prices" / "amulet").mkdir(parents=True)
            (Path(folder) / "prices" / "amulet" / "2026-12-30.json").write_text(json.dumps(prices), encoding="utf-8")
            self.assertEqual(L.bases(goal), [("proj",), tuple(good["start"]), ()])
            self.assertEqual(L.P.load("amulet", start=()).base, .05)
            self.assertEqual(L.build(goal, {**good, "start": []}).rarity, "rare")
            self.assertNotIn("Vermilion Gold", L.brief(goal, DATES))  # not above item level 64
            self.assertIn("with `any` mods, start []: 0.05 div", L.brief(goal, DATES))
            self.assertIn("Rare base with `fractured mana + fractured item rarity + proj`: 50 div", L.brief(goal, DATES))
            scored = L.score((goal, good, DATES))
            self.assertEqual(scored.refused, "")
            self.assertAlmostEqual(scored.money.sale, 100 * 5 / 9 + 200 * 4 / 9)
            self.assertAlmostEqual(scored.money.cost, 50 + 34.04 * (0.06318 + 0.2845) + 33.04 * 0.03976 + 0.009046 + 0.01129, delta=.01)


class ThePlan(unittest.TestCase):
    def test_both_rounds_are_kept_with_refusals_and_can_be_scored_again(self):
        fake = lambda goal, routes, dates: [R.Scored(r["name"], r["why"], refused="because") if r["name"] == "bad" else
                                            R.Scored(r["name"], r["why"], L.P.Money((("Base", 1, 5, 5),), 0, 5.0, 9.0, ())) for r in routes]
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(L, "PLANS", Path(folder)), mock.patch.object(L, "score_all", fake):
            text = L.add_round(GOAL, "day", [route("a"), route("bad", start=["melee"])], DATES)
            self.assertIn("1 round left", text)
            self.assertIn("refused: because", text)
            text = L.add_round(GOAL, "day", [route("c")], dict.fromkeys(DATES))
            self.assertNotIn("left:", text)
            plan = json.loads((Path(folder) / GOAL["id"] / "day.json").read_text(encoding="utf-8"))
            self.assertEqual(plan["dates"], DATES)
            self.assertEqual([[s["name"] for s in done["scores"]] for done in plan["rounds"]], [["a", "bad"], ["c"]])
            self.assertEqual(plan["rounds"][0]["scores"][1], {"name": "bad", "refused": "because"})
            self.assertEqual(plan["rounds"][1]["routes"], [route("c")])
            for name in ("a", "bad", "c"):
                self.assertIn(name, L.again(GOAL, "day", dict.fromkeys(DATES)))
            with self.assertRaisesRegex(StrategyError, "had its 2 rounds"):
                L.add_round(GOAL, "day", [route("d")], DATES)
            changed = copy.deepcopy(GOAL)
            changed["must"] = "crit = 1"
            with self.assertRaisesRegex(StrategyError, "the target changed"):
                L.again(changed, "day", DATES)
            L.add_round(GOAL, "next", [route("a"), route("b", start=["melee"])], DATES)
            with self.assertRaisesRegex(StrategyError, "other prices"):
                L.add_round(GOAL, "next", [route("c")], {**DATES, "currency": "2026-12-26"})
            with self.assertRaisesRegex(StrategyError, "name of a plan"):
                L.add_round(GOAL, "../x", [route("c")], DATES)


class TheBrief(unittest.TestCase):
    def test_it_holds_the_target_the_library_and_the_facts(self):
        text = L.brief(GOAL, DATES)
        self.assertNotIn("<<", text)
        for expected in (GOAL["must"], *FLATS, "T1 T1 T1: 1222", "Magic base with `melee`: 20 div", "### bone-and-essence-cycle", "Omen of Light: 23.89", "### slam-then-bone", "reroll"):
            self.assertIn(expected, text)
        for hidden in ("Leo", "Omen of the Liege", "top flat"):  # who it is for, what cannot be played, our own cut-offs
            self.assertNotIn(hidden, text)

    def test_every_place_of_every_pattern_is_explained(self):
        for folder in S.PARTS.values():
            for file in (S.FOLDER / folder).glob("*.csv"):
                places = set(re.findall(r"{(.+?)}", file.read_text(encoding="utf-8")))
                explained = set(re.findall(r"^- `(.+?)`:", file.with_suffix(".md").read_text(encoding="utf-8"), re.M))
                self.assertEqual(places, explained, file.stem)

    def test_the_target_is_the_stored_gloves(self):
        mods = S.load(GOAL["id"]).mods
        for name, wanted in GOAL["mods"].items():
            self.assertEqual((mods[name].texts, mods[name].tier or "any"), (tuple(wanted["mods"]), int(wanted["tier"][1:]) if wanted["tier"] != "any" else "any"))
        self.assertEqual(GOAL["must"], R.read(GOAL["id"])["must"])


if __name__ == "__main__":
    unittest.main()
