For an item that misses one good mod and has a place open on that side. A bone goes there, with Omen of Abyssal Echoes on the reveal, and Omen of Light
takes off a miss, until the wanted mod shows. Then Exalts fill what is still open and the item is sold as it comes.

- `side`: prefix or suffix, the side of the missing mod. It needs an open place, and no mod on it may be in the way.
- `omen`: Sinistral for prefix, Dextral for suffix.
- `bone`: the bone, Ancient or Preserved.
- `take`: a choice, what to take from the reveal.
- `missing`: a whole condition, true while the wanted mod is not on the item, such as `spirit = 0`, or `flat < 3` for a third mod of one name. It must be
  false after every reveal that took something from `take`, and true after every other one.
- `slam`: the Exalted Orb that fills the item, any grade.
