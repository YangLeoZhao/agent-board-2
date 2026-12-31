#!/usr/bin/env python3
"""Simulate the +4 Melee amulet craft and price each result (no requests).

Inputs, all in this folder:
  amulet_pool.json     amulet modifier table from poe2db (weights are community estimates), read 2026-12-24
  amulet_hedonic.json  price multiplier per mod, written by amulet_hedonic.py from the listing monitor's data
Prices of currency are in PR below: re-pull them from poe.ninja before trusting the output.

Route simulated (see the playbook, "Melee amulet by outcome"):
  cheap fractured +3 Melee base -> Essence of the Breach -> Chaos the one free mod to spirit ->
  catalysed life slam (a miss is annulled and half the time takes the spirit) -> suffixes -> Reaver catalysts.
Run: python3 amulet_sim.py
"""
import collections, json, os, random, re, statistics

HERE = os.path.dirname(os.path.abspath(__file__))
ILVL = 81
Mod = collections.namedtuple("Mod", "side fam level w text tags lo hi")
POOL = {"P": collections.OrderedDict(), "S": collections.OrderedDict()}
for f in json.load(open(os.path.join(HERE, "amulet_pool.json")))["families"]:
    for lv, w, text in f["tiers"]:
        if lv > ILVL:
            continue
        r = re.search(r"\((\d+)\u2014(\d+)\)", text)
        lo, hi = (int(r.group(1)), int(r.group(2))) if r else (0, 0)
        POOL[f["side"]].setdefault(f["family"], []).append(Mod(f["side"], f["family"], lv, w, text, f["tags"], lo, hi))
for side in POOL:
    for fam in POOL[side]:
        POOL[side][fam].sort(key=lambda x: x.level)

# div, poe.ninja 2026-12-25 midday
PR = dict(chaos=0.0402, gex=0.0146, pex=1.95, annul=0.367, cat_ex=0.0701, sin_ex=0.036, dex_ex=0.0252, flesh=0.0362, adaptive=0.0387, reaver=0.272,
          dex_annul=4.41, light=13.7, bone=2.38, echoes=2.43, blackblooded=0.0237, breach=0.158, dex_cryst=0.204, ex=0.003)
BASE_COST = 24.0   # cheapest fractured +3 Melee amulets were 20 to 26 div on 2026-12-25
CLEAN = 1.0 + PR["ex"] + PR["dex_ex"] + PR["breach"] + PR["dex_cryst"]
REAVER = 34 * PR["reaver"]
LIFE_SLAM = PR["pex"] + PR["cat_ex"] + PR["sin_ex"] + 20 * PR["flesh"]
ATTR_SLAM = PR["pex"] + PR["cat_ex"] + 20 * PR["adaptive"]

try:
    HED = json.load(open(os.path.join(HERE, "amulet_hedonic.json")))
except Exception:
    HED = {}
def m(name, default):
    return HED.get(name, default)
BASELINE = m("baseline", 34.1)
GONE = m("gone (sold or unverified)", 0.83)


def value(feat):
    """Listed price predicted from the mods; multiply by GONE for the price listings actually went at."""
    v = BASELINE
    life, pl, sp = feat.get("life", 0), feat.get("pct", 0), feat.get("spirit", 0)
    if life >= 140: v *= m("life 140+", 1.27)
    elif life >= 120: v *= m("life 120-139", 1.06)
    if pl >= 7: v *= m("% life 7+", 4.29) if life >= 120 else 1.5   # 1.5 without flat life is an assumption: none was tracked
    if sp >= 47: v *= m("spirit 47+", 2.48)
    elif sp >= 43: v *= m("spirit 43-46", 2.14)
    elif sp >= 40: v *= m("spirit 30-42", 2.16)
    if feat.get("rarity", 0) >= 12: v *= m("rarity, one mod", 1.44)
    c = feat.get("crit", 0)
    if c >= 35: v *= m("crit chance 35+", 2.67)
    elif c >= 25: v *= m("crit chance 25-34", 1.04)
    if feat.get("critdmg", 0) >= 25: v *= m("crit damage 25+", 1.27)
    a = feat.get("allattr", 0)
    if a >= 19: v *= m("all attributes 19+", 1.64)
    elif a >= 14: v *= m("all attributes 14-18", 1.32)
    r = feat.get("allres", 0)
    if r >= 15: v *= m("all resistances 15+", 1.52)
    elif r >= 9: v *= m("all resistances 9-14", 1.19)
    if feat.get("str", 0) >= 28: v *= m("strength 28+", 1.13)
    if feat.get("dex", 0) >= 28: v *= m("dexterity 28+", 1.04)
    return v * feat.get("abyss", 1.0)


FAMKEY = {"IncreasedLife": "life", "MaximumLifeIncreasePercent": "pct", "BaseSpirit": "spirit", "ItemFoundRarityIncreasePrefix": "rarity",
          "ItemFoundRarityIncrease": "rarity", "CriticalStrikeChanceIncrease": "crit", "CriticalStrikeMultiplier": "critdmg",
          "AllAttributes": "allattr", "AllResistances": "allres", "Strength": "str", "Dexterity": "dex"}
MELEE = "IncreaseSocketedGemLevel"
# Abyss-only suffixes on amulets. Only "quality of all skills" has a measured multiplier; the others are assumptions.
ABYSS = {"kurgal": [("cold+chaos res", 1.10), ("dex+int", 1.05), ("cooldown recovery", 1.0), ("exposure", 1.0), ("mana on kill", 1.0), ("minion cdr", 1.0),
                    ("damage from mana", 1.0), ("quality of all skills", m("quality of all skills", 1.43))],
         "amanamu": [("remnant range", 1.0), ("reduced attribute requirements", 1.05), ("aura magnitudes", 1.0), ("fire+chaos res", 1.10), ("str+int", 1.05), ("skill effect duration", 1.0)],
         "ulaman": [("lightning+chaos res", 1.10), ("life on kill", 1.0), ("skill speed", 1.10), ("str+dex", 1.05), ("herald reservation", 1.0), ("+1 all skills (not valued)", 1.0)]}
ALL_ABYSS = [x for v in ABYSS.values() for x in v]


def eligible(sides, minlvl, blocked, boost_tag=None, boost=1.0):
    out = []
    for side in sides:
        for fam, tiers in POOL[side].items():
            if fam in blocked:
                continue
            keep = [t for t in tiers if t.level >= minlvl] or [tiers[-1]]   # a family with no tier at the level keeps its top tier
            out += [(t, t.w * (boost if boost_tag and boost_tag in t.tags else 1.0)) for t in keep]
    return out


def draw(sides, minlvl, blocked, boost_tag=None, boost=1.0):
    el = eligible(sides, minlvl, blocked, boost_tag, boost)
    x = random.random() * sum(w for _, w in el)
    for t, w in el:
        x -= w
        if x <= 0:
            return t
    return el[-1][0]


def total_w(sides, minlvl, blocked):
    return sum(w for _, w in eligible(sides, minlvl, blocked))


def add(feat, t):
    k = FAMKEY.get(t.fam)
    if k:
        feat[k] = max(feat.get(k, 0), random.randint(t.lo, t.hi) if t.hi else 0)


def mult_of(t, feat):
    f = dict(feat); add(f, t)
    return value(f) / value(feat)


def chaos_spirit(target_lo=40):
    """Plain Chaos on the one free mod until explicit spirit is at least target_lo. Returns (orbs used, spirit)."""
    tot = total_w(("P", "S"), 0, {MELEE})
    opts = []
    for t in POOL["P"]["BaseSpirit"]:
        vals = [v for v in range(t.lo, t.hi + 1) if v >= target_lo]
        if vals:
            opts.append((t.w * len(vals) / (t.hi - t.lo + 1), vals))
    p = sum(w for w, _ in opts) / tot
    n = 1
    while random.random() > p:
        n += 1
    x = random.random() * sum(w for w, _ in opts)
    for w, vals in opts:
        x -= w
        if x <= 0:
            return n, random.choice(vals)
    return n, opts[-1][1][0]


def reveal(feat, blocked, lord="kurgal"):
    """Three options: one abyss-only mod 80% of the time (two 15%, three 5%), the rest regular suffixes of level 40+ by weight."""
    r = random.random(); n_ab = 1 if r < 0.80 else (2 if r < 0.95 else 3)
    opts = []
    for k in range(n_ab):
        name, mm = random.choice(ABYSS[lord]) if k == 0 else random.choice(ALL_ABYSS)
        opts.append((mm, name, None))
    for k in range(3 - n_ab):
        t = draw(("S",), 40, blocked)
        opts.append((mult_of(t, feat), t.text, t))
    return max(opts, key=lambda o: o[0])


def craft(v):
    cost = BASE_COST + CLEAN; feat = {}; blockedP = set(); blockedS = {MELEE}
    if v["first"] == "spirit":
        n, sp = chaos_spirit(v.get("spirit_lo", 40)); cost += n * PR["chaos"]; feat["spirit"] = sp; blockedP.add("BaseSpirit")
        while True:   # life slam; a miss is annulled, and half the time the annul takes the spirit instead
            t = draw(("P",), 50, blockedP, "Life", v["boost"]); cost += LIFE_SLAM
            if t.fam == "IncreasedLife" and t.hi >= 139:
                add(feat, t); break
            if t.fam == "MaximumLifeIncreasePercent" and t.lo >= 7 and v.get("keep_pct"):
                add(feat, t); break
            cost += PR["annul"]
            if random.random() < 0.5:
                n, sp = chaos_spirit(v.get("spirit_lo", 40)); cost += n * PR["chaos"]; feat["spirit"] = sp
    else:
        tot = total_w(("P", "S"), 0, {MELEE}); n = 1
        while random.random() > 1000 / tot:
            n += 1
        cost += n * PR["chaos"]; feat["life"] = random.randint(140, 159)
    if v["suffix"] == "adaptive":
        while True:
            t = draw(("S",), 50, blockedS, "Attribute", v["boost"]); cost += ATTR_SLAM
            if mult_of(t, feat) >= v.get("suffix_keep", 0):
                break
            cost += PR["dex_annul"] + PR["annul"]
        add(feat, t); blockedS.add(t.fam)
    else:
        t = draw(("S",), 35, blockedS); cost += PR["gex"]; add(feat, t); blockedS.add(t.fam)
    if v["last"] == "desecrate":
        cost += PR["bone"] + PR["blackblooded"]
        best = reveal(feat, blockedS)
        if v.get("echoes"):
            cost += PR["echoes"]
            if best[0] < v.get("echo_below", 1.3):
                best = reveal(feat, blockedS)
        if best[2] is not None:
            add(feat, best[2])
        else:
            feat["abyss"] = feat.get("abyss", 1.0) * best[0]
    else:
        t = draw(("S",), 35, blockedS); cost += PR["gex"]; add(feat, t)
    return cost + REAVER, value(feat)


def run(name, variant, n=40000):
    random.seed(7)
    C, V = [], []
    for _ in range(n):
        c, val = craft(variant); C.append(c); V.append(val)
    g = [x * GONE for x in V]; prof = [a - b for a, b in zip(g, C)]
    q = lambda xs, p: sorted(xs)[int(p * len(xs))]
    print("%-46s cost %5.1f | sells %5.1f at gone prices, %5.1f at asks | profit %+5.1f (p10 %+4.0f, p90 %+4.0f) | loses money %2.0f%% | ROI %3.0f%%" % (
        name, statistics.mean(C), statistics.mean(g), statistics.mean(V), statistics.mean(prof), q(prof, .1), q(prof, .9),
        100 * sum(1 for p in prof if p < 0) / n, 100 * statistics.mean(prof) / statistics.mean(C)))


if __name__ == "__main__":
    B = dict(first="spirit", boost=4.0)
    run("spirit 40+, life slam, two Greater Exalts", dict(B, suffix="gex", last="gex"))
    run("... exalt, desecrate with Echoes", dict(B, suffix="gex", last="desecrate", echoes=True))
    run("... attribute slam, desecrate with Echoes", dict(B, suffix="adaptive", last="desecrate", echoes=True))
    run("... stopping only at spirit 47+", dict(B, suffix="gex", last="desecrate", echoes=True, spirit_lo=47))
    run("life only (tier 1 by Chaos), exalt, desecrate", dict(first="life", boost=4.0, suffix="gex", last="desecrate", echoes=True))
    for b in (2.0, 7.4):
        run("desecrate route with catalyst boost x%.1f" % b, dict(B, boost=b, suffix="gex", last="desecrate", echoes=True))
