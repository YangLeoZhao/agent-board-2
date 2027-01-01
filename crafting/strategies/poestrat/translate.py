"""The calculator's item in the rules checker's words."""
import poerules


def _show(values):
    return "; ".join(f"{v[0]:g}-{v[1]:g}" if isinstance(v, list) else f"{v:g}" for v in values or [])


class Translator:
    def __init__(self, tables, data, kind):
        self.kind, base, known = kind, data.find_base(kind)[0], {}
        for row in tables.rows["mods"]:
            known.setdefault((row["mod"], int(row["level"]), row["values"]), row["tier"])
        self.tiers = {(mod_id, n): known.get((mod_id, level, _show(values)))
                      for mod_id, tiers in data.bases[base]["mods"].items() for n, (level, _, values) in enumerate(tiers)}

    def item(self, bench, item):
        return poerules.Item(self.kind, bench.item_level, item.rarity, tuple(map(self.mod, item.mods)))

    def mod(self, mod):
        marks = frozenset(f for f in ("fractured", "desecrated", "crafted") if getattr(mod, f))
        if mod.id[0] == "#":
            return poerules.Mod("", marks | {"forgemark"}, mod.id[1:])
        if mod.id[0] == "?":
            return poerules.Mod("", marks, mod.id[1:])
        return poerules.Mod(self.tiers[mod.id, mod.tier], marks)
