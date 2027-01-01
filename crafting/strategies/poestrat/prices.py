"""Prices are looked up, dated and kept apart from the strategy. The same strategy on other prices is a new file here."""
import calendar
import json
from dataclasses import dataclass

from poecalc.data import Prices as Currency

from . import HOME
from .strategy import StrategyError


ANY = "any"  # in a price file: a rare base whose mods do not matter


@dataclass(frozen=True)
class Prices:
    date: str
    base: float
    scrap: float
    sales: dict      # "T1 T2 T2" -> div; may be empty
    notes: dict      # base, scrap, sales -> where the price comes from
    currency: object  # the calculator's snapshot, with its own date

    def same_day(self):
        """A profit needs both prices of the same day, or a day apart. Otherwise this says what to look up."""
        ours, theirs = (calendar.timegm((*map(int, name[:10].split("-")), 0, 0, 0)) // 86400 for name in (self.date, self.currency.version))
        apart = abs(ours - theirs)
        if apart > 1:
            raise StrategyError(f"no profit: the currency prices are of {self.currency.version} and the base and sale prices of {self.date}, "
                                f"{apart} days apart; look both up on the same day")


def _newest(strategy, date):
    files = [f for f in sorted((HOME / "prices" / strategy).glob("*.json")) if date in (None, f.stem)]
    if not files:
        raise StrategyError(f"no prices {date or ''} for {strategy} in prices/{strategy}/")
    return files[-1], json.loads(files[-1].read_text(encoding="utf-8"))


def bases(strategy, date=None):
    """The bases with a price, each as the mods it is bought with."""
    raw = _newest(strategy, date)[1]
    return [() if name == ANY else tuple(name.split(" + ")) for name in (raw.get("base", {}).get("mod"), *raw.get("other bases", {})) if name]


def load(strategy, date=None, currency=None, base=None, scrap=None, start=None):
    """start: the mods on the base, when a route buys another one than the strategy does."""
    file, raw = _newest(strategy, date)
    missing = [k for k, given in (("base", base if start is None else None), ("scrap", scrap)) if k not in raw and given is None]
    if missing:
        raise StrategyError(f"no {' or '.join(missing)} price in prices/{strategy}/{file.name}: that lookup failed or was not done")
    if start is not None:
        wanted = " + ".join(start) or ANY
        other = raw["base"] if raw["base"].get("mod") == wanted else raw.get("other bases", {}).get(wanted)
        if other is None:
            raise StrategyError(f"no price for a base with {wanted} in prices/{strategy}/{file.name}")
        raw["base"] = other
    notes = {k: raw[k]["source"] for k in ("base", "scrap", "sales") if k in raw}
    values = {k: raw[k]["div"] for k in ("base", "scrap") if k in raw}
    for name, value in (("base", base), ("scrap", scrap)):
        if value is not None:
            values[name], notes[name] = value, "given by hand"
    if any(not isinstance(v, (int, float)) or not 0 <= v < float("inf") for v in values.values()):
        raise StrategyError("base and scrap prices must be numbers, 0 or more")
    return Prices(file.stem, values["base"], values["scrap"], raw.get("sales", {}).get("div", {}), notes, Currency(currency))


@dataclass(frozen=True)
class Money:
    """Div per finished item."""
    lines: tuple     # (what, amount, price, div), the dearest first
    scraps: float    # what the scrapped items bring in
    cost: float      # everything bought, less the scraps
    sale: object     # expected sale, or None without a price for every result
    unpriced: tuple
    spread: object = None  # how one item can turn out, see spread.py

    @property
    def profit(self):
        return None if self.sale is None else self.sale - self.cost


def money(played, prices, spread=None):
    lines = [("Base", played.bases, prices.base), *((n, a, prices.currency[n]) for n, a in played.uses.items())]
    lines = tuple(sorted(((n, a, p, a * p) for n, a, p in lines), key=lambda x: -x[3]))
    scraps = played.scraps * prices.scrap
    unpriced = tuple(r for r in played.results if r not in prices.sales)
    sale = None if unpriced else sum(p * prices.sales[r] for r, p in played.results.items())
    return Money(lines, scraps, sum(x[3] for x in lines) - scraps, sale, unpriced, spread)
