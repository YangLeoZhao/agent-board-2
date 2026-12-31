"""python3 -m poerules                       load the newest tables, check them and write rules.sqlite
python3 -m poerules NAME                  what is known about one currency, omen or action
"""
import sys

from .tables import DATA, Tables, words


def show(tables, name):
    currency = tables.currencies.get(name)
    if not currency and name not in tables.steps:
        close = [n for n in tables.currencies if name.lower() in n.lower()]
        return f"no currency called {name!r}" + (f"; do you mean {', '.join(close[:8])}?" if close else "")
    out = [name]
    if currency:
        out += [f"  {k}: {v}" for k, v in currency.items() if v and k != "name"]
    for action in words(currency["action"]) if currency else [name]:
        out.append(f"\n{action}, step by step")
        out += ["  " + " | ".join(filter(None, (s["order"], s["result"], s["step"], s["what"], s["mark"], s["chance"], s["kinds"] and f"on {s['kinds']}"))) for s in tables.steps[action]]
        own = {r["rule"] for r in tables.rules[action]}
        out.append("\nits rules" + " (shared ones included)" * (action in tables.rules))
        for r in tables.rules[action] + [r for r in tables.rules["shared"] if r["rule"] not in own]:
            if r["op"] != "is" and (not r["when"] or r["when"] == "lord" or currency and currency[r["when"]]):
                out.append(f"  {r['rule']}: {r['looks_at']} {r['op']} {r['value']}" + (f"  [{r['status']}]" if r["status"] != "settled" else ""))
    changes = tables.changes[name] or [r for a in (words(currency["action"]) if currency else [name]) for r in tables.rows["rule_changes"] if a in words(r["belongs_to"])]
    if changes:
        out.append("\nit changes" if tables.changes[name] else "\nwhat can change it")
        out += [f"  {r['carried_by']}: {r['rule']}, {r['change']} {r['value']}, {r['lasts']}" + (f"  [{r['status']}]" if r["status"] != "settled" else "") for r in changes]
    return "\n".join(out)


def main():
    tables = Tables.load()
    if len(sys.argv) > 1:
        print(show(tables, " ".join(sys.argv[1:])))
        return
    print("wrote", tables.write_sqlite(DATA / "rules.sqlite"))
    for name, rows in tables.rows.items():
        print(f"  {name:14} {len(rows):6} rows")


if __name__ == "__main__":
    main()
