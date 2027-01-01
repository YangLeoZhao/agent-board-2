"""python3 -m poestrat.routes [FILE] [--prices DATE] [--currency DATE] [--mods DATE]

Score several routes to one item and rank them by profit. A route is a stored strategy with another base, another opening
or finish, or other words in their places. It can also edit the steps after the opening, to try something no finish has yet."""
import argparse
import copy
import json
import sys
from dataclasses import dataclass
from multiprocessing import Pool
from pathlib import Path

from poecalc.data import DataError, ModData
from poerules import TableError, Tables

from . import HOME, prices as P, strategy as S
from .play import Player
from .spread import spread
from .strategy import StrategyError

FOLDER = HOME / "routes"
LOWER = 0.75  # the ranking is repeated with sale prices this much lower, to see if the winner holds
KEYS = {"name", "why", "start", "opening", "finish", "tiers", "change", "drop", "add"}


@dataclass(frozen=True)
class Scored:
    name: str
    why: str
    money: object = None  # None when refused
    refused: str = ""

    def profit(self, factor=1):
        return self.money.sale * factor - self.money.cost


@dataclass(frozen=True)
class Ranking:
    priced: tuple    # Scored, the best profit first
    unpriced: tuple  # Scored without a sale price for every result, the cheapest first
    refused: tuple
    winner: object   # Scored, or None when nothing makes a profit or a route has no sale price
    rival: object    # Scored that wins at lower sale prices, or None


def worth(player, prices):
    return P.money(player.play(), prices, spread(player.first, player.moves, prices))


def chance(money):
    return f"{money.spread.profits:8.0%}" if money.spread and money.spread.profits is not None else f"{'?':>8}"


def read(path):
    """The routes file: what every finished item must have, and the routes to it."""
    path = Path(path) if Path(path).is_file() else FOLDER / f"{path}.json"
    if not path.is_file():
        raise StrategyError(f"no routes file {path.name}; known: {', '.join(known())}")
    try:
        file = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as problem:
        raise StrategyError(f"{path.name}: {problem}")
    if set(file) != {"strategy", "must", "routes"} or not file["must"] or not file["routes"]:
        raise StrategyError(f"{path.name}: needs strategy, must and routes, and nothing else")
    names = [r.get("name") for r in file["routes"]]
    if not all(names) or len(set(names)) < len(names):
        raise StrategyError(f"{path.name}: every route needs its own name")
    return file


def apply(source, route):
    """The strategy with one route's changes. What does not exist cannot be changed."""
    if set(route) - KEYS:
        raise StrategyError(f"a route cannot have {', '.join(sorted(set(route) - KEYS))}")
    if not isinstance(route.get("why"), str) or not route["why"].strip():
        raise StrategyError("a route needs a reason in 'why', as text")
    source = copy.deepcopy(source)

    def find(step):
        for n, row in enumerate(source.steps):
            if row["step"] == step:
                return n
        raise StrategyError(f"{step!r} is not a step after the opening")
    if "start" in route:
        source.head["start"]["mods"] = route["start"]
        source.head["start"]["note"] = f"another base, with {' + '.join(route['start'])}"
    for which in S.PARTS:  # with a name it is another pattern, filled from scratch; without one, only those places change
        words = route.get(which, {})
        source.head[which] = dict(words) if "name" in words else {**source.head.get(which, {}), **words}
        if not source.head[which]:
            del source.head[which]
    for name, tier in route.get("tiers", {}).items():
        rows = [row for row in source.mods if row["name"] == name]
        if not rows:
            raise StrategyError(f"{name!r} is not a name in mods.csv")
        rows[0]["tier"] = tier
    if {"change", "drop", "add"} & set(route):
        source.steps = S.part(source, "finish") + source.steps
        source.head.pop("finish", None)
    for step, columns in route.get("change", {}).items():
        if not columns or set(columns) - set(S.STEP_COLUMNS[1:]):
            raise StrategyError(f"{step}: only {', '.join(S.STEP_COLUMNS[1:])} can change")
        source.steps[find(step)].update(columns)
    for step in route.get("drop", ()):
        del source.steps[find(step)]
    for row in route.get("add", ()):
        if set(row) - {"before", *S.STEP_COLUMNS} or not {"before", "step"} <= set(row):
            raise StrategyError("an added step needs before, step and the columns of steps.csv")
        source.steps.insert(find(row["before"]), {column: row.get(column, "") for column in S.STEP_COLUMNS})
    return source


def score(job):
    """One route, played and priced. A route that cannot be played or priced is refused, with the reason."""
    file, route, dates = job
    name, why = route["name"], route.get("why", "")
    source = S.read(file["strategy"])
    # The target is read before the route's own cut-offs, so that a route cannot lower it.
    must = S.conditions(file["must"], S.build(source).mods)
    try:
        if {c.what for c in must} & set(route.get("tiers", {})):
            raise StrategyError("a route cannot change the cut-offs of the target")
        strategy = S.build(apply(source, route))
        other = strategy.start_mods if strategy.start_mods != tuple(source.head["start"]["mods"]) else None
        prices = P.load(source.name, dates["prices"], dates["currency"], start=other)
        return Scored(name, why, worth(Player(strategy, ModData(dates["mods"]), Tables.load(), must=must), prices))
    except StrategyError as problem:
        return Scored(name, why, refused=str(problem))


def rank(scored):
    priced = sorted((s for s in scored if s.money and s.money.sale is not None), key=lambda s: (-s.profit(), s.name))
    unpriced = sorted((s for s in scored if s.money and s.money.sale is None), key=lambda s: (s.money.cost, s.name))
    winner = priced[0] if priced and not unpriced and priced[0].profit() > 0 else None
    lower = min(priced, key=lambda s: (-s.profit(LOWER), s.name)) if winner else None
    return Ranking(tuple(priced), tuple(unpriced), tuple(s for s in scored if s.refused), winner, lower if lower != winner else None)


def compare(file, prices=None, currency=None, mods=None):
    jobs = [(file, route, {"prices": prices, "currency": currency, "mods": mods}) for route in file["routes"]]
    with Pool(min(4, len(jobs))) as pool:
        return rank(pool.map(score, jobs, chunksize=1))


def report(file, ranking, dates):
    wide = max(len(r["name"]) for r in file["routes"]) + 2
    lines = [f"Routes to {file['strategy']}, each must finish with {file['must']}", f"  {dates}", ""]
    if ranking.priced:
        lines.append(f"  {'div per finished item':{wide}} {'cost':>7} {'sale':>7} {'profit':>7} {'chance':>8}  profit if sales are {1 - LOWER:.0%} lower")
        lines += [f"  {s.name:{wide}} {s.money.cost:7.1f} {s.money.sale:7.1f} {s.profit():7.1f} {chance(s.money)}  {s.profit(LOWER):7.1f}" for s in ranking.priced]
        lines.append("  chance: how often one finished item makes a profit")
    for s in ranking.unpriced:
        lines.append(f"  {s.name:{wide}} {s.money.cost:7.1f}  no sale price for {', '.join(s.money.unpriced)}")
    for s in ranking.refused:
        lines.append(f"  {s.name:{wide}} refused: " + s.refused.replace("\n", "\n" + " " * (wide + 5)))
    lines.append("")
    if ranking.unpriced:
        lines.append("  No winner: not every result has a sale price.")
    elif not ranking.winner:
        lines.append("  Don't craft this at these prices: no route makes a profit." if ranking.priced else "  No route can be played.")
    else:
        lines.append(f"  Best of the routes tried: {ranking.winner.name}. {ranking.winner.why.rstrip('.')}.")
        lines.append(f"  It breaks even if sales come in {1 - ranking.winner.money.cost / ranking.winner.money.sale:.0%} lower.")
        if ranking.winner.money.spread:
            lines.append(f"  Half of the items cost less than {ranking.winner.money.spread.half:.0f} div, one in ten more than {ranking.winner.money.spread.dear:.0f}.")
        if ranking.rival:
            lines.append(f"  Too close to call: {ranking.rival.name} wins if sales are {1 - LOWER:.0%} lower.")
    return "\n".join(lines)


def known():
    return sorted(f.stem for f in FOLDER.glob("*.json"))


def main():
    parser = argparse.ArgumentParser(prog="poestrat.routes", description="Score several routes to one item and rank them by profit.")
    parser.add_argument("file", nargs="?", default="melee-crit-gloves", help=", ".join(known()))
    for name, what in (("prices", "base, scrap and sale prices"), ("currency", "currency prices"), ("mods", "mod weights")):
        parser.add_argument(f"--{name}", metavar="DATE", help=f"{what}, the newest if left out")
    args = parser.parse_args()
    try:
        file = read(args.file)
        used = P.load(file["strategy"], args.prices, args.currency)
        used.same_day()
        dates = f"mods {ModData(args.mods).version}, currency prices {used.currency.version}, base, scrap and sale prices {used.date}"
        print(report(file, compare(file, args.prices, args.currency, args.mods), dates))
    except (StrategyError, DataError, TableError) as problem:
        sys.exit(f"poestrat.routes: {problem}")


if __name__ == "__main__":
    main()
