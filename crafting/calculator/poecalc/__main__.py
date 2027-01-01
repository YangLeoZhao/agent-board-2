"""python3 -m poecalc [gloves|amulet] [--set name=value] [--prices DATE] [--mods DATE]"""
import argparse
import sys

from .bench import CraftError
from .crafts import CRAFTS
from .data import DataError, ModData
from .estimate import estimate
from .solve import PlanError


def report(craft_name, mods, prices_version=None, **overrides):
    e = estimate(craft_name, mods, prices_version, **overrides)
    lines = [e.title, f"  mods {e.mods} (patch {e.patch}), currency prices {e.prices}, base price {e.base.date}",
             "  If the day is later than the one after those dates, look the prices up again first", "",
             f"  Expected cost: {e.cost:.1f} div", "", "  Expected use per finished item"]
    for name, (amount, price, date) in sorted(e.uses.items(), key=lambda u: -u[1][0] * u[1][1]):
        lines.append(f"    {name:34} {amount:8.2f} x {price:<8.4g} = {amount * price:6.2f} div  {date}")
    lines.append(f"    the base: {e.base.source}")
    lines += ["", "  What you end up with"]
    lines += [f"    {p:6.1%}  {grade}" for grade, p in sorted(e.chances.items(), key=lambda g: -g[1])]
    if e.guesses:
        lines += ["", "  Rests on guesses"]
        lines += [f"    {g} = {value}: {why}" for g, (value, why) in e.guesses.items()]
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
    problems = []
    try:
        mods = ModData(args.mods)
    except DataError as problem:
        sys.exit(f"poecalc: {problem}")
    for name in args.craft or CRAFTS:  # one craft without a price does not hide the other
        try:
            print(report(name, mods, args.prices, **dict(args.set)) + "\n")
        except (DataError, CraftError, PlanError) as problem:
            problems.append(f"poecalc: {name}: {problem}")
    if problems:
        sys.exit("\n".join(problems))


if __name__ == "__main__":
    main()
