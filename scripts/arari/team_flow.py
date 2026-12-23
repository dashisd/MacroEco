"""“国家队”与托底指纹 · 四只沪深300宽基 ETF 净申购观察。

口径：
  净申购规模_t = Σ_i (share_i,t − share_i,t−1) × close_i,t         （亿元）
  占流通市值比_t = 净申购规模_t ÷ 沪深300流通市值_t × 100          （%）
  四只ETF规模比_t = Σ_i share_i,t × close_i,t ÷ 沪深300流通市值_t × 100（%）

数据源：
  - 沪市份额：上交所 ETF 规模报表（逐日 STAT_DATE，2012 起可得）
  - 深市份额：深交所基金规模日报（区间 xlsx）；159919 实际最早 2016-12-20
  - 收盘价：腾讯日线（不复权，与东财 fqt=0 一致）
  - 沪深300 收盘：腾讯 sh000300
  - 沪深300 流通市值：乐咕乐股周度成分股总市值（与东财成分股 f20 合计一致）
    × 最新流通市值/总市值占比（东财指数快照 f117 ÷ 最新总市值），并按日收盘折算日频

用法（cd scripts）：
  python -m arari.team_flow --refresh   # 抓取/补齐缓存并重建 public/data/national-team-flow.json
  python -m arari.team_flow --build     # 只从本地缓存重建 JSON
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import pandas as pd

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from arari import http, sources
else:
    from . import http, sources

ROOT = Path(__file__).resolve().parents[2]
CACHE_DIR = ROOT / "data" / "arari" / "team_flow"
PUBLIC_JSON = ROOT / "public" / "data" / "national-team-flow.json"
ERP_WEEKLY = ROOT / "data" / "erp" / "cache" / "idx.000300.weekly.json"
ENGINE_VERSION = "team-flow-1.0.0"

START = dt.date(2016, 12, 1)  # 159919 深市份额 2016-12-20 起可得，需要前一日作基准
DEFAULT_FLOAT_RATIO = 0.7431  # 2026-12 东财快照推算的最新流通市值/总市值占比兜底

TEAM_ETFS = [
    {
        "code": "510300",
        "exchange": "sse",
        "name": "华泰柏瑞沪深300ETF",
        "short": "300ETF华泰柏瑞",
        "market": "上交所",
        "tencent": "sh510300",
        "color": "#38bdf8",
    },
    {
        "code": "510330",
        "exchange": "sse",
        "name": "华夏沪深300ETF",
        "short": "300ETF华夏",
        "market": "上交所",
        "tencent": "sh510330",
        "color": "#f59e0b",
    },
    {
        "code": "159919",
        "exchange": "szse",
        "name": "嘉实沪深300ETF",
        "short": "300ETF嘉实",
        "market": "深交所",
        "tencent": "sz159919",
        "color": "#f472b6",
    },
    {
        "code": "510310",
        "exchange": "sse",
        "name": "易方达沪深300ETF",
        "short": "300ETF易方达",
        "market": "上交所",
        "tencent": "sh510310",
        "color": "#34d399",
    },
]
CODES = [e["code"] for e in TEAM_ETFS]
SSE_CODES = [e["code"] for e in TEAM_ETFS if e["exchange"] == "sse"]
SZSE_CODES = [e["code"] for e in TEAM_ETFS if e["exchange"] == "szse"]

SSE_CACHE = CACHE_DIR / "sse_shares.json"
SZSE_CACHE = CACHE_DIR / "szse_shares.json"
CLOSE_CACHE = CACHE_DIR / "closes.json"
META_CACHE = CACHE_DIR / "meta.json"
INDEX_SNAPSHOT_CACHE = CACHE_DIR / "index_snapshot.json"


# ---------------------------------------------------------------------------
# 缓存工具
# ---------------------------------------------------------------------------
def _read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return default


def _write_json(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


def _iso(day: dt.date) -> str:
    return day.isoformat()


def _to_date(v) -> dt.date:
    return dt.date.fromisoformat(str(v)[:10])


# ---------------------------------------------------------------------------
# 行情：腾讯日线（不复权），逐段 330 天
# ---------------------------------------------------------------------------
def _tencent_close(symbol: str, start: dt.date, end: dt.date) -> dict[str, float]:
    out: dict[str, float] = {}
    for a, b in sources._chunks(start, end, 330):
        url, bars = sources._tencent_fetch(symbol, a, b)
        for bar in bars:
            if len(bar) < 3:
                continue
            try:
                day = _iso(_to_date(bar[0]))
                close = float(bar[2])
            except (TypeError, ValueError):
                continue
            if close > 0:
                out[day] = close
    return out


def refresh_closes(today: dt.date | None = None, force: bool = False) -> dict[str, dict[str, float]]:
    """更新四只 ETF 与沪深300 的收盘价缓存。增量：从缓存最后日期前 15 天开始补。"""
    today = today or dt.date.today()
    cache: dict[str, dict[str, float]] = {} if force else _read_json(CLOSE_CACHE, {})
    symbols = {e["code"]: e["tencent"] for e in TEAM_ETFS}
    symbols["000300"] = "sh000300"
    for code, symbol in symbols.items():
        existing = cache.get(code) or {}
        if existing:
            last = max(existing)
            fetch_start = max(START, _to_date(last) - dt.timedelta(days=15))
        else:
            fetch_start = START
        if fetch_start > today:
            continue
        fresh = _tencent_close(symbol, fetch_start, today)
        existing.update(fresh)
        cache[code] = dict(sorted(existing.items()))
        print(f"[close] {code}: {len(cache[code])} rows, last={max(cache[code]) if cache[code] else '-'}", flush=True)
        time.sleep(0.15)
    _write_json(CLOSE_CACHE, cache)
    return cache


# ---------------------------------------------------------------------------
# 沪市份额
# ---------------------------------------------------------------------------
def _sse_worker(day: dt.date):
    try:
        book = sources.sse_etf_shares(day)
        small = {c: float(book[c]) for c in SSE_CODES if book.get(c) is not None}
        return _iso(day), small, None
    except Exception as exc:  # noqa: BLE001
        return _iso(day), None, repr(exc)


def refresh_sse_shares(calendar: list[str], workers: int = 6) -> dict[str, dict[str, float]]:
    cache: dict[str, dict[str, float]] = _read_json(SSE_CACHE, {})
    todo = [d for d in calendar if d not in cache and d >= _iso(START)]
    print(f"[sse] cached={len(cache)} todo={len(todo)}", flush=True)
    if not todo:
        return cache
    done = 0
    failures: list[tuple[str, str]] = []
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        for iso, small, err in pool.map(_sse_worker, [_to_date(d) for d in todo]):
            if err is not None:
                failures.append((iso, err))
                continue
            cache[iso] = small or {}
            done += 1
            if done % 100 == 0:
                _write_json(SSE_CACHE, cache)
                print(f"[sse] {done}/{len(todo)} …", flush=True)
    _write_json(SSE_CACHE, cache)
    if failures:
        print(f"[sse] failures={len(failures)}; first={failures[:3]}", flush=True)
    print(f"[sse] done={done}", flush=True)
    return cache


# ---------------------------------------------------------------------------
# 深市份额（159919）
# ---------------------------------------------------------------------------
def refresh_szse_shares(today: dt.date | None = None) -> dict[str, dict[str, float]]:
    today = today or dt.date.today()
    cache: dict[str, dict[str, float]] = _read_json(SZSE_CACHE, {})
    cur = dt.date(2016, 12, 1)
    got = 0
    while cur <= today:
        stop = min(cur + dt.timedelta(days=60), today)  # 深交所 xlsx 单表约 65536 行；<=60 天避免被截断
        try:
            rows = sources.szse_etf_shares(cur, stop)
            for day, ticker, shares in rows:
                if ticker in SZSE_CODES:
                    cache.setdefault(_iso(day), {})[ticker] = float(shares)
                    got += 1
        except Exception as exc:  # noqa: BLE001
            print(f"[szse] {cur}~{stop} failed: {exc!r}", flush=True)
        cur = stop + dt.timedelta(days=1)
        time.sleep(0.2)
    _write_json(SZSE_CACHE, cache)
    print(f"[szse] rows={got}, dates={len(cache)}, last={max(cache) if cache else '-'}", flush=True)
    return cache


# ---------------------------------------------------------------------------
# 沪深300 流通市值：东财指数快照 f117 ÷ 最新成分股总市值（乐咕乐股周度总市值）
# ---------------------------------------------------------------------------
def refresh_float_ratio() -> dict:
    meta = _read_json(META_CACHE, {})
    weekly = _read_json(ERP_WEEKLY, [])
    latest_total = None
    if weekly:
        try:
            latest_total = float(weekly[-1]["total_mv"]) * 1.0e4  # 万元 -> 元
        except Exception:  # noqa: BLE001
            latest_total = None
    snapshot = {}
    payload = None
    last_err: Exception | None = None
    for host in ("push2.eastmoney.com", "push2delay.eastmoney.com"):
        url = f"https://{host}/api/qt/stock/get?secid=1.000300&fields=f43,f57,f58,f116,f117"
        try:
            payload = http.get_json(url, headers={"Referer": "https://quote.eastmoney.com/"}, retries=2, timeout=30)
            if payload and payload.get("data"):
                break
        except Exception as exc:  # noqa: BLE001
            last_err = exc
            payload = None
    try:
        data = (payload or {}).get("data") or {}
        if not data:
            raise RuntimeError(f"eastmoney index snapshot unavailable: {last_err!r}")
        float_mv = float(data.get("f117") or 0)
        close = float(data.get("f43") or 0) / 100.0
        if float_mv > 0:
            snapshot = {
                "date": _iso(dt.date.today()),
                "float_mktcap": float_mv,
                "close": close,
                "f116": data.get("f116"),
            }
            _write_json(INDEX_SNAPSHOT_CACHE, snapshot)
            if latest_total and latest_total > 0:
                meta["float_ratio"] = float_mv / latest_total
                meta["float_ratio_basis"] = {
                    "index_float_mktcap": float_mv,
                    "index_total_mktcap": latest_total,
                    "snapshot_date": snapshot["date"],
                    "weekly_total_mv_date": weekly[-1]["d"],
                }
    except Exception as exc:  # noqa: BLE001
        print(f"[float-ratio] snapshot failed: {exc!r}", flush=True)
    if "float_ratio" not in meta:
        meta["float_ratio"] = DEFAULT_FLOAT_RATIO
    meta["updated_at"] = dt.datetime.now().astimezone().isoformat(timespec="seconds")
    _write_json(META_CACHE, meta)
    print(f"[float-ratio] ratio={meta['float_ratio']:.6f}", flush=True)
    return meta


# ---------------------------------------------------------------------------
# 派生计算
# ---------------------------------------------------------------------------
def _share_frame(calendar: list[str], sse: dict, szse: dict) -> pd.DataFrame:
    """返回 index=calendar、columns=CODES 的份额矩阵（份）。"""
    out = {c: {} for c in CODES}
    for iso, row in sse.items():
        for c in SSE_CODES:
            v = row.get(c)
            if v is not None:
                out[c][iso] = float(v)
    for iso, row in szse.items():
        for c in SZSE_CODES:
            v = row.get(c)
            if v is not None:
                out[c][iso] = float(v)
    frame = pd.DataFrame({c: pd.Series(out[c], dtype="float64") for c in CODES})
    frame.index = pd.to_datetime(frame.index)
    frame = frame.reindex(pd.to_datetime(calendar))
    return frame


def _detect_and_adjust_conversions(shares: pd.Series, close: pd.Series) -> tuple[pd.Series, list[dict]]:
    """份额折算（拆分/合并）复权。

    典型：510310 于 2024-09-20 份额约减半，2024-09-23 收盘价约翻倍（2 合 1）。
    判定条件：份额单日变动 >15%，且 ±2 个交易日内出现反向价格跳变（|Δ|>20%）
    且两者乘积 ≈ 1（误差 15% 内）。用份额变动比例 q 缩放该日之前的份额，使份额
    序列在折算日连续，避免把“份额折算”误算成巨额净申购/赎回。
    """
    s = shares.astype("float64")
    c = close.astype("float64")
    adj = s.copy()
    events: list[dict] = []
    if s.notna().sum() < 5:
        return adj, events
    idx = s.index
    for i in range(1, len(idx)):
        s_prev, s_cur = s.iloc[i - 1], s.iloc[i]
        if not (np.isfinite(s_prev) and np.isfinite(s_cur)) or s_prev <= 0:
            continue
        q = s_cur / s_prev
        if abs(q - 1.0) <= 0.15:
            continue
        hit = None
        for j in range(max(1, i - 1), min(len(idx), i + 3)):
            c_prev, c_cur = c.iloc[j - 1], c.iloc[j]
            if not (np.isfinite(c_prev) and np.isfinite(c_cur)) or c_prev <= 0:
                continue
            p = c_cur / c_prev
            if abs(p - 1.0) > 0.2 and abs(q * p - 1.0) < 0.15:
                hit = j
                break
        if hit is None:
            continue
        adj.iloc[:i] = adj.iloc[:i] * q
        events.append(
            {
                "date": str(idx[i])[:10],
                "share_ratio": round(float(q), 6),
                "price_date": str(idx[hit])[:10],
                "price_ratio": round(float(c.iloc[hit] / c.iloc[hit - 1]), 6),
            }
        )
    return adj, events


def _round(v, digits=4):
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(f):
        return None
    return round(f, digits)


def build_payload() -> dict:
    closes = _read_json(CLOSE_CACHE, {})
    sse = _read_json(SSE_CACHE, {})
    szse = _read_json(SZSE_CACHE, {})
    meta = _read_json(META_CACHE, {})
    float_ratio = float(meta.get("float_ratio") or DEFAULT_FLOAT_RATIO)

    index_close = closes.get("000300", {})
    calendar = sorted(index_close.keys())
    if len(calendar) < 500:
        raise RuntimeError("行情缓存不足，请先执行 python -m arari.team_flow --refresh")

    # 沪深300 周度总市值 -> 日频（与 ERP 构建同一口径：周度总市值按日收盘折算）
    weekly = pd.DataFrame(_read_json(ERP_WEEKLY, []))
    if weekly.empty:
        raise RuntimeError("缺少 data/erp/cache/idx.000300.weekly.json")
    weekly["d"] = pd.to_datetime(weekly["d"])
    weekly = weekly.drop_duplicates("d").set_index("d").sort_index()
    idx = pd.to_datetime(calendar)
    csi_close = pd.Series({pd.Timestamp(d): float(v) for d, v in index_close.items()}).reindex(idx).astype("float64")
    w_total = weekly["total_mv"].reindex(idx, method="ffill").astype("float64") * 1.0e4  # 万元 -> 元
    w_close = weekly["close"].reindex(idx, method="ffill").astype("float64")
    total_mv_d = w_total * (csi_close / w_close)
    float_mv_d = total_mv_d * float_ratio  # 元

    # 四只 ETF 份额 + 收盘
    share_frame = _share_frame(calendar, sse, szse)
    etf_frames: dict[str, pd.DataFrame] = {}
    conversion_events: dict[str, list] = {}
    for e in TEAM_ETFS:
        code = e["code"]
        c = pd.Series(closes.get(code, {}), dtype="float64")
        c.index = pd.to_datetime(c.index)
        c = c.reindex(idx)
        s = share_frame[code].reindex(idx).astype("float64")
        s_adj, events = _detect_and_adjust_conversions(s, c)
        if events:
            conversion_events[code] = events
        f = pd.DataFrame({"s": s_adj, "s_raw": s, "c": c})
        f = f[~f.index.duplicated(keep="last")]
        f["net"] = (f["s"] - f["s"].shift(1)) * f["c"] / 1.0e8  # 亿元
        f["aum"] = f["s"] * f["c"] / 1.0e8  # 亿元
        f["share_chg"] = f["s"] - f["s"].shift(1)
        etf_frames[code] = f

    # 合计：四只全部有净申购数据时才合成
    net_cols = pd.concat({c: etf_frames[c]["net"] for c in CODES}, axis=1)
    aum_cols = pd.concat({c: etf_frames[c]["aum"] for c in CODES}, axis=1)
    complete = net_cols.notna().all(axis=1)
    total_net = net_cols.sum(axis=1).where(complete)
    aum_ok = aum_cols.notna().all(axis=1)
    total_aum = aum_cols.sum(axis=1).where(aum_ok)
    float_mv_yi = float_mv_d / 1.0e8  # 亿元

    ratio_pct = (total_net / float_mv_yi) * 100.0
    aum_ratio_pct = (total_aum / float_mv_yi) * 100.0

    df = pd.DataFrame(
        {
            "net": total_net,
            "ratio_pct": ratio_pct,
            "aum": total_aum,
            "aum_ratio_pct": aum_ratio_pct,
            "csi300": csi_close,
            "mv": float_mv_yi,
        }
    )
    for c in CODES:
        df[f"net_{c}"] = etf_frames[c]["net"]

    if not df["net"].notna().any():
        raise RuntimeError("没有可用的净申购日期（份额数据缺失？）")
    first_valid = df["net"].first_valid_index()
    df = df.loc[first_valid:]  # 保留中间的 NA 行（如个别缺失），不足处不插值、不填 0

    history = []
    for d, row in df.iterrows():
        history.append(
            {
                "d": d.strftime("%Y-%m-%d"),
                "net": _round(row["net"], 4),
                "bp": _round(row["ratio_pct"] * 100.0, 4),
                "aum": _round(row["aum"], 2),
                "aumRatio": _round(row["aum_ratio_pct"], 4),
                "csi300": _round(row["csi300"], 2),
                "mv": _round(row["mv"], 0),
                "by": {c: _round(row[f"net_{c}"], 4) for c in CODES},
            }
        )

    # 最新与滚动累计
    last_idx = df.index[-1]
    last_row = df.loc[last_idx]

    def _by_latest():
        out = []
        for e in TEAM_ETFS:
            code = e["code"]
            f = etf_frames[code]
            s_now = f.loc[last_idx, "s"] if last_idx in f.index else np.nan
            s_prev = np.nan
            try:
                pos = f.index.get_loc(last_idx)
                if pos > 0:
                    s_prev = f.iloc[pos - 1]["s"]
            except KeyError:
                pass
            out.append(
                {
                    "code": code,
                    "name": e["name"],
                    "short": e["short"],
                    "color": e["color"],
                    "net": _round(f.loc[last_idx, "net"] if last_idx in f.index else np.nan, 4),
                    "share": _round(s_now / 1.0e8, 4),  # 亿份
                    "prevShare": _round(s_prev / 1.0e8, 4),
                    "shareChg": _round((s_now - s_prev) / 1.0e8, 4),
                    "close": _round(f.loc[last_idx, "c"] if last_idx in f.index else np.nan, 4),
                    "aum": _round(f.loc[last_idx, "aum"] if last_idx in f.index else np.nan, 2),
                }
            )
        return out

    net_series = df["net"].dropna()
    net5 = float(net_series.tail(5).sum())
    net20 = float(net_series.tail(20).sum())

    # 统一覆盖起点：四只同时具备份额的最早日期
    coverage_start = history[0]["d"] if history else None

    # 阈值：|净申购|/流通市值 的 20 日 / 历史高分位，供前端标记参考
    bp_series = df["ratio_pct"].dropna() * 100.0
    abs_bp = bp_series.abs()
    p90 = float(np.nanpercentile(abs_bp, 90)) if len(abs_bp) else None
    p99 = float(np.nanpercentile(abs_bp, 99)) if len(abs_bp) else None

    payload = {
        "generatedAt": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        "engineVersion": ENGINE_VERSION,
        "coverage": {"start": coverage_start, "end": history[-1]["d"] if history else None},
        "etfs": [
            {
                "code": e["code"],
                "name": e["name"],
                "short": e["short"],
                "market": e["market"],
                "color": e["color"],
            }
            for e in TEAM_ETFS
        ],
        "history": history,
        "latest": {
            "d": last_idx.strftime("%Y-%m-%d"),
            "net": _round(last_row["net"], 4),
            "bp": _round(last_row["ratio_pct"] * 100.0, 4),
            "pct": _round(last_row["ratio_pct"], 6),
            "aum": _round(last_row["aum"], 2),
            "aumRatio": _round(last_row["aum_ratio_pct"], 4),
            "csi300": _round(last_row["csi300"], 2),
            "mv": _round(last_row["mv"], 0),
            "net5": _round(net5, 2),
            "net20": _round(net20, 2),
            "by": _by_latest(),
        },
        "stats": {
            "p90AbsBp": _round(p90, 4),
            "p99AbsBp": _round(p99, 4),
            "rows": len(history),
            "validRows": int(df["net"].notna().sum()),
        },
        "conversionEvents": conversion_events,
        "methodology": {
            "net_subscription": "净申购规模_t = Σ_i (份额_i,t − 份额_i,t−1) × 收盘价_i,t（四只沪深300ETF，单位亿元）。份额取自沪深交易所 ETF 规模报表，收盘价为不复权收盘价。",
            "ratio": "占沪深300流通市值 = 净申购规模_t ÷ 沪深300流通市值_t × 100%（图中换算为 bp，1bp = 0.01%）。",
            "aum_ratio": "四只ETF规模占流通市值 = Σ_i (份额_i,t × 收盘价_i,t) ÷ 沪深300流通市值_t × 100%。",
            "market_cap": "沪深300流通市值取沪深300成分股流通市值合计（东方财富指数快照 f117）；历史部分按乐咕乐股周度成分股总市值 × 最新流通市值/总市值占比（%s）并以沪深300收盘点位折算到日频。" % round(float_ratio, 4),
            "conversion": "份额折算日（如 510310 于 2024-09-20 份额合并）按折算比例对历史份额复权，避免把折算误计为净申购/赎回。",
            "coverage": "四只 ETF 份额全部有值的交易日才合成合计；159919 深交所份额自 2016-12-20 起可得，此前不估算、不倒填。",
            "not_scored": "本面板为观察面板，不改变 RAI / MFI 评分权重与分值。",
        },
    }
    return payload


def write_payload(payload: dict) -> None:
    PUBLIC_JSON.parent.mkdir(parents=True, exist_ok=True)
    tmp = PUBLIC_JSON.with_suffix(PUBLIC_JSON.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(PUBLIC_JSON)
    print(f"[write] {PUBLIC_JSON} ({PUBLIC_JSON.stat().st_size / 1024:.0f} KB), rows={payload['coverage']}", flush=True)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def cmd_refresh(workers: int = 6) -> int:
    today = dt.date.today()
    closes = refresh_closes(today, force=False)
    calendar = sorted(closes.get("000300", {}).keys())
    if not calendar:
        raise RuntimeError("未取得沪深300行情")
    refresh_sse_shares(calendar, workers=workers)
    refresh_szse_shares(today)
    refresh_float_ratio()
    payload = build_payload()
    write_payload(payload)
    return 0


def cmd_build() -> int:
    payload = build_payload()
    write_payload(payload)
    return 0


def self_test() -> int:
    """份额折算复权 + 净申购公式自检（不依赖网络）。"""
    idx = pd.date_range("2024-01-01", periods=5, freq="B")
    shares = pd.Series([100.0, 100.0, 50.0, 50.0, 50.0], index=idx)
    close = pd.Series([1.0, 1.0, 1.0, 2.0, 2.0], index=idx)
    adj, events = _detect_and_adjust_conversions(shares, close)
    assert len(events) == 1 and events[0]["date"] == "2024-01-03", events
    assert abs(adj.iloc[0] - 50.0) < 1e-9 and abs(adj.iloc[1] - 50.0) < 1e-9, adj.tolist()
    net = (adj.diff() * close) / 1.0e8
    assert abs(float(net.iloc[2])) < 1e-12, net.tolist()
    # 普通大额净申购（份额跳增、价格不动）不应被当成份额折算
    shares2 = pd.Series([100.0, 100.0, 150.0, 150.0, 150.0], index=idx)
    close2 = pd.Series([1.0, 1.0, 1.0, 1.0, 1.0], index=idx)
    _adj2, events2 = _detect_and_adjust_conversions(shares2, close2)
    assert events2 == [], events2
    print("team_flow self-test ok")
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="国家队四只沪深300ETF净申购观察数据构建")
    ap.add_argument("--refresh", action="store_true", help="抓取/补齐缓存并重建 JSON")
    ap.add_argument("--build", action="store_true", help="只从本地缓存重建 JSON")
    ap.add_argument("--self-test", action="store_true", help="份额折算复权/净申购公式自检")
    ap.add_argument("--workers", type=int, default=6, help="上交所份额并发数")
    args = ap.parse_args(argv)
    if args.self_test:
        return self_test()
    if args.refresh:
        return cmd_refresh(args.workers)
    if args.build:
        return cmd_build()
    print("请指定 --refresh / --build / --self-test")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
