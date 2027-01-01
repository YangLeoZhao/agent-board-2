#!/usr/bin/env python3
"""Rebuild the craft ranking from the listing monitor's saved data. No trade requests.

Writes ~/poe2-crafting/ranking.txt:
  1. the crafts that have a cost model (gloves, amulet, rings), each with cost, expected sale and what sold;
  2. every tracked search, ranked by how fast its followed listings sell.
A listing counts as sold when it is gone and the same item was not listed again by the same seller.
Craft costs and result chances come from ../calculator, with the newest currency prices or those of --prices.
Run: python3 rank.py [--prices DATE]        (the monitor also runs it at the end of every scheduled run)
"""
import argparse, contextlib, importlib.util, io, json, os, re, statistics, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
OUT = os.path.join(ROOT, "ranking.txt")
CALC = os.path.join(ROOT, "calculator")
parser = argparse.ArgumentParser(description="Rebuild ranking.txt from the listing monitor's saved data. No trade requests.")
parser.add_argument("--prices", help="date of the calculator's currency prices, the newest if left out")
ARGS = parser.parse_args()


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    argv = sys.argv[:]
    sys.argv = ["x"]
    try:
        spec.loader.exec_module(mod)
    finally:
        sys.argv = argv
    return mod


m = load_module("poe2_monitor", os.path.join(ROOT, "monitor", "poe2_monitor.py"))
m.settle(active=False, record=False)   # mark relists found by matching the item itself; nothing is saved
items, state = m.items, m.state
out = []
P = out.append


def med(xs):
    return statistics.median(xs) if xs else None


def num(x, fmt="%.0f"):
    return "-" if x is None else fmt % x


def sold(v):
    return bool(v.get("gone_at")) and v.get("fate") != "relisted"


# ---------------------------------------------------------------- craft costs and result chances, from the calculator
def calculator(prices):
    """({craft name: Estimate}, None), or (None, why the calculator could not run)."""
    if not os.path.isdir(os.path.join(CALC, "poecalc")):
        return None, "no calculator in %s" % os.path.normpath(CALC)
    sys.path.insert(0, CALC)
    try:
        from poecalc.data import ModData
        from poecalc.estimate import estimate
        mods = ModData()
        return {name: estimate(name, mods, prices) for name in ("gloves", "amulet")}, None
    except Exception as e:
        return None, " ".join(("%s: %s" % (type(e).__name__, e)).split())


EST, CALC_WHY = calculator(ARGS.prices)
# searches whose item is what a calculator craft ends in; the other amulet searches have no plan there, so no cost
CRAFT_OF = {"g_cd_phys": "gloves", "g_cd_cold": "gloves", "g_cd_fire": "gloves", "g_cd_light": "gloves", "a_spirit_life": "amulet"}
NO_PLAN = {"a_plus4_life", "a_allattr"}


def craft_cost(craft):
    return EST[craft].cost if EST else None


def search_cost(h):
    if h["key"] in CRAFT_OF:
        return craft_cost(CRAFT_OF[h["key"]])
    return None if h["key"] in NO_PLAN else h["cost"]


PRICED = " (currency prices of %s)" % EST["gloves"].prices if EST else ""
COSTS_FROM = "Craft costs and result chances: the calculator" if EST else "Craft costs: - (the calculator could not run: %s)" % CALC_WHY

# ---------------------------------------------------------------- per-search figures
first, samp, rel_s, gone_ev = {}, {}, {}, {}
for rec in m.read_jsonl("history.jsonl"):
    first.setdefault(rec.get("key"), rec.get("ts"))
    if rec.get("v") == 3:
        a = samp.setdefault(rec.get("key"), [0, 0.0])
        a[0] += rec.get("gone", 0); a[1] += rec.get("exp_h", 0.0)
for e in m.read_jsonl("events.jsonl"):
    if e.get("event") == "gone" and e.get("key"):
        gone_ev.setdefault(e["key"], {})[e["id"]] = e
        if e.get("sample") and (items.get(e["id"]) or {}).get("fate") == "relisted":
            rel_s[e["key"]] = rel_s.get(e["key"], 0) + 1
rows = []
for h in m.HYP:
    st = state.get(h["key"])
    if not st:
        continue
    g = gone_ev.get(h["key"], {})
    ids = [i for i in g if sold(items.get(i) or {})]
    prices = [(items[i].get("div") if items[i].get("div") is not None else g[i].get("div")) for i in ids]
    prices = [p for p in prices if p is not None]
    sg, se = samp.get(h["key"], [0, 0.0])
    sg = max(sg - rel_s.get(h["key"], 0), 0)
    rate = (sg / (se / 24.0) * 100) if se >= 24 else None
    msold = med(prices)
    cost = search_cost(h)
    roi = ((msold - cost) / cost * 100) if (cost and msold is not None) else None
    rows.append(dict(key=h["key"], label=h["label"], listed=st.get("total"), sold=len(ids), relisted=sum(1 for i in g if (items.get(i) or {}).get("fate") == "relisted"),
                     checked=sum(1 for i in ids if items[i].get("fate") == "sold"), rate=rate, days=se / 24.0, sg=sg, msold=msold, cost=cost, roi=roi,
                     hours=(st["ts"] - (first.get(h["key"]) or st["ts"])) / 3600.0))

# ---------------------------------------------------------------- gloves: ladder by prefix and expected sale of the standard process
GLOVE_KEYS = {"g_clean", "g_cd", "g_cd_phys", "g_cd_cold", "g_cd_fire", "g_cd_light", "g_triple"}
FL = re.compile(r"^([PS])(\d+)(?:/(\w+))? Adds (\d+) to (\d+) (Physical|Fire|Cold|Lightning) [Dd]amage to Attacks")
LIFE = re.compile(r"^P\d+(?:/\w+)? \+(\d+) to maximum Life")
byfp = {}
for i, v in items.items():
    if not (set(v.get("keys") or []) & GLOVE_KEYS) or not v.get("mods"):
        continue
    fp = (v.get("base"), v.get("ilvl"), v.get("mods"))
    if len(v["mods"].split("; ")) < 4:
        fp = fp + (i,)
    cur = byfp.get(fp)
    if cur is None or v.get("first_seen", 0) > cur.get("first_seen", 0):
        byfp[fp] = v
classes = {}
for v in byfp.values():
    top = low = 0; life = 0; crit = cd = melee = False
    for mod in [x.strip() for x in v["mods"].split(";") if x.strip()]:
        f = FL.match(mod)
        if f:
            if int(f.group(2)) <= 2: top += 1
            else: low += 1
            continue
        l = LIFE.match(mod)
        if l: life = max(life, int(l.group(1)))
        if "Critical Hit Chance" in mod: crit = True
        if "Critical Damage Bonus" in mod: cd = True
        if "Melee Skills" in mod: melee = True
    if not (crit and cd and melee):
        continue
    if top >= 3: c = "3 top flats"
    elif top == 2: c = "2 top flats"
    elif top == 1: c = "1 top flat, two lower flats" if low >= 2 else ("1 top flat, one lower flat" if low == 1 else ("1 top flat, life 100+" if life >= 100 else "1 top flat, nothing useful"))
    else: c = "no top flat, lower flats only" if low >= 1 else "no flat at all"
    classes.setdefault(c, []).append(v)
order = ["3 top flats", "2 top flats", "1 top flat, two lower flats", "1 top flat, one lower flat", "1 top flat, life 100+", "1 top flat, nothing useful", "no top flat, lower flats only", "no flat at all"]
# share of gloves the quick plan ends in, from the calculator
ODDS = sorted(EST["gloves"].chances.items(), key=lambda g: order.index(g[0]) if g[0] in order else len(order)) if EST else []
GLOVE_COST = craft_cost("gloves")


def class_price(c):
    vs = classes.get(c, [])
    s = sorted(v["div"] for v in vs if sold(v) and v.get("div"))
    if len(s) >= 2:
        return med(s), "median of %d sold" % len(s)
    asks = sorted(v["div"] for v in vs if not v.get("gone_at") and v.get("div"))
    if s:
        return s[0], "the one sale"
    if asks:
        return asks[0] * 0.83, "cheapest ask x 0.83"
    return None, "no data"


P("PoE2 craft ranking - written %s local" % time.strftime("%Y-%m-%d %H:%M"))
P("From the listing monitor's saved data. SOLD = the listing is gone and the same item was not listed again by the same seller.")
P("Prices in div. This file is rewritten after every monitor run; the playbook holds the reasoning behind each cost.")
P("")
P("== 1. CRAFTS WITH A COST MODEL ==")
P(COSTS_FROM)
P("")
P("Melee crit gloves (+2 Melee, crit chance, crit damage): quick plan: one forced top flat, %s div a glove%s" % (num(GLOVE_COST, "%.1f"), PRICED))
P("  %-32s %7s %5s  %-34s %s" % ("class", "tracked", "sold", "sold at", "cheapest asks"))
for c in order:
    vs = classes.get(c, [])
    s = sorted(v["div"] for v in vs if sold(v) and v.get("div"))
    a = sorted(v["div"] for v in vs if not v.get("gone_at") and v.get("div"))
    show = (", ".join(num(x) for x in s) if len(s) <= 6 else "%s to %s, median %s" % (num(s[0]), num(s[-1]), num(med(s)))) if s else "-"
    P("  %-32s %7d %5d  %-34s %s" % (c, len(vs), len(s), show, ", ".join(num(x) for x in a[:3]) or "-"))
ev, parts, ok = 0.0, [], bool(ODDS)
for c, p in ODDS:
    price, how = class_price(c)
    if price is None and c == "1 top flat, life 100+":
        price, how = class_price("1 top flat, one lower flat")
    if price is None:
        ok = False; continue
    ev += p * price; parts.append("%s %.0f%% x %.0f (%s)" % (c, p * 100, price, how))
if ok:
    P("  Expected sale per glove: %.0f div against %.1f to make -> profit %+.0f, return %.0f%%" % (ev, GLOVE_COST, ev - GLOVE_COST, (ev - GLOVE_COST) / GLOVE_COST * 100))
    for x in parts:
        P("      " + x)
elif not ODDS:
    P("  Expected sale per glove: - (no result chances without the calculator)")
P("")

# ---------------------------------------------------------------- amulet: the calculator's cost, and the sale from a refit and a rerun of the simulation
A_COST = craft_cost("amulet")
P("+4 Melee amulet, spirit 40+ and life 120+ on a cheap fractured base: %s div to make%s" % (num(A_COST, "%.1f"), PRICED))
try:
    hed = load_module("amulet_hedonic", os.path.join(HERE, "amulet_hedonic.py"))
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        hed.main()
    fit = buf.getvalue().strip().split("\n")
    sim = load_module("amulet_sim", os.path.join(HERE, "amulet_sim.py"))
    import random
    random.seed(7)
    boost = json.load(open(os.path.join(CALC, "data", "assumptions.json")))["guesses"]["catalyst_boost"]["value"]
    variant = dict(first="spirit", boost=boost, suffix="gex", last="desecrate", echoes=True)
    V = [sim.craft(variant)[1] * sim.GONE for _ in range(15000)]   # the simulation's own cost rests on its old prices, so only its sale is used
    sale = statistics.mean(V)
    P("  Expected sale %.0f (simulated, catalyst boost x%g) -> profit %s, return %s%%" % (
        sale, boost, num(sale - A_COST if A_COST else None, "%+.0f"), num((sale - A_COST) / A_COST * 100 if A_COST else None)))
    P("  Price fit: " + fit[0])
    for line in fit[2:]:
        name = line[:34].strip()
        if name in ("% life 7+", "crit chance 35+", "spirit 47+", "spirit 43-46", "all attributes 19+", "all resistances 15+", "rarity, one mod", "life 140+", "gone (sold or unverified)"):
            P("      %-28s x%s (%s amulets)" % (name, line.split()[-2], line.split()[-3]))
except Exception as e:
    P("  Expected sale: could not be recomputed (%r)" % (e,))
P("")
by = {r["key"]: r for r in rows}
r6 = by.get("r_six")
if r6:
    P("Batch rings: no plan in the calculator, so no cost. Tracked six-mod rings: %s listed, %d sold%s." % (
        r6["listed"], r6["sold"], (", median %s" % num(r6["msold"])) if r6["msold"] is not None else ""))
nc = by.get("g_flats_nocrit")
if nc:
    P("Gloves with two top flats and no crit: %s listed at 30+ div, %d sold%s." % (nc["listed"], nc["sold"], (", median %s" % num(nc["msold"])) if nc["msold"] is not None else ""))
P("")
P("== 2. EVERY SEARCH, FASTEST SELLING FIRST ==")
P("RATE = share of the followed cheapest listings sold per day (shown once a search has 1+ listing-day of follow-up).")
P("cost = the calculator's%s for the quick-plan gloves and the spirit and life amulet, - for amulets it has no plan for, else the monitor's figure." % PRICED)
P("  %-78s %6s %5s %4s %7s %8s %6s %6s" % ("search", "listed", "sold", "chk", "rate", "median", "cost", "ROI"))
for r in sorted(rows, key=lambda r: (-(r["rate"] if r["rate"] is not None else -1), -r["sold"])):
    P("  %-78s %6s %5d %4d %6s%% %8s %6s %5s%%" % (r["label"][:78], r["listed"], r["sold"], r["checked"], num(r["rate"]), num(r["msold"]), num(r["cost"]), num(r["roi"])))
P("")
P("sold = gone and not relisted, since tracking began; chk = of those, confirmed by a search of the seller's listings; median = median price sold at;")
P("ROI compares that median with the cost of making one item of the class, so for a lucky-outcome class it overstates the craft: use section 1 for those.")
open(OUT, "w").write("\n".join(out) + "\n")
print("wrote %s (%d lines)" % (os.path.normpath(OUT), len(out)))
