# Rules for the crafting tools

These tools are apart from the factory: no spec in `spec/` covers them.

- Rules first. A crafting rule changes in `rules/data/`, with its source, before any code changes. Never weaken a rule or a test to get a pass.
- Deterministic. `calculator/`, `rules/` and `strategies/` use no network, clock or random numbers.
- Prices are dated files. Add a new file and never edit an old one. A strategy never holds a price or a chance.
- Guesses live in `calculator/data/assumptions.json` with a reason. Do not change one without Leo.
- Refuse rather than invent. Item kinds without real mod weights, such as daggers, axes and jewels, stay refused.
- Never contact the trade site from a test or a build. The monitor shares Leo's request limit, so its pace and number of searches stay as they are.
- Path of Exile 2 only. Path of Exile 1 has different currencies.
- Test with `python3 -m unittest` in each of `calculator/`, `rules/`, `strategies/` and `tests/` that the change can affect.
