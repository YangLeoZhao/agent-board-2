"""Load a strategy: mods.csv and strategy.json in one folder. Its steps are those of an opening and a finish from the
shared patterns, then its own steps.csv, if any. It holds no prices and no odds."""
import csv
import json
import operator
import re
from dataclasses import dataclass
from pathlib import Path

from . import HOME

FOLDER = HOME / "data"
OPS = {"=": operator.eq, "<": operator.lt, ">": operator.gt, "<=": operator.le, ">=": operator.ge}
AVOID = "not "  # last in a choice, before a name: when nothing wanted is offered, take no mod of that type
MARKS = ("fractured", "desecrated", "crafted", "unrevealed", "forgemark")
PARTS = {"opening": "openings", "finish": "finishes"}  # in strategy.json: folder in data/
SIDES = {"prefixes": "prefix", "suffixes": "suffix"}
ENDS = ("done", "scrap")
BENCHES = ("reveal", "reforge")  # used without a currency
FRACTURED = "fractured "  # before a name in the start item: it is bought with this mod fractured
REROLL = "reroll"  # in a choice: what stands before it is worth taking at once, the rest only after the reroll
STEP_COLUMNS = ["step", "when", "use", "omens", "choose", "end"]
MOD_COLUMNS = ["name", "mod", "tier"]


class StrategyError(Exception):
    """The strategy cannot be read, does not fit an item, or asks for something this version cannot play."""


@dataclass(frozen=True)
class Condition:
    """'fractured crit = 0': how many mods with this mark, on this side or with this name."""
    mark: str
    what: str  # rarity, mods, prefixes, suffixes, or a name from mods.csv
    op: str
    value: object

    def holds(self, found):
        return OPS[self.op](found, self.value)


@dataclass(frozen=True)
class Row:
    step: str
    when: tuple    # every condition must hold
    use: str
    omens: tuple
    choose: tuple  # on a reveal: names from mods.csv, the best first; on a forgemark: the side it goes on
    end: str       # empty, done or scrap: what the item is after this row
    at_once: int = 0  # on a reveal: how many names of `choose` are taken without a reroll
    avoid: str = ""   # on a reveal: the name whose type is not taken when nothing in `choose` is offered


@dataclass(frozen=True)
class NamedMod:
    name: str
    texts: tuple  # the mods it covers, as the calculator writes them
    tier: int     # this tier or better; 0 is any tier


@dataclass(frozen=True)
class Strategy:
    name: str
    title: str
    kind: str
    level: int
    rarity: str
    start_mods: tuple
    start_note: str
    sold_by: tuple  # the named mods whose tiers set the price
    rows: tuple
    mods: dict


def _table(path, columns):
    with open(path, newline="", encoding="utf-8") as file:
        reader = csv.DictReader(file)
        if reader.fieldnames != columns:
            raise StrategyError(f"{path.name}: columns must be {', '.join(columns)}")
        rows = [{k: (v or "").strip() if not isinstance(v, list) else v for k, v in row.items()} for row in reader]
    for n, row in enumerate(rows, 2):
        if None in row:
            raise StrategyError(f"{path.name} line {n}: too many columns")
    return rows


def _condition(text, mods):
    match = re.fullmatch(r"(.+?) (>=|<=|=|>|<) (\w+)", text)
    if not match:
        raise StrategyError(f"cannot read the condition {text!r}")
    what, op, value = match.groups()
    if what == "rarity":
        if op != "=" or value not in ("normal", "magic", "rare"):
            raise StrategyError(f"cannot read the condition {text!r}")
        return Condition("", what, op, value)
    first, _, rest = what.partition(" ")
    mark, what = (first, rest or "mods") if first in MARKS else ("", what)
    if what not in ("mods", *SIDES, *mods):
        raise StrategyError(f"{what!r} in {text!r} is not a name in mods.csv")
    if not value.isdigit():
        raise StrategyError(f"{text!r} must compare with a whole number")
    return Condition(mark, what, op, int(value))


def _split(text, by):
    return tuple(filter(None, (part.strip() for part in text.split(by))))


def part(source, which, folder=FOLDER):
    """The rows of the opening or the finish, with this strategy's words in the {places}."""
    settings = source.head.get(which)
    if settings is None:
        return []
    path = folder / PARTS[which] / f"{settings.get('name')}.csv"
    if not path.is_file():
        raise StrategyError(f"no {which} {settings.get('name')!r}; known: {', '.join(sorted(f.stem for f in path.parent.glob('*.csv')))}")
    rows, used = _table(path, STEP_COLUMNS), {"name"}

    def fill(match):
        used.add(match[1])
        if match[1] not in settings:
            raise StrategyError(f"the {which} {settings['name']} needs {match[1]!r}")
        return settings[match[1]]
    rows = [{k: re.sub(r"{(.+?)}", fill, v) for k, v in row.items()} for row in rows]
    if set(settings) - used:
        raise StrategyError(f"the {which} {settings['name']} has no place for {', '.join(sorted(set(settings) - used))}")
    return rows


@dataclass
class Source:
    """A strategy as it is written: strategy.json, the rows of mods.csv and of its own steps.csv."""
    name: str
    head: dict
    mods: list
    steps: list


def read(name):
    """`name` is a folder in data/, or a path to one."""
    folder = Path(name) if Path(name).is_dir() else FOLDER / name
    if not (folder / "strategy.json").is_file():
        raise StrategyError(f"no strategy {name!r}; known: {', '.join(known())}")
    head = json.loads((folder / "strategy.json").read_text(encoding="utf-8"))
    own = folder / "steps.csv"
    return Source(folder.name, head, _table(folder / "mods.csv", MOD_COLUMNS), _table(own, STEP_COLUMNS) if own.is_file() else [])


def load(name, folder=FOLDER):
    """`folder` holds the openings and the finishes."""
    return build(read(name), folder)


def conditions(text, mods):
    """'crit = 1; flat = 3' as Conditions; `mods` are the names it may use."""
    return tuple(_condition(c, mods) for c in _split(text, ";"))


def build(source, folder=FOLDER):
    head, mods = source.head, {}
    for row in source.mods:
        match = re.fullmatch(r"any|T([1-9]\d?)", row["tier"])
        if not match:
            raise StrategyError(f"mods.csv: tier of {row['name']!r} must be 'any' or like T2, not {row['tier']!r}")
        if row["name"] in mods or row["name"].split(" ")[0] in (*MARKS, AVOID.strip()) or row["name"] in ("rarity", "mods", REROLL, *SIDES):
            raise StrategyError(f"mods.csv: {row['name']!r} is taken")
        mods[row["name"]] = NamedMod(row["name"], _split(row["mod"], "|"), int(match[1] or 0))
    rows = []
    for row in part(source, "opening", folder) + part(source, "finish", folder) + source.steps:
        if not row["step"] or row["step"] in [r.step for r in rows]:
            raise StrategyError(f"every step needs its own name, got {row['step']!r}")
        if row["end"] and row["end"] not in ENDS:
            raise StrategyError(f"{row['step']}: end must be empty, done or scrap")
        if not row["use"] and (row["omens"] or row["choose"] or not row["end"]):
            raise StrategyError(f"{row['step']}: nothing to use, so it must be an ending without omens or a choice")
        choose = _split(row["choose"], ">")
        if row["choose"] in SIDES:  # where a forgemark goes; play.py checks that it is one
            rows.append(Row(row["step"], conditions(row["when"], mods), row["use"], _split(row["omens"], "+"), choose, row["end"], 1))
            continue
        if bool(choose) != (row["use"] == "reveal"):
            raise StrategyError(f"{row['step']}: a reveal needs a choice, a forgemark a side, and nothing else takes one")
        avoid = choose[-1].removeprefix(AVOID) if choose and choose[-1].startswith(AVOID) else ""
        choose = choose[:-1] if avoid else choose
        if avoid and not choose:
            raise StrategyError(f"{row['step']}: a choice needs a name to take before what it avoids")
        at_once = choose.index(REROLL) if REROLL in choose else len(choose)
        if REROLL in choose and at_once in (0, len(choose) - 1):
            raise StrategyError(f"{row['step']}: reroll stands between two names")
        choose = choose[:at_once] + choose[at_once + 1:]
        for unknown in {*choose, *filter(None, [avoid])} - set(mods):
            raise StrategyError(f"{row['step']}: {unknown!r} is not a name in mods.csv")
        rows.append(Row(row["step"], conditions(row["when"], mods), row["use"], _split(row["omens"], "+"), choose, row["end"], at_once, avoid))
    if not any(r.end == "done" for r in rows):
        raise StrategyError("no row ends in done")
    start, sold_by = head["start"], tuple(head["sold_by"])
    for unknown in {*(name.removeprefix(FRACTURED) for name in start["mods"]), *sold_by} - set(mods):
        raise StrategyError(f"strategy.json: {unknown!r} is not a name in mods.csv")
    return Strategy(source.name, head["title"], head["kind"], head["item_level"], start["rarity"], tuple(start["mods"]), start["note"],
                    sold_by, tuple(rows), mods)


def known():
    return sorted(f.parent.name for f in FOLDER.glob("*/strategy.json"))
