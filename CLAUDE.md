# Instructions for agents

Read DESIGN.md. `spec/*.tla` is the source of truth for every state transition.

- Change the spec first and run `scripts/tlc.sh`, then change the code. Conformance must pass.
- Never weaken an invariant, drop a config, or edit an `expect:` line to make CI pass.
- Stay within `scripts/text-budget.sh`. Detail belongs in specs and code, not prose.
- In a build, run `npm ci`, then `npm test -- --changed` (type check and affected tests); CI runs the full suite.
