"""Crafting strategies as plain tables, played click by click with exact odds. See README.md."""
import sys
from pathlib import Path

HOME = Path(__file__).resolve().parent.parent
for _name in ("calculator", "rules"):  # the two folders beside this one
    _path = HOME.parent / _name
    if not _path.is_dir():
        raise ImportError(f"{_name}/ must sit beside {HOME.name}/, nothing at {_path}")
    if str(_path) not in sys.path:
        sys.path.append(str(_path))
