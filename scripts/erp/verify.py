"""Sanity checks for public/data/erp-index.json."""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
PATH = ROOT / "public" / "data" / "erp-index.json"


def main() -> None:
    payload = json.loads(PATH.read_text(encoding="utf-8"))
    assert payload["indices"], "no ERP indices"
    for index in payload["indices"]:
        h = pd.DataFrame(index["history"])
        assert len(h) > 100, f"{index['name']}: too few rows"
        assert h["d"].is_monotonic_increasing and h["d"].is_unique, f"{index['name']}: bad dates"
        assert index["latest"]["d"] == h["d"].iloc[-1], f"{index['name']}: latest mismatch"

        # Recompute the spec's trigger from the serialized ERP series.
        erp = pd.Series(h["erp"].astype(float))
        ema = erp.ewm(span=500, adjust=False, min_periods=1).mean()
        sd = erp.rolling(500, min_periods=500).std(ddof=0)
        z = (erp - ema) / sd.replace(0, np.nan)
        diff = np.nanmax(np.abs(z.to_numpy() - h["z"].astype(float).to_numpy()))
        assert diff < 0.03, f"{index['name']}: z mismatch {diff}"

        zs = h["z"].astype(float)
        expected_status = np.where(zs > 1.5, "high", np.where(zs < -1.5, "low", "neutral"))
        mask = zs.notna().to_numpy()
        ok = (expected_status[mask] == h["status"].astype(str).to_numpy()[mask]).all()
        assert ok, f"{index['name']}: trigger status mismatch"

        latest = index["latest"]
        assert abs((latest["ey"] - latest["rf"]) - latest["erp"]) < 0.02, f"{index['name']}: ERP identity failed"
        if index["id"] == "csi300":
            assert abs((latest["roe_median"] / latest["pb"]) - latest["ey"]) < 0.03, "csi300 EY identity failed"
        assert latest["status"] in {"high", "neutral", "low"}, f"{index['name']}: latest not warmed up"
        print(
            f"OK {index['name']}: rows={len(h)} z_diff={diff:.4f} "
            f"latest={latest['d']} erp={latest['erp']:.2f}% z={latest['z']:+.2f} "
            f"status={latest['status']}"
        )


if __name__ == "__main__":
    main()

