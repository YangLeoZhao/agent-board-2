"""python3 -m poestrat.planner brief TARGET                      what an LLM needs to propose routes
python3 -m poestrat.planner score TARGET PLAN ROUTES.json   score its answer and save it in plans/TARGET/PLAN.json
python3 -m poestrat.planner again TARGET PLAN               score a saved plan at other prices, no LLM needed

The LLM only picks an opening and a finish, fills their places and names its own cut-offs. The rules checker and the
calculator do the rest. Nothing here calls an LLM: a Claude reads the brief and its answer comes back as a file."""
import argparse
import json
import sys
from multiprocessing import Pool
from pathlib import Path

from poecalc.bench import ABYSS_OPTIONS, Bench
from poecalc.data import DataError, ModData
from poerules import TableError, Tables

from . import HOME, prices as P, routes as R, strategy as S
from .spread import Spread
from .play import OMENS, Player, limit
from .strategy import StrategyError

TARGETS, PLANS = HOME / "targets", HOME / "plans"
MOST, ROUNDS = 8, 2
TARGET_KEYS = {"title", "kind", "item_level", "mods", "must", "sold_by", "approved"}
ROUTE_KEYS = {"name", "why", "start", "names", "opening", "finish"}
KINDS = ("prices", "currency", "mods")


def _json(path, what):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as problem:
        raise StrategyError(f"cannot read {what} {Path(path).name}: {problem}")


def known():
    return sorted(f.stem for f in TARGETS.glob("*.json"))


def target(name):
    """The item to make. Without approved must-have mods there is nothing to plan or price."""
    if name not in known():
        raise StrategyError(f"no target {name!r}; known: {', '.join(known())}")
    found = _json(TARGETS / f"{name}.json", "the target")
    if set(found) != TARGET_KEYS:
        raise StrategyError(f"{name}.json: needs {', '.join(sorted(TARGET_KEYS))}, and nothing else")
    if not found["approved"]:
        raise StrategyError(f"{name}: its must-have mods are not approved yet")
    return {**found, "id": name}


def _rows(names):
    try:
        rows = [{"name": n, "mod": "|".join(v["mods"]), "tier": v["tier"]} for n, v in names.items() if set(v) == {"mods", "tier"} and v["mods"]]
    except (AttributeError, KeyError, TypeError):
        rows = []
    if len(rows) < len(names) or not all(isinstance(v, str) for row in rows for v in row.values()):
        raise StrategyError("every name needs mods, a list, and a tier, and nothing else")
    return rows


def build(goal, route):
    """The route as a strategy. It can add names, but not change the target's."""
    if set(route) - ROUTE_KEYS or ROUTE_KEYS - {"names", *S.PARTS} - set(route) or not set(S.PARTS) & set(route):
        raise StrategyError(f"a route has {', '.join(sorted(ROUTE_KEYS))}, and nothing else")
    if not isinstance(route["why"], str) or not route["why"].strip():
        raise StrategyError("a route needs a reason in 'why', as text")
    names = route.get("names", {})
    if not isinstance(names, dict) or not all(isinstance(route[k], dict) and all(isinstance(v, str) for v in route[k].values()) for k in S.PARTS if k in route):
        raise StrategyError("names, opening and finish must be objects, and every place a text")
    start = route["start"]
    if not isinstance(start, list) or not all(isinstance(name, str) for name in start):
        raise StrategyError("start must be a list of names")
    if set(names) & set(goal["mods"]):
        raise StrategyError(f"a route cannot redefine the target's {', '.join(sorted(set(names) & set(goal['mods'])))}")
    head = {k: goal[k] for k in ("title", "kind", "item_level", "sold_by")}
    rarity = "magic" if len(start) == 1 and not start[0].startswith(S.FRACTURED) else "rare"
    head.update(start={"rarity": rarity, "mods": start, "note": f"{rarity} base"}, **{k: route[k] for k in S.PARTS if k in route})
    return S.build(S.Source(goal["id"], head, _rows(goal["mods"]) + _rows(names), []))


def score(job):
    goal, route, dates = job
    try:
        strategy = build(goal, route)
        prices = P.load(goal["id"], dates["prices"], dates["currency"], start=strategy.start_mods)
        player = Player(strategy, ModData(dates["mods"]), Tables.load(), must=S.conditions(goal["must"], goal["mods"]))
        return R.Scored(route["name"], route["why"], R.worth(player, prices))
    except (StrategyError, DataError) as problem:  # DataError: such as a currency without a price
        return R.Scored(route["name"], route.get("why", ""), refused=str(problem))


def score_all(goal, routes, dates):
    jobs = [(goal, route, dates) for route in routes]
    with Pool(min(4, len(jobs))) as pool:
        return pool.map(score, jobs, chunksize=1)


def bases(goal, date=None):
    """The bases with a price that the target's names can describe."""
    return [base for base in P.bases(goal["id"], date) if all(name.removeprefix(S.FRACTURED) in goal["mods"] for name in base)]


def joined(base):
    return " + ".join(base) or P.ANY


def accept(goal, routes, earlier, date=None):
    """Refuse an answer that breaks the rules of a round. A bad route in a good answer is refused by itself, later."""
    if len(earlier) >= ROUNDS:
        raise StrategyError(f"this plan has had its {ROUNDS} rounds")
    if not isinstance(routes, list) or not routes or not all(isinstance(r, dict) for r in routes):
        raise StrategyError("the answer must be a list of routes")
    if len(routes) > MOST:
        raise StrategyError(f"{len(routes)} routes, at most {MOST} in a round")
    names = [r.get("name") for r in [*(r for done in earlier for r in done["routes"]), *routes]]
    if not all(isinstance(n, str) and n for n in names) or len(set(names)) < len(names):
        raise StrategyError("every route needs its own name, also across rounds")
    tried = {json.dumps(r.get("start")) for r in routes}
    if not earlier and len(bases(goal, date)) > 1 and len(tried) < 2:
        raise StrategyError(f"the first round must try more than one base, out of {', '.join(map(joined, bases(goal, date)))}")


def saved(scored):
    """A score as it is kept in the plan."""
    if scored.refused:
        return {"name": scored.name, "refused": scored.refused}
    m = scored.money
    luck = {"chance of a profit": m.spread.profits and round(m.spread.profits, 4), "half cost less than": round(m.spread.half, 2), "one in ten costs more than": round(m.spread.dear, 2)} if m.spread else {}
    return {"name": scored.name, **luck, "cost": round(m.cost, 4), "sale": m.sale and round(m.sale, 4), "profit": m.profit and round(m.profit, 4),
            "no sale price for": list(m.unpriced), "dearest": [[n, round(amount, 4), round(div, 4)] for n, amount, _, div in m.lines[:4]]}


def restored(route, score):
    """A saved score as it was, so that a round is not played twice."""
    if "refused" in score:
        return R.Scored(route["name"], route.get("why", ""), refused=score["refused"])
    lines = tuple((n, amount, div / amount, div) for n, amount, div in score["dearest"])
    luck = Spread(score["chance of a profit"], score["half cost less than"], score["one in ten costs more than"]) if "chance of a profit" in score else None
    return R.Scored(route["name"], route["why"], P.Money(lines, 0, score["cost"], score["sale"], tuple(score["no sale price for"]), luck))


def pinned(goal, dates):
    """The dates in use, written out, so that both rounds and any repeat get the same prices."""
    used = P.load(goal["id"], dates["prices"], dates["currency"])
    used.same_day()
    return {"prices": used.date, "currency": used.currency.version, "mods": ModData(dates["mods"]).version}


def report(goal, routes, scored, dates):
    ranking = R.rank(scored)
    head = f"mods {dates['mods']}, currency prices {dates['currency']}, base, scrap and sale prices {dates['prices']}"
    text = R.report({"strategy": goal["id"], "must": goal["must"], "routes": routes}, ranking, head)
    costs = [f"  {s.name}: " + ", ".join(f"{n} {div:.1f} ({amount:.4g} used)" for n, amount, _, div in s.money.lines[:4]) for s in (*ranking.priced, *ranking.unpriced)]
    return "\n".join([text, "", "  Where the cost goes, div per finished item:", *costs]) if costs else text


def plan_path(goal, name):
    if not name or Path(name).name != name or name.startswith("."):
        raise StrategyError(f"{name!r} cannot be the name of a plan")
    return PLANS / goal["id"] / f"{name}.json"


def add_round(goal, name, routes, dates):
    """Score one answer and save it, refused routes too. Returns the report over all rounds."""
    path = plan_path(goal, name)
    plan = _json(path, "the plan") if path.is_file() else {"target": goal, "dates": pinned(goal, dates), "rounds": []}
    if plan["target"] != goal:
        raise StrategyError(f"the target changed since plan {name}; start a new plan")
    if any(dates[k] not in (None, plan["dates"][k]) for k in KINDS):
        raise StrategyError(f"plan {name} was started at other prices: {plan['dates']}")
    accept(goal, routes, plan["rounds"], plan["dates"]["prices"])
    scored = score_all(goal, routes, plan["dates"])
    before = [r for done in plan["rounds"] for r in done["routes"]]
    everything = scored + [restored(r, s) for r, s in zip(before, (s for done in plan["rounds"] for s in done["scores"]))]
    plan["rounds"].append({"routes": routes, "scores": [saved(s) for s in scored]})
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(plan, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    text = report(goal, before + routes, everything, plan["dates"])
    left = ROUNDS - len(plan["rounds"])
    return text + (f"\n\n  {left} round left: up to {MOST} more routes, in the same form, under new names." if left else "")


def again(goal, name, dates):
    """The saved routes at the newest prices, or at those of a date."""
    plan = _json(plan_path(goal, name), "the plan")
    if plan["target"] != goal:
        raise StrategyError(f"the target changed since plan {name}; start a new plan")
    routes, dates = [r for done in plan["rounds"] for r in done["routes"]], pinned(goal, dates)
    return report(goal, routes, score_all(goal, routes, dates), dates)


# ---- the brief
def _library(which):
    parts = []
    for file in sorted((S.FOLDER / S.PARTS[which]).glob("*.csv")):
        parts.append(f"### {file.stem}\n{file.with_suffix('.md').read_text(encoding='utf-8')}\n```\n{file.read_text(encoding='utf-8')}```")
    return "\n\n".join(parts)


def _facts(goal, dates):
    data, tables, prices = ModData(dates["mods"]), Tables.load(), P.load(goal["id"], dates["prices"], dates["currency"])
    bench, kind = Bench(data, goal["kind"], goal["item_level"]), goal["kind"]
    lines = ["Mods. Tiers from T1 down: mod level, weight, values.", "```"]
    for mod, tiers in bench._tiers.items():
        info = data.mods[mod]
        if info["group"] == "desecrated":
            lines.append(f"{info['name']} | {info['side']} | from a bone only, T1: {tiers[0][0]}, {tiers[0][1]}, {json.dumps(tiers[0][2])}")
        if info["group"] == "base":
            shown = [f"T{len(tiers) - n}: {level}, {weight}, {json.dumps(values)}" for n, (level, weight, values, *_) in reversed(list(enumerate(tiers))) if level <= goal["item_level"]]
            lines.append(f"{info['name']} | {info['side']} | " + "; ".join(shown))
    lines += ["```", "", "Currency, div each. An essence is listed with the mod it adds.", "```"]
    for name, row in tables.currencies.items():
        try:
            price = prices.currency[name]
        except DataError:
            continue
        if row["use"] == "omen":
            if name.removeprefix("Omen of ") in OMENS:
                lines.append(f"{name}: {price:.4g}")
        elif not limit(name, row) and goal["item_level"] <= int(row["max_item_level"] or 999) and (row["kinds"] == "item" or tables.tags(kind) & set(row["kinds"].split("; "))):
            level = f" ({row['min_mod_level']}+)" if row["min_mod_level"] else ""
            adds = ""
            if row["action"].startswith("essence"):
                own = tables.own_mods(name, kind)
                if not own:
                    continue
                adds = " adds " + " or ".join(dict.fromkeys(f"{mod['text']} ({mod['side']})" for group in own for mod in group))
            lines.append(f"{name}{level}: {price:.4g}{adds}")
    lines += ["```", "", f"Finished item, div, by the tiers of {', '.join(goal['sold_by'])}:", "```", *(f"{k}: {v}" for k, v in prices.sales.items()), "```", ""]
    for base in bases(goal, dates["prices"]):
        lines.append(f"- {'Magic' if len(base) == 1 else 'Rare'} base with `{joined(base)}`{'' if base else ' mods, start []'}: {P.load(goal['id'], dates['prices'], dates['currency'], start=base).base} div")
    return "\n".join([*lines, f"- A failed base, sold for scraps: {prices.scrap} div"])


def brief(goal, dates):
    dates, have = pinned(goal, dates), bases(goal, dates["prices"])
    named = [f"- `{n}`: {' or '.join(v['mods'])}, {'any tier' if v['tier'] == 'any' else v['tier'] + ' or better'}" for n, v in goal["mods"].items()]
    places = {
        "most": str(MOST),
        "bases rule": f"In the first round, try more than one base out of {', '.join(map(joined, have))}." if len(have) > 1 else "",
        "target": "\n".join([f"{goal['title']}. {goal['kind']}, item level {goal['item_level']}.", *named, "", f"Every finished item must have: `{goal['must']}`"]),
        "openings": _library("opening"), "finishes": _library("finish"),
        "abyss": "Of the three, " + ", ".join(f"{n} in {float(p):.0%}" for n, p in ABYSS_OPTIONS.items()) + " of reveals are the mods listed as from a bone only.",
        "facts": _facts(goal, dates)}
    text = (S.FOLDER / "brief.md").read_text(encoding="utf-8")
    for place, words in places.items():
        text = text.replace(f"<<{place}>>", words)
    return text


def main():
    parser = argparse.ArgumentParser(prog="poestrat.planner", description="Brief an LLM on a target, score the routes it proposes, and keep them.")
    parser.add_argument("do", choices=("brief", "score", "again"))
    parser.add_argument("target", help=", ".join(known()))
    parser.add_argument("plan", nargs="?", help="the plan's name, such as a date")
    parser.add_argument("routes", nargs="?", help="the LLM's answer, a JSON file")
    for name, what in zip(KINDS, ("base, scrap and sale prices", "currency prices", "mod weights")):
        parser.add_argument(f"--{name}", metavar="DATE", help=f"{what}, the newest if left out")
    args = parser.parse_args()
    if (args.do != "brief" and not args.plan) or (args.do == "score" and not args.routes):
        parser.error(f"{args.do} needs {'a plan and a routes file' if args.do == 'score' else 'a plan'}")
    dates = {k: getattr(args, k) for k in KINDS}
    try:
        goal = target(args.target)
        if args.do == "brief":
            print(brief(goal, dates))
        elif args.do == "score":
            print(add_round(goal, args.plan, _json(args.routes, "the answer"), dates))
        else:
            print(again(goal, args.plan, dates))
    except (StrategyError, DataError, TableError) as problem:
        sys.exit(f"poestrat.planner: {problem}")


if __name__ == "__main__":
    main()
