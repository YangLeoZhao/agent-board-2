"""Prices are looked up, dated and kept apart from the strategy. The same strategy on other prices is a new file here."""
import json
from dataclasses import dataclass

from poecalc.data import Prices as Currency

from . import HOME
from .strategy import StrategyError


@dataclass(frozen=True)
class Prices:
    date: str
    base: float
    scrap: float
    sales: dict      # "T1 T2 T2" -> div; may be empty
    notes: dict      # base, scrap, sales -> where the price comes from
    currency: object  # the calculator's snapshot, with its own date


def load(strategy, date=None, currency=None, base=None, scrap=None, start=None):
    """start: the mods on the base, when a route buys another one than the strategy does."""
    files = [f for f in sorted((HOME / "prices" / strategy).glob("*.json")) if date in (None, f.stem)]
    if not files:
        raise StrategyError(f"no prices {date or ''} for {strategy} in prices/{strategy}/")
    raw = json.loads(files[-1].read_text(encoding="utf-8"))
    if start is not None:
        wanted = " + ".join(start)
        other = raw["base"] if raw["base"].get("mod") == wanted else raw.get("other bases", {}).get(wanted)
        if other is None:
            raise StrategyError(f"no price for a base with {' + '.join(start)} in prices/{strategy}/{files[-1].name}")
        raw["base"] = other
    notes = {k: raw[k]["source"] for k in ("base", "scrap", "sales") if k in raw}
    values = {"base": raw["base"]["div"], "scrap": raw["scrap"]["div"]}
    for name, value in (("base", base), ("scrap", scrap)):
        if value is not None:
            values[name], notes[name] = value, "given by hand"
    if any(not isinstance(v, (int, float)) or not 0 <= v < float("inf") for v in values.values()):
        raise StrategyError("base and scrap prices must be numbers, 0 or more")
    return Prices(files[-1].stem, values["base"], values["scrap"], raw.get("sales", {}).get("div", {}), notes, Currency(currency))


@dataclass(frozen=True)
class Money:
    """Div per finished item."""
    lines: tuple     # (what, amount, price, div), the dearest first
    scraps: float    # what the scrapped items bring in
    cost: float      # everything bought, less the scraps
    sale: object     # expected sale, or None without a price for every result
    unpriced: tuple

    @property
    def profit(self):
        return None if self.sale is None else self.sale - self.cost


def money(played, prices):
    lines = [("Base", played.bases, prices.base), *((n, a, prices.currency[n]) for n, a in played.uses.items())]
    lines = tuple(sorted(((n, a, p, a * p) for n, a, p in lines), key=lambda x: -x[3]))
    scraps = played.scraps * prices.scrap
    unpriced = tuple(r for r in played.results if r not in prices.sales)
    sale = None if unpriced else sum(p * prices.sales[r] for r, p in played.results.items())
    return Money(lines, scraps, sum(x[3] for x in lines) - scraps, sale, unpriced)
