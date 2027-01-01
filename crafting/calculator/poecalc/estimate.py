"""A craft's answer as values, for other tools: expected cost, the chance of each result, and the dates it rests on."""
from dataclasses import dataclass

from .crafts import CRAFTS
from .data import Assumptions, Prices
from .solve import solve


@dataclass(frozen=True)
class Estimate:
    title: str
    cost: float          # expected div per finished item
    chances: dict        # grade -> chance, in the order the results were found
    uses: dict           # currency -> (expected amount, div each)
    prices: str          # date of the price snapshot
    mods: str            # date of the mod snapshot
    patch: str
    guesses: dict        # guess the craft rests on -> (value, why)


def estimate(craft_name, mods, prices_version=None, **overrides):
    """`mods` is a loaded ModData; `prices_version` a price date, the newest if None; `overrides` replace guesses by name."""
    assume = Assumptions(**overrides)
    prices = Prices(prices_version, extra=assume.base_prices)
    craft = CRAFTS[craft_name](mods, assume)
    result = solve(craft.start, craft.plan)
    chances = {}
    for item, p in result.outcomes.items():
        chances[craft.grade(item)] = chances.get(craft.grade(item), 0) + p
    return Estimate(craft.title, result.cost(prices), chances, {name: (amount, prices[name]) for name, amount in result.uses.items()},
                    prices.version, mods.version, mods.patch, {g: (assume[g], assume.guesses[g]["why"]) for g in craft.guesses})
