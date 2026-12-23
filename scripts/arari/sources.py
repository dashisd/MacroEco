"""A-RARI v2.0 数据源适配器。

统一输出 Observation dict：
  series_id, module, trade_date, reference_period, published_at, value,
  polarity, ttl_days, quality_flag, source, source_ref, note
缺失一律不产出该行（上层按 NaN 处理），禁止填 0。
"""

from __future__ import annotations

import datetime as dt
import json
import time
from typing import Iterable

from .http import FetchError, get_json, get_text, http, read_xlsx_rows

CN = dt.timezone(dt.timedelta(hours=8))


def _obs(series: dict, trade_date: dt.date, value: float, *, published_at: dt.datetime | None = None,
         quality: str | None = None, note: str | None = None, reference_period: dt.date | None = None,
         source_ref: str | None = None) -> dict:
    if value is None:
        raise ValueError("value 不得为 None；缺失应不产出该行")
    ttl = series["ttl_days"]
    if published_at is None:
        published_at = dt.datetime.combine(trade_date, dt.time(15, 30), tzinfo=CN)
    if quality is None:
        quality = "official_confirmed" if series["coverage_mode"] == "official_history" else "single_source"
    return {
        "series_id": series["series_id"],
        "module": series["module"],
        "trade_date": trade_date,
        "reference_period": reference_period or trade_date,
        "published_at": published_at,
        "value": float(value),
        "polarity": series["polarity"],
        "ttl_days": ttl,
        "quality_flag": quality,
        "source": series["source"],
        "source_ref": source_ref,
        "note": note or series.get("note"),
    }


def _num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _chunks(start: dt.date, end: dt.date, days: int) -> Iterable[tuple[dt.date, dt.date]]:
    cur = start
    while cur <= end:
        stop = min(cur + dt.timedelta(days=days), end)
        yield cur, stop
        cur = stop + dt.timedelta(days=1)


# ---------------------------------------------------------------------------
# 中证指数官网：官方日线（000300 / 000905 / 000985 / 000922 / 932000）
# ---------------------------------------------------------------------------
def csindex_daily(code: str, start: dt.date, end: dt.date, series: dict) -> list[dict]:
    out: list[dict] = []
    for a, b in _chunks(start, end, 365):
        url = (
            "https://www.csindex.com.cn/csindex-home/perf/index-perf"
            f"?indexCode={code}&startDate={a:%Y%m%d}&endDate={b:%Y%m%d}"
        )
        # 中证官网对高频请求会触发 WAF（403/HTML），放慢节奏并延长退避
        time.sleep(1.5)
        payload = get_json(url, headers={"Referer": "https://www.csindex.com.cn/"}, retries=5, timeout=45, delay=4.0)
        for item in payload.get("data") or []:
            raw_date = item.get("tradeDate")
            close = item.get("close")
            if not raw_date or close in (None, "", "-"):
                continue
            try:
                trade_date = dt.datetime.strptime(raw_date, "%Y%m%d").date()
                value = float(close)
            except (TypeError, ValueError):
                continue
            # 官方接口会混入基日/1 月 1 日等非交易日行，直接丢弃
            if value <= 0 or trade_date.weekday() >= 5 or (trade_date.month == 1 and trade_date.day == 1):
                continue
            out.append(_obs(series, trade_date, value, source_ref=url))
    return out


# ---------------------------------------------------------------------------
# 上交所云行情日 K（官方）：沪市挂牌指数（000300/000922/000985 等）
# 返回 {"kline": [[20261201, 4082.267], ...]}，作为中证官网被封时的备用源
# ---------------------------------------------------------------------------
def sse_yunhq_daily(code: str, start: dt.date, end: dt.date, series: dict) -> list[dict]:
    out: list[dict] = []
    for a, b in _chunks(start, end, 3650):
        url = (
            f"http://yunhq.sse.com.cn:32041/v1/sh1/dayk/{code}"
            f"?begin={a:%Y%m%d}&end={b:%Y%m%d}&select=date,close"
        )
        payload = get_json(url, headers={"Referer": "https://www.sse.com.cn/"}, retries=3, timeout=30)
        for item in payload.get("kline") or []:
            if not isinstance(item, (list, tuple)) or len(item) < 2:
                continue
            try:
                trade_date = dt.datetime.strptime(str(item[0]), "%Y%m%d").date()
                value = float(item[1])
            except (TypeError, ValueError):
                continue
            if value <= 0:
                continue
            out.append(_obs(series, trade_date, value, source_ref=url))
        time.sleep(0.3)
    uniq = {r["trade_date"]: r for r in out}
    return [uniq[k] for k in sorted(uniq)]


# ---------------------------------------------------------------------------
# 东方财富日线：fields2=f51 日期, f53 收盘
# ---------------------------------------------------------------------------
def eastmoney_kline(secid: str, start: dt.date, end: dt.date, series: dict,
                    fields2: str = "f51,f53", index: int = 1) -> list[dict]:
    url = (
        "https://push2his.eastmoney.com/api/qt/stock/kline/get"
        f"?secid={secid}&fields1=f1,f2,f3,f4,f5&fields2={fields2}"
        f"&klt=101&fqt=1&beg={start:%Y%m%d}&end={end:%Y%m%d}&lmt=100000"
    )
    payload = get_json(url, headers={"Referer": "https://quote.eastmoney.com/"}, retries=5)
    klines = ((payload.get("data") or {}).get("klines")) or []
    out: list[dict] = []
    for line in klines:
        parts = line.split(",")
        if len(parts) <= index:
            continue
        try:
            trade_date = dt.date.fromisoformat(parts[0])
            value = float(parts[index])
        except ValueError:
            continue
        if value <= 0:
            continue
        out.append(_obs(series, trade_date, value, source_ref=url))
    return out


# ---------------------------------------------------------------------------
# 腾讯行情日线：创业板指 399006（东财对深市指数断连时的备用源）
# 单次最多 640 根，按 330 天分片；bar = [date, open, close, high, low, volume]
# ---------------------------------------------------------------------------
_TENCENT_OK_PATH: str | None = None


def _tencent_fetch(symbol: str, a: dt.date, b: dt.date) -> tuple[str, list]:
    """腾讯两个日线端点：fqkline 需要前复权参数、长期可用但会被 WAF 501；
    kline 为不复权端点，作为 501 时的回退（指数无复权差别）。"""
    global _TENCENT_OK_PATH
    paths = ["fqkline/get", "kline/kline"]
    if _TENCENT_OK_PATH in paths:
        paths.remove(_TENCENT_OK_PATH)
        paths.insert(0, _TENCENT_OK_PATH)
    last: Exception | None = None
    for path in paths:
        url = (
            f"https://web.ifzq.gtimg.cn/appstock/app/{path}"
            f"?param={symbol},day,{a:%Y-%m-%d},{b:%Y-%m-%d},640,"
        )
        try:
            payload = get_json(url, headers={"Referer": "https://gu.qq.com/"}, retries=2)
        except FetchError as exc:
            last = exc
            continue
        data = (payload.get("data") or {}).get(symbol) or {}
        bars = data.get("day") or data.get("qfqday") or []
        if bars:
            _TENCENT_OK_PATH = path
            return url, bars
        last = FetchError(f"{path} 返回空数据: {symbol} {a}~{b}")
    raise last or FetchError(f"腾讯日线不可用: {symbol}")


def tencent_kline(symbol: str, start: dt.date, end: dt.date, series: dict,
                  close_idx: int = 2) -> list[dict]:
    out: list[dict] = []
    for a, b in _chunks(start, end, 330):
        url, bars = _tencent_fetch(symbol, a, b)
        for bar in bars:
            if len(bar) <= close_idx:
                continue
            try:
                trade_date = dt.date.fromisoformat(str(bar[0])[:10])
                value = float(bar[close_idx])
            except ValueError:
                continue
            if value <= 0:
                continue
            out.append(_obs(series, trade_date, value, source_ref=url))
    uniq = {r["trade_date"]: r for r in out}
    return [uniq[k] for k in sorted(uniq)]


# ---------------------------------------------------------------------------
# 人民银行货币供应量（经由东方财富数据中心）：M1/M2 同比
# 每月一条；reference_period = 报告月末，trade_date 同月末，
# published_at 取次月 15 日 09:30（保守，避免 PIT 泄漏）
# ---------------------------------------------------------------------------
def _month_end(day: dt.date) -> dt.date:
    if day.month == 12:
        nxt = dt.date(day.year + 1, 1, 1)
    else:
        nxt = dt.date(day.year, day.month + 1, 1)
    return nxt - dt.timedelta(days=1)


def em_money_supply(start: dt.date, end: dt.date, s_m1: dict, s_m2: dict) -> list[dict]:
    out: list[dict] = []
    page = 1
    while page <= 6:
        url = (
            "https://datacenter-web.eastmoney.com/api/data/v1/get"
            "?reportName=RPT_ECONOMY_CURRENCY_SUPPLY&columns=ALL"
            f"&pageNumber={page}&pageSize=500&sortColumns=REPORT_DATE&sortTypes=-1&source=WEB&client=WEB"
        )
        payload = get_json(url, headers={"Referer": "https://data.eastmoney.com/"}, retries=3)
        result = payload.get("result") or {}
        rows = result.get("data") or []
        if not rows:
            break
        for row in rows:
            try:
                reported = dt.date.fromisoformat(str(row["REPORT_DATE"])[:10])
            except (KeyError, ValueError):
                continue
            period = _month_end(reported)
            if period < start or period > end:
                continue
            if period.month == 12:
                pub_base = dt.date(period.year + 1, 1, 15)
            else:
                pub_base = dt.date(period.year, period.month + 1, 15)
            published_at = dt.datetime.combine(pub_base, dt.time(9, 30), tzinfo=CN)
            for value, series in ((row.get("CURRENCY_SAME"), s_m1), (row.get("BASIC_CURRENCY_SAME"), s_m2)):
                num = _num(value)
                if num is None:
                    continue
                out.append(_obs(series, period, num, published_at=published_at,
                                reference_period=period, source_ref=url))
        pages = result.get("pages") or 0
        if page >= pages:
            break
        page += 1
    out.sort(key=lambda r: (r["series_id"], r["trade_date"]))
    return out


# ---------------------------------------------------------------------------
# 上交所 ETF 份额（按 STAT_DATE 逐日，单位万份 -> 份）
# ---------------------------------------------------------------------------
def sse_etf_shares(day: dt.date) -> dict[str, float]:
    url = (
        "https://query.sse.com.cn/commonQuery.do"
        "?isPagination=true&pageHelp.pageSize=10000&pageHelp.pageNo=1"
        "&pageHelp.beginPage=1&pageHelp.cacheSize=1&pageHelp.endPage=1"
        "&sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L"
        f"&STAT_DATE={day:%Y-%m-%d}"
    )
    payload = get_json(url, headers={"Referer": "https://www.sse.com.cn/"})
    rows = ((payload.get("pageHelp") or {}).get("data")) or payload.get("result") or []
    out: dict[str, float] = {}
    for row in rows:
        code = str(row.get("SEC_CODE") or "").strip()
        vol = row.get("TOT_VOL")
        if not code or vol in (None, "", "-"):
            continue
        try:
            out[code] = float(vol) * 10000.0
        except (TypeError, ValueError):
            continue
    return out


# ---------------------------------------------------------------------------
# 深交所 ETF 份额（区间 xlsx，单次 <= 6 个月）
# ---------------------------------------------------------------------------
def szse_etf_shares(start: dt.date, end: dt.date) -> list[tuple[dt.date, str, float]]:
    url = (
        "https://www.szse.cn/api/report/ShowReport"
        "?SHOWTYPE=xlsx&CATALOGID=scsj_fund_jjgm&TABKEY=tab1"
        f"&txtStart={start:%Y-%m-%d}&txtEnd={end:%Y-%m-%d}&jjlb=ETF&random=0.1234"
    )
    raw = http(url, headers={"Referer": "https://www.szse.cn/market/fund/volume/etf/index.html"}, retries=3)
    rows = read_xlsx_rows(raw)
    if not rows:
        return []
    header_idx = None
    for i, row in enumerate(rows[:8]):
        if any("日期" in cell for cell in row):
            header_idx = i
            break
    if header_idx is None:
        return []
    out: list[tuple[dt.date, str, float]] = []
    for row in rows[header_idx + 1 :]:
        if len(row) < 4:
            continue
        try:
            trade_date = dt.date.fromisoformat(row[0].strip()[:10])
            ticker = row[1].strip()
            shares = float(row[3].replace(",", ""))
        except (ValueError, AttributeError):
            continue
        if not ticker or shares <= 0:
            continue
        out.append((trade_date, ticker.zfill(6), shares))
    return out


# ---------------------------------------------------------------------------
# DR007：中国货币网 银银间回购定盘利率（FDR007）
# ---------------------------------------------------------------------------
def dr007_daily(start: dt.date, end: dt.date, series: dict) -> list[dict]:
    out: list[dict] = []
    for a, b in _chunks(start, end, 30):
        url = "https://www.chinamoney.com.cn/ags/ms/cm-u-bk-currency/FrrHis?lang=CN"
        raw = http(
            url,
            method="POST",
            form={"startDate": f"{a:%Y-%m-%d}", "endDate": f"{b:%Y-%m-%d}"},
            headers={"Referer": "https://www.chinamoney.com.cn/chinese/bkfrr/", "X-Requested-With": "XMLHttpRequest"},
        )
        payload = json.loads(raw.decode("utf-8-sig", "replace"))
        for rec in payload.get("records") or []:
            body = rec.get("frValueMap") or {}
            date_str = body.get("date")
            value = body.get("FDR007")
            if not date_str or value in (None, "", "-"):
                continue
            try:
                trade_date = dt.date.fromisoformat(str(date_str)[:10])
                val = float(value)
            except ValueError:
                continue
            if val <= 0:
                continue
            out.append(
                _obs(
                    series,
                    trade_date,
                    val,
                    published_at=dt.datetime.combine(trade_date, dt.time(17, 0), tzinfo=CN),
                    source_ref=url,
                )
            )
    return out


# ---------------------------------------------------------------------------
# 全 A 成交额：东财快照（沪深两市合计，单位元）
# ---------------------------------------------------------------------------
def market_turnover(series: dict, as_of: dt.date | None = None) -> dict:
    url = "https://push2.eastmoney.com/api/qt/ulist.np/get?secids=1.000001,0.399001&fields=f6,f12,f14&fltt=2"
    payload = get_json(url, headers={"Referer": "https://quote.eastmoney.com/"})
    rows = ((payload.get("data") or {}).get("diff")) or []
    total = 0.0
    for row in rows:
        try:
            total += float(row.get("f6") or 0)
        except (TypeError, ValueError):
            continue
    if total <= 0:
        raise FetchError("全 A 成交额为空")
    now = dt.datetime.now(CN)
    day = as_of or _last_trade_day(now)
    return _obs(series, day, total, quality="single_source",
                published_at=dt.datetime.combine(day, dt.time(15, 35), tzinfo=CN))


def _last_trade_day(now: dt.datetime) -> dt.date:
    """快照归属交易日：盘中/隔夜快照仍属于上一交易日，不能用自然日。

    用上证指数日线最近两根确定交易日；若最新一根就是今天且未到 15:05，
    则说明今天尚未收盘，快照归属前一根。
    """
    url = (
        "https://push2his.eastmoney.com/api/qt/stock/kline/get"
        "?secid=1.000001&fields1=f1,f2,f3&fields2=f51,f53&klt=101&fqt=1"
        f"&beg={(now.date() - dt.timedelta(days=20)):%Y%m%d}&end={now:%Y%m%d}&lmt=20"
    )
    try:
        payload = get_json(url, headers={"Referer": "https://quote.eastmoney.com/"}, retries=3)
        klines = ((payload.get("data") or {}).get("klines")) or []
        days = sorted(dt.date.fromisoformat(line.split(",")[0]) for line in klines if line)
    except Exception:  # noqa: BLE001
        days = []
    if not days:
        day = now.date()
        if now.time() < dt.time(15, 5):
            day -= dt.timedelta(days=1)
        while day.weekday() >= 5:
            day -= dt.timedelta(days=1)
        return day
    if days[-1] == now.date() and now.time() < dt.time(15, 5) and len(days) > 1:
        return days[-2]
    return days[-1]


# ---------------------------------------------------------------------------
# 上交所两融汇总：返回 (trade_date, 融资余额元, 融资买入额元)
# 2026 起接口 result 为 dict 列表（opDate/rzmre/rzye），旧版为 list，两者兼容
# ---------------------------------------------------------------------------
def sse_margin(start: dt.date, end: dt.date) -> list[tuple[dt.date, float, float]]:
    """上交所两融汇总。单次最多返回约 2000 行，故按 2 年分片。"""
    out: list[tuple[dt.date, float, float]] = []
    cur = start
    while cur <= end:
        stop = min(cur + dt.timedelta(days=730), end)
        out.extend(_sse_margin_chunk(cur, stop))
        cur = stop + dt.timedelta(days=1)
    out.sort(key=lambda r: r[0])
    return out


def _sse_margin_chunk(start: dt.date, end: dt.date) -> list[tuple[dt.date, float, float]]:
    url = (
        "https://query.sse.com.cn/marketdata/tradedata/queryMargin.do"
        "?isPagination=true&beginDate={a}&endDate={b}&tabType=&stockCode="
        "&pageHelp.pageSize=5000&pageHelp.pageNo=1&pageHelp.beginPage=1"
        "&pageHelp.cacheSize=1&pageHelp.endPage=5"
    ).format(a=f"{start:%Y%m%d}", b=f"{end:%Y%m%d}")
    payload = get_json(url, headers={"Referer": "https://www.sse.com.cn/"})
    out: list[tuple[dt.date, float, float]] = []
    for row in payload.get("result") or []:
        try:
            if isinstance(row, dict):
                trade_date = dt.datetime.strptime(str(row.get("opDate"))[:8], "%Y%m%d").date()
                buy = float(row.get("rzmre"))
                balance = float(row.get("rzye"))
            elif isinstance(row, (list, tuple)) and len(row) >= 11:
                trade_date = dt.datetime.strptime(str(row[1])[:8], "%Y%m%d").date()
                buy = float(row[8])
                balance = float(row[10])
            else:
                continue
        except (TypeError, ValueError):
            continue
        out.append((trade_date, balance, buy))
    return out


# ---------------------------------------------------------------------------
# 深交所两融汇总：逐日 JSON（单位亿元 -> 元），单次只能查一天
# ---------------------------------------------------------------------------
def szse_margin(day: dt.date) -> tuple[dt.date, float, float] | None:
    url = (
        "https://www.szse.cn/api/report/ShowReport/data?SHOWTYPE=JSON&CATALOGID=1837_xxpl"
        f"&txtDate={day:%Y-%m-%d}&tab1PAGENO=1&random=0.7425"
    )
    payload = get_json(url, headers={"Referer": "https://www.szse.cn/disclosure/margin/margin/index.html"})
    data = (payload[0].get("data") if isinstance(payload, list) and payload else None) or []
    if not data:
        return None
    rec = data[0]
    try:
        balance = float(str(rec["jrrzye"]).replace(",", "")) * 1e8
        buy = float(str(rec["jrrzmr"]).replace(",", "")) * 1e8
    except (KeyError, TypeError, ValueError):
        return None
    return day, balance, buy


# ---------------------------------------------------------------------------
# 东财两融历史（沪深合计）：分页拉全史，附带流通市值 LTSZ 与占比 RZYEZB
# ---------------------------------------------------------------------------
def em_margin_history(start: dt.date, end: dt.date) -> list[dict]:
    out: list[dict] = []
    page = 1
    while page <= 20:
        url = (
            "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_RZRQ_LSHJ"
            f"&columns=ALL&pageNumber={page}&pageSize=500&sortColumns=dim_date&sortTypes=-1"
            "&source=WEB&client=WEB"
        )
        payload = get_json(url, headers={"Referer": "https://data.eastmoney.com/rzrq/"}, retries=3)
        result = payload.get("result") or {}
        rows = result.get("data") or []
        if not rows:
            break
        for row in rows:
            try:
                day = dt.date.fromisoformat(str(row["DIM_DATE"])[:10])
            except (KeyError, ValueError):
                continue
            if day < start or day > end:
                continue
            out.append({
                "trade_date": day,
                "rzye": _num(row.get("RZYE")),
                "rzmre": _num(row.get("RZMRE")),
                "ltsz": _num(row.get("LTSZ")),
                "rzyezb": _num(row.get("RZYEZB")),
            })
        pages = result.get("pages") or 0
        if page >= pages:
            break
        page += 1
    out.sort(key=lambda r: r["trade_date"])
    return out


