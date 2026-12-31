#!/usr/bin/env python3
"""What each mod adds to the price of a +4 Melee amulet, from the listing monitor's saved data (no requests).
Least-squares fit of log(price) on mod indicators, over every tracked +4 Melee amulet whose mods were looked up.
Run: python3 amulet_hedonic.py"""
import json, math, os, re, sys
DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "monitor", "data", "items.json")
KEYS = {"a_plus4_life", "a_spirit_life", "a_allattr", "a_crit", "a_pctlife", "a_melee_rarity"}

def val(mods, pat):
    best = None
    for m in mods:
        g = re.search(pat, m)
        if g:
            v = float(g.group(1)); best = v if best is None else max(best, v)
    return best

def features(v):
    mods = [m.strip() for m in (v.get("mods") or "").split(";") if m.strip()]
    life = val(mods, r"\+(\d+) to maximum Life") or 0
    pl = val(mods, r"(\d+)% increased maximum Life") or 0
    sp = val(mods, r"\+(\d+) to Spirit") or 0
    rar = [float(re.search(r"(\d+)% increased Rarity", m).group(1)) for m in mods if "increased Rarity of Items" in m]
    crit = val(mods, r"(\d+)% increased Critical Hit Chance") or 0
    cd = val(mods, r"(\d+)% increased Critical Damage Bonus") or 0
    aa = val(mods, r"\+(\d+) to all Attributes") or 0
    ar = val(mods, r"\+(\d+)% to all Elemental Resistances") or 0
    st = val(mods, r"\+(\d+) to Strength$") or 0
    dx = val(mods, r"\+(\d+) to Dexterity$") or 0
    base = v.get("base") or ""
    f = {
        "Solar base (spirit implicit)": "Solar" in base, "Gold base (rarity implicit)": "Gold" in base,
        "life 140+": life >= 140, "life 120-139": 120 <= life < 140,
        "% life 7+": pl >= 7, "% life under 7": 0 < pl < 7,
        "spirit 47+": sp >= 47, "spirit 43-46": 43 <= sp < 47, "spirit 30-42": 30 <= sp < 43,
        "rarity, one mod": len(rar) >= 1, "rarity, second mod": len(rar) >= 2,
        "crit chance 35+": crit >= 35, "crit chance 25-34": 25 <= crit < 35,
        "crit damage 25+": cd >= 25,
        "all attributes 19+": aa >= 19, "all attributes 14-18": 14 <= aa < 19, "all attributes under 14": 0 < aa < 14,
        "all resistances 15+": ar >= 15, "all resistances 9-14": 9 <= ar < 15,
        "strength 28+": st >= 28, "dexterity 28+": dx >= 28,
        "quality of all skills": any("Quality of all Skills" in m for m in mods),
        "corrupted": bool(v.get("corrupted")),
        "gone (sold or unverified)": bool(v.get("gone_at")) and v.get("fate") != "relisted",
    }
    return f

def solve(A, b):
    n = len(A); M = [row[:] + [b[i]] for i, row in enumerate(A)]
    for c in range(n):
        p = max(range(c, n), key=lambda r: abs(M[r][c])); M[c], M[p] = M[p], M[c]
        for r in range(n):
            if r != c and M[c][c]:
                k = M[r][c] / M[c][c]
                M[r] = [x - k * y for x, y in zip(M[r], M[c])]
    return [M[i][n] / M[i][i] for i in range(n)]

def main():
    it = json.load(open(DATA))
    rows = []
    for i, v in it.items():
        if not (set(v.get("keys") or []) & KEYS) or not v.get("mods") or not v.get("div") or "Melee Skills" not in v["mods"]:
            continue
        if v.get("gone_at") and v.get("fate") == "relisted":
            continue
        rows.append((features(v), math.log(v["div"]), v))
    names = list(rows[0][0])
    names = [n for n in names if 3 <= sum(1 for r in rows if r[0][n]) <= len(rows) - 3]
    X = [[1.0] + [1.0 if r[0][n] else 0.0 for n in names] for r in rows]; y = [r[1] for r in rows]
    k = len(names) + 1
    XtX = [[sum(X[r][a] * X[r][b] for r in range(len(X))) + (1e-6 if a == b else 0) for b in range(k)] for a in range(k)]
    Xty = [sum(X[r][a] * y[r] for r in range(len(X))) for a in range(k)]
    beta = solve(XtX, Xty)
    res = [y[r] - sum(beta[a] * X[r][a] for a in range(k)) for r in range(len(X))]
    s2 = sum(e * e for e in res) / max(len(X) - k, 1)
    inv_diag = [solve(XtX, [1.0 if j == a else 0.0 for j in range(k)])[a] for a in range(k)]
    tot = sum((v - sum(y) / len(y)) ** 2 for v in y)
    print("%d amulets (%d gone), R2 = %.2f, typical error x%.2f" % (len(rows), sum(1 for r in rows if r[2].get("gone_at")), 1 - sum(e * e for e in res) / tot, math.exp(math.sqrt(s2))))
    print("baseline (+4 Melee, life under 120, nothing else, still listed): %.1f div" % math.exp(beta[0]))
    print("%-34s %5s %8s %6s" % ("mod", "count", "price x", "t"))
    out = {"baseline": math.exp(beta[0])}
    for a, n in enumerate(names, 1):
        se = math.sqrt(max(s2 * inv_diag[a], 1e-12))
        print("%-34s %5d %8.2f %6.1f" % (n, sum(1 for r in rows if r[0][n]), math.exp(beta[a]), beta[a] / se))
        out[n] = round(math.exp(beta[a]), 3)
    json.dump(out, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "amulet_hedonic.json"), "w"), indent=1)

if __name__ == "__main__":
    main()
