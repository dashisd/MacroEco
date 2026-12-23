"""A-RARI v2.0 采集入库（P2）。

用法（cd scripts）：
    python -m arari.ingest --dry-run                 # 只拉数、只出覆盖率报告，不写库
    python -m arari.ingest --only indices,dr007      # 指定数据块
    python -m arari.ingest --only industries,money   # 中证行业指数 + M1/M2 同比
    python -m arari.ingest --etf-sse-mode full       # 沪市 ETF 份额按交易日全量回补（约 3400 次请求）
    python -m arari.ingest --etf-sse-mode sample     # 只验样本日（默认）

纪律：
  - 缺失不写行，绝不补 0 / 50。
  - 写入 arari_series 用 (series_id, reference_period, published_at) 幂等 upsert。
  - 每次运行都输出 data/arari/ingest_report.json（每指标行数、首末日、来源）。
"""

from __future__ import annotations

import argparse
import concurrent.futures as futures
import datetime as dt
import json
import os
import sys
import time
import traceback
import urllib.parse
import urllib.request
from collections import defaultdict
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from arari import catalog, env_loader, sources
else:
    from . import catalog, env_loader, sources

CN = sources.CN
TODAY = dt.datetime.now(CN).date()
ROOT = Path(__file__).resolve().parents[2]
REPORT = ROOT / "data" / "arari" / "ingest_report.json"


# ---------------------------------------------------------------------------
# Supabase REST（仅 service_role，本地 .env）
# ---------------------------------------------------------------------------
def supabase_upsert(table: str, rows: list[dict], on_conflict: str, env: dict) -> int:
    if not rows:
        return 0
    url = env.get("SUPABASE_URL") or env.get("VITE_SUPABASE_URL")
    key = env.get("SUPABASE_SERVICE_ROLE_KEY")
    if not url or not key:
        raise RuntimeError("缺少 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY（.env）")
    endpoint = f"{url.rstrip('/')}/rest/v1/{table}?on_conflict={urllib.parse.quote(on_conflict)}"
    headers = {
        "apikey": key,
        "Authorization": f"Bearer {key}",
        "Content-Type": "application/json",
        "Prefer": "resolution=merge-duplicates,return=minimal",
    }
    total = 0
    for i in range(0, len(rows), 500):
        batch = rows[i : i + 500]
        body = json.dumps(batch, ensure_ascii=False, default=str).encode("utf-8")
        req = urllib.request.Request(endpoint, data=body, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=60) as resp:
            if resp.status >= 300:
                raise RuntimeError(f"supabase {table} status {resp.status}")
        total += len(batch)
        time.sleep(0.05)
    return total


# ---------------------------------------------------------------------------
# 采集任务
# ---------------------------------------------------------------------------
# 每个指数的取数链：主源失败时按顺序回退，全部失败则用本地缓存并标注 cached
# 收盘后中证官网通常要等到晚间才发布当日数据，因此把当日更新更快的
# 腾讯 / 东方财富放在前面，中证官网作为历史口径与官方校验源。
INDEX_PLAN = [
    ("000300", "idx.000300.close", [("tencent", "sh"), ("eastmoney", "1"), ("csindex", None), ("sse_yunhq", None)]),
    ("000922", "idx.000922.close", [("tencent", "sh"), ("eastmoney", "1"), ("csindex", None), ("sse_yunhq", None)]),
    ("000985", "idx.000985.close", [("tencent", "sh"), ("eastmoney", "1"), ("csindex", None), ("sse_yunhq", None)]),
    # 932000（中证2000）东方财富 secid 前缀是 2.932000（1.932000 无数据）
    ("932000", "idx.932000.close", [("eastmoney", "2"), ("csindex", None)]),
    ("399006", "idx.399006.close", [("tencent", "sz"), ("eastmoney", "0")]),
]

CACHE = ROOT / "data" / "arari" / "cache"


def _cache_path(sid: str) -> Path:
    return CACHE / f"{sid}.json"


def load_cache(sid: str) -> list[dict]:
    p = _cache_path(sid)
    if not p.exists():
        return []
    try:
        items = json.loads(p.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return []
    out = []
    for r in items:
        r = dict(r)
        for k in ("trade_date", "reference_period"):
            v = r.get(k)
            r[k] = dt.date.fromisoformat(v) if isinstance(v, str) else None
        if r.get("trade_date") is None:
            continue
        r["published_at"] = str(r.get("published_at") or "")
        out.append(r)
    return out


def save_cache(rows: list[dict]) -> None:
    """按 series_id 合并写入本地缓存，用于源站不可用时的下限保护。"""
    by: dict[str, dict[str, dict]] = defaultdict(dict)
    for r in rows:
        day = r["trade_date"]
        if not isinstance(day, dt.date):
            continue
        ref = r.get("reference_period")
        by[r["series_id"]][day.isoformat()] = {
            **r,
            "trade_date": day.isoformat(),
            "reference_period": ref.isoformat() if isinstance(ref, dt.date) else None,
            "published_at": str(r.get("published_at") or ""),
        }
    if not by:
        return
    CACHE.mkdir(parents=True, exist_ok=True)
    for sid, items in by.items():
        p = _cache_path(sid)
        merged: dict[str, dict] = {}
        if p.exists():
            try:
                for r in json.loads(p.read_text(encoding="utf-8")):
                    merged[r["trade_date"]] = r
            except Exception:  # noqa: BLE001
                pass
        merged.update(items)
        p.write_text(json.dumps([merged[k] for k in sorted(merged)], ensure_ascii=False), encoding="utf-8")


SOURCE_LABEL = {
    "csindex": "中证指数官网",
    "tencent": "腾讯行情",
    "eastmoney": "东方财富",
    "sse_yunhq": "上交所云行情",
}


def _fetch_index(kind: str, exchange: str | None, code: str, start: dt.date, end: dt.date, series: dict) -> list[dict]:
    if kind == "csindex":
        got = sources.csindex_daily(code, start, end, series)
    elif kind == "sse_yunhq":
        got = sources.sse_yunhq_daily(code, start, end, series)
    elif kind == "tencent":
        got = sources.tencent_kline(f"{exchange}{code}", start, end, series)
    elif kind == "eastmoney":
        got = sources.eastmoney_kline(f"{exchange}.{code}", start, end, series)
    else:
        raise ValueError(f"未知指数源: {kind}")
    label = SOURCE_LABEL.get(kind)
    if label:
        for r in got:
            r["source"] = label
    return got


def latest_closed_day(end: dt.date) -> dt.date:
    """最近一个已经收盘的交易日，用来校验各源是否更新到当天。

    以沪指日线为准（收盘前快照仍算上一交易日）；取不到时退回工作日规则。
    """
    day = None
    try:
        day = sources._last_trade_day(dt.datetime.now(CN))
    except Exception:  # noqa: BLE001
        day = None
    if day is None or day > end:
        day = end
        while day.weekday() >= 5:
            day -= dt.timedelta(days=1)
    return day


def _looks_complete(series: dict, got: list[dict], start: dt.date, end: dt.date,
                    required_last: dt.date | None = None) -> bool:
    """核对回拉的起止日：起点不能晚于口径起点+45 天，终点必须覆盖最近已收盘交易日。"""
    if not got:
        return False
    first = min(r["trade_date"] for r in got)
    last = max(r["trade_date"] for r in got)
    want_start = start
    if series.get("coverage_start"):
        want_start = max(start, dt.date.fromisoformat(series["coverage_start"]))
    if first > want_start + dt.timedelta(days=45):
        return False
    floor = required_last or (end - dt.timedelta(days=10))
    if last < floor:
        return False
    return True


def collect_indices(start: dt.date, end: dt.date) -> tuple[list[dict], dict]:
    rows: list[dict] = []
    info: dict = {}
    required_last = latest_closed_day(end)
    for code, sid, chain in INDEX_PLAN:
        series = catalog.by_id(sid)
        errors: list[str] = []
        best: tuple[str, list[dict]] | None = None
        chosen: tuple[str, list[dict]] | None = None
        for kind, exchange in chain:
            try:
                got = _fetch_index(kind, exchange, code, start, end, series)
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{kind}: {exc!r}")
                time.sleep(1.5)
                continue
            if best is None or len(got) > len(best[1]):
                best = (kind, got)
            if _looks_complete(series, got, start, end, required_last):
                chosen = (kind, got)
                break
            last = max((r["trade_date"] for r in got), default=None)
            errors.append(f"{kind}: 数据不完整 rows={len(got)} last={last} 需={required_last}")
            time.sleep(1.5)
        if chosen is None and best is not None:
            chosen = best
            errors.append(f"所有源都未更新到 {required_last}，使用行数最多的源")
        if chosen is not None:
            kind, got = chosen
            cached = load_cache(sid)
            if cached:
                byday = {r["trade_date"]: r for r in cached}
                byday.update({r["trade_date"]: r for r in got})
                got = [byday[k] for k in sorted(byday)]
            rows.extend(got)
            status = "ok" if _looks_complete(series, got, start, end, required_last) else "partial"
            info[sid] = {
                "status": status,
                "rows": len(got),
                "source": kind,
                "first": min(r["trade_date"] for r in got).isoformat(),
                "last": max(r["trade_date"] for r in got).isoformat(),
                "required_last": required_last.isoformat(),
            }
            if errors:
                info[sid]["errors"] = errors
        else:
            cached = load_cache(sid)
            if cached:
                rows.extend(cached)
                info[sid] = {
                    "status": "cached",
                    "rows": len(cached),
                    "last": max(r["trade_date"] for r in cached).isoformat(),
                    "errors": errors,
                }
            else:
                info[sid] = {"status": "fail", "errors": errors}
        time.sleep(0.8)
    return rows, info


CSI_INDUSTRIES = [
    ("000928", "能源"), ("000929", "材料"), ("000930", "工业"), ("000931", "可选消费"),
    ("000932", "主要消费"), ("000933", "医药卫生"), ("000934", "金融"),
    ("000935", "信息技术"), ("000936", "电信业务"), ("000937", "公用事业"),
]


def _merge_cache(sid: str, got: list[dict], start: dt.date, end: dt.date) -> list[dict]:
    """把本次抓取与本地缓存合并（只保留 [start, end]），本次抓取优先。"""
    cached = [r for r in load_cache(sid) if start <= r["trade_date"] <= end]
    if not cached:
        return got
    byday = {r["trade_date"]: r for r in cached}
    byday.update({r["trade_date"]: r for r in got})
    return [byday[k] for k in sorted(byday)]


def collect_industries(start: dt.date, end: dt.date) -> tuple[list[dict], dict]:
    """中证 10 条一级行业指数（腾讯日线），用于行业扩散率与广度代理。"""
    rows: list[dict] = []
    info: dict = {}
    required_last = latest_closed_day(end)
    for code, name in CSI_INDUSTRIES:
        sid = f"industry.csi.{code}.close"
        series = catalog.by_id(sid)
        try:
            got = sources.tencent_kline(f"sh{code}", start, end, series)
            got = _merge_cache(sid, got, start, end)
            rows.extend(got)
            info[sid] = {
                "status": "ok" if _looks_complete(series, got, start, end, required_last) else "partial",
                "rows": len(got),
                "label": name,
                "first": got[0]["trade_date"].isoformat() if got else None,
                "last": got[-1]["trade_date"].isoformat() if got else None,
                "required_last": required_last.isoformat(),
            }
        except Exception as exc:  # noqa: BLE001
            cached = [r for r in load_cache(sid) if start <= r["trade_date"] <= end]
            if cached:
                rows.extend(cached)
                info[sid] = {"status": "cached", "rows": len(cached), "error": repr(exc)}
            else:
                info[sid] = {"status": "fail", "error": repr(exc)}
        time.sleep(0.25)
    return rows, info


def collect_money(start: dt.date, end: dt.date) -> tuple[list[dict], dict]:
    """M1/M2 同比（人民银行数据，东财数据中心转发）。"""
    s1 = catalog.by_id("macro.m1_yoy")
    s2 = catalog.by_id("macro.m2_yoy")
    try:
        rows = sources.em_money_supply(start, end, s1, s2)
    except Exception as exc:  # noqa: BLE001
        rows = []
        err = repr(exc)
    else:
        err = None
    info: dict = {}
    for series in (s1, s2):
        sid = series["series_id"]
        got = [r for r in rows if r["series_id"] == sid]
        if not got:
            cached = [r for r in load_cache(sid) if start <= r["trade_date"] <= end]
            if cached:
                rows.extend(cached)
                info[sid] = {"status": "cached", "rows": len(cached), "error": err}
            else:
                info[sid] = {"status": "fail", "error": err}
            continue
        got = _merge_cache(sid, got, start, end)
        rows = [r for r in rows if r["series_id"] != sid] + got
        info[sid] = {"status": "ok", "rows": len(got),
                     "first": got[0]["trade_date"].isoformat(),
                     "last": got[-1]["trade_date"].isoformat()}
    return rows, info


def collect_dr007(start: dt.date, end: dt.date) -> tuple[list[dict], dict]:
    series = catalog.by_id("rate.dr007")
    try:
        rows = sources.dr007_daily(start, end, series)
        return rows, {"rate.dr007": {"status": "ok", "rows": len(rows)}}
    except Exception as exc:  # noqa: BLE001
        return [], {"rate.dr007": {"status": "fail", "error": repr(exc)}}


def collect_margin(start: dt.date, end: dt.date) -> tuple[list[dict], dict]:
    rows: list[dict] = []
    info: dict = {}
    try:
        data = sources.em_margin_history(start, end)
        info["em_margin_history"] = {"status": "ok", "rows": len(data)}
    except Exception as exc:  # noqa: BLE001
        return [], {"em_margin_history": {"status": "fail", "error": repr(exc)}}
    s_rzye = catalog.by_id("margin.total.rzye")
    s_cap = catalog.by_id("mkt.float_mktcap")
    s_ratio = catalog.by_id("margin.balance_ratio")
    ref = "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_RZRQ_LSHJ"
    for rec in data:
        day = rec["trade_date"]
        if rec.get("rzye"):
            rows.append(sources._obs(s_rzye, day, rec["rzye"], quality="third_party_cross_checked", source_ref=ref))
        if rec.get("ltsz"):
            rows.append(sources._obs(s_cap, day, rec["ltsz"], quality="third_party_cross_checked", source_ref=ref))
        if rec.get("rzye") and rec.get("ltsz"):
            rows.append(sources._obs(s_ratio, day, rec["rzye"] / rec["ltsz"] * 100.0,
                                     quality="single_source", source_ref=ref))
    info["margin.total.rzye"] = {"status": "ok", "rows": len(data)}
    info["mkt.float_mktcap"] = {"status": "ok", "rows": len(data)}
    info["margin.balance_ratio"] = {"status": "ok", "rows": len(data)}
    # 上交所单市场序列：顺带核对（失败不阻塞）
    try:
        sse = sources.sse_margin(max(start, dt.date(2010, 3, 31)), end)
        s_sse = catalog.by_id("margin.sse.rzye")
        for day, balance, _buy in sse:
            rows.append(sources._obs(s_sse, day, balance, source_ref="query.sse.com.cn/queryMargin.do"))
        info["margin.sse.rzye"] = {"status": "ok", "rows": len(sse)}
    except Exception as exc:  # noqa: BLE001
        info["margin.sse.rzye"] = {"status": "fail", "error": repr(exc)}
    return rows, info


def _trading_days(start: dt.date, end: dt.date) -> list[dt.date]:
    """交易日历：优先当日已更新的行情源，中证官网滞后时只作历史补充。"""
    series = catalog.by_id("idx.000300.close")
    required_last = latest_closed_day(end)
    best: list[dt.date] = []
    for fetcher in (
        lambda: sources.tencent_kline("sh000300", start, end, series),
        lambda: sources.eastmoney_kline("1.000300", start, end, series),
        lambda: sources.csindex_daily("000300", start, end, series),
        lambda: sources.sse_yunhq_daily("000300", start, end, series),
    ):
        try:
            days = sorted({r["trade_date"] for r in fetcher()})
        except Exception:  # noqa: BLE001
            continue
        if not days:
            continue
        if len(days) > len(best):
            best = days
        if days[-1] >= required_last:
            return days
    if best:
        return best
    cached = sorted({r["trade_date"] for r in load_cache("idx.000300.close") if start <= r["trade_date"] <= end})
    if cached:
        return cached
    out, cur = [], start
    while cur <= end:
        if cur.weekday() < 5:
            out.append(cur)
        cur += dt.timedelta(days=1)
    return out


def collect_etf(start: dt.date, end: dt.date, mode: str = "sample",
                workers: int = 6) -> tuple[list[dict], dict]:
    rows: list[dict] = []
    info: dict = {}
    sse_tickers = [(t, n) for t, ex, n, _ in catalog.DEFENSIVE_ETFS if ex == "sse"]
    szse_tickers = [(t, n) for t, ex, n, _ in catalog.DEFENSIVE_ETFS if ex == "szse"]
    series = {t: catalog.etf_share_series(t, "sse") for t, _ in sse_tickers}
    series.update({t: catalog.etf_share_series(t, "szse") for t, _ in szse_tickers})

    # 深市：官方口径不回溯历史，自接入日（coverage_start）起按日自建
    if szse_tickers:
        got_sz = 0
        szse_start = dt.date.fromisoformat(series[szse_tickers[0][0]]["coverage_start"] or "2026-12-16")
        cur = max(start, szse_start)
        while cur <= end:
            stop = min(cur + dt.timedelta(days=180), end)
            try:
                book = sources.szse_etf_shares(cur, stop)
                for day, ticker, shares in book:
                    if ticker in series:
                        rows.append(sources._obs(series[ticker], day, shares))
                        got_sz += 1
            except Exception as exc:  # noqa: BLE001
                info.setdefault("etf.szse.errors", []).append(f"{cur}~{stop}: {exc!r}")
            cur = stop + dt.timedelta(days=1)
            time.sleep(0.2)
        info["etf.szse.rows"] = {"status": "ok" if got_sz else "empty", "rows": got_sz}

    # 沪市：按 STAT_DATE 逐日
    if sse_tickers:
        cal_start = max(start, dt.date(2012, 1, 4))
        days = _trading_days(cal_start, end)
        if mode == "sample":
            picks = set()
            prev = None
            for d in days:
                if prev is not None and d.month != prev.month:
                    picks.add(prev)  # 每月最后一个交易日
                prev = d
            picks.add(days[-1])
            # 只保留月末 + 最近 20 天
            days = sorted([d for d in days if d in picks or (end - d).days <= 20])
        got = 0
        errors = 0
        days_with_data: list[dt.date] = []

        def one(day: dt.date):
            try:
                book = sources.sse_etf_shares(day)
                return day, book, None
            except Exception as exc:  # noqa: BLE001
                return day, {}, exc

        with futures.ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
            for day, book, err in pool.map(one, days):
                if err is not None:
                    errors += 1
                    continue
                hit = False
                for ticker, _ in sse_tickers:
                    if ticker in book:
                        rows.append(sources._obs(series[ticker], day, book[ticker]))
                        got += 1
                        hit = True
                if hit:
                    days_with_data.append(day)
        info["etf.sse.rows"] = {"status": "ok" if got else "empty", "rows": got,
                                "sampled_days": len(days), "errors": errors,
                                "last": max(days_with_data).isoformat() if days_with_data else None,
                                "required_last": (days[-1].isoformat() if days else None)}
    return rows, info


def collect_turnover() -> tuple[list[dict], dict]:
    try:
        row = sources.market_turnover(catalog.by_id("mkt.turnover.total"))
        return [row], {"mkt.turnover.total": {"status": "ok", "rows": 1}}
    except Exception as exc:  # noqa: BLE001
        return [], {"mkt.turnover.total": {"status": "fail", "error": repr(exc)}}


# ---------------------------------------------------------------------------
# 报告与写库
# ---------------------------------------------------------------------------
def summarize(rows: list[dict]) -> dict:
    by: dict[str, list[dt.date]] = defaultdict(list)
    for r in rows:
        by[r["series_id"]].append(r["trade_date"])
    out = {}
    for sid, days in by.items():
        ds = sorted(set(days))
        out[sid] = {
            "rows": len(ds),
            "first": ds[0].isoformat(),
            "last": ds[-1].isoformat(),
            "years": round((ds[-1] - ds[0]).days / 365.25, 1),
        }
    return out


def _cache_first_date(series_id: str) -> str | None:
    path = CACHE / f"{series_id}.json"
    if not path.exists():
        return None
    try:
        rows = json.loads(path.read_text(encoding="utf-8"))
        days = [str(r.get("trade_date"))[:10] for r in rows if r.get("trade_date")]
        return min(days) if days else None
    except Exception:  # noqa: BLE001
        return None


def _pick_coverage_start(item: dict) -> str | None:
    declared = item.get("coverage_start")
    actual = _cache_first_date(item["series_id"])
    if actual and (declared is None or actual > declared):
        return actual
    return declared


def catalog_rows() -> list[dict]:
    out = []
    for i, item in enumerate(catalog.expanded_series()):
        note = item.get("note") or ""
        if item.get("status") != "live":
            note = f"[{item['status']}] {note}".strip()
        out.append({
            "series_id": item["series_id"],
            "track": item["track"],
            "module": item["module"],
            "label": item["label"],
            "unit": item.get("unit"),
            "frequency": item["frequency"],
            "coverage_mode": item["coverage_mode"],
            "coverage_start": _pick_coverage_start(item),
            "coverage_note": note or None,
            "source": item.get("source"),
            "is_proxy": bool(item.get("is_proxy")),
            "badge": item.get("badge"),
            "sort_order": i,
        })
    return out


def drop_before_coverage(rows: list[dict]) -> list[dict]:
    """按 catalog 声明的客观覆盖起点裁掉源站混入的基日/测试行。"""
    cov: dict[str, dt.date] = {}
    for item in catalog.SERIES:
        if item.get("coverage_start"):
            cov[item["series_id"]] = dt.date.fromisoformat(item["coverage_start"])
    for ticker, exchange, _, _ in catalog.DEFENSIVE_ETFS:
        sid = f"etf.share.{exchange}.{ticker}"
        base = catalog.by_id(f"etf.share.{exchange}.{{ticker}}")
        if base.get("coverage_start"):
            cov[sid] = dt.date.fromisoformat(base["coverage_start"])
    out = []
    for r in rows:
        floor = cov.get(r["series_id"])
        if floor and r["trade_date"] < floor:
            continue
        out.append(r)
    return out


def dedupe(rows: list[dict]) -> list[dict]:
    seen = {}
    for r in rows:
        key = (r["series_id"], r["reference_period"], r["published_at"])
        seen[key] = r
    return list(seen.values())


def main() -> int:
    ap = argparse.ArgumentParser(description="A-RARI 采集入库")
    ap.add_argument("--dry-run", action="store_true", help="只拉数、出报告，不写库")
    ap.add_argument("--only", default=None,
                    help="indices,dr007,margin,etf,turnover,industries,money（逗号分隔）")
    ap.add_argument("--start", default="2010-01-01")
    ap.add_argument("--end", default=TODAY.isoformat())
    ap.add_argument("--etf-sse-mode", default="sample", choices=["sample", "full"])
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--from-cache", action="store_true",
                    help="不联网，直接用 data/arari/cache 的本地缓存写库")
    args = ap.parse_args()

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    start = dt.date.fromisoformat(args.start)
    end = dt.date.fromisoformat(args.end)
    selected = [s.strip() for s in (args.only or "indices,dr007,margin,etf,turnover,industries,money").split(",") if s.strip()]

    rows: list[dict] = []
    info: dict = {}
    if args.from_cache:
        selected = []
        files = sorted(CACHE.glob("*.json")) if CACHE.exists() else []
        for f in files:
            got = load_cache(f.stem)
            rows.extend(got)
            info[f.stem] = {"status": "cache", "rows": len(got)}
        print(f"[from-cache] 载入 {len(files)} 个本地缓存，共 {len(rows)} 行", flush=True)
    for name in selected:
        print(f"== {name} ==", flush=True)
        t0 = time.time()
        try:
            if name == "indices":
                got, meta = collect_indices(start, end)
            elif name == "dr007":
                got, meta = collect_dr007(start, end)
            elif name == "margin":
                got, meta = collect_margin(start, end)
            elif name == "etf":
                got, meta = collect_etf(start, end, args.etf_sse_mode, args.workers)
            elif name == "turnover":
                got, meta = collect_turnover()
            elif name == "industries":
                got, meta = collect_industries(start, end)
            elif name == "money":
                got, meta = collect_money(start, end)
            else:
                raise SystemExit(f"未知任务: {name}")
        except Exception:  # noqa: BLE001
            traceback.print_exc()
            got, meta = [], {name: {"status": "fail"}}
        print(json.dumps(meta, ensure_ascii=False, indent=2), flush=True)
        print(f"rows={len(got)} seconds={round(time.time()-t0, 1)}", flush=True)
        rows.extend(got)
        info.update(meta)

    rows = drop_before_coverage(rows)
    rows = dedupe(rows)
    save_cache(rows)
    report = {"generated_at": dt.datetime.now(CN).isoformat(), "dry_run": args.dry_run,
              "coverage": summarize(rows), "tasks": info}
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2, default=str), encoding="utf-8")
    print("\n覆盖率摘要：")
    print(json.dumps(report["coverage"], ensure_ascii=False, indent=2, default=str))

    if args.dry_run:
        print(f"\n[dry-run] 未写库；报告 -> {REPORT}")
        return 0

    env = env_loader.load_env(ROOT)
    n_cat = supabase_upsert("arari_series_catalog", catalog_rows(), "series_id", env)
    n_ser = supabase_upsert("arari_series", rows, "series_id,reference_period,published_at", env)
    print(f"\n写入完成：catalog {n_cat} 行，series {n_ser} 行；报告 -> {REPORT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
