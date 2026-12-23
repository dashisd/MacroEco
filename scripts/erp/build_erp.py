"""Build the CSI 300 / CSI 500 Equity Risk Premium (ERP) index.

Methodology (from the supplied research specs):
- CSI 300: daily PB with the median ROE of the last 12 reported quarters,
  EY_smooth = ROE_median / PB, ERP = EY_smooth - China 10Y government yield.
  Recommended rolling context window: 5 years (about 1,250 sessions).
- CSI 500: cyclical-adjusted earnings yield = mean(E over past 3 years) /
  current total market cap, ERP = EY_cycle - China 10Y government yield.
  Recommended rolling context window: 3 years (about 750 sessions).
- Trigger: ERP_Z = (ERP - EMA500(ERP)) / Std500(ERP); Z > +1.5 is the
  high-odds observation pool, Z < -1.5 is the low-odds warning pool.

The script caches every upstream extract under data/erp/cache.  Run with
`--refresh` to refresh the cache; without it, the cached extract is rebuilt.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import math
import re
import time
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import requests

ROOT = Path(__file__).resolve().parents[2]
CACHE_DIR = ROOT / "data" / "erp" / "cache"
OUT_PATH = ROOT / "public" / "data" / "erp-index.json"
BOND_CACHE = CACHE_DIR / "rate.cgb10y.json"

START = dt.date(2005, 1, 1)
END = dt.date.today()
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

INDICES = {
    "csi300": {
        "id": "csi300",
        "code": "000300",
        "legu": "000300.SH",
        "name": "沪深300",
        "en": "CSI 300",
        "style": "大盘价值、金融与核心资产",
        "proxy": "ROE 12Q 中位数 / PB",
        "window": 1250,
        "window_label": "5年",
        "kind": "roe_pb",
    },
    "csi500": {
        "id": "csi500",
        "code": "000905",
        "legu": "000905.SH",
        "name": "中证500",
        "en": "CSI 500",
        "style": "中盘成长、周期制造",
        "proxy": "过去3年平均E / 总市值",
        "window": 750,
        "window_label": "3年",
        "kind": "cape",
    },
}


def _read_cache(name: str) -> Any | None:
    p = CACHE_DIR / name
    if not p.exists():
        return None
    return json.loads(p.read_text(encoding="utf-8"))


def _write_cache(name: str, payload: Any) -> None:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    p = CACHE_DIR / name
    p.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


def _get_json(url: str, *, headers: dict[str, str] | None = None, retries: int = 4, timeout: int = 50) -> Any:
    last: Exception | None = None
    for i in range(retries):
        try:
            r = requests.get(url, headers={"User-Agent": UA, **(headers or {})}, timeout=timeout)
            r.raise_for_status()
            return r.json()
        except Exception as exc:  # noqa: BLE001 - upstream is frequently flaky
            last = exc
            time.sleep(1.5 * (i + 1))
    raise RuntimeError(f"GET failed: {url}: {last}")


def fetch_csi_close(code: str) -> list[dict[str, Any]]:
    url = (
        "https://www.csindex.com.cn/csindex-home/perf/index-perf"
        f"?indexCode={code}&startDate={START:%Y%m%d}&endDate={END:%Y%m%d}"
    )
    payload = _get_json(url, headers={"Referer": "https://www.csindex.com.cn/"})
    rows: dict[str, float] = {}
    for item in payload.get("data") or []:
        raw = str(item.get("tradeDate") or "")
        try:
            d = dt.datetime.strptime(raw, "%Y%m%d").date()
            v = float(item.get("close"))
        except (TypeError, ValueError):
            continue
        if v <= 0 or d.weekday() >= 5:
            continue
        rows[d.isoformat()] = v
    return [{"d": d, "v": rows[d]} for d in sorted(rows)]


def fetch_csi_daily_pe(code: str) -> list[dict[str, Any]]:
    url = (
        "https://www.csindex.com.cn/csindex-home/perf/indexCsiDsPe"
        f"?indexCode={code}&startDate={START:%Y%m%d}&endDate={END:%Y%m%d}"
    )
    payload = _get_json(url, headers={"Referer": "https://www.csindex.com.cn/"})
    rows: dict[str, float] = {}
    for item in payload.get("data") or []:
        raw = str(item.get("tradeDate") or "")
        try:
            d = dt.datetime.strptime(raw, "%Y%m%d").date()
            v = float(item.get("peg"))
        except (TypeError, ValueError):
            continue
        if v <= 0 or d.weekday() >= 5:
            continue
        rows[d.isoformat()] = v
    return [{"d": d, "v": rows[d]} for d in sorted(rows)]


def _legu_session() -> requests.Session:
    """Legulegu requires a session cookie and CSRF header even for the API."""
    s = requests.Session()
    s.headers.update({"User-Agent": UA, "Accept": "application/json, text/plain, */*"})
    r = s.get("https://legulegu.com/stockdata/sz50-ttm-lyr", timeout=40)
    r.raise_for_status()
    m = re.search(r'<meta[^>]+name=["\']_csrf["\'][^>]+content=["\']([^"\']+)', r.text)
    if not m:
        m = re.search(r'<meta[^>]+content=["\']([^"\']+)["\'][^>]+name=["\']_csrf["\']', r.text)
    if not m:
        raise RuntimeError("Legulegu page did not expose a CSRF token")
    s.headers["X-CSRF-Token"] = m.group(1)
    s.headers["Referer"] = "https://legulegu.com/stockdata/sz50-ttm-lyr"
    return s


def fetch_legulegu_weekly(index_code: str) -> list[dict[str, Any]]:
    token = hashlib.md5(dt.date.today().isoformat().encode("utf-8")).hexdigest()
    s = _legu_session()
    pe_url = "https://legulegu.com/api/stockdata/index-basic-pe"
    pb_url = "https://legulegu.com/api/stockdata/index-basic-pb"
    pe = s.get(pe_url, params={"token": token, "indexCode": index_code, "freq": "week"}, timeout=50).json()
    pb = s.get(pb_url, params={"token": token, "indexCode": index_code, "freq": "week"}, timeout=50).json()
    pe_data = {str(x["date"])[:10]: x for x in (pe.get("data") or [])}
    pb_data = {str(x["date"])[:10]: x for x in (pb.get("data") or [])}
    out: list[dict[str, Any]] = []
    for d in sorted(set(pe_data) | set(pb_data)):
        a = pe_data.get(d, {})
        b = pb_data.get(d, {})
        close = a.get("close", b.get("close"))
        total_mv = a.get("totalMv")
        out.append(
            {
                "d": d,
                "close": float(close) if close not in (None, "", "-") else None,
                "pe_ttm": float(a["addTtmPe"]) if a.get("addTtmPe") not in (None, "", "-") else None,
                "pe_lyr": float(a["addLyrPe"]) if a.get("addLyrPe") not in (None, "", "-") else None,
                "pb": float(b["addPb"]) if b.get("addPb") not in (None, "", "-") else None,
                "total_mv": float(total_mv) if total_mv not in (None, "", "-") else None,
            }
        )
    return out


def fetch_cgb10y() -> list[dict[str, Any]]:
    import akshare as ak  # local import: this is only needed during a refresh

    df = ak.bond_zh_us_yield_em(start_date=f"{START:%Y%m%d}")
    out: list[dict[str, Any]] = []
    for _, row in df.iterrows():
        d = str(row["日期"])[:10]
        v = row.get("中国国债收益率10年")
        try:
            fv = float(v)
        except (TypeError, ValueError):
            continue
        if math.isfinite(fv) and fv > 0:
            out.append({"d": d, "v": fv})
    out.sort(key=lambda x: x["d"])
    return out


def load_or_fetch(name: str, fn, refresh: bool):
    cached = _read_cache(name)
    if cached is not None and not refresh:
        return cached
    print(f"[fetch] {name}", flush=True)
    data = fn()
    _write_cache(name, data)
    return data


def series_to_frame(raw: list[dict[str, Any]], col: str) -> pd.DataFrame:
    df = pd.DataFrame(raw)
    df["d"] = pd.to_datetime(df["d"])
    df[col] = pd.to_numeric(df["v"], errors="coerce")
    return df[["d", col]].dropna().drop_duplicates("d").set_index("d").sort_index()


def _asof_scale(weekly: pd.DataFrame, daily_index: pd.DatetimeIndex, value_col: str, daily_close: pd.Series | None = None, close_col: str | None = None) -> pd.Series:
    """As-of-forward-fill a weekly valuation series, then scale it by daily
    index price within each week (book value / earnings are stepwise)."""
    w = weekly[[value_col] + ([close_col] if close_col else [])].dropna(subset=[value_col]).sort_index()
    # reindex to daily business days, carry the latest weekly observation
    s = w[value_col].reindex(daily_index, method="ffill")
    if close_col:
        wc = w[close_col].reindex(daily_index, method="ffill")
        dclose = weekly.attrs.get("_daily_close")
        if dclose is not None:
            ratio = (dclose.reindex(daily_index) / wc).replace([np.inf, -np.inf], np.nan)
            s = s * ratio
    return s


def build_index(spec: dict[str, Any], cache: dict[str, Any]) -> dict[str, Any]:
    close = series_to_frame(cache["close"], "close")
    close_daily = close["close"].reindex(pd.bdate_range(close.index.min(), close.index.max()))
    # Keep the actual exchange trading calendar: use observed close dates only.
    daily_idx = close.index
    weekly = pd.DataFrame(cache["weekly"])
    weekly["d"] = pd.to_datetime(weekly["d"])
    weekly = weekly.drop_duplicates("d").set_index("d").sort_index()
    weekly["close"] = pd.to_numeric(weekly["close"], errors="coerce")
    for c in ("pe_ttm", "pe_lyr", "pb", "total_mv"):
        weekly[c] = pd.to_numeric(weekly[c], errors="coerce")
    weekly = weekly.dropna(subset=["close"])
    weekly.attrs["_daily_close"] = close["close"]

    # Daily price expressed on the same index-point basis as the weekly close.
    px = close["close"].reindex(daily_idx)
    # PE: official daily PE where available (from mid-2011 onward); weekly TTM PE
    # scaled by the daily price before that.  This keeps the series daily while
    # avoiding a look-ahead in the early weekly history.
    pe_weekly = _asof_scale(weekly, daily_idx, "pe_ttm", daily_close=px, close_col="close")
    pe = pe_weekly.copy()
    pe_daily = series_to_frame(cache.get("pe_daily") or [], "pe")
    if not pe_daily.empty:
        pe_d = pe_daily["pe"].reindex(daily_idx).ffill()
        pe = pe_d.combine_first(pe)
    pe = pe.where(pe > 0)

    # PB: weekly weighted PB, scaled by daily index price between weekly points.
    pb = _asof_scale(weekly, daily_idx, "pb", daily_close=px, close_col="close")
    pb = pb.where(pb > 0)

    # Daily total market cap: weekly total market cap scaled by daily index price.
    total_mv_w = weekly[["total_mv"]].dropna()
    # totalMv already moves with price; scaling by price recovers daily movement.
    mv = total_mv_w["total_mv"].reindex(daily_idx, method="ffill")
    wclose = weekly["close"].reindex(daily_idx, method="ffill")
    mv = mv * (px / wclose).replace([np.inf, -np.inf], np.nan)

    # China 10Y yield, forward-filled on the equity trading calendar.
    rf = series_to_frame(cache["cgb10y"], "rf")["rf"].reindex(daily_idx).ffill() / 100.0

    if spec["kind"] == "roe_pb":
        # Quarter-end implied aggregate ROE = PB / PE.  Use a conservative
        # 120-day reporting lag, then take the median of the latest 12 quarters.
        q = weekly[["pb", "pe_ttm"]].dropna()
        q = q.resample("QE").last().dropna()
        q["roe"] = q["pb"] / q["pe_ttm"]
        q = q.dropna(subset=["roe"])
        q_dates = q.index + pd.Timedelta(days=120)
        q = pd.DataFrame({"available": q_dates, "roe": q["roe"].to_numpy()}).set_index("available").sort_index()
        # Latest 12 *available* quarterly ROEs at every daily date.
        roe_med: list[float] = []
        avail = q.index
        vals = q["roe"].tolist()
        ptr = -1
        import bisect

        for d in daily_idx:
            ptr = bisect.bisect_right(avail, d) - 1
            if ptr < 11:
                roe_med.append(np.nan)
            else:
                roe_med.append(float(np.median(vals[ptr - 11 : ptr + 1])))
        roe_median = pd.Series(roe_med, index=daily_idx)
        ey = roe_median / pb
        ey = ey.where(ey > 0)
        aux = {"roe_median": roe_median, "pb": pb, "pe": pe}
    else:
        # CSI 500: 3-year average aggregate earnings / current total market cap.
        # E_t = total_mv_t / PE_t.  Average the last 750 valid observations;
        # then divide by today's total market cap.
        e = mv / pe
        e = e.where(e > 0)
        avg_e = e.rolling(750, min_periods=750).mean()
        ey = avg_e / mv
        ey = ey.where(ey > 0)
        aux = {"pb": pb, "pe": pe}

    erp = (ey - rf).dropna()

    # The core trigger in the spec: ERP Z-score vs EMA500 / Std500.
    ema500 = erp.ewm(span=500, adjust=False, min_periods=1).mean()
    std500 = erp.rolling(500, min_periods=500).std(ddof=0)
    z = (erp - ema500) / std500.replace(0, np.nan)

    # The matrix's recommended rolling window (5y for 300, 3y for 500) is
    # reported as a supplemental historical percentile.
    w = spec["window"]
    pct = erp.rolling(w, min_periods=w).rank(pct=True)

    # Build rows from the common start; callers may trim tiny warm-up tails.
    out_rows: list[dict[str, Any]] = []
    for d in erp.index:
        zz = float(z.loc[d]) if pd.notna(z.loc[d]) else None
        if zz is None:
            status = "warmup"
        elif zz > 1.5:
            status = "high"
        elif zz < -1.5:
            status = "low"
        else:
            status = "neutral"
        row = {
            "d": d.date().isoformat(),
            "erp": round(float(erp.loc[d]) * 100.0, 3),
            "ey": round(float(ey.loc[d]) * 100.0, 3),
            "rf": round(float(rf.loc[d]) * 100.0, 3),
            "ema": round(float(ema500.loc[d]) * 100.0, 3),
            "sd": round(float(std500.loc[d]) * 100.0, 3) if pd.notna(std500.loc[d]) else None,
            "z": round(zz, 4) if zz is not None else None,
            "pct": round(float(pct.loc[d]), 4) if pd.notna(pct.loc[d]) else None,
            "status": status,
        }
        for k, s in aux.items():
            v = s.loc[d]
            if k in ("roe_median",):
                row[k] = round(float(v) * 100.0, 3) if pd.notna(v) else None
            else:
                row[k] = round(float(v), 4) if pd.notna(v) else None
        # Keep the underlying daily price for charting/verification.
        row["px"] = round(float(px.loc[d]), 2) if pd.notna(px.loc[d]) else None
        out_rows.append(row)

    latest = next((r for r in reversed(out_rows) if r.get("z") is not None), out_rows[-1] if out_rows else None)
    if latest is None:
        raise RuntimeError(f"No ERP rows built for {spec['name']}")
    return {
        "id": spec["id"],
        "code": spec["code"],
        "name": spec["name"],
        "en": spec["en"],
        "style": spec["style"],
        "proxy": spec["proxy"],
        "window": spec["window"],
        "windowLabel": spec["window_label"],
        "latest": latest,
        "history": out_rows,
    }


def main() -> None:
    global END
    ap = argparse.ArgumentParser()
    ap.add_argument("--refresh", action="store_true", help="refresh upstream extracts (network)")
    ap.add_argument("--end", default=END.isoformat(), help="end date, YYYY-MM-DD")
    args = ap.parse_args()
    END = dt.date.fromisoformat(args.end)

    # Fetch/cache every input first, then build both indices from the same caches.
    for idx_id, spec in INDICES.items():
        load_or_fetch(f"idx.{spec['code']}.close.json", lambda s=spec: fetch_csi_close(s["code"]), args.refresh)
        load_or_fetch(f"idx.{spec['code']}.pe_daily.json", lambda s=spec: fetch_csi_daily_pe(s["code"]), args.refresh)
        load_or_fetch(f"idx.{spec['code']}.weekly.json", lambda s=spec: fetch_legulegu_weekly(s["legu"]), args.refresh)
    cgb = load_or_fetch("rate.cgb10y.json", fetch_cgb10y, args.refresh)

    built = []
    for idx_id, spec in INDICES.items():
        cache = {
            "close": _read_cache(f"idx.{spec['code']}.close.json"),
            "pe_daily": _read_cache(f"idx.{spec['code']}.pe_daily.json"),
            "weekly": _read_cache(f"idx.{spec['code']}.weekly.json"),
            "cgb10y": cgb,
        }
        built.append(build_index(spec, cache))
    payload = {
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "engineVersion": "ERP v1.0",
        "methodology": {
            "csi300": "EY_smooth = 过去 12 个已披露季度隐含 ROE 中位数 / 当日 PB；ERP = EY_smooth − 中国 10 年期国债收益率。",
            "csi500": "EY_cycle = 过去 750 个交易日平均盈利 / 当前总市值；ERP = EY_cycle − 中国 10 年期国债收益率。",
            "zscore": "ERP_ZScore = (ERP − EMA500(ERP)) / Std500(ERP)；Z > +1.5 进入高赔率观察池，Z < −1.5 进入低赔率预警池。",
            "windows": "沪深300 推荐 5 年（约 1250 个交易日）；中证500 推荐 3 年（约 750 个交易日）。",
            "dataNotes": [
                "沪深300 日度 PE 采用中证指数官网 PE-TTM；官方日度序列始于 2011-06-28，此前用周度加权 TTM PE 前向填充并按日度指数点位缩放。",
                "日度 PB 为周度市值加权指数 PB 在周内按日度指数点位缩放；指数净资产在两次财报之间呈阶梯变化。",
                "季度隐含 ROE = 市值加权 PB / 市值加权 PE-TTM，统一滞后 120 天以避免前视，再取最近 12 个季度的中位数。",
                "中证500 总市值为周度指数总市值按日度指数点位缩放；总盈利 E = 总市值 / PE-TTM。",
                "中国 10 年期国债收益率取东方财富中债收益率序列，并按 A 股交易日历前向填充。"
            ]
        },
        "indices": built,
        "sources": [
            {"name": "中证指数官网", "what": "指数收盘价、官方日度 PE-TTM、指数估值", "url": "https://www.csindex.com.cn/"},
            {"name": "乐咕乐股", "what": "周度加权 PE/PB、总市值历史", "url": "https://legulegu.com/"},
            {"name": "东方财富 / AkShare", "what": "中国 10 年期国债收益率", "url": "https://data.eastmoney.com/cjsj/zmgzsyl.html"},
        ],
    }
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"[write] {OUT_PATH} ({OUT_PATH.stat().st_size:,} bytes)")
    for item in built:
        l = item["latest"]
        print(
            f"{item['name']}: latest={l['d']} ERP={l['erp']:.2f}% Z={l['z']} "
            f"status={l['status']} pct={l['pct']} window={item['window']}d "
            f"rows={len(item['history'])} first={item['history'][0]['d']}"
        )


if __name__ == "__main__":
    main()








