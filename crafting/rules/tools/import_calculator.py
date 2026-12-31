"""Write the four big tables from the calculator's dated snapshots: item_kinds, mods, mod_weights and currency_mods.

    python3 tools/import_calculator.py ../calculator data/1.0-2026-12-30

The small tables (currencies, actions, rules, rule_changes, sources) are written by hand and never touched here.
"""
import csv
import sys
from collections import defaultdict
from pathlib import Path

SPLIT = "; "
NEVER_RARE = {"flask", "charm"}


def tags(name, group):
    """What a currency can call this kind by, besides its own name."""
    if name == "Quiver":
        return ["item", "equipment", "quiver"]
    if group == "jewellery":
        return ["item", "equipment", "jewellery", name.lower()]
    if "weapon" in group:
        caster = next((w.lower() for w in ("Wand", "Sceptre", "Staff") if w in name and name != "Warstaff"), None)
        return ["item", "equipment", "weapon", group.split()[0]] + (["caster", caster] if caster else ["martial"])
    if group in ("offhand", "body armour", "boots", "gloves", "helmet"):
        return ["item", "equipment", "armour", {"offhand": "shield" if "Shield" in name else "focus"}.get(group, group)]
    return ["item", group]


def sockets(kind_tags):
    """Augment sockets an Artificer's Orb can give."""
    if not {"weapon", "armour"} & set(kind_tags) or "sceptre" in kind_tags:
        return 0
    return 2 if {"two-handed", "body armour"} & set(kind_tags) else 1


def tables(calculator):
    sys.path.insert(0, str(calculator))
    from poecalc.data import ModData
    ours, plain = ModData(), ModData(borrow=False)
    kinds, mods, weights, own = [], {}, [], []
    letters = defaultdict(list)

    def tier(mod_id, level, values, pool):
        """The name of one tier: mod@level, with a letter when the same level has other values on another kind."""
        info, shown = ours.mods[mod_id], SPLIT.join(f"{v[0]:g}-{v[1]:g}" if isinstance(v, list) else f"{v:g}" for v in values or [])
        seen = letters[mod_id, level]
        if shown not in seen:
            seen.append(shown)
        n = seen.index(shown)
        name = f"{mod_id}@{level}" + ("" if not n else chr(96 + n) if n < 27 else f"a{n}")
        mods[name] = [name, mod_id, info["name"], info["side"], level, shown, SPLIT.join(info["families"]), SPLIT.join(info["tags"]),
                      SPLIT.join(info.get("blocks_tags", ())), "yes" if info.get("ignores_tag_blocks") else "", pool]
        return name

    pool_of = {"base": "normal", "essence": "own", "text": "own"}
    for base_id, base in ours.bases.items():
        name, group = base["name"], base["group"]
        kind_tags = tags(name, group)
        real, why = ("no", ours.refused[base_id]) if base_id in ours.refused else ("yes", "")
        rare = ["", ""] if group in NEVER_RARE else base["slots"]
        kinds.append([name, "", SPLIT.join(kind_tags), 1, 1, *rare, sockets(kind_tags), real, why])
        for mod_id, tiers in base["mods"].items():
            pool = pool_of.get(ours.mods[mod_id]["group"], ours.mods[mod_id]["group"])
            theirs = plain.bases[base_id]["mods"].get(mod_id)
            for n, (level, weight, values) in enumerate(tiers):
                row = tier(mod_id, level, values, pool)
                if pool == "own":
                    status, weight = "", ""  # only an essence can add it
                elif base_id in ours.own_bases and real == "yes":
                    status = "borrowed"
                elif real == "no":
                    status = "placeholder"
                else:
                    status = "Craft of Exile" if theirs[n][1] == weight else "borrowed"
                source = {"": "", "borrowed": "leo-swords" if name == "Two Hand Sword" else "poe2db-items"}.get(status, "craft-of-exile")
                weights.append([row, name, weight, status, source])
    for name, special in ours.special_bases.items():
        like = next(k for k in kinds if k[0] == ours.bases[special["base"]]["name"])
        kinds.append([name, like[0], like[2], 1, 1, *special["slots"], *like[7:]])
    kinds.append(["Gem", "", "gem", "", "", "", "", "", "no", "gems have no mods"])
    kinds.append(["Soul Core", "", "soul core", "", "", "", "", "", "no", "soul cores have no mods"])

    for name, pools in ours.pools.items():
        for enchant in pools.get("corrupted", []):
            row = enchant["id"]
            text, values = ours._split(enchant["text"])
            mods[row] = [row, row, text, "enchantment", enchant["level"], SPLIT.join(f"{a:g}-{b:g}" for a, b in values), SPLIT.join(enchant["families"]), SPLIT.join(enchant["tags"]), "", "", "corruption"]
            weights.append([row, name, 1, "guess", "equal-odds"])
            if row in ours.upgrades:
                better = ours.upgrades[row]
                text, values = ours._split(better["text"])
                mods[row + "+"] = [row + "+", row + "+", text, "enchantment", enchant["level"], SPLIT.join(f"{a:g}-{b:g}" for a, b in values), SPLIT.join(better["families"]), "", "", "", "upgraded corruption"]
        for kind in ("otherworldly", "bloodmark"):
            for mod_id in ours.special_pool(name, kind):
                level, _, values = ours.mods[mod_id]["tiers"][0]
                weights.append([tier(mod_id, level, values, kind), name, 1, "guess", "equal-odds"])
    for pool, ids in ours.special.items():
        for mod_id in ids:
            for level, _, values in ours.mods[mod_id]["tiers"]:
                weights.append([tier(mod_id, level, values, pool), "any", "", "guess", "rune-weights"])

    def tier_at(base_id, mod_id, level):
        for at, _, values in ours.bases[base_id]["mods"].get(mod_id) or ours.mods[mod_id]["tiers"]:
            if at == level:
                return tier(mod_id, level, values, pool_of.get(ours.mods[mod_id]["group"], "normal"))
        raise SystemExit(f"{mod_id} has no level {level} on {base_id}")
    for essence, spec in ours.essences.items():
        for base_id, groups in spec["mods"].items():
            for n, group in enumerate(groups, 1):
                for mod_id, level in group:
                    own.append([essence, ours.bases[base_id]["name"], n, tier_at(base_id, mod_id, level)])
    for jewel, emotions in ours.emotions.items():
        for emotion, ids in emotions.items():
            for mod_id in ids:
                own.append([emotion, jewel, 1, tier_at(ours.find_base(jewel)[0], mod_id, ours.mods[mod_id]["tiers"][0][0])])
    once = {}  # Craft of Exile lists one desecrated mod twice on maces, which makes it twice as likely: one row with both weights
    for row in weights:
        same = once.setdefault((row[0], row[1]), row)
        if same is not row:
            same[2] += row[2]
    weights = list(once.values())
    return {
        "item_kinds": (["kind", "like", "tags", "magic_prefixes", "magic_suffixes", "rare_prefixes", "rare_suffixes", "sockets", "real_weights", "note"], kinds),
        "mods": (["tier", "mod", "text", "side", "level", "values", "families", "tags", "blocks_tags", "ignores_tag_blocks", "pool"], list(mods.values())),
        "mod_weights": (["tier", "kind", "weight", "status", "source"], weights),
        "currency_mods": (["currency", "kind", "group", "tier"], own)}


def write(folder, made):
    for name, (head, rows) in made.items():
        with open(Path(folder) / f"{name}.csv", "w", newline="", encoding="utf-8") as f:
            csv.writer(f, lineterminator="\n").writerows([head, *rows])


if __name__ == "__main__":
    made = tables(Path(sys.argv[1]).resolve())
    write(sys.argv[2], made)
    print({name: len(rows) for name, (_, rows) in made.items()})
