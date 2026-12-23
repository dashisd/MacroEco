"""A-RARI v2.0 数据源探针（只读，不写数据库）。

用法：
    cd scripts
    python -m arari.probe                # 采样探针（默认）
    python -m arari.probe --full         # 全量拉取（回补前置检查）
    python -m arari.probe --only dr007   # 只跑指定项

输出每个 series 的：状态 / 行数 / 首末日 / 覆盖率 / 最大缺口。
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
import time
import traceback
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from arari import catalog, sources
else:
    from . import catalog, sources

CN = sources.CN
TODAY = dt.datetime.now(CN).date()
START = dt.date(2010, 1, 4)


def _quarters(start: dt.date, end: dt.date) -> list[dt.date]:
    out = []
    y, q = start.year, (start.month - 1) // 3
    while True:
        first = dt.date(y, q * 3 + 1, 1)
        if first > end:
            break
        out.append(first)
        q += 1
        if q == 4:
            y, q = y + 1, 0
    return out


def _halves(start: dt.date, end: dt.date) -> list[tuple[dt.date, dt.date]]:
    out = []
    y = start.year
    while y <= end.year:
        for a, b in ((dt.date(y, 1, 1), dt.date(y, 6, 30)), (dt.date(y, 7, 1), dt.date(y, 12, 31))):
            a2, b2 = max(a, start), min(b, end)
            if a2 <= b2:
                out.append((a2, b2))
        y += 1
    return out


def _stats(dates: list[dt.date]) -> dict:
    if not dates:
        return {"rows": 0}
    ds = sorted(set(dates))
    gaps = [(b - a).days for a, b in zip(ds, ds[1:])]
    return {
        "rows": len(ds),
        "first": ds[0].isoformat(),
        "last": ds[-1].isoformat(),
        "max_gap_days": max(gaps) if gaps else 0,
        "gaps_gt_10d": sum(1 for g in gaps if g > 10),
    }


def probe_indices(full: bool) -> list[dict]:
    targets = [
        ("000300", "idx.000300.close"),
        ("000922", "idx.000922.close"),
        ("932000", "idx.932000.close"),
        ("000985", "idx.000985.close"),
    ]
    results = []
    for code, sid in targets:
        series = catalog.by_id(sid)
        t0 = time.time()
        try:
            rows = sources.csindex_daily(code, START, TODAY, series)
            st = _stats([r["trade_date"] for r in rows])
            results.append({"series_id": sid, "status": "ok", "source": "csindex", **st,
                            "seconds": round(time.time() - t0, 1)})
        except Exception as exc:  # noqa: BLE001
            results.append({"series_id": sid, "status": "fail", "source": "csindex", "error": repr(exc)})
    # 创业板指走腾讯（东财对深市指数断连）
    series = catalog.by_id("idx.399006.close")
    t0 = time.time()
    try:
        rows = sources.tencent_kline("sz399006", START, TODAY, series)
        results.append({"series_id": series["series_id"], "status": "ok", "source": "tencent",
                        **_stats([r["trade_date"] for r in rows]), "seconds": round(time.time() - t0, 1)})
    except Exception as exc:  # noqa: BLE001
        results.append({"series_id": series["series_id"], "status": "fail", "source": "tencent", "error": repr(exc)})
    return results


def probe_sse_shares() -> dict:
    t0 = time.time()
    hit, miss, dated = 0, 0, []
    for day in _quarters(START, TODAY):
        try:
            book = sources.sse_etf_shares(day)
        except Exception:  # noqa: BLE001
            miss += 1
            continue
        if book:
            hit += 1
            dated.append(day)
            time.sleep(0.15)
        else:
            miss += 1
            time.sleep(0.15)
    return {"series_id": "etf.share.sse.*", "status": "ok" if hit else "fail",
            "sampled": hit + miss, "hit": hit, "miss": miss,
            "first_hit": dated[0].isoformat() if dated else None,
            "last_hit": dated[-1].isoformat() if dated else None,
            "seconds": round(time.time() - t0, 1)}


def probe_szse_shares() -> dict:
    t0 = time.time()
    dates: list[dt.date] = []
    windows = halves = 0
    for a, b in _halves(START, TODAY):
        windows += 1
        try:
            rows = sources.szse_etf_shares(a, b)
        except Exception:  # noqa: BLE001
            continue
        if rows:
            halves += 1
            dates.extend(r[0] for r in rows)
        time.sleep(0.2)
    st = _stats(dates)
    return {"series_id": "etf.share.szse.*", "status": "ok" if windows and halves else "fail",
            "windows": windows, "windows_with_data": halves, **st,
            "seconds": round(time.time() - t0, 1)}


def probe_dr007(full: bool) -> dict:
    t0 = time.time()
    if full:
        start = START
    else:
        start = dt.date(TODAY.year, 1, 1)
    try:
        rows = sources.dr007_daily(start, TODAY, catalog.by_id("rate.dr007"))
        st = _stats([r["trade_date"] for r in rows])
        return {"series_id": "rate.dr007", "status": "ok", "source": "chinamoney",
                "range": f"{start}..{TODAY}", **st, "seconds": round(time.time() - t0, 1)}
    except Exception as exc:  # noqa: BLE001
        return {"series_id": "rate.dr007", "status": "fail", "error": repr(exc)}


def probe_turnover() -> dict:
    try:
        row = sources.market_turnover(catalog.by_id("mkt.turnover.total"))
        return {"series_id": "mkt.turnover.total", "status": "ok",
                "trade_date": row["trade_date"].isoformat(), "value_yi": round(row["value"] / 1e8, 1)}
    except Exception as exc:  # noqa: BLE001
        return {"series_id": "mkt.turnover.total", "status": "fail", "error": repr(exc)}


def probe_margin(full: bool) -> list[dict]:
    out = []
    end = TODAY
    start = START if full else dt.date(TODAY.year, 1, 1)
    t0 = time.time()
    try:
        rows = sources.sse_margin(start, end)
        st = _stats([r[0] for r in rows])
        out.append({"series_id": "margin.sse.rzye", "status": "ok", "source": "sse",
                    "range": f"{start}..{end}", **st, "seconds": round(time.time() - t0, 1)})
    except Exception as exc:  # noqa: BLE001
        out.append({"series_id": "margin.sse.rzye", "status": "fail", "error": repr(exc)})
    t0 = time.time()
    try:
        rows = sources.em_margin_history(start, end)
        st = _stats([r["trade_date"] for r in rows])
        out.append({"series_id": "margin.total.rzye", "status": "ok", "source": "eastmoney",
                    "range": f"{start}..{end}", **st, "seconds": round(time.time() - t0, 1)})
    except Exception as exc:  # noqa: BLE001
        out.append({"series_id": "margin.total.rzye", "status": "fail", "error": repr(exc)})
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="A-RARI 数据源探针（只读）")
    parser.add_argument("--full", action="store_true", help="全量区间（较慢）")
    parser.add_argument("--only", default=None, help="只跑 indices/sse/szse/dr007/turnover/margin")
    args = parser.parse_args()

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    tasks = {
        "indices": lambda: probe_indices(args.full),
        "sse": probe_sse_shares,
        "szse": probe_szse_shares,
        "dr007": lambda: probe_dr007(args.full),
        "turnover": probe_turnover,
        "margin": lambda: probe_margin(args.full),
    }
    selected = [args.only] if args.only else list(tasks)
    report = {}
    for name in selected:
        print(f"== {name} ==", flush=True)
        try:
            report[name] = tasks[name]()
        except Exception:  # noqa: BLE001
            traceback.print_exc()
            report[name] = {"status": "fail"}
        print(json.dumps(report[name], ensure_ascii=False, indent=2, default=str), flush=True)

    out = Path(__file__).resolve().parents[2] / "data" / "arari" / "probe_report.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2, default=str), encoding="utf-8")
    print(f"\n报告已写入 {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
