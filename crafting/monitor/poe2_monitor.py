#!/usr/bin/env python3
"""PoE2 trade listing monitor (read-only).

Tracks a list of craft hypotheses on the official PoE2 trade site. Each hypothesis is a search
for instant-buyout listings, cheapest first. Each run checks one rotating group of hypotheses,
remembers which listings it saw, and records which ones have gone, which are new and which were
repriced. A gone listing counts as sold unless the same item is listed again by the same seller.
It then rewrites data/summary.txt, a dashboard for all hypotheses.

It never logs in, whispers or buys. The trade site's request limits are per internet address,
so this script shares them with your own trade browsing: it paces itself, backs off when a
limit is 40% used, and stops the run at once if the site answers "rate limit exceeded". It then makes
no request until the time the site asks for has passed (data/rest.json).

Usage:  python3 poe2_monitor.py            one rotating group (what the schedule runs)
        python3 poe2_monitor.py --all      every hypothesis (about 40 minutes)
        python3 poe2_monitor.py --report   rewrite the dashboard only, no requests
To pause the schedule without removing it, create an empty file named PAUSE in the data folder.
"""
import atexit, email.utils, json, math, os, re, ssl, sys, time, urllib.error, urllib.parse, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
DIR = os.path.join(HERE, "data")
os.makedirs(os.path.join(DIR, "summaries"), exist_ok=True)

BASE = "https://www.pathofexile.com/api/trade2"
LEAGUE = "Conquerors of Wraeclast"
SEARCH_URL = "%s/search/poe2/%s" % (BASE, urllib.parse.quote(LEAGUE))
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
CAFILE = "/etc/ssl/cert.pem"  # macOS system CA bundle; elsewhere the system's default certificates
CTX = ssl.create_default_context(cafile=CAFILE if os.path.exists(CAFILE) else None)
PRICES = os.path.join(HERE, "..", "calculator", "data", "prices")  # dated currency snapshots, in div; the newest gives RATE
FALLBACK_RATE = {"divine": 1.0, "exalted": 1 / 301.0, "chaos": 1 / 24.0, "mirror": 1960.0}  # as of 2026-12-24
SNAPSHOT_NAME = {"exalted": "Exalted Orb", "chaos": "Chaos Orb", "mirror": "Mirror of Kalandra"}
GROUP_SIZE = 14
SEARCH_PAUSE, FETCH_PAUSE = 14, 45
# Pacing, learned the hard way (five blocks on 2026-12-24 and 25, each about ten minutes for the whole address):
# the trade site blocks well below the limits it advertises in its headers. Runs of about 35 requests spread
# over 20 minutes (one lookup every 45 s) ran clean all night; runs of about 36 requests in 9 minutes were
# blocked twice. So: one lookup every 45 s, at most FETCH_BUDGET lookups a run, and if the site's counter shows
# lookups that are not this script's (the person is browsing trade) the run stops looking up at once.
FETCH_BUDGET = 26      # most lookups in one run
COHORT = 20            # listings followed per search
PER_VISIT = 10         # followed listings looked up per check (the least recently checked ones)
OTHERS_BUSY = 5        # lookups by someone else in 5 minutes that mean the site is in use
YIELD_AT = 16          # 5-minute counter value at which this script stops looking up for the run
RELIST_WAIT = 3 * 3600      # wait this long after a listing goes before asking whether its seller relisted it
RELIST_MAX_AGE = 48 * 3600  # gone listings older than this are no longer checked
RELIST_CHECKS = 0           # most seller checks in one run. Off: since 2026-12-30 the site refuses any search by seller without a login, even one with no other
                            # filter (tried 2027-01-02). It was 4; each is one search and sometimes one lookup
FETCHES = {"n": 0, "warned": False, "busy": False}
OWN = []               # times of this script's own lookups
NOW = time.time()
LOG = open(os.path.join(DIR, "run.log"), "a")
STOP = {"hit": False, "why": ""}
SEEN = set()


def stamp(t):
    return time.strftime("%Y-%m-%d %H:%M", time.gmtime(t)) + " UTC"


def log(s):
    LOG.write("[%s] %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), s)); LOG.flush()


def load_rates():
    """Currency -> div from the newest price snapshot; FALLBACK_RATE, with one line in the run log, if it cannot be read."""
    try:
        files = sorted(f for f in os.listdir(PRICES) if f.endswith(".json"))
        if not files:
            raise ValueError("no snapshot in %s" % PRICES)
        with open(os.path.join(PRICES, files[-1])) as f:
            snap = json.load(f)
        if snap.get("unit") != "divine":
            raise ValueError("%s is not priced in divine" % files[-1])
        rate = {"divine": 1.0}
        for cur, name in SNAPSHOT_NAME.items():
            v = snap["prices"].get(name)
            if isinstance(v, bool) or not isinstance(v, (int, float)) or v <= 0:
                raise ValueError("no price for %s in %s" % (name, files[-1]))
            rate[cur] = float(v)
        return rate
    except Exception as e:
        log("could not read the price snapshot (%s); using the fixed rates of 2026-12-24" % (e,))
        return dict(FALLBACK_RATE)


RATE = load_rates()


# ---------------------------------------------------------------- requests

def backoff(headers, kind):
    """Extra seconds to wait, from the site's own usage counters (shared with the browser)."""
    pol, sta = headers.get("X-Rate-Limit-Ip") or "", headers.get("X-Rate-Limit-Ip-State") or ""
    if kind not in SEEN:
        SEEN.add(kind); log("%s limits %s | used %s" % (kind, pol, sta))
    try:
        ratio = max(int(s.split(":")[0]) / max(int(p.split(":")[0]), 1) for p, s in zip(pol.split(","), sta.split(",")) if p and s)
    except Exception:
        ratio = 0
    extra = 150 if ratio >= 0.7 else (45 if ratio >= 0.4 else 0)
    if extra:
        log("%s limit %.0f%% used, backing off %ss" % (kind, ratio * 100, extra))
    if kind == "fetch":
        now = time.time()
        OWN.append(now)
        own = len([t for t in OWN if now - t < 300])
        try:
            used = [int(st.split(":")[0]) for pp, st in zip(pol.split(","), sta.split(",")) if pp.split(":")[1] == "300"][0]
        except Exception:
            used = own
        others = max(0, used - own)
        if (others >= OTHERS_BUSY or used >= YIELD_AT) and not FETCHES["warned"]:
            FETCHES["n"] = FETCH_BUDGET; FETCHES["warned"] = True; FETCHES["busy"] = True
            log("%d lookups from this address in the last 5 minutes, %d of them not this script's: the trade site is in use, so this run stops its lookups" % (used, others))
    return extra


def asked_wait(headers):
    """Seconds the site asks to be left alone after a refusal: Retry-After or the longest restriction in its limit counters. 0 if it names none."""
    waits, after = [0], (headers.get("Retry-After") or "").strip()
    if after.isdigit():
        waits.append(int(after))
    elif after:
        try:
            waits.append(math.ceil(email.utils.parsedate_to_datetime(after).timestamp() - time.time()))
        except (TypeError, ValueError):
            log("Retry-After not understood: %s" % after[:60])
    for name, value in headers.items():
        if name.lower().startswith("x-rate-limit-") and name.lower().endswith("-state"):
            waits += [int(p.split(":")[2]) for p in value.split(",") if re.fullmatch(r"\d+:\d+:\d+", p.strip())]
    return max(waits)


def resting():
    """Seconds left of the wait the site asked for."""
    return max(0, load("rest.json", {"until": 0})["until"] - time.time())


def call(url, body=None, pause=SEARCH_PAUSE):
    if STOP["hit"]:
        return None
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA, "Accept": "application/json", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=40, context=CTX) as r:
            out = json.loads(r.read().decode())
            extra = backoff(r.headers, "fetch" if "/fetch/" in url else "search")
    except urllib.error.HTTPError as e:
        txt = e.read().decode(errors="replace")[:160].replace("\n", " ")
        log("HTTP %s on %s: %s" % (e.code, url[len(BASE):len(BASE) + 40], txt))
        STOP["last_error"] = "HTTP %s: %s" % (e.code, txt)
        wait = asked_wait(e.headers)
        if e.code == 429 or wait:
            STOP["hit"] = True
            STOP["why"] = "the trade site refused a request (HTTP %s) and %s" % (e.code, "asks for a wait of %d s" % wait if wait else "named no wait")
            log(STOP["why"])
            if wait:
                save("rest.json", {"until": time.time() + wait + 60})
        time.sleep(5)
        return None
    except Exception as e:  # network hiccup
        log("error on %s: %s" % (url[len(BASE):len(BASE) + 40], e))
        time.sleep(10)
        return None
    time.sleep(pause + extra)
    return out


def short(item):
    out = []
    for m in item.get("explicitMods") or []:
        d = re.sub(r"\[([^\]|]*\|)?([^\]]*)\]", r"\2", m.get("description", "")).replace("\n", " ")
        fl = m.get("flags") or {}
        tag = "".join(k[0].upper() for k in ("fractured", "desecrated", "crafted") if fl.get(k))
        tier = (m.get("mods") or [{}])[0].get("tier", "")
        out.append("%s%s %s" % (tier, ("/" + tag) if tag else "", d))
    return "; ".join(out)[:420]


def fetch(ids, qid):
    """id -> details for listings that exist, id -> None for listings the site says are gone."""
    got = {}
    for i in range(0, len(ids), 10):
        if STOP["hit"]:
            break
        if FETCHES["n"] >= FETCH_BUDGET:
            if not FETCHES["warned"]:
                FETCHES["warned"] = True; log("lookup budget for this run used; the rest waits for a later run")
            break
        FETCHES["n"] += 1
        chunk = ids[i:i + 10]
        res = call("%s/fetch/%s?query=%s&realm=poe2" % (BASE, ",".join(chunk), qid), pause=FETCH_PAUSE)
        if not res or "result" not in res:
            continue
        for want, r in zip(chunk, res["result"]):
            if not r or r.get("gone") or not r.get("listing"):
                got[want] = None
                continue
            p = r["listing"].get("price") or {}
            rate = RATE.get(p.get("currency"))
            it = r.get("item") or {}
            got[r.get("id", want)] = {"div": round(p.get("amount", 0) * rate, 2) if rate else None, "raw": "%s %s" % (p.get("amount"), p.get("currency")),
                                      "indexed": r["listing"].get("indexed"), "base": it.get("baseType") or it.get("typeLine"), "ilvl": it.get("ilvl"),
                                      "corrupted": bool(it.get("corrupted")), "sockets": len(it.get("sockets") or []), "mods": short(it), "seller": (r["listing"].get("account") or {}).get("name")}
    return got


# ---------------------------------------------------------------- hypotheses

def F(fid, mn=None, mx=None):
    v = {}
    if mn is not None: v["min"] = mn
    if mx is not None: v["max"] = mx
    return {"id": fid, "value": v} if v else {"id": fid}


def AND(*fs): return {"type": "and", "filters": list(fs)}
def ANY(*fs): return {"type": "count", "value": {"min": 1}, "filters": list(fs)}
def ATLEAST(n, *fs): return {"type": "count", "value": {"min": n}, "filters": list(fs)}
def NOT(*fs): return {"type": "not", "filters": list(fs)}
def E(stat, mn=None): return F("explicit.stat_" + stat, mn)
def EF(stat, mn=None): return ANY(F("explicit.stat_" + stat, mn), F("fractured.stat_" + stat, mn))
def ED(stat, mn=None): return ANY(F("explicit.stat_" + stat, mn), F("desecrated.stat_" + stat, mn))
def EC(stat, mn=None): return ANY(F("explicit.stat_" + stat, mn), F("crafted.stat_" + stat, mn))
def P(name, mn=None): return F("pseudo.pseudo_" + name, mn)
def FR(stat, mn=None): return F("fractured.stat_" + stat, mn)   # Bloodvial and Forgemark results are fractured
def CR(stat, mn=None): return F("crafted.stat_" + stat, mn)     # perfect essence and alloy mods
def DE(stat, mn=None): return F("desecrated.stat_" + stat, mn)


MELEE, ATTACK, PROJ, SPELL = "9187492", "3035140377", "1202301673", "124131830"
CRIT, CRIT_B, CD, AS, PCT_LIFE = "587431675", "2375316951", "3556824919", "681332047", "983749596"
MS, CHILL, FROZEN, RARITY, ALLRES = "2250533757", "3510243006", "876831634", "3917489142", "2901986750"
PHYS, COLD, FIRE, LIGHT = "3032590688", "4067062424", "1573130764", "1754445556"
FIRE_R, COLD_R, LIGHT_R, LIFE = "3372524247", "4220027924", "1671376347", "3299347043"
PSPEED, PDMG, ARM_ELE, CAST, SPELLDMG, ES_MAX, POOL = "3759663284", "1839076647", "3362812763", "2891184298", "2974417149", "2482852589", "4084872391"
SPIRIT40 = ANY(F("explicit.stat_3981240776", 40), F("explicit.stat_2704225257", 40))
SPIRIT45 = ANY(F("explicit.stat_3981240776", 45), F("explicit.stat_2704225257", 45))
CD25 = F("crafted.stat_" + CD, 25)


def H(key, label, cat, groups, cost=None, **opt):
    """cost = rough expected craft cost in div (None = not estimated yet)."""
    return {"key": key, "label": label, "cat": cat, "groups": groups, "cost": cost, "opt": opt}


# Hypotheses come from the gear of 25 poe.ninja streamers surveyed on 2026-12-24.
HYP = [
    # --- group 0: melee gloves (12 of 25 streamers wear +2 Melee gloves)
    H("g_clean", "Gloves: +2 Melee, crit 30+, an open suffix, il75+, not corrupted", "armour.gloves", [EF(MELEE, 2), AND(E(CRIT, 30), P("number_of_empty_suffix_mods", 1))], 20, ilvl=75, corrupted="false"),
    H("g_cd", "Gloves: +2 Melee, crit 30+, Hysteria crit damage 25+", "armour.gloves", [EF(MELEE, 2), AND(E(CRIT, 30), CD25)], 21),
    H("g_cd_phys", "Gloves: +2 Melee, crit, crit damage, top physical flat (avg 18+)", "armour.gloves", [EF(MELEE, 2), AND(E(CRIT, 30), CD25), ED(PHYS, 18)], 50),
    H("g_cd_cold", "Gloves: +2 Melee, crit, crit damage, top cold flat (avg 22+)", "armour.gloves", [EF(MELEE, 2), AND(E(CRIT, 30), CD25), ED(COLD, 22)], 50),
    H("g_cd_fire", "Gloves: +2 Melee, crit, crit damage, top fire flat (avg 27+)", "armour.gloves", [EF(MELEE, 2), AND(E(CRIT, 30), CD25), ED(FIRE, 27)], 50),
    H("g_cd_light", "Gloves: +2 Melee, crit, crit damage, top lightning flat (avg 26+)", "armour.gloves", [EF(MELEE, 2), AND(E(CRIT, 30), CD25), ED(LIGHT, 26)], 50),
    H("g_triple", "Gloves: +2 Melee, crit 30+, attack speed 14+", "armour.gloves", [EF(MELEE, 2), AND(E(CRIT, 30), E(AS, 14))]),
    H("g_as_life", "Gloves: +2 Melee, attack speed 14+, life 120+", "armour.gloves", [EF(MELEE, 2), AND(E(AS, 14), P("total_life", 120))], 35),
    H("g_armour", "Gloves: +2 Melee, life 120+, armour applies to elemental damage 30+, listed at 15+ div", "armour.gloves", [EF(MELEE, 2), AND(P("total_life", 120)), ED(ARM_ELE, 30)], price=15),
    H("g_proj", "Gloves: +2 Projectile, projectile speed 35+, listed at 15+ div", "armour.gloves", [EF(PROJ, 2), EF(PSPEED, 35)], price=15),
    H("g_proj_dmg", "Gloves: +2 Projectile, projectile speed 35+, projectile damage 30+, listed at 15+ div", "armour.gloves", [EF(PROJ, 2), AND(E(PSPEED, 35), E(PDMG, 30))], price=15),
    H("a_plus4_life", "Amulet: +4 Melee, life 140+", "accessory.amulet", [EF(MELEE, 4), AND(P("total_life", 140))], 25),
    # --- group 1: amulets (13 streamers wear +Melee amulets) and boots
    H("a_spirit_life", "Amulet: +4 Melee, spirit 40+, life 120+", "accessory.amulet", [EF(MELEE, 4), SPIRIT40, AND(P("total_life", 120))], 130),
    H("a_allattr", "Amulet: +4 Melee, spirit 40+, life 120+, all attributes 15+", "accessory.amulet", [EF(MELEE, 4), SPIRIT40, AND(P("total_life", 120), P("total_all_attributes", 15))], 170),
    H("a_crit", "Amulet: +4 Melee, life 140+, crit chance 35+", "accessory.amulet", [EF(MELEE, 4), AND(P("total_life", 140)), ANY(E(CRIT, 35), E(CRIT_B, 35), F("desecrated.stat_" + CRIT, 35))]),
    H("a_pctlife", "Amulet: +4 Melee, life 140+, 7%+ maximum life", "accessory.amulet", [EF(MELEE, 4), AND(P("total_life", 140), E(PCT_LIFE, 7))]),
    H("a_melee_rarity", "Amulet: +4 Melee, life 120+, rarity 15+", "accessory.amulet", [EF(MELEE, 4), AND(P("total_life", 120)), EC(RARITY, 15)]),
    H("a_spell_cast", "Amulet: +4 Spell, cast speed 24+, listed at 15+ div", "accessory.amulet", [EF(SPELL, 4), AND(E(CAST, 24))], price=15),
    H("a_spell_dmg", "Amulet: +4 Spell, cast speed 20+, spell damage 40+, listed at 15+ div", "accessory.amulet", [EF(SPELL, 4), AND(E(CAST, 20), E(SPELLDMG, 40))], price=15),
    H("a_proj_spirit45", "Amulet: +3 Projectile, spirit 45+, listed at 40+ div", "accessory.amulet", [EF(PROJ, 3), SPIRIT45], cost=45, price=40),
    H("a_proj_es", "Amulet: +3 Projectile, 40%+ maximum energy shield, listed at 15+ div", "accessory.amulet", [EF(PROJ, 3), AND(E(ES_MAX, 40))], price=15),
    H("b_chill_life", "Boots: 35% movement speed, Immune to Chill, life 120+, listed at 25+ div", "armour.boots", [ED(MS, 35), EF(CHILL), AND(P("total_life", 120))], cost=20, price=25),
    H("b_frozen_res", "Boots: 35% movement speed, Cannot be Frozen, elemental resistance 70+, listed at 5+ div", "armour.boots", [ED(MS, 35), EF(FROZEN), AND(P("total_elemental_resistance", 70))], price=5),
    H("b_res90", "Boots: 35% movement speed, elemental resistance 90+, life 100+, listed at 5+ div", "armour.boots", [ED(MS, 35), AND(P("total_elemental_resistance", 90), P("total_life", 100))], price=5),
    # --- group 2: rings, helmets, weapons
    H("r_phys_rarity", "Ring: flat physical avg 18+, life 100+, rarity 15+, all resistances 13+, listed at 5+ div", "accessory.ring", [AND(E(PHYS, 18), P("total_life", 100), E(ALLRES, 13)), EC(RARITY, 15)], price=5),
    H("r_double_rarity", "Gold Ring: two rarity mods (30%+ explicit rarity), listed at 15+ div", "accessory.ring", [AND(E(RARITY, 30))], type="Gold Ring", price=15),
    H("r_double_rarity_res", "Gold Ring: two rarity mods and all resistances 13+, listed at 15+ div", "accessory.ring", [AND(E(RARITY, 30), E(ALLRES, 13))], type="Gold Ring", price=15),
    H("h_es500_rarity", "Helmet: energy shield 500+, two rarity mods (30%+ explicit rarity), listed at 20+ div", "armour.helmet", [AND(E(RARITY, 30))], cost=60, es=500, price=20),
    H("h_es_rarity_res", "Helmet: energy shield 300+, rarity 15+, elemental resistance 60+, listed at 10+ div", "armour.helmet", [EC(RARITY, 15), AND(P("total_elemental_resistance", 60))], es=300, price=10),
    H("w_bow", "Bow: +4 Projectile, physical dps 800+", "weapon.bow", [EF(PROJ, 4)], pdps=800),
    H("w_sword", "Two-hand sword: +5 Melee, physical dps 900+", "weapon.twosword", [ANY(E(MELEE, 5), F("fractured.stat_" + MELEE, 5), F("desecrated.stat_" + MELEE, 5))], pdps=900),
    H("w_sword_mid", "Two-hand sword: +5 Melee, physical dps 700 to 899", "weapon.twosword", [ANY(E(MELEE, 5), F("fractured.stat_" + MELEE, 5), F("desecrated.stat_" + MELEE, 5))], pdps=700, pdps_max=899),
    H("w_sword_pool", "Two-hand sword: Blood Pool suffix, physical dps 800+", "weapon.twosword", [EF(POOL)], pdps=800),
    H("w_sword_attack3", "Two-hand sword: crafted +3 Attack Skills, physical dps 900+", "weapon.twosword", [AND(F("crafted.stat_" + ATTACK, 3))], pdps=900),
    H("w_sword_1000", "Two-hand sword: physical dps 1000+", "weapon.twosword", [], pdps=1000),
    H("w_qstaff", "Quarterstaff: +5 Melee, dps 650+", "weapon.warstaff", [EF(MELEE, 5)], dps=650),
    # Group 3, added 2026-12-25: crafts no creator in our list has filmed, built the way XTheFarmerX builds his
    # (a premium forced for under a div by an alloy, a perfect essence, a Bloodvial or an abyss-only mod).
    H("n_ring_as", "Ring: crafted attack speed 7%+, flat physical avg 15+, life 100+, listed at 10+ div", "accessory.ring", [AND(CR(AS, 7), E(PHYS, 15), P("total_life", 100))], price=10),
    H("n_ring_res", "Ring: crafted resistance magnitude 20%+, elemental resistance 110+, life 100+, listed at 10+ div", "accessory.ring", [AND(CR("1972391381", 20), P("total_elemental_resistance", 110), P("total_life", 100))], price=10),
    H("n_belt_ring", "Belt: Bloodvial ring bonus, life 120+, elemental resistance 60+, listed at 10+ div", "accessory.belt", [ANY(FR("513747733"), FR("3885501357")), AND(P("total_life", 120), P("total_elemental_resistance", 60))], price=10),
    H("n_belt_charm", "Belt: Bloodvial +1 charm slot, life 120+, elemental resistance 60+, listed at 10+ div", "accessory.belt", [AND(FR("554899692"), P("total_life", 120), P("total_elemental_resistance", 60))], price=10),
    H("n_body_life", "Body armour: crafted 8%+ maximum life, life 180+, elemental resistance 60+, listed at 15+ div", "armour.chest", [AND(CR(PCT_LIFE, 8), P("total_life", 180), P("total_elemental_resistance", 60))], price=15),
    H("n_body_lifees", "Body armour: Bloodvial life as extra energy shield, life 180+, listed at 15+ div", "armour.chest", [AND(FR("1228337241"), P("total_life", 180))], price=15),
    H("n_glove_pen", "Gloves: crafted elemental penetration 9%+ with +2 Melee or +2 Projectile, listed at 10+ div", "armour.gloves", [AND(CR("2101383955", 9)), ANY(F("explicit.stat_" + MELEE, 2), F("fractured.stat_" + MELEE, 2), F("explicit.stat_" + PROJ, 2), F("fractured.stat_" + PROJ, 2))], price=10),
    H("n_glove_aoe", "Gloves: crafted attack area 10%+ with +2 Melee, listed at 10+ div", "armour.gloves", [AND(CR("1840985759", 10)), EF(MELEE, 2)], price=10),
    H("n_boots_spirit", "Boots: crafted spirit 10+, movement speed 30+, life 100+, listed at 15+ div", "armour.boots", [ED(MS, 30), AND(CR("3981240776", 10), P("total_life", 100))], price=15),
    H("n_helm_spiritres", "Helmet: abyss spirit reservation efficiency 6%+, listed at 20+ div", "armour.helmet", [AND(DE("53386210", 6))], price=20),
    H("n_quiver_pspeed", "Quiver: abyss projectile speed applies to bow damage, listed at 15+ div", "armour.quiver", [AND(DE("414821772"))], price=15),
    H("n_sword_extraphys", "Two-hand sword: crafted 25%+ extra physical damage, physical dps 700+", "weapon.twosword", [AND(CR("4019237939", 25))], pdps=700),
    # Added 2026-12-25 from nightbreak's weapon video: he says the money is in selling the magic base, not the finished sword.
    H("i_sword_t1", "Magic two-hand sword base: % physical 170+ (tier 1)", "weapon.twosword", [AND(F("explicit.stat_1509134228", 170))], rarity="magic"),
    H("i_sword_t2", "Magic two-hand sword base: % physical 155 to 169 (tier 2)", "weapon.twosword", [AND(F("explicit.stat_1509134228", 155, 169))], rarity="magic"),
    H("w_sword_attack3_mid", "Two-hand sword: crafted +3 Attack Skills, physical dps 700 to 899", "weapon.twosword", [AND(F("crafted.stat_" + ATTACK, 3))], pdps=700, pdps_max=899),
    # Added 2026-12-25: would +2 Melee gloves with top flats sell without crit? (XTheFarmerX's fracture-protected build gives exactly that.)
    H("g_flats_nocrit", "Gloves: +2 Melee, two or more top flats (any element), no crit chance, listed at 30+ div", "armour.gloves", [EF(MELEE, 2), ATLEAST(2, E(PHYS, 18), E(COLD, 22), E(FIRE, 27), E(LIGHT, 26)), NOT(F("explicit.stat_" + CRIT))], price=30),
    # Added 2026-12-25 after costing the batch ring craft: rings with three or five good mods list for exalts, so the only
    # outcome that matters is six good mods. Do those really sell at their 14+ div asks?
    # Since 2026-12-30 the site refuses searches with 10 stat filters ("Query is too complex"); 7 work. So the two good
    # resistances are one filter, elemental resistance 60+.
    H("r_six", "Ring: six good mods (three of top flats or life 100+, rarity 15+, elemental resistance 60+ for two good resistances)", "accessory.ring",
      [ATLEAST(3, E(PHYS, 14.5), E(FIRE, 26.5), E(COLD, 20.5), E(LIGHT, 24.5), E(LIFE, 100)), AND(E(RARITY, 15), P("total_elemental_resistance", 60))], cost=50),
    H("r_three_flats", "Ring: three top flats, listed at 3+ div", "accessory.ring", [ATLEAST(3, E(PHYS, 14.5), E(FIRE, 26.5), E(COLD, 20.5), E(LIGHT, 24.5))], price=3),
]
BYKEY = {h["key"]: h for h in HYP}


def build(h):
    o = h["opt"]
    tf = {"category": {"option": h["cat"]}, "rarity": {"option": o.get("rarity", "nonunique")}}
    filters = {"type_filters": {"filters": tf}}
    if o.get("ilvl"):
        tf["ilvl"] = {"min": o["ilvl"]}
    if o.get("corrupted"):
        filters["misc_filters"] = {"filters": {"corrupted": {"option": o["corrupted"]}}}
    eq = {}
    for k in ("pdps", "dps", "es"):
        rng = {kk: vv for kk, vv in (("min", o.get(k)), ("max", o.get(k + "_max"))) if vv is not None}
        if rng:
            eq[k] = rng
    if eq:
        filters["equipment_filters"] = {"filters": eq}
    if o.get("price"):  # only listings priced in div at or above this amount
        filters["trade_filters"] = {"filters": {"price": {"min": o["price"], "option": "divine"}}}
    q = {"query": {"status": {"option": "securable"}, "stats": h["groups"], "filters": filters}, "sort": {"price": "asc"}}
    if o.get("type"):
        q["query"]["type"] = o["type"]
    return q


# ---------------------------------------------------------------- state

def load(name, default):
    p = os.path.join(DIR, name)
    try:
        return json.load(open(p)) if os.path.exists(p) else default
    except Exception as e:
        log("could not read %s (%s); starting it fresh" % (name, e))
        return default


def save(name, obj):
    p = os.path.join(DIR, name)
    json.dump(obj, open(p + ".tmp", "w"))
    os.replace(p + ".tmp", p)


def read_jsonl(name):
    p = os.path.join(DIR, name)
    if not os.path.exists(p):
        return
    for line in open(p):
        try:
            yield json.loads(line)
        except Exception:
            continue


items = load("items.json", {})   # listing id -> details, first_seen, last_seen, keys, gone_at
state = load("state.json", {})   # hypothesis key -> ids in the tracked window, carry, total, ts, last


def ev(rec):
    rec["ts"] = NOW
    with open(os.path.join(DIR, "events.jsonl"), "a") as f:
        f.write(json.dumps(rec) + "\n")


def check(h):
    """One search, then follow a sample: look up the COHORT cheapest listings already being followed,
    record which are gone, and top the sample up with the cheapest listings not yet in it."""
    key = h["key"]
    res = call(SEARCH_URL, build(h))
    if not res or res.get("error") or "result" not in res:
        log("search failed: " + key)
        return False
    ids, total, qid = res["result"][:100], res.get("total"), res["id"]
    prev = state.get(key, {})
    cohort = dict(prev.get("cohort") or {})
    size_before = len(cohort)
    for i in ids:
        it = items.setdefault(i, {"first_seen": NOW, "keys": []})
        if key not in it.setdefault("keys", []):
            it["keys"].append(key)
        if it.get("gone_at"):  # listed again after the site said it was gone
            for k in ("gone_at", "fate", "fate_how", "fate_at"):
                it.pop(k, None)
            ev({"key": key, "id": i, "event": "back"})
        it["last_seen"] = NOW
    # 1. look up the followed listings, least recently checked first
    order = sorted(cohort, key=lambda i: cohort[i].get("last", 0))[:PER_VISIT]
    chk = fetch(order, qid) if order else {}
    gone, repriced, checked, exposure = [], 0, 0, 0.0
    for i in order:
        if i not in chk:
            continue  # no lookup left in this run
        exposure += (NOW - cohort[i].get("last", NOW)) / 3600.0
        checked += 1
        it = items.setdefault(i, {"keys": [key]})
        if chk[i] is None:
            it["gone_at"] = NOW
            gone.append(i)
            ev({"key": key, "id": i, "event": "gone", "div": it.get("div"), "base": it.get("base"), "ilvl": it.get("ilvl"), "indexed": it.get("indexed"),
                "hours_seen": round((NOW - it.get("first_seen", NOW)) / 3600, 1), "mods": it.get("mods"), "sample": True})
            del cohort[i]
        else:
            if it.get("raw") is not None and it["raw"] != chk[i]["raw"]:  # the seller's own price, not its value in div
                repriced += 1
                ev({"key": key, "id": i, "event": "repriced", "from": it.get("div"), "to": chk[i]["div"], "raw_from": it["raw"], "raw_to": chk[i]["raw"]})
            it.update(chk[i])
            cohort[i]["last"] = NOW
    # 2. top the sample up with the cheapest listings not yet followed
    need = max(COHORT - len(cohort), 0)
    cand = [i for i in ids if i not in cohort and not items.get(i, {}).get("gone_at")][:need]
    got = fetch(cand, qid) if cand else {}
    added = 0
    for i in cand:
        if got.get(i):
            items[i].update(got[i])
            cohort[i] = {"since": NOW, "last": NOW}
            added += 1
            ev({"key": key, "id": i, "event": "new", "div": items[i].get("div")})
    prices = sorted(items[i]["div"] for i in cohort if items.get(i, {}).get("div") is not None)
    state[key] = {"ids": ids, "cohort": cohort, "total": total, "ts": NOW,
                  "last": {"prev_ts": prev.get("ts"), "floor": prices[:10], "gone": gone, "new": added, "repriced": repriced, "moved": 0, "back": 0,
                           "unchecked": max(size_before - checked, 0), "checked": checked}}
    with open(os.path.join(DIR, "history.jsonl"), "a") as f:
        f.write(json.dumps({"ts": NOW, "key": key, "total": total, "window": len(ids), "floor": prices[:10], "sample": len(cohort), "checked": checked,
                            "gone": len(gone), "exp_h": round(exposure, 2), "v": 3}) + "\n")
    return True


# ---------------------------------------------------------------- sold or relisted

def fingerprint(it):
    return (it.get("base"), it.get("ilvl"), it.get("mods")) if it.get("mods") else None


def seller_query(h, it):
    """The seller check: this seller's listings of the item's category and base, any price, no stat filters
    (the site refuses searches with too many). The base, item level and mods of the results find the item."""
    return {"query": {"status": {"option": "securable"}, "type": it["base"], "stats": [],
                      "filters": {"type_filters": {"filters": {"category": {"option": h["cat"]}}},
                                  "trade_filters": {"filters": {"account": {"input": it["seller"]}}}}},
            "sort": {"price": "asc"}}


def settle(active, record):
    """Decide what happened to gone listings. Leo's rule (2026-12-25): if the same seller did not list the
    same item again, it was likely sold. RELISTED = the same item (base, item level, mods) is listed again
    under another listing by the same seller, or by a seller that was not recorded. Everything else counts
    as sold; 'sold' as a fate means the seller was checked with a search restricted to their account."""
    index = {}
    for i, it in items.items():
        f = fingerprint(it)
        if f:
            index.setdefault(f, []).append(i)
    pending = []
    for i, it in items.items():
        if not it.get("gone_at") or it.get("fate"):
            continue
        f = fingerprint(it)
        twin = None
        if f:
            for j in index.get(f, []):
                o = items[j]
                same_seller = bool(it.get("seller")) and it.get("seller") == o.get("seller")
                enough = len((it.get("mods") or "").split("; ")) >= 4   # few-mod bases can be identical by chance
                if j != i and o.get("first_seen", 0) >= it.get("last_seen", 0) - 60 and (enough or same_seller):
                    twin = j
                    break
        if twin:
            o = items[twin]
            known = bool(it.get("seller")) and bool(o.get("seller"))
            other = known and it["seller"] != o["seller"]
            it["fate"] = "sold" if other else "relisted"
            it["fate_how"] = "same item seen again as %s at %s div%s" % (twin[:10], o.get("div"), ", listed by another seller" if other else ("" if known else ", seller not recorded"))
            it["fate_at"] = NOW
            if record:
                ev({"id": i, "event": it["fate"], "how": it["fate_how"], "div": it.get("div")})
        elif active and it.get("seller") and it.get("div") and RELIST_WAIT <= NOW - it["gone_at"] <= RELIST_MAX_AGE:
            pending.append(i)
    done = 0
    for i in sorted(pending, key=lambda i: -(items[i].get("div") or 0)):   # dearest first
        if done >= RELIST_CHECKS or STOP["hit"] or FETCHES["busy"] or FETCHES["n"] >= FETCH_BUDGET - 1:
            break
        it = items[i]
        h = next((BYKEY[k] for k in it.get("keys", []) if k in BYKEY), None)
        if not h or not it.get("base"):
            continue
        FETCHES["n"] += 1
        res = call(SEARCH_URL, seller_query(h, it), pause=FETCH_PAUSE)
        if not res or "result" not in res:
            log("seller check failed; no more of them this run")
            break
        done += 1
        ids = res["result"][:10]
        more = max(res.get("total") or 0, len(res["result"])) > len(ids)   # the seller lists more than the 10 looked up
        if i in ids:   # the very same listing is up again
            for k in ("gone_at", "fate", "fate_how", "fate_at"):
                it.pop(k, None)
            ev({"key": h["key"], "id": i, "event": "back", "how": "seller check"})
            continue
        got = fetch(ids, res["id"]) if ids else {}
        twin = next((j for j in ids if got.get(j) and fingerprint(got[j]) == fingerprint(it)), None)
        for j in ids:   # keep what the lookup showed
            if got.get(j):
                o = items.setdefault(j, {"first_seen": NOW, "keys": []})
                o.update(got[j]); o["last_seen"] = NOW
                if h["key"] not in o.setdefault("keys", []):
                    o["keys"].append(h["key"])
        if ids and len([j for j in ids if j in got]) < len(ids):
            continue   # could not look all of them up (budget); try again in a later run
        if more and not twin:
            continue   # it may be among the listings not looked up: undecided
        it["fate"] = "relisted" if twin else "sold"
        it["fate_how"] = ("the seller lists it again as %s at %s div" % (twin[:10], got[twin].get("div"))) if twin else "the seller no longer lists it"
        it["fate_at"] = NOW
        ev({"id": i, "event": it["fate"], "how": it["fate_how"], "div": it.get("div")})
    if done:
        log("seller checks: %d" % done)


# ---------------------------------------------------------------- dashboard

def median(xs):
    xs = sorted(xs)
    if not xs:
        return None
    n = len(xs)
    return xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2.0


def num(x, fmt="%g"):
    return "-" if x is None else fmt % x


def write_dashboard(done, note=""):
    first, gone_ev, back_n, gone_log, gone_keys = {}, {}, {}, {}, {}
    samp, rel_s = {}, {}
    fate = lambda i: (items.get(i) or {}).get("fate")
    for rec in read_jsonl("history.jsonl"):
        first.setdefault(rec.get("key"), rec.get("ts"))
        if rec.get("v") == 3:
            a = samp.setdefault(rec.get("key"), [0, 0.0])
            a[0] += rec.get("gone", 0); a[1] += rec.get("exp_h", 0.0)
    for e in read_jsonl("events.jsonl"):
        if e.get("event") == "gone":
            gone_ev.setdefault(e["key"], {})[e["id"]] = e
            gone_log[e["id"]] = e
            gone_keys.setdefault(e["id"], [])
            if e["key"] not in gone_keys[e["id"]]:
                gone_keys[e["id"]].append(e["key"])
            if e.get("sample") and fate(e["id"]) == "relisted":
                rel_s[e["key"]] = rel_s.get(e["key"], 0) + 1
        elif e.get("event") == "back" and e.get("key"):
            back_n[e["key"]] = back_n.get(e["key"], 0) + 1
            gone_log.pop(e["id"], None)
    out = ["PoE2 listing monitor - dashboard written " + stamp(NOW)]
    if note:
        out.append(note)
    out += ["%d hypotheses in %d rotating groups; each scheduled run checks one group." % (len(HYP), math.ceil(len(HYP) / GROUP_SIZE)),
            "A GONE listing counts as SOLD unless the same item is listed again by the same seller (RELISTED). Prices are in div.",
            "A relisting is found when one of the monitor's own searches shows the same item again (base, item level, mods).",
            "Searches by seller are off since 2027-01-02: the site refuses them without a login. CHECKED sales are from before that." if not RELIST_CHECKS else
            "Up to %d of the dearest gone listings a run are CHECKED with a search restricted to their seller, %d hours or more after they went." % (RELIST_CHECKS, RELIST_WAIT // 3600),
            "Each search follows a sample of its %d cheapest listings and looks %d of them up at each check." % (COHORT, PER_VISIT),
            "RATE is the share of followed listings sold per day (sold / listing-days followed). It needs a few checks to mean anything.",
            "GONE counts every disappearance recorded since tracking began, including the earlier method.", ""]
    rows = []
    for h in HYP:
        st = state.get(h["key"])
        if not st:
            rows.append((-1, "  %-72s not checked yet" % h["label"]))
            continue
        hours = (st["ts"] - (first.get(h["key"]) or st["ts"])) / 3600
        g = gone_ev.get(h["key"], {})
        net = max(len(g) - back_n.get(h["key"], 0), 0)
        rel = sum(1 for i in g if fate(i) == "relisted")
        chk = sum(1 for i in g if fate(i) == "sold")
        sold = max(net - rel, 0)
        sg, se = samp.get(h["key"], [0, 0.0])
        sg = max(sg - rel_s.get(h["key"], 0), 0)
        rate = (sg / (se / 24.0) * 100) if se >= 24 else None   # % of followed listings sold per day
        med = median([x["div"] for i, x in g.items() if x.get("div") is not None and fate(i) != "relisted"])
        floor = (st.get("last") or {}).get("floor") or []
        cost = h["cost"]
        margin = (med - cost) if (cost is not None and med is not None) else None
        roi = (margin / cost * 100) if (margin is not None and cost) else None
        rows.append((rate if rate is not None else -0.5,
                     "  %-72s | listed %5s | floor %5s / 5th %5s | tracked %5.1f h | gone %3d: relisted %2d, sold %3d (%d checked) | rate %5s%% a day (%d sold in %.1f listing-days) | median sold %6s | est. cost %5s | margin %6s | ROI %5s%%"
                     % (h["label"][:72], st.get("total"), num(floor[0] if floor else None), num(floor[4] if len(floor) > 4 else None), hours, net, rel, sold, chk,
                        num(rate, "%.0f"), sg, se / 24.0, num(med), num(cost), num(margin), num(roi, "%.0f"))))
    out.append("== SELL-THROUGH RANKING (highest daily rate first; searches without a rate yet come last) ==")
    out += [r[1] for r in sorted(rows, key=lambda r: -r[0])]
    out += ["", "== LATEST CHECK PER HYPOTHESIS =="]
    for h in HYP:
        st = state.get(h["key"])
        if not st:
            continue
        last = st.get("last") or {}
        total = st.get("total")
        out.append("## %s%s" % (h["label"], "   [checked this run]" if h["key"] in done else ""))
        out.append("  checked %s | listings: %s%s | cheapest: %s" % (stamp(st["ts"]), total, " (%d cheapest followed)" % len(st.get("cohort") or []) if st.get("cohort") else "", ", ".join(num(p) for p in last.get("floor", []))))
        if last.get("prev_ts"):
            out.append("  since %.1f h earlier: %d gone, %d added to the sample, %d repriced, %d followed listings not looked up this run"
                       % ((st["ts"] - last["prev_ts"]) / 3600, len(last.get("gone", [])), last.get("new", 0), last.get("repriced", 0), last.get("unchecked", 0)))
            for i in last.get("gone", [])[:10]:
                it = items.get(i, {})
                out.append("    GONE %s div%s | %s il%s | %s" % (num(it.get("div")), " [RELISTED]" if it.get("fate") == "relisted" else (" [sold, seller checked]" if it.get("fate") == "sold" else ""),
                                                             it.get("base"), it.get("ilvl"), (it.get("mods") or "")[:300]))
        else:
            for i in st.get("ids", [])[:3]:
                it = items.get(i, {})
                out.append("    %s div | %s il%s%s | %s" % (num(it.get("div")), it.get("base"), it.get("ilvl"), " corrupted" if it.get("corrupted") else "", (it.get("mods") or "")[:300]))
    out += ["", "== GONE LOG (newest first, each listing once) =="]
    for e in sorted(gone_log.values(), key=lambda e: -e.get("ts", 0))[:80]:
        it = items.get(e["id"], {})
        out.append("  %s | %6s div | %-9s | %s il%s | %s | %s" % (stamp(e.get("ts", 0)), num(e.get("div")), {"relisted": "RELISTED", "sold": "sold, chk"}.get(it.get("fate"), "sold?"),
                                                             e.get("base") or it.get("base"), e.get("ilvl") or it.get("ilvl"),
                                                             ",".join(gone_keys.get(e["id"], [])), (e.get("mods") or it.get("mods") or "")[:260]))
    out.append("@@ DONE " + stamp(NOW))
    text = "\n".join(out) + "\n"
    open(os.path.join(DIR, "summary.txt"), "w").write(text)
    open(os.path.join(DIR, "summaries", time.strftime("%Y%m%d-%H%M", time.gmtime(NOW)) + ".txt"), "w").write(text)


def after_run():
    """Rebuild ~/poe2-crafting/ranking.txt from the saved data (no requests). If data/notify_ranking_on holds today's date,
    show one macOS notification after 09:00 and remove that file."""
    import subprocess
    try:
        r = subprocess.run([sys.executable, os.path.join(HERE, "..", "research", "rank.py")], timeout=300, stdout=subprocess.DEVNULL,
                           stderr=subprocess.PIPE, text=True, errors="replace")
        if r.returncode != 0:
            last = ([l.strip() for l in r.stderr.splitlines() if l.strip()] or [""])[-1]
            log("ranking step failed: exit %d: %s" % (r.returncode, last[:200]))
        flag = os.path.join(DIR, "notify_ranking_on")
        if os.path.exists(flag) and open(flag).read().strip() == time.strftime("%Y-%m-%d") and time.localtime().tm_hour >= 9:
            os.remove(flag)
            subprocess.run(["osascript", "-e", 'display notification "The craft ranking was rebuilt from overnight sales. Open ~/poe2-crafting/ranking.txt, or ask Claude to rank." with title "PoE2 crafting"'], timeout=20)
            log("ranking notification shown")
    except Exception as e:
        log("ranking step failed: %r" % (e,))


# ---------------------------------------------------------------- main

def main():
    args = sys.argv[1:]
    if "--report" in args:
        settle(active=False, record=False)
        write_dashboard([], "Dashboard rewritten without new requests.")
        return
    left = resting()
    if left:
        log("the trade site asked for a wait, %d more minutes: skipping this run" % math.ceil(left / 60))
        return
    if "--validate" in args:  # one search per hypothesis, nothing stored: checks the site accepts each query
        only = [a for a in args if not a.startswith("--")]
        for h in HYP:
            if only and h["key"] not in only[0].split(","):
                continue
            STOP["last_error"] = ""
            res = call(SEARCH_URL, build(h))
            ok = bool(res) and "result" in res
            print("%-20s %s" % (h["key"], ("%s listings" % res.get("total")) if ok else ("FAILED " + STOP.get("last_error", ""))), flush=True)
            if STOP["hit"]:
                print("stopped: " + STOP["why"], flush=True)
                break
        return
    if os.path.exists(os.path.join(DIR, "PAUSE")):
        log("PAUSE file present, skipping this run")
        return
    lock = os.path.join(DIR, "run.lock")
    if os.path.exists(lock) and NOW - os.path.getmtime(lock) < 5400:
        log("another run is in progress, skipping this run")
        return
    open(lock, "w").write(str(os.getpid()))
    atexit.register(lambda: os.path.exists(lock) and os.remove(lock))
    rot = load("rotation.json", {"next": 0})
    n_groups = math.ceil(len(HYP) / GROUP_SIZE)
    if "--all" in args:
        g, todo = "all", HYP
    else:
        g = rot.get("next", 0) % n_groups
        todo = HYP[g * GROUP_SIZE:(g + 1) * GROUP_SIZE]
    log("run start: group %s, %d hypotheses" % (g, len(todo)))
    done = []
    for h in todo:
        if STOP["hit"]:
            break
        if check(h):
            done.append(h["key"])
        save("items.json", items)
        save("state.json", state)
    try:
        settle(active=True, record=True)
    except Exception as e:   # this step must never cost a run
        log("settle failed: %r" % (e,))
    save("items.json", items)
    if g != "all" and not STOP["hit"]:
        rot["next"] = (g + 1) % n_groups
        save("rotation.json", rot)
    note = "This run checked group %s: %d of %d hypotheses." % (g, len(done), len(todo))
    if STOP["hit"]:
        note += " STOPPED EARLY: %s. The same group is retried on the next run." % STOP["why"]
    write_dashboard(done, note)
    after_run()
    log("run end: %d checked%s" % (len(done), "; stopped early" if STOP["hit"] else ""))


if __name__ == "__main__":
    main()
