"""Load the dated snapshots in data/ and the dated base prices in ../strategies/prices. Nothing here touches the network."""
import json
import re
from dataclasses import dataclass
from datetime import date
from pathlib import Path

DATA = Path(__file__).resolve().parent.parent / "data"
BASES = DATA.parent.parent / "strategies" / "prices"
MAX_DAYS = 1  # prices looked up further apart than this are not used together


class DataError(Exception):
    """A snapshot is missing something the calculation needs."""


def _load(kind, version):
    files = sorted((DATA / kind).glob("*.json"))
    if version:
        files = [f for f in files if f.stem == version]
    if not files:
        raise DataError(f"no {kind} snapshot {version or ''} in {DATA / kind}")
    return files[-1].stem, json.loads(files[-1].read_text(encoding="utf-8"))


class Prices:
    """Prices in divine orbs: currency from the snapshot, plus any `bases`, {name: Base}."""

    def __init__(self, version=None, bases=None):
        self.version, raw = _load("prices", version)
        self.bases = bases or {}
        self._div = {**raw["prices"], **{name: base.div for name, base in self.bases.items()}}

    def date(self, name):
        """The day this price was looked up."""
        return self.bases[name].date if name in self.bases else self.version

    def __getitem__(self, name):
        price = self._div.get(name)
        if not isinstance(price, (int, float)) or price <= 0:
            raise DataError(f"no price for {name!r} in the {self.version} snapshot")
        return price


@dataclass(frozen=True)
class Base:
    """The price of an item to start from."""
    div: float
    date: str
    source: str


def days_between(one, other):
    return abs((date.fromisoformat(one) - date.fromisoformat(other)).days)


def base_price(strategy, mod, currency_date):
    """The price of a base in strategies/prices/STRATEGY/, from the file dated nearest the currency prices, the newer of two."""
    files = list((BASES / strategy).glob("*.json"))
    try:
        files.sort(key=lambda f: (days_between(f.stem, currency_date), -date.fromisoformat(f.stem).toordinal()))
    except ValueError as problem:
        raise DataError(f"a file in strategies/prices/{strategy}/ is not named by its date: {problem}")
    if not files:
        raise DataError(f"no base price: strategies/prices/{strategy}/ has no dated file")
    file = files[0]
    if days_between(file.stem, currency_date) > MAX_DAYS:
        raise DataError(f"no base price for {strategy} near the currency prices of {currency_date}: the nearest is from {file.stem}. Look it up again")
    try:
        raw = json.loads(file.read_text(encoding="utf-8"))
        main = raw.get("base", {})
        entry = (main if main.get("mod") == mod else raw.get("other bases", {}).get(mod)) or {}
        div = entry.get("div")
    except (ValueError, AttributeError) as problem:  # not JSON, or not laid out as a price file
        raise DataError(f"cannot read strategies/prices/{strategy}/{file.name}: {problem}")
    if isinstance(div, bool) or not isinstance(div, (int, float)) or not 0 < div < float("inf") or not entry.get("source"):
        raise DataError(f"no price with a source for a base with {mod} in strategies/prices/{strategy}/{file.name}")
    return Base(div, file.stem, entry["source"])


class ModData:
    """Craft of Exile's modifier tables: which mods a base can have, their levels and weights."""

    def __init__(self, version=None, borrow=True):
        """borrow=False takes Craft of Exile's weights as they are, placeholders included. Only for comparing with it:
        otherwise data/assumptions.json lends weights to some bases and names the ones to refuse."""
        self.version, raw = _load("mods", version)
        self.patch, self.league = raw["patch"], raw["league"]
        self.essence_ids = raw["essence_ids"]  # Craft of Exile's number for each essence
        self.mods = {i: {"id": i, **info} for i, info in raw["mods"].items()}
        self.bases, self.special_bases = raw["bases"], raw["special_bases"]
        self.essences, self.catalysts = raw["essences"], raw["catalysts"]
        assumed = {"borrowed_weights": {}, "refused_bases": []}
        if borrow:
            assumed = json.loads((DATA / "assumptions.json").read_text(encoding="utf-8"))
        for name, how in assumed["borrowed_weights"].items():
            self._borrow(self.find_base(name)[0], self.find_base(how["from"])[0], how["own"])
        self._load_extra()
        self.refused = {self.find_base(name)[0]: entry["why"] for entry in assumed["refused_bases"] for name in entry["names"]}

    def _borrow(self, base, lender, own):
        """Replace a base's placeholder weights by those of the same mod and level on another base, or by `own`."""
        lent = self.bases[lender]["mods"]
        for mod_id, tiers in self.bases[base]["mods"].items():
            if self.mods[mod_id]["group"] != "base":
                continue
            weights = {level: weight for level, weight, *_ in lent.get(mod_id, [])}
            if mod_id not in own and any(t[0] not in weights for t in tiers):
                raise DataError(f"no weight to borrow for {self.mods[mod_id]['name']!r} on {self.bases[base]['name']}")
            self.bases[base]["mods"][mod_id] = [[t[0], own[mod_id] if mod_id in own else weights[t[0]], *t[2:]] for t in tiers]

    def _load_extra(self):
        """What Craft of Exile does not have, from poe2db: five more jewels, traps, and the mods of runes, emotions, Bloodvials and corruption."""
        self.extra_version, extra = _load("extra", None)
        self.pools, self.upgrades = extra["pools"], extra["upgrades"]
        self.augments, self.equivalents = extra["augments"], extra["equivalents"]
        for name, e in extra["essences"].items():
            mod_id = self.text_mod(e["text"], e["side"], e)
            self.essences[name] = {"replaces_a_mod": True, "mods": {self.find_base(b)[0]: [[[mod_id, e["level"]]]] for b in e["bases"]}}
        self.own_bases = {**extra["jewels"], "Traps": extra["traps"]["mods"]}  # Craft of Exile does not have these
        for name, mods in self.own_bases.items():
            trap = name == "Traps"
            self.bases[name] = {"name": name, "group": "two-handed weapon" if trap else "jewel", "slots": [3, 3] if trap else [2, 2], "mods": {}}
            for mod in mods:
                self.bases[name]["mods"].setdefault(self._add(mod, mod["tiers"], mod["group"]), []).extend(mod["tiers"])
        self._trap_essences(extra["traps"]["essences"])
        self.special = {}
        for name, entries in extra["special"].items():
            tiers = {}
            for e in entries:
                text, values = self._split(e["text"])
                tiers.setdefault((text, e["side"]), (e, []))[1].append([e["level"], 0, values])
            self.special[name] = [self._add({**e, "name": text}, sorted(t), name) for (text, _), (e, t) in tiers.items()]
        self.emotions = {jewel: {emotion: [self.text_mod(e["text"], e["side"], e) for e in entries] for emotion, entries in emotions.items()}
                         for jewel, emotions in extra["emotions"].items()}

    def _trap_essences(self, essences):
        for name, e in essences.items():
            text, values = self._split(e["text"])
            mod_id, level = self.text_mod(e["text"], e["side"], e), e["level"]
            for known, tiers in self.bases["Traps"]["mods"].items():
                if self.mods[known]["name"] == text:
                    same = [t[0] for t in tiers if t[2] == values]
                    mod_id, level = (known, same[0]) if same else (mod_id, level)
            self.essences[name]["mods"]["Traps"] = [[[mod_id, level]]]

    def _add(self, mod, tiers, group):
        mod_id = f"x:{group}:{mod['side']}:{mod['name']}"
        self.mods.setdefault(mod_id, {"id": mod_id, "name": mod["name"], "side": mod["side"], "group": group,
                                      "families": mod["families"], "tags": mod["tags"], "tiers": tiers})
        return mod_id

    @staticmethod
    def _split(text):
        """'(8—12)% increased Damage' as ('#% increased Damage', [[8, 12]])."""
        values = []

        def number(match):
            values.append([float(x) if "." in x else int(x) for x in match.groups()])
            return "#"
        return re.sub(r"\((-?[\d.]+)—(-?[\d.]+)\)", number, text), values

    def text_mod(self, text, side, like):
        """The id of a one-tier mod known only by its text."""
        name, values = self._split(text)
        mod_id = f"x:{side}:{text}"
        self.mods.setdefault(mod_id, {"id": mod_id, "name": name, "side": side, "group": "text", "families": list(like["families"]),
                                      "tags": like.get("tags", []), "tiers": [[like.get("level", 1), 0, values]]})
        return mod_id

    def special_pool(self, base_name, kind):
        """Ids of the 'otherworldly' or 'bloodmark' mods of a base."""
        return [self.text_mod(e["text"], e["side"], e) for e in self.pools.get(base_name, {}).get(kind, [])]

    def find_base(self, name):
        """The id of a base and its (prefix, suffix) slots. Special amulets and rings go by their own name."""
        if name in self.special_bases:
            return self.special_bases[name]["base"], tuple(self.special_bases[name]["slots"])
        for key, base in self.bases.items():
            if base["name"] == name:
                return key, tuple(base["slots"])
        raise DataError(f"unknown base {name!r}; known: {', '.join(b['name'] for b in self.bases.values())}")


class Assumptions:
    """The numbers nobody has measured. Any guess can be overridden by name."""

    def __init__(self, **overrides):
        raw = json.loads((DATA / "assumptions.json").read_text(encoding="utf-8"))
        self.guesses = raw["guesses"]
        self.amulet_suffix_worth = raw["amulet_suffix_worth"]["tiers"]
        unknown = set(overrides) - set(self.guesses)
        if unknown:
            raise DataError(f"unknown assumption {', '.join(sorted(unknown))}; known: {', '.join(self.guesses)}")
        for name, value in overrides.items():
            if not 0 < value < float("inf"):
                raise DataError(f"{name} must be a number above 0, got {value}")
        self._values = {name: overrides.get(name, g["value"]) for name, g in self.guesses.items()}

    def __getitem__(self, name):
        return self._values[name]
