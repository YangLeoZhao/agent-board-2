"""python3 -m poestrat [strategy] [--base DIV] [--scrap DIV] [--prices DATE] [--currency DATE] [--mods DATE]"""
import argparse
import sys

from poecalc.data import DataError, ModData
from poerules import TableError, Tables

from . import prices as P
from .play import Player
from .spread import spread
from .strategy import StrategyError, known, load


def report(played, money, prices, mods):
    s, late = played.strategy, ""
    try:
        prices.same_day()
    except StrategyError as problem:
        late = str(problem)
    lines = [s.title, f"  {s.kind}, item level {s.level}, from {s.start_note}",
             f"  mods {mods.version}, currency prices {prices.currency.version}, base, scrap and sale prices {prices.date}",
             "",
             "  Per finished item", f"    cost    {money.cost:7.1f} div, scraps already taken off ({money.scraps:.1f})"]
    if late:
        lines.append(f"    {late}")
    elif money.sale is None:
        lines.append(f"    no sale price for {', '.join(money.unpriced)}, so no profit")
    else:
        lines += [f"    sale    {money.sale:7.1f} div", f"    profit  {money.profit:7.1f} div"]
    if money.spread:
        lines += ["", "  One finished item", *([f"    makes a profit    {money.spread.profits:4.0%} of the time"] if money.spread.profits is not None and not late else []),
                  f"    half cost less than {money.spread.half:.0f} div, one in ten more than {money.spread.dear:.0f} div"]
    lines += ["", "  Clicks, in the order of the table"]
    lines += [f"    {r.step:28} {played.clicks[r.step]:8.2f}" if r.step in played.clicks else f"    {r.step:28}    never" for r in s.rows if r.use]
    lines += ["", "  What it costs"]
    lines += [f"    {name:34} {amount:8.2f} x {price:<8.4g} = {div:6.2f} div" for name, amount, price, div in money.lines]
    lines += ["", f"  What you end up with ({', '.join(s.sold_by)})"]
    lines += [f"    {p:6.1%}  {result:12}" + (f" {prices.sales[result]:6g} div" if result in prices.sales else "") for result, p in sorted(played.results.items(), key=lambda r: -r[1])]
    lines += ["", f"  The rules checker said yes to all {sum(played.checks.values())} different clicks.", "  Where the prices come from"]
    return "\n".join(lines + [f"    {name}: {source}" for name, source in prices.notes.items()])


def main():
    parser = argparse.ArgumentParser(prog="poestrat", description="Expected cost, results and profit of a stored strategy.")
    parser.add_argument("strategy", nargs="?", default="melee-crit-gloves", help=", ".join(known()))
    parser.add_argument("--base", type=float, metavar="DIV", help="today's price of the base")
    parser.add_argument("--scrap", type=float, metavar="DIV", help="what a failed item sells for")
    parser.add_argument("--prices", metavar="DATE", help="base, scrap and sale prices, the newest if left out")
    parser.add_argument("--currency", metavar="DATE", help="currency prices, the newest if left out")
    parser.add_argument("--mods", metavar="DATE", help="mod weights, the newest if left out")
    args = parser.parse_args()
    try:
        strategy, mods = load(args.strategy), ModData(args.mods)
        prices = P.load(strategy.name, args.prices, args.currency, args.base, args.scrap)
        player = Player(strategy, mods, Tables.load())
        played = player.play()
        print(report(played, P.money(played, prices, spread(player.first, player.moves, prices)), prices, mods))
    except (StrategyError, DataError, TableError) as problem:
        sys.exit(f"poestrat: {problem}")


if __name__ == "__main__":
    main()
