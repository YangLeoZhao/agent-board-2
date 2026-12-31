"""Follow a crafting plan to the end: exact expected cost, currency used and results, loops included."""
from collections import defaultdict
from dataclasses import dataclass


class PlanError(Exception):
    """The plan cannot finish, or is too large to solve."""


@dataclass(frozen=True)
class Step:
    """One click: what it is called, what it uses ({name: amount}) and where the item can end up."""
    name: str
    uses: dict
    results: dict


@dataclass
class Result:
    outcomes: dict  # finished item -> probability
    clicks: dict    # step name -> expected number of times
    uses: dict      # currency -> expected amount

    def cost(self, prices):
        return sum(amount * prices[name] for name, amount in self.uses.items())

    def chance(self, wanted):
        return sum(p for item, p in self.outcomes.items() if wanted(item))


def solve(start, plan, max_states=5000, max_loop=None):
    """`plan(item)` returns the next Step, or None when the item is finished.
    max_loop: give up when more items than this lead back to each other, since the time grows with the cube."""
    steps, todo = {}, [start]
    while todo:
        item = todo.pop()
        if item in steps:
            continue
        steps[item] = plan(item)
        if len(steps) > max_states:
            raise PlanError(f"more than {max_states} different items; merge the ones the plan treats alike")
        if steps[item]:
            todo.extend(r for r in steps[item].results if r not in steps)

    visits = defaultdict(float, {start: 1.0})
    for group in _components(start, steps):
        if max_loop and len(group) > max_loop:
            raise PlanError(f"a loop of {len(group)} different items, more than {max_loop}")
        _settle(group, steps, visits)

    outcomes, clicks, uses = {}, defaultdict(float), defaultdict(float)
    for item, times in visits.items():
        if steps[item] is None:
            outcomes[item] = times
            continue
        clicks[steps[item].name] += times
        for name, amount in steps[item].uses.items():
            uses[name] += times * amount
    if abs(sum(outcomes.values()) - 1) > 1e-6:
        raise PlanError(f"probabilities add up to {sum(outcomes.values())}, not 1")
    return Result(outcomes, dict(clicks), dict(uses))


def _settle(group, steps, visits):
    """Expected visits to each item of one loop, then pass them on to the items after it."""
    index = {item: i for i, item in enumerate(group)}
    n = len(group)
    if steps[group[0]] is None:
        return
    rows = [[float(i == j) for j in range(n)] + [visits[item]] for i, item in enumerate(group)]
    for item in group:
        for result, p in steps[item].results.items():
            if result in index:
                rows[index[result]][index[item]] -= float(p)
    for item, times in zip(group, _gauss(rows)):
        visits[item] = times
        for result, p in steps[item].results.items():
            if result not in index:
                visits[result] += times * float(p)


def _gauss(rows):
    n = len(rows)
    for c in range(n):
        pivot = max(range(c, n), key=lambda r: abs(rows[r][c]))
        if abs(rows[pivot][c]) < 1e-12:
            raise PlanError("the plan has a loop it can never leave")
        rows[c], rows[pivot] = rows[pivot], rows[c]
        head = rows[c]
        for r in range(c + 1, n):
            k = rows[r][c] / head[c]
            if k:
                rows[r] = [x - k * y for x, y in zip(rows[r], head)]
    x = [0.0] * n
    for r in reversed(range(n)):
        x[r] = (rows[r][n] - sum(rows[r][c] * x[c] for c in range(r + 1, n))) / rows[r][r]
    return x


def _components(start, steps):
    """Groups of items that can reach each other (Tarjan), ordered so each group comes before what follows it."""
    order, low, stack, on_stack, found = {}, {}, [], set(), []
    work = [(start, None)]
    while work:
        item, successors = work.pop()
        if successors is None:
            order[item] = low[item] = len(order)
            stack.append(item)
            on_stack.add(item)
            successors = iter(steps[item].results if steps[item] else ())
        for nxt in successors:
            if nxt not in order:
                work += [(item, successors), (nxt, None)]
                break
            if nxt in on_stack:
                low[item] = min(low[item], order[nxt])
        else:
            if low[item] == order[item]:
                group = []
                while not group or group[-1] != item:
                    group.append(stack.pop())
                    on_stack.discard(group[-1])
                found.append(group)
            if work:
                parent = work[-1][0]
                low[parent] = min(low[parent], low[item])
    return reversed(found)
