#!/usr/bin/env python3
"""Rebuild the craft ranking from the listing monitor's saved data. No trade requests.

Writes ~/poe2-crafting/ranking.txt:
  1. the crafts that have a cost model (gloves, amulet, rings), each with cost, expected sale and what sold;
  2. every tracked search, ranked by how fast its followed listings sell.
A listing counts as sold when it is gone and the same item was not listed again by the same seller.
Costs and profits come from ../strategies and ../calculator. Nothing here holds a price: each comes from a dated file and is
printed with its date. When one is missing or older than yesterday, the cost and the profit are left out and the reason is given.
--prices DATE takes the prices of that day instead, for looking back.
Run: python3 rank.py [--prices DATE]        (the monitor also runs it at the end of every scheduled run)
"""
import argparse, contextlib, datetime, importlib.util, io, json, os, re, statistics, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
OUT = os.path.join(ROOT, "ranking.txt")
CALC = os.path.join(ROOT, "calculator")
STRATEGIES = os.path.join(ROOT, "strategies")
parser = argparse.ArgumentParser(description="Rebuild ranking.txt from the listing monitor's saved data. No trade requests.")
parser.add_argument("--prices", help="use the prices of this date, not today's")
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


# ---------------------------------------------------------------- craft costs and profits, each price with its date
MAX_DAYS = 1   # a price from before yesterday is stale
DAY = ARGS.prices or time.strftime("%Y-%m-%d")


class Stale(Exception):
    pass


def fresh(what, date):
    """Refuse a price that was not looked up on DAY or the day before."""
    age = (datetime.date.fromisoformat(DAY) - datetime.date.fromisoformat(date)).days
    if age < 0:
        raise Stale("%s prices are dated %s, after %s: the file has a wrong date" % (what, date, DAY))
    if age > MAX_DAYS:
        raise Stale("%s prices are from %s, %d days old: look them up again" % (what, date, age))


def attempt(job):
    """(the job's answer, None), or (None, why there is none)."""
    try:
        return job(), None
    except (Exception, SystemExit) as e:
        text = " ".join(str(e).split())
        return None, text if isinstance(e, Stale) else "%s: %s" % (type(e).__name__, text)


def stored(name):
    """A stored strategy played at the day's prices: poestrat's Money and Prices."""
    if not os.path.isdir(os.path.join(STRATEGIES, "poestrat")):
        raise Stale("no strategies in %s" % os.path.normpath(STRATEGIES))
    from poestrat import prices as prices_of
    from poestrat.play import Player
    from poestrat.spread import spread
    from poestrat.strategy import load
    from poecalc.data import ModData
    from poerules import Tables
    strategy = load(name)
    prices = prices_of.load(strategy.name, ARGS.prices, ARGS.prices)
    fresh("base, scrap and sale", prices.date)
    fresh("currency", prices.currency.version)
    player = Player(strategy, ModData(), Tables.load())
    return strategy, prices, prices_of.money(player.play(), prices, spread(player.first, player.moves, prices))


def calculated(name):
    """A craft of the calculator at the day's prices: poecalc's Estimate."""
    if not os.path.isdir(os.path.join(CALC, "poecalc")):
        raise Stale("no calculator in %s" % os.path.normpath(CALC))
    from poecalc.data import ModData
    from poecalc.estimate import estimate
    e = estimate(name, ModData(), ARGS.prices)
    fresh("currency", e.prices)
    fresh("base", e.base.date)
    return e


sys.path[:0] = [STRATEGIES, CALC, os.path.join(ROOT, "rules")]
QUICK, THREE = "melee-crit-gloves-quick", "melee-crit-gloves"
GLOVES = {name: attempt(lambda: stored(name)) for name in (QUICK, THREE)}
AMULET, AMULET_WHY = attempt(lambda: calculated("amulet"))
QUICK_COST = GLOVES[QUICK][0][2].cost if GLOVES[QUICK][0] else None
# searches whose item is what a craft above ends in; every other search has no worked-out cost
COST_OF = {"g_cd_phys": QUICK_COST, "g_cd_cold": QUICK_COST, "g_cd_fire": QUICK_COST, "g_cd_light": QUICK_COST, "a_spirit_life": AMULET.cost if AMULET else None}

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
    cost = COST_OF.get(h["key"])
    roi = ((msold - cost) / cost * 100) if (cost and msold is not None) else None
    rows.append(dict(key=h["key"], label=h["label"], listed=st.get("total"), sold=len(ids), relisted=sum(1 for i in g if (items.get(i) or {}).get("fate") == "relisted"),
                     checked=sum(1 for i in ids if items[i].get("fate") == "sold"), rate=rate, days=se / 24.0, sg=sg, msold=msold, cost=cost, roi=roi,
                     hours=(st["ts"] - (first.get(h["key"]) or st["ts"])) / 3600.0))

# ---------------------------------------------------------------- gloves: ladder by prefix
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


def bought(lines):
    """Everything a craft buys, each with its price and the date of that price."""
    for name, amount, price, date in lines:
        P("      %-34s %9.2f x %-9.4g = %7.2f div   price of %s" % (name, amount, price, amount * price, date))


P("PoE2 craft ranking - written %s local" % time.strftime("%Y-%m-%d %H:%M"))
P("From the listing monitor's saved data. SOLD = the listing is gone and the same item was not listed again by the same seller.")
P("Prices in div. This file is rewritten after every monitor run; the playbook holds the reasoning behind each cost.")
P("")
P("== 1. CRAFTS WITH A COST MODEL ==")
P("Every price below comes from a dated file. Without one from %s or the day before there is no cost and no profit." % DAY)
for name in (QUICK, THREE):
    got, why = GLOVES[name]
    P("")
    if not got:
        P("%s: no cost and no profit. %s" % (name, why))
        continue
    strategy, prices, money = got
    P("%s: %s" % (name, strategy.title))
    if money.sale is None:
        P("  Cost %.1f div. No profit: no sale price for %s" % (money.cost, ", ".join(money.unpriced)))
    else:
        P("  Cost %.1f div, average sale %.1f -> profit %+.1f, return %.0f%%%s" % (
            money.cost, money.sale, money.profit, money.profit / money.cost * 100,
            ", a single one makes a profit %.0f%% of the time" % (money.spread.profits * 100) if money.spread and money.spread.profits is not None else ""))
    bought([(n, a, p, prices.date if n == "Base" else prices.currency.version) for n, a, p, _ in money.lines])
    P("      scraps bring in %.2f div at %.4g each   price of %s" % (money.scraps, prices.scrap, prices.date))
    for what, source in prices.notes.items():
        P("      %s: %s" % (what, source))
P("")
P("Melee crit gloves seen on the trade site (+2 Melee, crit chance, crit damage), by their flat damage mods:")
P("  %-32s %7s %5s  %-34s %s" % ("class", "tracked", "sold", "sold at", "cheapest asks"))
for c in order:
    vs = classes.get(c, [])
    s = sorted(v["div"] for v in vs if sold(v) and v.get("div"))
    a = sorted(v["div"] for v in vs if not v.get("gone_at") and v.get("div"))
    show = (", ".join(num(x) for x in s) if len(s) <= 6 else "%s to %s, median %s" % (num(s[0]), num(s[-1]), num(med(s)))) if s else "-"
    P("  %-32s %7d %5d  %-34s %s" % (c, len(vs), len(s), show, ", ".join(num(x) for x in a[:3]) or "-"))
P("")

# ---------------------------------------------------------------- amulet: the calculator's cost; the sale is only a simulation, so no profit
P("+4 Melee amulet, spirit 40+ and life 120+ on a cheap fractured base: " + ("%.1f div to make" % AMULET.cost if AMULET else "no cost and no profit. %s" % AMULET_WHY))
if AMULET:
    bought(sorted(((n, *use) for n, use in AMULET.uses.items()), key=lambda u: -u[1] * u[2]))
    P("      base: " + AMULET.base.source)
    for guess, (value, why) in AMULET.guesses.items():
        P("      guess: %s = %g, %s" % (guess, value, why))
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
    P("  Sale about %.0f (a simulation at catalyst boost x%g, with guessed mod values). No profit is given, because the sale is not worked out exactly." % (sale, boost))
    P("  Price fit: " + fit[0])
    for line in fit[2:]:
        name = line[:34].strip()
        if name in ("% life 7+", "crit chance 35+", "spirit 47+", "spirit 43-46", "all attributes 19+", "all resistances 15+", "rarity, one mod", "life 140+", "gone (sold or unverified)"):
            P("      %-28s x%s (%s amulets)" % (name, line.split()[-2], line.split()[-3]))
except Exception as e:
    P("  Sale: could not be simulated (%r)" % (e,))
P("")
by = {r["key"]: r for r in rows}
r6 = by.get("r_six")
if r6:
    P("Batch rings: no worked-out cost. Tracked six-mod rings: %s listed, %d sold%s." % (
        r6["listed"], r6["sold"], (", median %s" % num(r6["msold"])) if r6["msold"] is not None else ""))
nc = by.get("g_flats_nocrit")
if nc:
    P("Gloves with two top flats and no crit: %s listed at 30+ div, %d sold%s." % (nc["listed"], nc["sold"], (", median %s" % num(nc["msold"])) if nc["msold"] is not None else ""))
P("")
P("== 2. EVERY SEARCH, FASTEST SELLING FIRST ==")
P("RATE = share of the followed cheapest listings sold per day (shown once a search has 1+ listing-day of follow-up).")
P("cost = section 1's, for gloves with one top flat (%s) and the spirit and life amulet; - when there is no worked-out cost." % QUICK)
P("  %-78s %6s %5s %4s %7s %8s %6s %6s" % ("search", "listed", "sold", "chk", "rate", "median", "cost", "ROI"))
for r in sorted(rows, key=lambda r: (-(r["rate"] if r["rate"] is not None else -1), -r["sold"])):
    P("  %-78s %6s %5d %4d %6s%% %8s %6s %5s%%" % (r["label"][:78], r["listed"], r["sold"], r["checked"], num(r["rate"]), num(r["msold"]), num(r["cost"]), num(r["roi"])))
P("")
P("sold = gone and not relisted, since tracking began; chk = of those, confirmed by a search of the seller's listings; median = median price sold at;")
P("ROI compares that median with the cost of making one item of the class, so for a lucky-outcome class it overstates the craft: use section 1 for those.")
open(OUT, "w").write("\n".join(out) + "\n")
print("wrote %s (%d lines)" % (os.path.normpath(OUT), len(out)))
