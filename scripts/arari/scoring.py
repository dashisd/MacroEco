"""A-RARI v2.0 评分引擎（P3）。

单轨（RAI / MFI）→ 五模块 → 指标三层结构：

  指标分 = 0.4 × Pct(Δ5) + 0.4 × Pct(Δ20) + 0.2 × Pct(level)
  Pct(x) = 过去 252 个交易日内的缩尾（2.5%/97.5%）百分位
  反向指标 = 100 - 指标分

模块分 = 可用指标分的等权平均；原始权重缺失重归一化：
  - 有效模块原始权重和 < 70%           → NA（na_coverage）
  - RAI 三大核心模块 style/etf/liquidity 失效 ≥2 → NA（na_core_breaker）
  - 缺失模块写入 missing_modules，缺失不补 0 / 50

用法（cd scripts）：
  python -m arari.scoring --dry-run          # 只算分并导出 CSV/JSON
  python -m arari.scoring                    # 同时写 Supabase arari_scores（表存在时）
  python -m arari.scoring --self-test        # 公式自检
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import sys
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np
import pandas as pd

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from arari import catalog, env_loader
else:
    from . import catalog, env_loader

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / "data" / "arari" / "cache"
OUT_DIR = ROOT / "data" / "arari" / "scores"
PUBLIC_JSON = ROOT / "public" / "data" / "arari-scores.json"
ENGINE_VERSION = "arari-2.0.0"
WINDOW = 252
MIN_PERIODS = 120
# 静态 JSON 中每指标保留的近端交易日数量（约 2 年，够画 1 年曲线并计算 20D）
PUBLIC_INDICATOR_TAIL = 520
# 写入 Supabase 指标序列表的近端交易日数量
DB_INDICATOR_TAIL = 800

MODULES = [
    "rai_style", "rai_etf", "rai_cycle", "rai_national_team", "rai_liquidity",
    "mfi_leverage", "mfi_divergence", "mfi_crowding", "mfi_tail_risk", "mfi_funding_stress",
]
MODULE_LABEL = {
    "rai_style": "策略风格与风险赔率", "rai_etf": "机构与行业 ETF 轮动",
    "rai_cycle": "行业周期与宏观边际", "rai_national_team": "“国家队”与托底指纹",
    "rai_liquidity": "政策与流动性指引", "mfi_leverage": "杠杆拥挤风险",
    "mfi_divergence": "市场内部背离", "mfi_crowding": "资金集中与抱团拥挤",
    "mfi_tail_risk": "波动与尾部回撤", "mfi_funding_stress": "短端流动性压力",
}
TRACK_OF = {m: ("RAI" if m.startswith("rai_") else "MFI") for m in MODULES}
WEIGHT = {m: catalog.MODULE_WEIGHT[m] for m in MODULES}
CORE = catalog.CORE_MODULES

QUADRANT = [
    ("red", 75, None, 65, None),
    ("best", 60, 75, None, 45),
    ("range", 40, 60, 40, 60),
    ("release", None, 30, 65, None),
    ("pocket", None, 30, None, 45),
]

ETF_SSE = ["etf.share.sse.510880", "etf.share.sse.512800", "etf.share.sse.512890",
           "etf.share.sse.515180"]
ETF_SZSE = ["etf.share.szse.159905"]
INDUSTRIES = [f"industry.csi.{code}.close" for code in
              ("000928", "000929", "000930", "000931", "000932", "000933", "000934", "000935", "000936", "000937")]

SERIES_IDS = [
    "idx.000300.close", "idx.000922.close", "idx.000985.close", "idx.932000.close", "idx.399006.close",
    "rate.dr007", "margin.total.rzye", "margin.balance_ratio", "mkt.float_mktcap",
    "macro.m1_yoy", "macro.m2_yoy",
    *INDUSTRIES, *ETF_SSE, *ETF_SZSE,
]


# ---------------------------------------------------------------------------
# 数据装载
# ---------------------------------------------------------------------------
def _load_cache_frame(sid: str) -> pd.DataFrame | None:
    path = CACHE / f"{sid}.json"
    if not path.exists():
        return None
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return None
    rows = []
    for item in raw:
        day = item.get("trade_date")
        val = item.get("value")
        if not day or val is None:
            continue
        try:
            rows.append((dt.date.fromisoformat(str(day)[:10]), float(val),
                         str(item.get("published_at") or "")))
        except ValueError:
            continue
    if not rows:
        return None
    df = pd.DataFrame(rows, columns=["trade_date", "value", "published_at"])
    return df.drop_duplicates(subset="trade_date", keep="last").sort_values("trade_date")


MAX_SUPABASE_PAGES = 500


def _supabase_get(table: str, query: str, env: dict) -> list[dict]:
    url = (env.get("SUPABASE_URL") or env.get("VITE_SUPABASE_URL") or "").rstrip("/")
    key = env.get("SUPABASE_SERVICE_ROLE_KEY")
    if not url or not key:
        raise RuntimeError("缺少 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY")
    out: list[dict] = []
    page = 0
    while True:
        if page >= MAX_SUPABASE_PAGES:
            raise RuntimeError(f"Supabase 分页超过 {MAX_SUPABASE_PAGES} 页上限：{table}")
        endpoint = f"{url}/rest/v1/{table}?{query}&limit=1000&offset={page * 1000}"
        req = urllib.request.Request(endpoint, headers={
            "apikey": key, "Authorization": f"Bearer {key}",
            "Accept": "application/json", "User-Agent": "arari-scoring/2.0",
        })
        with urllib.request.urlopen(req, timeout=60) as resp:
            chunk = json.loads(resp.read().decode("utf-8"))
        out.extend(chunk)
        if len(chunk) < 1000:
            break
        page += 1
    return out


def coverage_start_of(sid: str) -> str | None:
    """返回自建序列（self_built_forward）的接入日；历史本身可用的返回 None。"""
    try:
        if sid.startswith("etf.share."):
            _, _, exchange, ticker = sid.split(".")
            item = catalog.etf_share_series(ticker, exchange)
        else:
            item = catalog.by_id(sid)
    except KeyError:
        return None
    if item.get("coverage_mode") == "self_built_forward":
        return item.get("coverage_start")
    return None


def load_book(source: str = "cache") -> dict[str, pd.Series]:
    """返回 {series_id: Series(index=可用日期, value)}。

    monthly 序列按 published_at 日期生效（PIT），daily 按 trade_date。
    """
    book: dict[str, pd.Series] = {}
    rows_by_id: dict[str, list[list]] = {}
    if source == "supabase":
        env = env_loader.load_env(ROOT)
        try:
            rows = _supabase_get(
                "arari_series",
                "select=series_id,trade_date,reference_period,published_at,value&order=reference_period.asc",
                env,
            )
        except Exception as exc:  # noqa: BLE001
            print(f"[warn] Supabase 读取失败（{exc}），回退本地缓存", flush=True)
            rows = []
        for r in rows:
            if r.get("value") is None:
                continue
            sid = r["series_id"]
            avail = r.get("trade_date") or r.get("reference_period")
            pub = str(r.get("published_at") or "")[:10]
            if pub and pub > str(avail):
                avail = pub
            rows_by_id.setdefault(sid, []).append([avail, float(r["value"])])
    for sid in SERIES_IDS:
        df = _load_cache_frame(sid)
        if df is None and sid not in rows_by_id:
            continue
        frames = []
        if sid in rows_by_id:
            frames.append(pd.DataFrame(rows_by_id[sid], columns=["avail", "value"]).assign(trade_date=lambda d: d["avail"]))
        elif df is not None:
            series = catalog.by_id(sid) if sid in {s["series_id"] for s in catalog.SERIES} else None
            monthly = bool(series and series["frequency"] == "monthly")
            frame = df.copy()
            if monthly:
                pub = frame["published_at"].str.slice(0, 10)
                frame["avail"] = np.where(pub > frame["trade_date"].astype(str), pub, frame["trade_date"].astype(str))
            else:
                frame["avail"] = frame["trade_date"].astype(str)
            frames.append(frame[["avail", "value"]])
        if not frames:
            continue
        frame = pd.concat(frames)
        frame = frame.dropna(subset=["value"]).drop_duplicates(subset="avail", keep="last")
        idx = pd.to_datetime(frame["avail"])
        s = pd.Series(frame["value"].astype(float).values, index=idx).sort_index()
        s = s[~s.index.duplicated(keep="last")]
        floor = coverage_start_of(sid)
        if floor:
            s = s[s.index >= pd.Timestamp(floor)]
        if not s.empty:
            book[sid] = s
    return book


# ---------------------------------------------------------------------------
# 工具：对齐与百分位
# ---------------------------------------------------------------------------
def align(series: pd.Series, calendar: pd.DatetimeIndex, ttl_days: int) -> pd.Series:
    """按交易日历前向对齐，超过 TTL 自然日视为缺失。"""
    if series is None or series.empty:
        return pd.Series(np.nan, index=calendar)
    s = series[~series.index.duplicated(keep="last")].sort_index()
    values = s.reindex(calendar, method="ffill")
    last_obs = pd.Series(s.index, index=s.index).reindex(calendar, method="ffill")
    last_idx = pd.DatetimeIndex(pd.to_datetime(last_obs.to_numpy()))
    age = (calendar - last_idx).days
    values = values.where(age <= ttl_days)
    return values


def _winsorize(s: pd.Series) -> pd.Series:
    lo = s.rolling(WINDOW, min_periods=MIN_PERIODS).quantile(0.025)
    hi = s.rolling(WINDOW, min_periods=MIN_PERIODS).quantile(0.975)
    return s.clip(lower=lo, upper=hi)


def pct_rank(s: pd.Series) -> pd.Series:
    clipped = _winsorize(s)
    return clipped.rolling(WINDOW, min_periods=MIN_PERIODS).rank(pct=True) * 100.0


def indicator_score(quantity: pd.Series, polarity: str = "positive") -> pd.Series:
    """0.4*Pct(Δ5) + 0.4*Pct(Δ20) + 0.2*Pct(level)，反向取 100-x。"""
    q = quantity.astype(float)
    score = 0.4 * pct_rank(q.diff(5)) + 0.4 * pct_rank(q.diff(20)) + 0.2 * pct_rank(q)
    if polarity == "inverse":
        score = 100.0 - score
    return score.clip(lower=0.0, upper=100.0)


def _log_ret(s: pd.Series) -> pd.Series:
    return np.log(s.astype(float)).diff()


def realized_vol(s: pd.Series, window: int = 20) -> pd.Series:
    return _log_ret(s).rolling(window, min_periods=max(10, window // 2)).std() * math.sqrt(252) * 100.0


def chg(s: pd.Series, window: int) -> pd.Series:
    return s.astype(float) / s.astype(float).shift(window) - 1.0


def rolling_zscore(s: pd.Series, window: int = WINDOW,
                   min_periods: int = MIN_PERIODS) -> pd.Series:
    """滚动 Z-score：Z_t = (x_t - mu_t) / sigma_t，sigma 为总体标准差。"""
    x = s.astype(float)
    mean = x.rolling(window, min_periods=min_periods).mean()
    std = x.rolling(window, min_periods=min_periods).std(ddof=0)
    return (x - mean) / std.replace(0.0, np.nan)


def breadth_ma(s: pd.Series, window: int = 20) -> pd.Series:
    ma = s.rolling(window, min_periods=window // 2).mean()
    return (s > ma).astype(float).where(ma.notna())


# ---------------------------------------------------------------------------
# 模块构造
# ---------------------------------------------------------------------------
def build_modules(book: dict[str, pd.Series], calendar: pd.DatetimeIndex) -> tuple[
        dict[str, pd.Series], dict, dict[str, dict[str, pd.Series]],
        dict[str, dict[str, list[tuple[str, pd.Series | None]]]]]:
    def get(sid: str, ttl: int = 3) -> pd.Series | None:
        s = book.get(sid)
        return None if s is None else align(s, calendar, ttl)

    detail: dict[str, list[dict]] = {}
    modules: dict[str, pd.Series] = {}
    indicator_values: dict[str, dict[str, pd.Series]] = {}
    # 仅做同图对照展示、不参与打分的叠加序列：module -> 主指标名 -> [(叠加名, series)]
    indicator_overlays: dict[str, dict[str, list[tuple[str, pd.Series | None]]]] = {}

    def assemble(module: str, parts: list[tuple[str, pd.Series | None, str]]) -> None:
        usable = [(name, indicator_score(q, pol)) for name, q, pol in parts if q is not None and q.notna().sum() > MIN_PERIODS]
        detail[module] = [
            {"indicator": name, "polarity": pol, "available": bool(q is not None and q.notna().sum() > 0)}
            for name, q, pol in parts
        ]
        bucket = indicator_values.setdefault(module, {})
        for name, q, _pol in parts:
            if q is not None:
                bucket[name] = q.reindex(calendar)
        if not usable:
            modules[module] = pd.Series(np.nan, index=calendar)
            return
        frame = pd.concat([s.rename(name) for name, s in usable], axis=1, sort=False)
        modules[module] = frame.mean(axis=1, skipna=True).where(frame.notna().any(axis=1))

    # RAI 1 策略风格
    close300, close922, close985 = get("idx.000300.close", 1), get("idx.000922.close", 1), get("idx.000985.close", 1)
    close2000, close396 = get("idx.932000.close", 1), get("idx.399006.close", 1)
    style_growth = None
    if close396 is not None and close922 is not None:
        # S_t = 创业板指 20 日收益 − 中证红利 20 日收益（百分点）
        spread = (chg(close396, 20) - chg(close922, 20)).dropna() * 100.0
        # Z_t = (S_t − 252 日均值) / 252 日总体标准差
        style_growth = rolling_zscore(spread)
    style_micro = realized_vol(close2000) if close2000 is not None else None
    assemble("rai_style", [
        ("成长/红利相对强弱Z-score(20D)", style_growth, "positive"),
        ("中证2000 20日波动率", style_micro, "positive"),
        ("ERP(PE-TTM−10Y国债)", None, "positive"),
    ])
    # 同一张图上叠加：沪深300 14日 / 创业板指 20日波动率。
    # 算法与主序列一致：realized_vol = N 日对数收益滚动标准差 × √252 × 100（沪深300 取 14 日窗口，其余 20 日；仅展示，不参与打分）。
    indicator_overlays["rai_style"] = {
        "中证2000 20日波动率": [
            ("沪深300 14日波动率", realized_vol(close300, 14) if close300 is not None else None),
            ("创业板指 20日波动率", realized_vol(close396) if close396 is not None else None),
        ],
    }

    # RAI 2 ETF 轮动
    shares = {}
    for sid in ETF_SSE + ETF_SZSE:
        s = get(sid, 2)
        if s is not None:
            shares[sid] = s
    etf_total = pd.concat(shares.values(), axis=1).sum(axis=1, min_count=1) if shares else None
    etf_growth = etf_total.pct_change(5, fill_method=None) * 100.0 if etf_total is not None else None
    etf_breadth = None
    if shares:
        g = pd.concat({k: chg(v, 5) for k, v in shares.items()}, axis=1)
        etf_breadth = (g > 0).sum(axis=1) / g.notna().sum(axis=1).replace(0, np.nan) * 100.0
        etf_breadth = etf_breadth.where(g.notna().sum(axis=1) >= 2)
    margin_bal, float_cap = get("margin.total.rzye", 2), get("mkt.float_mktcap", 2)
    margin_intensity = None
    if margin_bal is not None and float_cap is not None:
        margin_intensity = (margin_bal.diff(5) / float_cap.replace(0, np.nan)) * 100.0
    assemble("rai_etf", [
        ("防御ETF 5日净份额增速", etf_growth, "inverse"),
        ("防御ETF(红利，银行，低波）5日净申购广度", etf_breadth, "positive"),
        ("两融5日净买入/流通市值", margin_intensity, "positive"),
    ])

    # RAI 3 周期与宏观边际
    m1, m2 = get("macro.m1_yoy", 45), get("macro.m2_yoy", 45)
    scissors = (m1 - m2).dropna() if m1 is not None and m2 is not None else None
    industry_closes = {sid: get(sid, 3) for sid in INDUSTRIES}
    industry_closes = {k: v for k, v in industry_closes.items() if v is not None}
    industry_breadth = None
    if industry_closes:
        b = pd.concat({k: breadth_ma(v, 20) for k, v in industry_closes.items()}, axis=1)
        industry_breadth = b.mean(axis=1, skipna=True) * 100.0
        industry_breadth = industry_breadth.where(b.notna().sum(axis=1) >= 5)
    assemble("rai_cycle", [
        ("M1−M2 剪刀差", scissors, "positive"),
        ("中证行业站上MA20占比", industry_breadth, "positive"),
        ("USD/CNH 动量 + 中美利差", None, "positive"),
        ("信用活化（企业中长贷）", None, "positive"),
    ])

    # RAI 4 国家队（V1 无可用免费源）
    assemble("rai_national_team", [
        ("宽基ETF尾盘脉冲", None, "positive"),
        ("权重背离与份额闭环", None, "positive"),
    ])

    # RAI 5 流动性
    dr = get("rate.dr007", 3)
    dr_spread = (dr.rolling(5, min_periods=3).mean() - dr.rolling(20, min_periods=10).median()).dropna() if dr is not None else None
    assemble("rai_liquidity", [
        ("DR007 5日均值−20日中位数", dr_spread, "inverse"),
        ("OMO 5日净投放", None, "positive"),
    ])

    # MFI 1 杠杆
    ratio = get("margin.balance_ratio", 2)
    accel = None
    if margin_bal is not None:
        accel = (chg(margin_bal, 5) - chg(margin_bal, 20)) * 100.0
    assemble("mfi_leverage", [
        ("融资余额/流通市值", ratio, "positive"),
        ("融资余额5日−20日加速度", accel, "positive"),
    ])

    # MFI 2 内部背离
    div = None
    if close300 is not None and industry_breadth is not None:
        div = (chg(close300, 20) * 100.0 - industry_breadth.diff(20)).dropna()
    assemble("mfi_divergence", [
        ("沪深300 20日涨幅−行业广度变化", div, "positive"),
        ("国家队托底频次", None, "positive"),
    ])

    # MFI 3 拥挤
    hhi = None
    if len(shares) >= 2:
        changes = pd.concat({k: v.diff(5) for k, v in shares.items()}, axis=1).clip(lower=0)
        total_chg = changes.sum(axis=1, min_count=1)
        part = changes.div(total_chg.replace(0, np.nan), axis=0)
        hhi = (part ** 2).sum(axis=1, min_count=1).where(changes.notna().sum(axis=1) >= 2) * 100.0
    assemble("mfi_crowding", [
        ("ETF 5日份额扩张 HHI", hhi, "positive"),
        ("行业成交额 CR5", None, "positive"),
    ])

    # MFI 4 尾部
    vol_all, vol_small, dd = None, None, None
    if close985 is not None:
        vol_all = realized_vol(close985)
        dd = -(close985 / close985.rolling(20, min_periods=10).max() - 1.0) * 100.0
    if close2000 is not None:
        vol_small = realized_vol(close2000)
    assemble("mfi_tail_risk", [
        ("中证全指 20日实现波动", vol_all, "positive"),
        ("中证2000 20日实现波动", vol_small, "positive"),
        ("中证全指 20日最大回撤", dd, "positive"),
    ])

    # MFI 5 短端压力
    dr_dev = (dr - dr.rolling(20, min_periods=10).median()).dropna() if dr is not None else None
    assemble("mfi_funding_stress", [
        ("DR007 偏离20日中枢", dr_dev, "positive"),
        ("全A成交额连续萎缩", None, "positive"),
    ])

    return modules, detail, indicator_values, indicator_overlays


# ---------------------------------------------------------------------------
# 轨道合成
# ---------------------------------------------------------------------------
def classify_quadrant(rai: float, mfi: float) -> str:
    for qid, rai_min, rai_max, mfi_min, mfi_max in QUADRANT:
        if rai_min is not None and not rai > rai_min:
            continue
        if rai_max is not None and not rai <= rai_max:
            continue
        if mfi_min is not None and not mfi > mfi_min:
            continue
        if mfi_max is not None and not mfi < mfi_max:
            continue
        return qid
    return "na"


def compose_track(modules: dict[str, pd.Series], track: str, calendar: pd.DatetimeIndex,
                  core: tuple[str, ...]) -> dict:
    names = [m for m in MODULES if TRACK_OF[m] == track]
    frame = pd.concat({m: modules[m] for m in names}, axis=1, sort=False) if names else pd.DataFrame(index=calendar)
    weights = pd.Series({m: WEIGHT[m] for m in names}, dtype=float)
    valid = frame.notna()
    coverage = valid.mul(weights, axis=1).sum(axis=1)
    weighted = frame.fillna(0.0).mul(weights, axis=1).sum(axis=1)

    score = (weighted / coverage.replace(0, np.nan)).where(coverage >= 70.0)
    missing_core = (~valid[list(core)]).sum(axis=1) if all(m in frame for m in core) else pd.Series(len(core), index=calendar)
    breaker = missing_core >= 2
    score = score.where(~breaker)
    missing_modules = valid.apply(lambda row: [m for m in names if not bool(row[m])], axis=1)

    status = pd.Series("ok", index=calendar)
    status = status.where(coverage >= 99.9, "partial")
    status = status.where(coverage >= 70.0, "na_coverage")
    if core:
        # 核心熔断最高优先
        status = status.where(~breaker, "na_core_breaker")

    return {
        "score": score.round(2),
        "coverage": coverage.round(1),
        "status": status,
        "missing": missing_modules,
        "modules": frame.round(2),
    }


def evaluate(book: dict[str, pd.Series], start: dt.date | None = None) -> tuple[pd.DataFrame, dict]:
    cal_source = book.get("idx.000300.close")
    if cal_source is None or cal_source.empty:
        raise RuntimeError("缺少 idx.000300.close，无法构建交易日历")
    calendar = pd.DatetimeIndex(sorted(cal_source.index))
    modules, detail, indicator_values, indicator_overlays = build_modules(book, calendar)
    rai = compose_track(modules, "RAI", calendar, tuple(CORE))
    mfi = compose_track(modules, "MFI", calendar, ())
    df = pd.DataFrame(index=calendar)
    df["rai"] = rai["score"]
    df["mfi"] = mfi["score"]
    df["rai_status"] = rai["status"]
    df["mfi_status"] = mfi["status"]
    df["rai_coverage"] = rai["coverage"]
    df["mfi_coverage"] = mfi["coverage"]
    for m in MODULES:
        df[m] = modules[m]
    df["rai_missing_modules"] = rai["missing"]
    df["mfi_missing_modules"] = mfi["missing"]
    def quad(row):
        if pd.isna(row["rai"]) or pd.isna(row["mfi"]):
            return "na"
        return classify_quadrant(float(row["rai"]), float(row["mfi"]))
    df["quadrant"] = df.apply(quad, axis=1)
    df["rai_locked"] = df["rai_status"].isin(["na_core_breaker", "na_coverage"])
    df.index.name = "trade_date"
    if start is not None:
        df = df[df.index >= pd.Timestamp(start)]
    meta = {"indicators": detail, "modules": {
        m: {"label": MODULE_LABEL[m], "weight": WEIGHT[m], "track": TRACK_OF[m]} for m in MODULES
    }, "indicatorSeries": indicator_values, "indicatorOverlays": indicator_overlays}
    return df, meta


# ---------------------------------------------------------------------------
# 输出
# ---------------------------------------------------------------------------
def _clean(v):
    if v is None:
        return None
    if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
        return None
    if isinstance(v, (np.floating,)):
        v = float(v)
        return None if math.isnan(v) or math.isinf(v) else round(v, 2)
    if isinstance(v, (np.integer,)):
        return int(v)
    return v


def to_db_rows(df: pd.DataFrame) -> list[dict]:
    rows = []
    for day, row in df.iterrows():
        if pd.isna(row["rai"]) and pd.isna(row["mfi"]):
            continue
        rows.append({
            "trade_date": day.date().isoformat(),
            "rai": _clean(row["rai"]),
            "mfi": _clean(row["mfi"]),
            "rai_status": row["rai_status"],
            "mfi_status": row["mfi_status"],
            "rai_coverage": _clean(row["rai_coverage"]),
            "mfi_coverage": _clean(row["mfi_coverage"]),
            **{m: _clean(row[m]) for m in MODULES},
            "quadrant": row["quadrant"],
            "rai_missing_modules": list(row["rai_missing_modules"]),
            "mfi_missing_modules": list(row["mfi_missing_modules"]),
            "rai_locked": bool(row["rai_locked"]),
            "engine_version": ENGINE_VERSION,
        })
    return rows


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


def _pick_start(declared, series_id: str) -> str | None:
    actual = _cache_first_date(series_id)
    if actual and (declared is None or actual > declared):
        return actual
    return declared


def write_public_json(df: pd.DataFrame, meta: dict) -> None:
    hist = []
    for day, row in df.iterrows():
        hist.append({
            "d": day.date().isoformat(),
            "rai": _clean(row["rai"]),
            "mfi": _clean(row["mfi"]),
            "rs": row["rai_status"],
            "ms": row["mfi_status"],
            "rc": _clean(row["rai_coverage"]),
            "mc": _clean(row["mfi_coverage"]),
            "rm": [m for m in row["rai_missing_modules"]],
            "mm": [m for m in row["mfi_missing_modules"]],
            "q": row["quadrant"],
        })
    latest = hist[-1] if hist else None
    modules = {}
    indicator_series = meta.get("indicatorSeries", {})
    overlay_meta = meta.get("indicatorOverlays", {})
    for m in MODULES:
        col = df[m].dropna()
        raw_indicators = meta["indicators"].get(m, [])
        indicator_meta = []
        module_series = indicator_series.get(m, {})
        module_overlays = overlay_meta.get(m, {})
        for item in raw_indicators:
            name = item["indicator"]
            series = module_series.get(name)
            points = []
            if series is not None:
                tail = series.dropna().tail(PUBLIC_INDICATOR_TAIL)
                points = [{"d": day.date().isoformat(), "v": _clean(val)} for day, val in tail.items()]
            entry = {
                "indicator": name,
                "polarity": item["polarity"],
                "available": bool(item["available"] and points),
                "series": points,
            }
            overlays = []
            for oname, oseries in module_overlays.get(name, []):
                if oseries is None:
                    continue
                otail = oseries.dropna().tail(PUBLIC_INDICATOR_TAIL)
                opts = [{"d": day.date().isoformat(), "v": _clean(val)} for day, val in otail.items()]
                if opts:
                    overlays.append({"indicator": oname, "series": opts})
            if overlays:
                entry["overlays"] = overlays
            indicator_meta.append(entry)
        modules[m] = {
            "label": MODULE_LABEL[m], "track": TRACK_OF[m], "weight": WEIGHT[m],
            "latest": _clean(col.iloc[-1]) if len(col) else None,
            "latestDate": col.index[-1].date().isoformat() if len(col) else None,
            "indicators": indicator_meta,
        }
    catalog_rows = []
    for item in catalog.expanded_series():
        if item.get("status") != "live":
            continue
        catalog_rows.append({
            "seriesId": item["series_id"], "track": item["track"], "module": item["module"],
            "label": item["label"], "frequency": item["frequency"],
            "coverageMode": item["coverage_mode"],
            "coverageStart": _pick_start(item.get("coverage_start"), item["series_id"]),
            "source": item.get("source"), "isProxy": bool(item.get("is_proxy")), "note": item.get("note"),
        })
    payload = {
        "generatedAt": dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds"),
        "engineVersion": ENGINE_VERSION,
        "latest": latest,
        "history": hist,
        "modules": modules,
        "catalog": catalog_rows,
    }
    PUBLIC_JSON.parent.mkdir(parents=True, exist_ok=True)
    PUBLIC_JSON.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


def to_indicator_db_rows(meta: dict) -> list[dict]:
    """把 build_modules 计算出的分项实际值转为 long-format 行。"""
    polarity_of = {}
    for module, items in meta.get("indicators", {}).items():
        for item in items:
            polarity_of[(module, item["indicator"])] = item["polarity"]
    rows: list[dict] = []
    for module, items in meta.get("indicatorSeries", {}).items():
        for indicator, series in items.items():
            if series is None:
                continue
            tail = series.dropna().tail(DB_INDICATOR_TAIL)
            polarity = polarity_of.get((module, indicator), "positive")
            for day, value in tail.items():
                clean = _clean(value)
                if clean is None:
                    continue
                rows.append({
                    "trade_date": day.date().isoformat(),
                    "module": module,
                    "indicator": indicator,
                    "value": clean,
                    "polarity": polarity,
                })
    for module, items in meta.get("indicatorOverlays", {}).items():
        for _main, pairs in items.items():
            for oname, oseries in pairs:
                if oseries is None:
                    continue
                tail = oseries.dropna().tail(DB_INDICATOR_TAIL)
                for day, value in tail.items():
                    clean = _clean(value)
                    if clean is None:
                        continue
                    rows.append({
                        "trade_date": day.date().isoformat(),
                        "module": module,
                        "indicator": oname,
                        "value": clean,
                        "polarity": "positive",
                    })
    rows.sort(key=lambda r: (r["trade_date"], r["module"], r["indicator"]))
    return rows


def _post_batches(url: str, key: str, table: str, on_conflict: str, rows: list[dict],
                  batch: int = 500) -> tuple[str | None, int]:
    endpoint = f"{url}/rest/v1/{table}?on_conflict={on_conflict}"
    headers = {
        "apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json",
        "Prefer": "resolution=merge-duplicates,return=minimal", "User-Agent": "arari-scoring/2.0",
    }
    total = 0
    for i in range(0, len(rows), batch):
        chunk = rows[i:i + batch]
        body = json.dumps(chunk, ensure_ascii=False, default=str).encode("utf-8")
        req = urllib.request.Request(endpoint, data=body, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=120) as resp:
            if resp.status >= 300:
                return f"{table} status {resp.status}", total
        total += len(chunk)
    return None, total


def write_supabase(rows: list[dict], env: dict, indicator_rows: list[dict] | None = None) -> str:
    url = (env.get("SUPABASE_URL") or env.get("VITE_SUPABASE_URL") or "").rstrip("/")
    key = env.get("SUPABASE_SERVICE_ROLE_KEY")
    if not url or not key:
        return "skip: 缺少 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY"
    try:
        _supabase_get("arari_scores", "select=trade_date", {**env, "SUPABASE_URL": url})
    except Exception as exc:  # noqa: BLE001
        return f"skip: arari_scores 不可用（{exc}）；请先执行 supabase/migrations/009_arari.sql"
    err, total = _post_batches(url, key, "arari_scores", "trade_date", rows, batch=400)
    if err:
        return f"fail: {err}"
    parts = [f"arari_scores {total} 行"]
    if indicator_rows:
        try:
            _supabase_get("arari_indicator_series", "select=trade_date&limit=1", {**env, "SUPABASE_URL": url})
        except Exception as exc:  # noqa: BLE001
            return f"partial: 已写评分 {total} 行，但 arari_indicator_series 不可用（{exc}）；请执行 010_arari_indicator_series.sql"
        err2, total2 = _post_batches(url, key, "arari_indicator_series",
                                     "trade_date,module,indicator", indicator_rows, batch=500)
        if err2:
            return f"partial: arari_scores {total} 行，arari_indicator_series 失败（{err2}）"
        parts.append(f"arari_indicator_series {total2} 行")
    return "ok: 写入 " + " + ".join(parts)


# ---------------------------------------------------------------------------
# self-test
# ---------------------------------------------------------------------------
def self_test() -> int:
    idx = pd.date_range("2023-01-02", periods=400, freq="B")
    trend = pd.Series(np.exp(np.linspace(0.0, 1.2, len(idx))), index=idx)
    s = indicator_score(trend)
    assert s.iloc[-1] > 90, s.iloc[-1]
    assert indicator_score(trend, "inverse").iloc[-1] < 10
    flat = pd.Series(1.0, index=idx)
    flat.iloc[-1] = 1.5  # 避免完全常数导致 diff 全为 0 无法排序
    assert indicator_score(flat).dropna().between(0, 100).all()
    z = rolling_zscore(pd.Series(np.sin(np.arange(len(idx)) / 12.0), index=idx))
    assert z.dropna().abs().max() < 10
    assert abs(float(z.dropna().mean())) < 0.2
    assert classify_quadrant(80, 70) == "red"
    assert classify_quadrant(65, 40) == "best"
    assert classify_quadrant(50, 50) == "range"
    assert classify_quadrant(20, 70) == "release"
    assert classify_quadrant(20, 40) == "pocket"
    assert classify_quadrant(40, 30) == "na"
    print("self-test ok")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="A-RARI v2.0 评分引擎")
    ap.add_argument("--dry-run", action="store_true", help="只计算并导出，不写 Supabase")
    ap.add_argument("--start", default="2010-01-01")
    ap.add_argument("--end", default=None)
    ap.add_argument("--source", default="cache", choices=["cache", "supabase"])
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args()
    if args.self_test:
        return self_test()
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    book = load_book(args.source)
    print(f"[load] {len(book)} 条序列（source={args.source}）", flush=True)
    df, meta = evaluate(book, dt.date.fromisoformat(args.start))
    if args.end:
        df = df[df.index <= pd.Timestamp(args.end)]
    scored = df[(df["rai"].notna()) | (df["mfi"].notna())]
    if scored.empty:
        print("[fail] 无任何可评分日期；请先运行采集脚本", flush=True)
        return 1
    print(f"[score] {len(scored)} 个交易日，{scored.index[0].date()} → {scored.index[-1].date()}", flush=True)
    last = scored.iloc[-1]
    print(f"[latest] {scored.index[-1].date()} RAI={last['rai']} ({last['rai_status']}, "
          f"cov={last['rai_coverage']}) MFI={last['mfi']} ({last['mfi_status']}, cov={last['mfi_coverage']}) "
          f"quadrant={last['quadrant']}", flush=True)

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    csv_path = OUT_DIR / "arari_scores.csv"
    df.to_csv(csv_path, encoding="utf-8-sig", float_format="%.2f")
    print(f"[out] {csv_path}", flush=True)
    write_public_json(df, meta)
    print(f"[out] {PUBLIC_JSON}", flush=True)

    rows = to_db_rows(df)
    indicator_rows = to_indicator_db_rows(meta)
    print(f"[out] 指标序列 {len(indicator_rows)} 行", flush=True)
    if args.dry_run:
        print("[dry-run] 未写 Supabase", flush=True)
        return 0
    print("[db]", write_supabase(rows, env_loader.load_env(ROOT), indicator_rows), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
