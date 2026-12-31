"""Read the tables of one patch, refuse anything that does not add up, and write them to SQLite."""
import csv
import sqlite3
from collections import defaultdict
from copy import copy
from pathlib import Path

DATA = Path(__file__).resolve().parent.parent / "data"
SPLIT = "; "
COLUMNS = {
    "currencies": "name trade_group use action min_mod_level max_item_level kinds limit_group socket_bound quality_type converts becomes note status source",
    "actions": "action order result kinds step what mark chance refusal status source",
    "rules": "rule belongs_to when looks_at op value reason status source",
    "rule_changes": "carried_by carrier belongs_to rule change value lasts status source",
    "item_kinds": "kind like tags magic_prefixes magic_suffixes rare_prefixes rare_suffixes sockets real_weights note",
    "mods": "tier mod text side level values families tags blocks_tags ignores_tag_blocks pool",
    "mod_weights": "tier kind weight status source",
    "currency_mods": "currency kind group tier",
    "sources": "source link type read what_it_says",
}
KEYS = {"currencies": ["name"], "actions": ["action", "order"], "rules": ["rule", "belongs_to", "when"], "item_kinds": ["kind"], "mods": ["tier"],
        "rule_changes": ["carried_by", "belongs_to", "rule"], "mod_weights": ["tier", "kind"], "currency_mods": ["currency", "kind", "group", "tier"], "sources": ["source"]}
STATUS = {"settled", "likely", "unsure"}
WEIGHT_STATUS = {"Craft of Exile", "borrowed", "placeholder", "guess", ""}
USES = {"item", "omen", "shard", "recipe", "item to craft", "no craft"}
CHANGES = ("set", "add", "narrow", "open", "remove", "replace", "add need", "boost")  # in the order they apply
STEPS = {
    "set rarity", "add mod", "remove mod", "mark mod", "replace mod", "reroll some", "reroll values", "offer mods", "convert mod", "raise tier", "lower tier",
    "add enchantment", "upgrade enchantment", "set quality", "change sockets", "fill socket", "replace rune", "return runes", "set state", "no change",
    "change gem", "make item", "change waystone", "change uses", "copy item", "replace item", "destroy item"}


class TableError(Exception):
    """A table names something that does not exist, or leaves out something it needs."""


def words(text):
    """The entries of a cell that holds a list."""
    return [w for w in text.split(SPLIT) if w]


def split_need(value):
    """'typed quality >= 1: it has no quality to spend' as what it looks at, the comparison, the value and the reason."""
    condition, _, reason = value.rpartition(": ")
    for op in (">=", "=", "in"):
        looks_at, found, wanted = condition.partition(f" {op} ")
        if found:
            return looks_at, op, wanted, reason
    raise TableError(f"cannot read the need {value!r}")


class Tables:
    """All tables of one patch, as lists of dicts, plus the lookups the checker needs."""

    def __init__(self, rows):
        self.rows = rows
        self._validate()
        self._index_mods()
        self._index_rules()

    def _index_mods(self):
        rows = self.rows
        self.currencies = {r["name"]: r for r in rows["currencies"]}
        self.kinds = {r["kind"]: r for r in rows["item_kinds"]}
        self.mods = {r["tier"]: {**r, "level": int(r["level"]), "families": frozenset(words(r["families"])), "tags": frozenset(words(r["tags"])),
                                 "blocks_tags": frozenset(words(r["blocks_tags"]))} for r in rows["mods"]}
        self._pools = defaultdict(lambda: defaultdict(list))
        for r in rows["mod_weights"]:
            if r["weight"] != "0":
                self._pools[r["kind"]][self.mods[r["tier"]]["pool"]].append(self.mods[r["tier"]])
        self._own = defaultdict(lambda: defaultdict(list))
        for r in rows["currency_mods"]:
            self._own[r["currency"], r["kind"]][r["group"]].append(self.mods[r["tier"]])

    def _index_rules(self):
        rows = self.rows
        self.steps, self.rules, self.changes = defaultdict(list), defaultdict(list), defaultdict(list)
        for r in rows["actions"]:
            self.steps[r["action"]].append(r)
        for steps in self.steps.values():
            steps.sort(key=lambda r: int(r["order"]))
        for r in rows["rules"]:
            for owner in words(r["belongs_to"]):
                self.rules[owner].append(r)
        for r in rows["rule_changes"]:
            self.changes[r["carried_by"]].append(r)

    @classmethod
    def load(cls, folder=None):
        """folder: one of data/, the newest patch unless you name another."""
        folder = Path(folder) if folder else sorted(p for p in DATA.iterdir() if p.is_dir())[-1]
        rows = {}
        for name, columns in COLUMNS.items():
            with open(folder / f"{name}.csv", newline="", encoding="utf-8") as f:
                reader = csv.DictReader(f)
                if reader.fieldnames != columns.split():
                    raise TableError(f"{name}.csv has columns {reader.fieldnames}, not {columns.split()}")
                rows[name] = list(reader)
        return cls(rows)

    def without(self, table, index):
        """The same tables with one row gone. Raises TableError when that leaves a hole."""
        less = copy(self)
        less.rows = {**self.rows, table: self.rows[table][:index] + self.rows[table][index + 1:]}
        less._validate()
        if table not in ("actions", "rules", "rule_changes", "sources"):
            less._index_mods()
        less._index_rules()
        return less

    def tags(self, kind):
        """Everything a currency can call this kind by."""
        row = self.kinds[kind]
        return {kind, row["like"], *words(row["tags"])} - {""}

    def pool(self, kind, name):
        """The tiers of one pool on a kind. Rune pools are the same on every kind."""
        return self._pools[self.kinds[kind]["like"] or kind][name] or self._pools["any"][name]

    def own_mods(self, currency, kind):
        """What an essence, alloy or emotion adds on a kind: one list of choices for each mod."""
        return list(self._own.get((currency, self.kinds[kind]["like"] or kind), {}).values())

    def weights(self, kind):
        """{tier: weight} of the normal pool. Refuses kinds whose weights are placeholders."""
        if self.kinds[kind]["real_weights"] != "yes":
            raise TableError(f"no odds for {kind}: {self.kinds[kind]['note']}")
        like = self.kinds[kind]["like"] or kind
        return {r["tier"]: int(r["weight"]) for r in self.rows["mod_weights"] if r["kind"] == like and self.mods[r["tier"]]["pool"] == "normal"}

    # ---- does it add up
    def _validate(self):
        rows, wrong = self.rows, []
        for table, key in KEYS.items():
            seen = set()
            for r in rows[table]:
                k = tuple(r[c] for c in key)
                if k in seen or not all(r[c] for c in key if c != "when"):
                    wrong.append(f"{table}: {k} is there twice, or has an empty key")
                seen.add(k)
        names = {t: {r[KEYS[t][0]] for r in rows[t]} for t in ("currencies", "item_kinds", "mods", "sources")}
        texts, actions = {r["text"] for r in rows["mods"]}, defaultdict(list)
        for r in rows["actions"]:
            actions[r["action"]].append(int(r["order"]))
        kind_words = {w for r in rows["item_kinds"] for w in [r["kind"], *words(r["tags"])]}
        rule_names, used = {(o, r["rule"]) for r in rows["rules"] for o in words(r["belongs_to"])}, set()

        def need(table, row, value, allowed, what):
            if value not in allowed:
                wrong.append(f"{table}: {' / '.join(row[c] for c in KEYS[table])}: unknown {what} {value!r}")
        for table in ("currencies", "actions", "rules", "rule_changes", "mod_weights"):
            for r in rows[table]:
                need(table, r, r["status"], WEIGHT_STATUS if table == "mod_weights" else STATUS, "status")
                for source in words(r["source"]) or ([""] if r["status"] else []):
                    need(table, r, source, names["sources"], "source")
                    used.add(source)
        for name in names["sources"] - used:
            wrong.append(f"sources: nothing uses {name}")
        for action, orders in actions.items():
            if sorted(orders) != list(range(1, len(orders) + 1)):
                wrong.append(f"actions: the steps of {action} are numbered {sorted(orders)}")
        called = {a for r in rows["currencies"] for a in words(r["action"])} | {r["value"] for r in rows["rule_changes"] if r["change"] == "replace"} | {"reveal", "reforge"}
        for action in set(actions) - called:
            wrong.append(f"actions: nothing uses {action}")
        for r in rows["currencies"]:
            need("currencies", r, r["use"], USES, "use")
            if (r["use"] == "item") != bool(r["action"]):
                wrong.append(f"currencies: {r['name']} needs an action exactly when it is used on an item")
            if r["use"] == "omen" and not any(c["carried_by"] == r["name"] for c in rows["rule_changes"]):
                wrong.append(f"currencies: {r['name']} is an omen that changes no rule")
            for a in words(r["action"]):
                need("currencies", r, a, actions, "action")
            for k in words(r["kinds"]):
                need("currencies", r, k, kind_words, "item kind")
            if r["use"] == "shard" or r["action"] == "fill socket" and r["becomes"]:
                need("currencies", r, r["becomes"], names["currencies"], "currency")
        for r in rows["actions"]:
            need("actions", r, r["step"], STEPS, "step")
            for k in words(r["kinds"]):
                need("actions", r, k, kind_words, "item kind")
        for r in rows["rules"]:
            for owner in words(r["belongs_to"]):
                need("rules", r, owner, {"shared", *actions}, "action")
            if r["op"] not in ("is", "in", "=", "<", "<=", ">=") or (r["op"] == "is") != (not r["looks_at"]):
                wrong.append(f"rules: {r['rule']}: op {r['op']!r} does not go with looking at {r['looks_at']!r}")
        for r in rows["rule_changes"]:
            need("rule_changes", r, r["change"], CHANGES, "change")
            need("rule_changes", r, r["carried_by"], names["currencies"] if r["carrier"] == "currency" else texts, r["carrier"])
            for owner in words(r["belongs_to"]):
                need("rule_changes", r, owner, {"shared", *actions}, "action")
                if r["change"] != "add need" and not {(owner, r["rule"]), ("shared", r["rule"])} & rule_names:
                    wrong.append(f"rule_changes: {r['carried_by']} changes {r['rule']!r}, which {owner} does not have")
            if r["change"] == "add need":
                split_need(r["value"])
            if r["change"] == "replace":
                need("rule_changes", r, r["value"], actions, "action")
        for r in rows["item_kinds"]:
            if r["like"]:
                need("item_kinds", r, r["like"], names["item_kinds"], "item kind")
        tiers, kinds = names["mods"], names["item_kinds"] | {"any"}
        for r in rows["mod_weights"]:
            if r["tier"] not in tiers or r["kind"] not in kinds:
                wrong.append(f"mod_weights: unknown tier or kind: {r['tier']}, {r['kind']}")
        for r in rows["currency_mods"]:
            if r["tier"] not in tiers or r["kind"] not in kinds or r["currency"] not in names["currencies"]:
                wrong.append(f"currency_mods: unknown name in {r}")
        weighed = {r["tier"] for r in rows["mod_weights"]} | {r["tier"] for r in rows["currency_mods"]} | {f"{r['tier']}+" for r in rows["mods"] if r["pool"] == "corruption"}
        for tier in tiers - weighed:
            wrong.append(f"mods: nothing uses {tier}")
        if wrong:
            raise TableError("\n".join(wrong[:20]) + (f"\nand {len(wrong) - 20} more" if len(wrong) > 20 else ""))

    def write_sqlite(self, path):
        """One SQLite table for each CSV. An existing file is replaced."""
        path = Path(path)
        path.unlink(missing_ok=True)
        db = sqlite3.connect(path)
        with db:
            for name, columns in COLUMNS.items():
                columns = columns.split()
                quoted = ", ".join(f'"{c}"' for c in columns)
                key = ", ".join(f'"{c}"' for c in KEYS[name])
                db.execute(f'CREATE TABLE "{name}" ({quoted}, PRIMARY KEY ({key}))')
                db.executemany(f'INSERT INTO "{name}" VALUES ({", ".join("?" * len(columns))})', [[r[c] for c in columns] for r in self.rows[name]])
        db.close()
        return path
