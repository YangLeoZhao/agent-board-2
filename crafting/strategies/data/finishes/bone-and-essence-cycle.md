For an item with two fractured mods on one side. A bone goes on that side's last place. A missed reveal is replaced by a cheap essence's mod instead of
cleared with Omen of Light, and the next bone replaces that mod, until the wanted one shows up. The fractured mods cannot be lost. Then the other
side is filled with Exalts and sold as it comes. The opening `forgemark-pair` makes such an item. Without two fractured mods on the side, the essence or the bone can take a good mod. It uses the
item's one crafted mod until the hit, so nothing else on the item can be crafted.

- `side`: prefix or suffix, the side with the two fractured mods.
- `omen`: Sinistral for prefix, Dextral for suffix.
- `bone`: the bone. A Preserved one is far cheaper than an Ancient one, which only adds mods from level 40 up.
- `take`: a choice, what to take from the reveal.
- `missing`: a whole condition, true while the wanted mod is not on the item, such as `spirit = 0`, or `flat = 2` when the fractured mods have that name too.
- `have`: a whole condition, true once it is, such as `spirit = 1`. It must be true after every reveal that took something from `take`.
- `essence`: a cheap Perfect Essence whose mod is on that side.
- `essence mod`: a name for the mod that essence adds. On a miss nothing of its type is taken, because the essence could not be used then.
- `other side`: the other side.
- `slam`: the Exalted Orb for the other side, any grade.
