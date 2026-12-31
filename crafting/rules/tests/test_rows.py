"""Negative control: take each row out of the small tables in turn, and something has to notice. A row nobody misses is wrong or untested.

The answers of the full tables are checked against the calculator in test_checker.py. So a row counts as noticed when the tables refuse to load without it,
or when an answer or a step changes. The big tables are compared row by row with the calculator's snapshots in test_tables.py.
"""
import unittest
from functools import lru_cache
from multiprocessing import Pool

from poerules import Checker, TableError
from poerules.tables import words
from tests import against as A

T = A.TABLES
PLACES = [("Ring", 82), ("Wand", 82), ("Gloves (STR/DEX)", 82), ("Ruby", 82), ("Belt", 82), ("Charm", 82), ("Top Tier (11-15)", 82), ("Precursor Tablet", 82), ("Ring", 30), ("Sceptre", 82), ("Two Hand Mace", 82)]


@lru_cache(None)
def states(kind, level):
    bench = A.Bench(A.DATA, kind, level)
    found = [A.ours(bench, kind, i) for i in [*dict.fromkeys(A.items(kind, bench)), *(A.OTHERS if (kind, level) == PLACES[0] else [])]]
    return found, list(A.clicks(kind, bench, level))


def plans(tables, found, name, omens):
    """The steps and settings of one click, on items that carry something and on some that do not."""
    checker = Checker(tables)
    act = "reforge" if name == "Reforging Bench" else name
    return [(click.plan(), click.settings()) for action in words(checker.currency(act)["action"])
            for item in found if item and (item.augments or any("crafted" in m.marks for m in item.mods) or item is found[0])
            for click in [checker.click(item, act, omens, action)]]


def answers(tables, found, name, omens):
    checker = Checker(tables)
    act = "reforge" if name == "Reforging Bench" else name
    return [(v.answer, v.results, tuple(r[1] for r in v.reasons)) for v in (checker.check(item, act, omens) for item in found)]


@lru_cache(None)
def full(look, place, name, omens):
    return look(T, states(*place)[0], name, omens)


def noticed(job):
    """(row, how it was noticed), or None for a row nobody misses."""
    table, index = job
    row = T.rows[table][index]
    try:
        less = T.without(table, index)
    except TableError:
        return row, "refused"
    if table == "actions":
        wanted = lambda actions, omens, name: row["action"] in actions or any(c["value"] == row["action"] for o in omens for c in T.changes[o])
    elif table == "rule_changes" and T.currencies.get(row["carried_by"], {"use": ""})["use"] == "omen":
        wanted = lambda actions, omens, name: row["carried_by"] in omens
    else:
        mine = set(words(row["belongs_to"]))
        wanted = lambda actions, omens, name: "shared" in mine or mine & set(actions)
    for look, how in ((plans, "a step or setting changed"), (answers, "an answer changed")):
        for place in PLACES:
            found, clicks = states(*place)
            seen = set()
            for name, omens in clicks:
                action = T.currencies[name]["action"] if name in T.currencies else {"Reforging Bench": "reforge"}.get(name, name)
                if (action, omens) in seen or not wanted(words(action), omens, name):
                    continue
                if not row.get("when"):  # a rule for one setting can matter for one currency of an action only
                    seen.add((action, omens))
                if full(look, place, name, omens) != look(less, found, name, omens):
                    return row, how
    return row, None


def everything():
    jobs = [(table, n) for table in ("rules", "rule_changes", "actions", "sources") for n in range(len(T.rows[table]))]
    with Pool(initializer=A.quick) as pool:  # only in the workers: other tests here need the real calculator
        return list(zip(jobs, pool.map(noticed, jobs, 1)))


class EveryRowMatters(unittest.TestCase):
    def test_each_row_is_missed(self):
        result = everything()
        self.assertGreater(len(result), 250)
        self.assertEqual([(table, row) for (table, _), (row, how) in result if how is None], [])


if __name__ == "__main__":
    from collections import Counter
    result = everything()
    print(Counter((table, how) for (table, _), (_, how) in result))
    print(*[(table, row) for (table, _), (row, how) in result if how is None], sep="\n")
