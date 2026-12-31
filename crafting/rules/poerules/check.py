"""Can this currency be used on this item, with these omens? One checker for all of them; it knows step words, never names of currencies.

A click is allowed when every rule holds and every step can be done, whichever way the dice fall.
The answer is "unsure" when only something nobody could settle stands in the way.
"""
from collections import Counter, defaultdict
from dataclasses import dataclass

from .tables import CHANGES, TableError, split_need, words

SIDES = ("prefix", "suffix")
WORST = {"settled": 0, "likely": 1, "unsure": 2}


@dataclass(frozen=True)
class Mod:
    """tier is a name from the mods table, or empty for a mod that is not known yet; then side says where it sits."""
    tier: str = ""
    marks: frozenset = frozenset()  # fractured, desecrated, crafted, forgemark, bloodmark, upgrading
    side: str = ""


@dataclass(frozen=True)
class Item:
    kind: str
    level: int
    rarity: str = "normal"
    mods: tuple = ()
    quality: int = 0
    quality_type: str = ""
    sockets: int = 0
    augments: tuple = ()
    enchants: tuple = ()
    corrupted: int = 0      # 2 is twice corrupted
    states: frozenset = frozenset()  # mirrored, sanctified
    gem_level: int = 0


@dataclass(frozen=True)
class Verdict:
    answer: str      # yes, no or unsure
    reasons: tuple   # (text, status, rule or step) of everything in the way
    action: str = ""
    results: tuple = ()  # what can come out, for a click that can end in different ways

    def __bool__(self):
        return self.answer == "yes"

    def __str__(self):
        return self.answer + "".join(f"\n  {text}" + (f" ({status})" if status != "settled" else "") for text, status, _ in self.reasons)


class Blocked(Exception):
    """A step that cannot be done."""

    def __init__(self, text="", status="settled"):
        self.text, self.status = text, status


class Checker:
    def __init__(self, tables):
        self.t = tables

    def currency(self, use):
        """A bench such as reveal or reforge counts as a currency without settings."""
        return self.t.currencies.get(use) or defaultdict(str, name=use, action=use, use="item")

    def click(self, item, use, omens=(), action=None):
        """The rules and steps of one click, to look at. `action` is needed only for currencies with two."""
        currency = self.currency(use)
        return Click(self.t, item, currency, action or words(currency["action"])[0], omens, None, None)

    def check(self, item, use, omens=(), pick=None, replacing=None):
        """use: a currency, or the action of a bench: reveal, reforge. item: None for a click that makes one.
        pick: the mod the player points at. replacing: the augment a rune pushes out."""
        t = self.t
        for name in (use, *omens):
            if name not in t.currencies and name not in t.steps:
                raise TableError(f"no currency called {name!r}")
        currency = self.currency(use)
        if currency["use"] != "item":
            text = "it changes the next click of another currency" if currency["use"] == "omen" else f"it is not used on an item{': ' * bool(currency['note'])}{currency['note']}"
            return Verdict("no", ((text, "settled", "use"),))
        verdicts = [Click(t, item, currency, action, omens, pick, replacing).verdict() for action in words(currency["action"])]
        order = {"yes": 0, "unsure": 1, "no": 2}
        return min(verdicts, key=lambda v: (order[v.answer], any(r[2] in ("item kind", "nothing to click on") for r in v.reasons)))


class Click:
    """One currency on one item, with the rules as they stand after every change."""

    def __init__(self, tables, item, currency, action, omens, pick, replacing):
        self.t, self.item, self.currency, self.action, self.pick, self.replacing = tables, item, currency, action, pick, replacing
        self.kind = tables.tags(item.kind) if item else set()
        self.omens, self.blocks, self.needs, self.torn = omens, [], [], False
        rules = {r["rule"]: r for r in tables.rules["shared"] if self._applies(r)}
        for r in tables.rules[action]:  # an action's own rule takes the place of the shared one, also where its `when` rules it out
            rules.pop(r["rule"], None)
        rules.update({r["rule"]: r for r in tables.rules[action] if self._applies(r)})
        self.rules = {name: dict(r) for name, r in rules.items()}
        for name in ("add which", "remove which", "remove how many", "add how many", "replaceable"):
            if name in self.rules:
                self.rules[name]["filters"] = [f.strip() for f in self.rules[name]["value"].split(",")]
        self._change()

    def _applies(self, rule):
        """`when` names a setting the currency must have, or 'lord' for a rule that only counts with a lord omen."""
        if rule["when"] == "lord":
            return any(c["value"].startswith("lord:") for o in self.omens for c in self.t.changes[o])
        return not rule["when"] or bool(self.currency[rule["when"]])

    # ---- changes, from omens and from what is on the item
    def _change(self):
        changes = []
        for omen in self.omens:
            mine = [c for c in self.t.changes[omen] if self.action in words(c["belongs_to"])]
            if self.t.currencies[omen]["use"] != "omen" or not mine:
                self.blocks.append((f"{omen} does nothing here", "settled", "omen"))
            changes += [(c, None) for c in mine]
        if self.item:
            carried = [(a, None) for a in self.item.augments] + [(self.t.mods[m.tier]["text"], m) for m in self.item.mods if m.tier]
            changes += [(c, mod) for name, mod in carried for c in self.t.changes[name]
                        if c["lasts"] == "while on the item" and {self.action, "shared"} & set(words(c["belongs_to"]))]
        changes.sort(key=lambda c: CHANGES.index(c[0]["change"]))
        was_set, sides = {}, defaultdict(set)
        for change, mod in changes:
            how, value, name = change["change"], change["value"], change["rule"]
            if how == "add need":
                self.needs.append(change)
                continue
            rule = self.rules.get(name)
            if rule is None:
                continue
            if how == "set":
                if was_set.setdefault(name, value) != value:
                    self.blocks.append((f"two omens set {name!r} to different numbers, and no source says which wins", "unsure", name))
                rule["value"] = value
            elif how == "add":
                rule["value"] = f"{rule['value']} + {value}"
            elif how == "narrow":
                filters = rule.setdefault("filters", [])
                filters.append(mod if value == "itself" else value)
                side = value.removeprefix("most ") if isinstance(value, str) else ""
                if side in SIDES:
                    sides[name].add(side)
                    if len(sides[name]) > 1:
                        self.torn = True
                        self.blocks.append((f"two omens pull {name!r} to opposite sides, and no source says what happens", "unsure", name))
            elif how == "open":
                rule["value"] += f"; {value}"
            elif how in ("remove", "replace"):
                rule.setdefault(how, []).append(value)
            elif how == "boost":
                rule["value"] += f", {value}"
            rule["status"] = max(rule["status"], change["status"], key=WORST.get)

    def value(self, name):
        return self.rules[name]["value"]

    def number(self, name):
        """A rule's number, after everything added to it."""
        total = 0
        for part in self.value(name).split(" + "):
            if part == "item_kinds":
                row, side = self.t.kinds[self.item.kind], {"prefixes allowed": "prefixes", "suffixes allowed": "suffixes"}.get(name)
                part = row["sockets"] if not side else row.get(f"{self.item.rarity}_{side}", "")
            total += int(part or 0)
        return total

    def _fact(self, looks_at):
        item = self.item
        if looks_at == "item":
            return int(item is not None)
        if looks_at.startswith("mods: "):
            return sum(self._fits(m, looks_at[6:].split(", ")) for m in item.mods)
        own = [m for group in self.t.own_mods(self.currency["name"], item.kind) for m in group] if looks_at.startswith("own mod") else []
        taken = self._families(item.mods)
        return {
            "rarity": lambda: {item.rarity}, "kind": lambda: self.kind, "item level": lambda: item.level, "corrupted": lambda: item.corrupted,
            "mirrored": lambda: int("mirrored" in item.states), "sanctified": lambda: int("sanctified" in item.states),
            "quality": lambda: item.quality, "typed quality": lambda: item.quality if item.quality_type else 0,
            "quality of this type": lambda: item.quality if item.quality_type == self.currency["quality_type"] else 0,
            "quality above maximum": lambda: item.quality - self.number("maximum quality"),
            "sockets": lambda: item.sockets, "gem level": lambda: item.gem_level,
            "own mods": lambda: len(own), "own mods not on the item": lambda: sum(not m["families"] & taken for m in own),
            "own mod level": lambda: min((m["level"] for m in own), default=0),
        }[looks_at]()

    def _holds(self, looks_at, op, value):
        if value.startswith("$"):
            value = self.currency[value[1:]]
        elif value.startswith("@"):
            value = self.number(value[1:])
        elif value.startswith("#"):
            value = self._fact(value[1:])
        fact = self._fact(looks_at)
        if op == "in":
            return bool(fact & set(words(value)))
        value = int(value)
        return {"=": fact == value, "<": fact < value, "<=": fact <= value, ">=": fact >= value}[op]

    # ---- the answer
    def verdict(self):
        blocks, results = list(self.blocks), ()
        if self.item is None and "nothing to click on" not in self.rules:
            return Verdict("no", (("there is no item", "settled", "item"),), self.action)
        for name, rule in self.rules.items():
            if rule["op"] != "is" and (self.item or rule["looks_at"] == "item") and not self._holds(rule["looks_at"], rule["op"], rule["value"]):
                blocks.append((rule["reason"], rule["status"], name))
        for need in self.needs:
            looks_at, op, value, reason = split_need(need["value"])
            if not self._holds(looks_at, op, value):
                blocks.append((reason, need["status"], need["rule"]))
        if self.item and not self.torn and all(b[1] == "unsure" for b in blocks):
            try:
                results = self._run()
            except Blocked as e:
                blocks.append((e.text, e.status, "step"))
        answer = "yes" if not blocks else "unsure" if all(b[1] == "unsure" for b in blocks) else "no"
        return Verdict(answer, tuple(blocks), self.action, results)

    def plan(self):
        """What the click does once every change is in: [(result, step, what, mark, how many, which)]. Empty results always happen."""
        rule = self.rules["results"]
        out = []
        for s in self.t.steps[rule.get("replace", [self.action])[0]]:
            if (not s["kinds"] or self.kind & set(words(s["kinds"]))) and s["result"] not in rule.get("remove", ()):
                verb = {"add mod": "add", "remove mod": "remove"}.get(s["step"])
                which = tuple(f if isinstance(f, str) else "itself" for f in self.rules[f"{verb} which"]["filters"]) if verb else ()
                out.append((s["result"], s["step"], s["what"], s["mark"], self.value(f"{verb} how many") if verb else "", which))
        return out

    def settings(self):
        """Every rule of this click that is a number or a choice, after the changes."""
        return {name: (r["value"], tuple(str(f) for f in r.get("filters", ()))) for name, r in self.rules.items() if r["op"] == "is"}

    def _run(self):
        """Do the steps on every item they can lead to. Returns the results that are possible."""
        rule = self.rules["results"]
        action = rule.get("replace", [self.action])[0]
        steps = [s for s in self.t.steps[action] if not s["kinds"] or self.kind & set(words(s["kinds"]))]
        always = [s for s in steps if not s["result"]]
        branches = {None: [self.item.mods]}
        for step in always:
            branches = self._do(step, branches)
        names = [n for n in dict.fromkeys(s["result"] for s in steps if s["result"]) if n not in rule.get("remove", ())]
        possible, last = [], Blocked("nothing can come of it", rule["status"])
        for name in names:
            try:
                after = branches
                for step in steps:
                    if step["result"] == name:
                        after = self._do(step, after)
                possible.append(name)
            except Blocked as e:
                last = e
        if any(s["result"] for s in steps) and not possible:
            raise last
        return tuple(possible)

    def _do(self, step, branches):
        """branches: {the mod the currency is adding, when it has a choice: every list of mods it can lead to}."""
        work = getattr(self, "_" + step["step"].replace(" ", "_"), None)
        if work is None:  # a step that can always be done
            return branches
        try:
            return work(step, branches)
        except Blocked as e:
            raise Blocked(e.text or step["refusal"] or step["step"], max(e.status, step["status"] if step["status"] == "unsure" else "settled", key=WORST.get)) from None

    # ---- looking at mods
    def side(self, mod):
        return self.t.mods[mod.tier]["side"] if mod.tier else mod.side

    def _families(self, mods):
        return frozenset().union(*(self.t.mods[m.tier]["families"] for m in mods if m.tier))

    def _fits(self, mod, filters):
        for f in filters:
            if isinstance(f, Mod):
                ok = mod == f
            elif f in ("any", "lowest level"):
                ok = True
            elif f in SIDES:
                ok = self.side(mod) == f
            elif f == "named":
                ok = bool(mod.tier)
            elif f == "not named":
                ok = not mod.tier
            elif f.startswith("not "):
                ok = f[4:] not in mod.marks
            else:
                ok = f in mod.marks
            if not ok:
                return False
        return True

    def _removable(self, mods, extra=()):
        filters = [*self.rules["remove which"]["filters"], *extra]
        found = [m for m in mods if self._fits(m, filters)]
        if "lowest level" in filters:
            level = {m: self.t.mods[m.tier]["level"] if m.tier else self.number("level of an unrevealed mod") for m in found}
            found = [m for m in found if level[m] == min(level.values())]
        return found

    def _open(self, mods, side, rarity=None):
        """Free slots on a side. Changes that sit on the item count for as long as they are on it, so ones just removed do not."""
        gone = Counter(self.item.mods) - Counter(mods)
        lost = sum(int(c["value"]) for m in gone if m.tier for c in self.t.changes[self.t.mods[m.tier]["text"]] if c["rule"] == f"{side}es allowed")
        return self.number(f"{side}es allowed") - lost - sum(self.side(m) == side for m in mods)

    # ---- steps that can fail
    def _set_rarity(self, step, branches):
        if step["what"] != "unique" and self.t.kinds[self.item.kind].get(f"{step['what']}_prefixes") == "":
            raise Blocked
        self.item = Item(**{**self.item.__dict__, "rarity": step["what"]})
        return branches

    def _remove_mod(self, step, branches):
        count, what = self.value("remove how many"), step["what"]
        if what in ("all that can be",) or count == "all":
            return {k: [tuple(m for m in mods if not self._fits(m, self.rules["remove which"]["filters"])) for mods in lists] for k, lists in branches.items()}
        mark = next((f for f in self.rules["remove which"]["filters"] if isinstance(f, Mod)), None)
        if mark:  # a mod that says a currency always takes its place
            if any(f in SIDES and f != self.side(mark) for f in self.rules["add which"]["filters"]):
                raise Blocked(f"the mod it takes the place of is a {self.side(mark)}, and no source says whether an omen can move it", "unsure")
            self.rules["add which"]["filters"].append(self.side(mark))
        out = {}
        for key, lists in branches.items():
            for mods in lists:
                if what == "to make room":
                    out.update(self._make_room(mods))
                    continue
                if what == "only when full" and not mark and any(self._open(mods, s) > 0 for s in self._sides()):
                    out.setdefault(key, []).append(mods)
                    continue
                extra = self._sides() if what == "only when full" and len(self._sides()) == 1 and not mark else []
                out.setdefault(key, []).extend(self._take(mods, int(count), extra))
        if not out:
            raise Blocked
        return out

    def _take(self, mods, count, extra=()):
        """Every way to lose `count` mods, one after the other."""
        lists = [mods]
        for n in range(count):
            shorter = set()
            for left in lists:
                options = self._removable(left, extra)
                if not options:
                    raise Blocked(self.rules["full number needed"]["reason"], self.rules["full number needed"]["status"]) if n else Blocked()
                shorter |= {self._less(left, m) for m in options}
            lists = list(shorter)
        return lists

    @staticmethod
    def _less(mods, mod):
        i = mods.index(mod)
        return mods[:i] + mods[i + 1:]

    def _make_room(self, mods):
        """For a currency that adds its own mod: a full side loses one of its own, unless an omen names the side."""
        out = {}
        for n, new in enumerate(self._own_choices(mods)):
            named = [f for f in self.rules["remove which"]["filters"] if f in SIDES]
            extra = [] if named or self._open(mods, new["side"]) > 0 else [new["side"]]
            options = self._removable(mods, extra)
            if options:
                out[n, new["tier"]] = [self._less(mods, m) for m in options]
        return out

    def _own_choices(self, mods):
        taken = self._families(mods)
        return [m for group in self.t.own_mods(self.currency["name"], self.item.kind) for m in group if not m["families"] & taken]

    def _sides(self):
        """The sides a new mod may land on."""
        named = [f for f in self.rules["add which"]["filters"] if f in SIDES]
        return [s for s in SIDES if all(f == s for f in named)]

    def _add_mod(self, step, branches):
        what = step["what"]
        if what == "own":
            if None in branches:
                branches = {(n, m["tier"]): lists for lists in [branches[None]] for n, m in enumerate(self._own_choices(lists[0]))}
            out = {k: lists for k, lists in branches.items() if all(self._open(mods, self.t.mods[k[1]]["side"]) > 0 for mods in lists)}
            if not out:
                raise Blocked
            return out
        for lists in branches.values():
            for mods in lists:
                if what.startswith("hidden"):
                    if not any(self._open(mods, s) > 0 for s in self._sides()):
                        raise Blocked
                    continue
                count = self.value("add how many")
                count = len(self.item.mods) - len(mods) if count == "as removed" else int(count)
                room = {s: 99 if "past the limit" in what else max(0, self._open(mods, s)) for s in self._sides()}
                fits = {s: self._addable(mods, s) for s in room if room[s]}
                found = sum(min(room[s], len(fits[s])) for s in fits)
                if count == 2 and found > 1:  # the first can shut out every second one, on kinds whose mods block tags
                    firsts = [m for s in fits for m in fits[s].values() if m["blocks_tags"]]
                    found = min([found] + [1 + any(self._addable((*mods, Mod(m["tier"])), s) for s in room if room[s] > (s == m["side"])) for m in firsts])
                if found < count:
                    raise Blocked(self.rules["full number needed"]["reason"], self.rules["full number needed"]["status"]) if found else Blocked()
        return branches

    def _addable(self, mods, side):
        """{family: a tier} of the mods that can roll on a side. A family keeps its top tier whatever the minimum, so the minimum never empties one."""
        filters = self.rules["add which"]["filters"]
        taken, shut = self._families(mods), {t for m in mods if m.tier for t in self.t.mods[m.tier]["blocks_tags"]}
        shared = {t for m in mods if m.tier for t in self.t.mods[m.tier]["tags"]} - {"drop"} if "shares tag" in filters else None
        without = [f[8:] for f in filters if f.startswith("without ")]
        found = {}
        for pool in words(self.value("mods that can appear")):
            for m in self.t.pool(self.item.kind, pool):
                if m["side"] == side and m["level"] <= self.item.level and not m["families"] & taken and not any(w in m["text"] for w in without) \
                        and (not m["tags"] & shut or m["ignores_tag_blocks"]) and (not shared or m["tags"] & shared):
                    found[m["families"]] = m
        return found

    def _mark_mod(self, step, branches):
        """The player or the dice point at one mod."""
        options = self._removable(self.item.mods)
        if not options or self.pick is not None and self.pick not in options:
            raise Blocked
        return branches

    def _replace_mod(self, step, branches):
        if step["what"] == "one you pick":
            return self._mark_mod(step, branches)
        if step["what"].startswith("each mark") and not any({"forgemark", "bloodmark", "upgrading"} & m.marks for m in self.item.mods):
            raise Blocked
        return branches

    def _offer_mods(self, step, branches):
        if not any("desecrated" in m.marks and not m.tier for m in self.item.mods):
            raise Blocked
        return branches

    def _reroll_some(self, step, branches):
        if not self._removable(self.item.mods):
            raise Blocked
        return branches

    def _lower_tier(self, step, branches):
        if not self.item.mods:
            raise Blocked
        return branches

    def _convert_mod(self, step, branches):
        """Resistances to one element, for the elements this currency turns. Weapon damage may have nothing to turn; that is allowed."""
        if step["what"] == "one resistance":
            kinds, wanted = {f"{e}_resistance" for e in ("fire", "cold", "lightning", "chaos")}, {f"{e}_resistance" for e in words(self.currency["converts"])}
            turns = [self.t.mods[m.tier]["tags"] & kinds for m in self.item.mods if m.tier and "fractured" not in m.marks]
            if not any(len(found) == 1 and found <= wanted for found in turns):  # a mod of several resistances stays as it is
                raise Blocked
        return branches

    def _add_enchantment(self, step, branches):
        taken = frozenset().union(*(self.t.mods[e.rstrip("+")]["families"] for e in self.item.enchants))
        if not any(m["level"] <= self.item.level and not m["families"] & taken for m in self.t.pool(self.item.kind, "corruption")):
            raise Blocked
        return branches

    def _upgrade_enchantment(self, step, branches):
        if not any(f"{e}+" in self.t.mods for e in self.item.enchants):
            raise Blocked
        return branches

    def _loose(self):
        """Augments that can come out again."""
        return [a for a in self.item.augments if not self.t.currencies[a]["socket_bound"]]

    def _fill_socket(self, step, branches):
        """A free socket, or one whose augment can be pushed out. The limit counts what stays in."""
        held, group = list(self.item.augments), self.currency["limit_group"]
        options = [held] if len(held) < self.item.sockets and self.replacing is None else []
        for old in self._loose() if self.replacing is None else [a for a in self._loose() if a == self.replacing][:1]:
            rest = list(held)
            rest.remove(old)
            options.append(rest)
        if not options:
            raise Blocked
        allowed = self.number("one of each limit group")
        if group and all(sum(self.t.currencies[a]["limit_group"] == group for a in rest) >= allowed for rest in options):
            raise Blocked(f"only one of these fits on an item: {group}")
        return branches

    def _return_runes(self, step, branches):
        if not self._loose():
            raise Blocked
        return branches

    def _replace_rune(self, step, branches):
        if not any(self.t.currencies[a]["becomes"] for a in self.item.augments):
            raise Blocked
        return branches
