#!/usr/bin/env python3
"""What melee crit gloves sell for, by the tiers of their flat damage mods, from the listing monitor's saved data. No trade requests.

    python3 research/glove_sales.py                       the table and what it is fitted on
    python3 research/glove_sales.py --write PRICES.json   also put it under "sales" in a poestrat price file

Counted: +2 Melee, crit chance 30%+ and crit damage, uncorrupted, gone from the monitor and not listed again. The price is the last one asked.
Most mixes have only a few gloves, so the table is a fit: each tier multiplies the price by its own factor. Gloves with three flats are fitted
by themselves, since their prices follow other factors. Same data, same table."""
import argparse
import json
import math
import re
from itertools import combinations_with_replacement
from pathlib import Path

ITEMS = Path(__file__).resolve().parent.parent / "monitor" / "data" / "items.json"
SEARCHES = {"g_clean", "g_cd", "g_cd_phys", "g_cd_cold", "g_cd_fire", "g_cd_light", "g_triple"}
FLAT = re.compile(r"P(\d+)(?:/\w+)? Adds [\d.]+ to [\d.]+ (?:Physical|Fire|Cold|Lightning) [Dd]amage to Attacks")
WORST = 9  # T5 and worse count alike, and no flat has more tiers than this


def gloves(items):
    """(tiers of the flats, last price, confirmed) for each glove that is gone. The same glove listed again counts once, by its newest listing."""
    newest = {}
    for v in items.values():
        mods = v.get("mods") or ""
        if (set(v.get("keys") or ()) & SEARCHES and not v.get("corrupted") and v.get("div") and "Level of all Melee" in mods
                and "Critical Damage Bonus" in mods and re.search(r"3\d% increased Critical Hit Chance", mods)):
            key = (v.get("base"), v.get("ilvl"), mods)
            if key not in newest or v["first_seen"] > newest[key]["first_seen"]:
                newest[key] = v
    return sorted((tuple(sorted(map(int, FLAT.findall(v["mods"])))), v["div"], v.get("fate") == "sold")
                  for v in newest.values() if v.get("gone_at") and v.get("fate") != "relisted")


def features(tiers):
    count = [tiers.count(n) for n in (1, 2, 3, 4)]
    if len(tiers) == 3:
        return [1, count[0], count[2], count[3], sum(t > 4 for t in tiers), tiers == (1, 1, 1)]
    return [1, len(tiers) == 1, len(tiers) == 2, *count]


def fit(rows):
    """Least squares on the logarithm of the price."""
    if not rows:
        raise SystemExit("glove_sales: too few gloves to fit every tier")
    xs, ys = [list(map(float, features(t))) for t, *_ in rows], [math.log(price) for _, price, _ in rows]
    n = len(xs[0])
    table = [[sum(x[i] * x[j] for x in xs) for j in range(n)] + [sum(x[i] * y for x, y in zip(xs, ys))] for i in range(n)]
    for c in range(n):
        pivot = max(range(c, n), key=lambda r: abs(table[r][c]))
        if abs(table[pivot][c]) < 1e-9:
            raise SystemExit("glove_sales: too few gloves to fit every tier")
        table[c], table[pivot] = table[pivot], table[c]
        for r in range(n):
            if r != c:
                k = table[r][c] / table[c][c]
                table[r] = [a - k * b for a, b in zip(table[r], table[c])]
    return [table[i][n] / table[i][i] for i in range(n)]


def sales(rows):
    parts = {three: fit([r for r in rows if (len(r[0]) == 3) == three]) for three in (True, False)}
    mixes = [t for n in range(4) for t in combinations_with_replacement(range(1, WORST + 1), n)]
    return {" ".join(f"T{t}" for t in mix) or "none": round(math.exp(sum(a * b for a, b in zip(parts[len(mix) == 3], features(mix))))) for mix in mixes}


def main():
    parser = argparse.ArgumentParser(description="Sale prices of melee crit gloves, from the monitor's saved listings.")
    parser.add_argument("--items", default=ITEMS, help="the monitor's items.json")
    parser.add_argument("--write", metavar="PRICES.json", help="a poestrat price file to put the table in")
    args = parser.parse_args()
    rows = gloves(json.loads(Path(args.items).read_text(encoding="utf-8")))
    table, three = sales(rows), sum(len(t) == 3 for t, *_ in rows)
    source = (f"research/glove_sales.py: fitted to {len(rows)} gloves that left the listing monitor, {three} of them with three flats, "
              f"{sum(sold for *_, sold in rows)} confirmed sold; last asking price, uncorrupted")
    print(source)
    print("\n".join(f"  {mix:10} {div:5} div" for mix, div in table.items() if all(t <= "T5" for t in mix.split())))
    if args.write:
        path = Path(args.write)
        prices = json.loads(path.read_text(encoding="utf-8"))
        prices["sales"] = {"source": source, "div": table}
        path.write_text(json.dumps(prices, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
