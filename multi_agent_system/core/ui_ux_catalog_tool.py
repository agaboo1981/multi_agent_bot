"""Read-only local design catalog search backed by vendored UI/UX Pro Max data files."""

from __future__ import annotations

import csv
import re
from pathlib import Path
from typing import Any

CATALOG_DIR = Path(__file__).resolve().parents[1] / "skills" / "vendor" / "ui-ux-pro-max" / "data"
MAX_ROWS_PER_CATEGORY = 4


def _tokenize(text: str) -> set[str]:
    return {t for t in re.findall(r"[a-z0-9]{3,}", text.lower())}


def _read_rows(path: Path) -> list[dict[str, str]]:
    try:
        with path.open("r", encoding="utf-8", newline="") as handle:
            reader = csv.DictReader(handle)
            return [dict(row) for row in reader if row]
    except OSError:
        return []


def search_design_catalog(query: str, category: str = "all", limit: int = 5) -> dict[str, Any]:
    """Search vendored design catalogs for styles, palettes, typography, and UX guidance."""
    clean_query = (query or "").strip()
    if not clean_query:
        raise ValueError("query must be a non-empty string")
    if not CATALOG_DIR.exists():
        return {
            "available": False,
            "reason": "Vendored UI/UX catalog data is not installed.",
            "results": [],
        }

    # Stack catalogs live in nested `stacks/` directories alongside the flat top-level catalogs.
    files = sorted(CATALOG_DIR.rglob("*.csv"))
    if category and category != "all":
        files = [f for f in files if category.lower() in f.stem.lower()]

    query_tokens = _tokenize(clean_query)
    scored: list[tuple[float, str, dict[str, str]]] = []
    for path in files:
        for row in _read_rows(path):
            haystack = " ".join(str(v) for v in row.values() if v)
            overlap = len(query_tokens & _tokenize(haystack))
            if clean_query.lower() in haystack.lower():
                overlap += 3
            if overlap <= 0:
                continue
            scored.append((float(overlap), path.stem, row))

    scored.sort(key=lambda item: (-item[0], item[1]))
    capped = max(1, min(int(limit), MAX_ROWS_PER_CATEGORY))
    results: list[dict[str, Any]] = []
    per_category: dict[str, int] = {}
    for score, stem, row in scored:
        if per_category.get(stem, 0) >= capped:
            continue
        per_category[stem] = per_category.get(stem, 0) + 1
        results.append(
            {
                "category": stem,
                "score": score,
                "entry": {k: str(v)[:600] for k, v in row.items() if v},
            }
        )
        if len(results) >= capped * max(1, len(files)):
            break

    return {
        "available": True,
        "query": clean_query,
        "category": category,
        "results": results,
    }
