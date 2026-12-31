"""python3 -m poecalc [gloves|amulet] [--set name=value] [--prices DATE] [--mods DATE]"""
import argparse
import sys

from .bench import CraftError
from .crafts import CRAFTS
from .data import Assumptions, DataError, ModData, Prices
from .solve import PlanError, solve


def report(craft_name, mods, prices_version=None, **overrides):
    assume = Assumptions(**overrides)
    prices = Prices(prices_version, extra=assume.base_prices)
    craft = CRAFTS[craft_name](mods, assume)
    result = solve(craft.start, craft.plan)
    lines = [craft.title, f"  mods {mods.version} (patch {mods.patch}), prices {prices.version}", "",
             f"  Expected cost: {result.cost(prices):.1f} div", "", "  Expected use per finished item"]
    for name, amount in sorted(result.uses.items(), key=lambda u: -u[1] * prices[u[0]]):
        lines.append(f"    {name:34} {amount:8.2f} x {prices[name]:<8.4g} = {amount * prices[name]:6.2f} div")
    lines += ["", "  What you end up with"]
    grades = {}
    for item, p in result.outcomes.items():
        grades[craft.grade(item)] = grades.get(craft.grade(item), 0) + p
    lines += [f"    {p:6.1%}  {grade}" for grade, p in sorted(grades.items(), key=lambda g: -g[1])]
    if craft.guesses:
        lines += ["", "  Rests on guesses"]
        lines += [f"    {g} = {assume[g]}: {assume.guesses[g]['why']}" for g in craft.guesses]
    return "\n".join(lines)


def _setting(text):
    name, _, value = text.partition("=")
    try:
        return name, float(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"expected name=number, got {text!r}")


def main():
    parser = argparse.ArgumentParser(prog="poecalc", description="Exact expected cost and results of a craft.")
    parser.add_argument("craft", nargs="*", help=", ".join(CRAFTS))
    parser.add_argument("--set", action="append", default=[], type=_setting, metavar="NAME=VALUE", help="override a guess")
    parser.add_argument("--prices", help="price snapshot date, the newest if left out")
    parser.add_argument("--mods", help="mod snapshot date, the newest if left out")
    args = parser.parse_args()
    unknown = set(args.craft) - set(CRAFTS)
    if unknown:
        parser.error(f"unknown craft {', '.join(sorted(unknown))}; choose from {', '.join(CRAFTS)}")
    try:
        mods = ModData(args.mods)
        print("\n\n".join(report(name, mods, args.prices, **dict(args.set)) for name in args.craft or CRAFTS))
    except (DataError, CraftError, PlanError) as problem:
        sys.exit(f"poecalc: {problem}")


if __name__ == "__main__":
    main()
