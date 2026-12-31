# agent-board-2

Software factory v2: core loop, TLA+-verified state machines. A ticket goes from
approval to a merged pull request, and TLC checks the specs in CI.

- [DESIGN.md](DESIGN.md): the design.
- [spec/](spec/): the TLA+ specs, the source of truth for every state transition.
- [research/](research/): background studies, the technical design and the setup notes.
- [crafting/](crafting/): Path of Exile 2 crafting tools in Python, kept here so the factory can work on them.

Check the specs (needs Java 11 or later):

    scripts/fetch-tlc.sh && scripts/tlc.sh
