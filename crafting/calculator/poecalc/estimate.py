"""A craft's answer as values, for other tools: expected cost, the chance of each result, and the dates it rests on."""
from dataclasses import dataclass

from .crafts import CRAFTS
from .data import Assumptions, Prices, base_price
from .solve import solve


@dataclass(frozen=True)
class Estimate:
    title: str
    cost: float          # expected div per finished item
    chances: dict        # grade -> chance, in the order the results were found
    uses: dict           # what is bought -> (expected amount, div each, date of that price)
    prices: str          # date of the currency prices
    base: object         # data.Base: the price of the item to start from, its date and source
    mods: str            # date of the mod snapshot
    patch: str
    guesses: dict        # guess the craft rests on -> (value, why)


def estimate(craft_name, mods, prices_version=None, **overrides):
    """`mods` is a loaded ModData; `prices_version` a price date, the newest if None; `overrides` replace guesses by name."""
    assume = Assumptions(**overrides)
    craft = CRAFTS[craft_name](mods, assume)
    name, strategy, mod = craft.base
    base = base_price(strategy, mod, Prices(prices_version).version)
    prices = Prices(prices_version, bases={name: base})
    result = solve(craft.start, craft.plan)
    chances = {}
    for item, p in result.outcomes.items():
        chances[craft.grade(item)] = chances.get(craft.grade(item), 0) + p
    return Estimate(craft.title, result.cost(prices), chances, {n: (amount, prices[n], prices.date(n)) for n, amount in result.uses.items()},
                    prices.version, base, mods.version, mods.patch, {g: (assume[g], assume.guesses[g]["why"]) for g in craft.guesses})
