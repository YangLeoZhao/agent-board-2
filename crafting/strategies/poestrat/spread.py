"""How one finished item can turn out: the chance that it makes a profit, and what an unlucky one costs.

The average cost of a strategy is exact, but one item can cost several times less or more. This works out the exact average,
variance and skew of what one base costs, for the bases that fail and for each result. An item is some failed bases and then
a good one. The number of failed bases is exact too. Only the shape of the cost around those numbers is an approximation, a
shifted gamma curve."""
import math
from collections import defaultdict
from dataclasses import dataclass

from poecalc.solve import _components

ORDER = 4              # powers of the cost that are followed: 1, cost, cost^2 / 2, cost^3 / 6
RARE = 1e-7            # longer rows of failed bases than this are left out
FLAT = .02             # with less skew than this the gamma curve is a normal one


@dataclass(frozen=True)
class Spread:
    profits: object  # the chance that one finished item makes a profit, or None without a price for every result
    half: float      # half of the items cost less than this
    dear: float      # one item in ten costs more than this


def _times(a, b):
    """The product of two series, cut off after the cube."""
    return [sum(a[j] * b[k - j] for j in range(k + 1)) for k in range(ORDER)]


def _power(cost):
    return [cost ** k / math.factorial(k) for k in range(ORDER)]


def _solver(rows):
    """Solve rows * x = b for several b, with the elimination done once."""
    n, swaps, rows = len(rows), [], [list(r) for r in rows]
    for c in range(n):
        pivot = max(range(c, n), key=lambda r: abs(rows[r][c]))
        rows[c], rows[pivot] = rows[pivot], rows[c]
        swaps.append(pivot)
        head = rows[c]
        filled = [j for j in range(c + 1, n) if head[j]]
        for row in rows[c + 1:]:
            if row[c]:
                k = row[c] = row[c] / head[c]
                for j in filled:
                    row[j] -= k * head[j]
        # the multipliers stay below the diagonal and move along with later swaps
    lower = [[(j, row[j]) for j in range(i) if row[j]] for i, row in enumerate(rows)]
    upper = [[(j, row[j]) for j in range(i + 1, n) if row[j]] for i, row in enumerate(rows)]

    def solve(b):
        b = list(b)
        for c, pivot in enumerate(swaps):
            b[c], b[pivot] = b[pivot], b[c]
        for i in range(n):
            b[i] -= sum(k * b[j] for j, k in lower[i])
        for i in reversed(range(n)):
            b[i] = (b[i] - sum(k * b[j] for j, k in upper[i])) / rows[i][i]
        return b
    return solve


def _ends(start, steps, price):
    """For each ending of one base: the sum over all ways there of chance * (1, cost, cost^2 / 2, cost^3 / 6)."""
    arrive, ends = defaultdict(lambda: [0.0] * ORDER), {}
    arrive[start][0] = 1.0
    for group in _components(start, steps):
        if steps[group[0]] is None:
            ends[group[0]] = arrive[group[0]]
            continue
        index, cost = {item: i for i, item in enumerate(group)}, [_power(sum(price[n] * a for n, a in steps[item].uses.items())) for item in group]
        inside = [[(index[r], float(p)) for r, p in steps[item].results.items() if r in index] for item in group]
        rows = [[float(i == j) for j in range(len(group))] for i in range(len(group))]
        for i, to in enumerate(inside):
            for j, p in to:
                rows[j][i] -= p
        solve, here, leave = _solver(rows), [[] for _ in group], [[] for _ in group]
        for k in range(ORDER):
            # what comes back into the loop already carries the lower powers of the clicks made in it
            earlier = [sum(cost[i][j] * here[i][k - j] for j in range(1, k + 1)) for i in range(len(group))]
            into = [arrive[item][k] for item in group]
            for i, to in enumerate(inside):
                for j, p in to:
                    into[j] += p * earlier[i]
            for i, x in enumerate(solve(into)):
                here[i].append(x)
                leave[i].append(x + earlier[i])
        for i, item in enumerate(group):
            for result, p in steps[item].results.items():
                if result not in index:
                    arrive[result] = [a + float(p) * x for a, x in zip(arrive[result], leave[i])]
    return ends


def _cumulants(series):
    """Chance, average, variance and third central moment. The last three add up when costs are added."""
    chance, a, b, c = series[0], series[1] / series[0], 2 * series[2] / series[0], 6 * series[3] / series[0]
    return chance, (a, max(b - a * a, 0.0), c - 3 * a * b + 2 * a ** 3)


def _gamma(k, x):
    """The chance that a gamma variable with shape k is below x."""
    if x <= 0:
        return 0.0
    front = math.exp(k * math.log(x) - x - math.lgamma(k))
    if x < k + 1:
        term = total = 1 / k
        n = k
        while term > total * 1e-12:
            n += 1
            term *= x / n
            total += term
        return front * total
    b, c = x + 1 - k, 1e300  # the continued fraction for the other side
    d = h = 1 / b
    for i in range(1, 10_000):
        a = -i * (i - k)
        b += 2
        d, c = 1 / (a * d + b), b + a / c
        h *= d * c
        if abs(d * c - 1) < 1e-12:
            break
    return 1 - front * h


def _below(x, average, variance, third):
    """The chance of a cost below x."""
    if variance <= 1e-9 * max(average * average, 1e-12):
        return float(average < x)
    sd = math.sqrt(variance)
    skew = third / sd ** 3
    if abs(skew) < FLAT:
        return math.erfc((average - x) / sd / math.sqrt(2)) / 2
    shape, z = 4 / skew ** 2, (x - average) / sd * math.copysign(1, skew)
    chance = _gamma(shape, shape + z * math.sqrt(shape))
    return chance if skew > 0 else 1 - chance


def spread(start, steps, prices):
    """steps: the next Step of every item, as Player.play leaves them in `moves`."""
    ends = _ends(start, steps, prices.currency)
    one = _power(prices.base)
    good = {end[1]: _cumulants(_times(series, one)) for end, series in ends.items() if end[0] == "done" and series[0] > 0}
    failed = [series for end, series in ends.items() if end[0] != "done" and series[0] > 0]
    fail, lost = 0.0, (0.0, 0.0, 0.0)
    if failed:
        fail, lost = _cumulants(_times([sum(s) for s in zip(*failed)], _power(prices.base - prices.scrap)))
    rows = range(1 + (math.ceil(math.log(RARE) / math.log(fail)) if fail else 0))

    def below(x, results=good):
        """The chance to end in one of these results at a cost below x; x can differ by result."""
        return sum(fail ** n * chance * _below(x[name] if isinstance(x, dict) else x, *(c + n * f for c, f in zip(own, lost)))
                   for name, (chance, own) in results.items() for n in rows)

    def level(share):
        low, high = 0.0, prices.base + 1
        while below(high) < share:
            high *= 2
        for _ in range(40):
            middle = (low + high) / 2
            low, high = (middle, high) if below(middle) < share else (low, middle)
        return high
    return Spread(below(prices.sales) if all(name in prices.sales for name in good) else None, level(.5), level(.9))
