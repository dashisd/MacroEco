"""Shared .env loader for the A-RARI scripts.

Both `arari.ingest` and `arari.scoring` read the repo-root `.env` (and a
sibling `.env` one level up) the same way: first value wins, quotes stripped.
"""

from __future__ import annotations

from pathlib import Path


def load_env(root: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    for name in (root / ".env", root.parent / ".env"):
        if not name.exists():
            continue
        for line in name.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            env.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    return env
