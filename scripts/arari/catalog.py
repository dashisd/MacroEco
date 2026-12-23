"""A-RARI v2.0 指标目录：series_id、模块归属、TTL、数据口径与客观覆盖起点。

status:
  live    已实测可用，采集脚本可拉取
  planned 指标定义已定，数据源待接（P2.5）
  blocked 免费源确认不可得，V1 按 NA 处理
"""

from __future__ import annotations

RAI_STYLE = "rai_style"
RAI_ETF = "rai_etf"
RAI_CYCLE = "rai_cycle"
RAI_TEAM = "rai_national_team"
RAI_LIQ = "rai_liquidity"
MFI_LEV = "mfi_leverage"
MFI_DIV = "mfi_divergence"
MFI_CROWD = "mfi_crowding"
MFI_TAIL = "mfi_tail_risk"
MFI_FUND = "mfi_funding_stress"

MODULE_TRACK = {
    RAI_STYLE: "RAI",
    RAI_ETF: "RAI",
    RAI_CYCLE: "RAI",
    RAI_TEAM: "RAI",
    RAI_LIQ: "RAI",
    MFI_LEV: "MFI",
    MFI_DIV: "MFI",
    MFI_CROWD: "MFI",
    MFI_TAIL: "MFI",
    MFI_FUND: "MFI",
}

MODULE_WEIGHT = {
    RAI_STYLE: 30,
    RAI_ETF: 25,
    RAI_CYCLE: 20,
    RAI_TEAM: 15,
    RAI_LIQ: 10,
    MFI_LEV: 25,
    MFI_DIV: 25,
    MFI_CROWD: 20,
    MFI_TAIL: 20,
    MFI_FUND: 10,
}

CORE_MODULES = (RAI_STYLE, RAI_ETF, RAI_LIQ)

# V1 防御 ETF 篮子（5 只）：红利 / 银行 / 红利低波 / 中证红利 / 深红利
# (ticker, exchange, 名称, 说明)
DEFENSIVE_ETFS = [
    ("510880", "sse", "上证红利ETF", "沪市，2007 年上市，覆盖最久"),
    ("512800", "sse", "中证银行ETF", "沪市，2017 年上市"),
    ("512890", "sse", "红利低波ETF", "沪市，2018 年上市"),
    ("515180", "sse", "中证红利ETF", "沪市，2019 年上市，场内简称 100红利"),
    ("159905", "szse", "深证红利ETF", "深市；官方历史不回溯，自接入日起按日报自建"),
]


def _s(series_id, module, label, unit, frequency, coverage_mode, coverage_start, source,
       ttl_days, polarity="positive", status="live", is_proxy=False, note=None, badge=None):
    return {
        "series_id": series_id,
        "module": module,
        "track": MODULE_TRACK[module],
        "label": label,
        "unit": unit,
        "frequency": frequency,
        "coverage_mode": coverage_mode,
        "coverage_start": coverage_start,
        "source": source,
        "ttl_days": ttl_days,
        "polarity": polarity,
        "status": status,
        "is_proxy": is_proxy,
        "note": note,
        "badge": badge,
    }


SERIES = [
    # ---- RAI 1. 策略风格与风险赔率 ----
    _s("idx.000300.close", RAI_STYLE, "沪深300 收盘价", "点", "daily", "official_history", "2010-01-04",
       "中证指数官网", 1),
    _s("idx.000300.pe_ttm", RAI_STYLE, "沪深300 PE-TTM", "倍", "daily", "official_history", None,
       "中证指数官网", 1, polarity="inverse", status="planned",
       note="ERP 分子；csindex perf 接口 peg 字段语义待核验，核验前不参与打分"),
    _s("rate.cgb10y", RAI_STYLE, "10 年期国债到期收益率", "%", "daily", "official_history", None,
       "待定（中债/货币网）", 1, polarity="inverse", status="planned",
       note="ERP 分母与地产链斜率；数据源待 P2.5 接入"),
    _s("idx.399006.close", RAI_STYLE, "创业板指 收盘价", "点", "daily", "official_history", "2010-06-02",
       "腾讯行情", 1, note="东财对深市指数断连，改用腾讯日线；指数 2010-06-01 发布"),
    _s("idx.000922.close", RAI_STYLE, "中证红利 收盘价", "点", "daily", "official_history", "2010-01-04",
       "中证指数官网", 1, note="东财 secid 对该代码不可用，改走官方接口"),
    _s("idx.932000.close", RAI_STYLE, "中证2000 收盘价", "点", "daily", "official_history", "2013-12-31",
       "中证指数官网", 1, note="基日 2013-12-31，2023-08 才正式发布；接口会混入基日前回溯行，按 coverage_start 丢弃"),

    # ---- RAI 2. 机构与行业 ETF 轮动 ----
    _s("etf.share.sse.{ticker}", RAI_ETF, "沪市 ETF 基金份额", "份", "daily", "official_history", "2012-01-04",
       "上海证券交易所 ETF 规模报表", 2, note="按 STAT_DATE 逐日查询，可回溯"),
    _s("etf.share.szse.{ticker}", RAI_ETF, "深市 ETF 基金份额", "份", "daily", "self_built_forward", "2026-12-16",
       "深圳证券交易所基金规模日报", 2,
       note="口径：官方日报仅作当日快照，不回溯历史；自接入日 2026-12-16 起按日自建序列，此前一律 NA（不插值、不补历史）"),

    # ---- RAI 3. 行业周期与宏观边际 ----
    _s("fx.usdcnh.close", RAI_CYCLE, "USD/CNH 收盘", "CNH", "daily", "official_history", None,
       "待定", 1, status="planned",
       note="东财 push2his 与新浪外汇历史均不可达；腾讯仅实时报价，V1 记 NA（不插值、不用中间价替代）"),
    _s("macro.m1_yoy", RAI_CYCLE, "M1 同比", "%", "monthly", "official_history", "2010-01-31",
       "东方财富数据中心（人民银行）", 45,
       note="RPT_ECONOMY_CURRENCY_SUPPLY；月份次月 15 日作为保守 published_at"),
    _s("macro.m2_yoy", RAI_CYCLE, "M2 同比", "%", "monthly", "official_history", "2010-01-31",
       "东方财富数据中心（人民银行）", 45,
       note="RPT_ECONOMY_CURRENCY_SUPPLY；月份次月 15 日作为保守 published_at"),
    _s("macro.tsf_mlt_loan_yoy", RAI_CYCLE, "社融企业中长贷同比", "%", "monthly", "official_history", None,
       "人民银行", 45, status="planned"),
    _s("industry.bk.{board}.close", RAI_CYCLE, "东财行业板块收盘", "点", "daily", "official_history", None,
       "东方财富板块行情", 1, note="行业趋势扩散率与 CR5 的底料"),
    _s("industry.bk.{board}.amount", MFI_CROWD, "东财行业板块成交额", "元", "daily", "official_history", None,
       "东方财富板块行情", 1),

    # ---- 行业扩散率底料：中证一级行业指数（腾讯日线，2010 起） ----
    _s("industry.csi.000928.close", RAI_CYCLE, "中证能源指数 收盘价", "点", "daily", "official_history", "2010-01-04",
       "腾讯行情（中证行业指数）", 1, is_proxy=True, note="行业趋势扩散率底料；东财板块日线不可达时的官方指数代理"),
    _s("industry.csi.000929.close", RAI_CYCLE, "中证材料指数 收盘价", "点", "daily", "official_history", "2010-01-04",
       "腾讯行情（中证行业指数）", 1, is_proxy=True, note="行业趋势扩散率底料；东财板块日线不可达时的官方指数代理"),
    _s("industry.csi.000930.close", RAI_CYCLE, "中证工业指数 收盘价", "点", "daily", "official_history", "2010-01-04",
       "腾讯行情（中证行业指数）", 1, is_proxy=True, note="行业趋势扩散率底料；东财板块日线不可达时的官方指数代理"),
    _s("industry.csi.000931.close", RAI_CYCLE, "中证可选消费指数 收盘价", "点", "daily", "official_history", "2010-01-04",
       "腾讯行情（中证行业指数）", 1, is_proxy=True, note="行业趋势扩散率底料；东财板块日线不可达时的官方指数代理"),
    _s("industry.csi.000932.close", RAI_CYCLE, "中证主要消费指数 收盘价", "点", "daily", "official_history", "2010-01-04",
       "腾讯行情（中证行业指数）", 1, is_proxy=True, note="行业趋势扩散率底料；东财板块日线不可达时的官方指数代理"),
    _s("industry.csi.000933.close", RAI_CYCLE, "中证医药卫生指数 收盘价", "点", "daily", "official_history", "2010-01-04",
       "腾讯行情（中证行业指数）", 1, is_proxy=True, note="行业趋势扩散率底料；东财板块日线不可达时的官方指数代理"),
    _s("industry.csi.000934.close", RAI_CYCLE, "中证金融指数 收盘价", "点", "daily", "official_history", "2010-01-04",
       "腾讯行情（中证行业指数）", 1, is_proxy=True, note="行业趋势扩散率底料；东财板块日线不可达时的官方指数代理"),
    _s("industry.csi.000935.close", RAI_CYCLE, "中证信息技术指数 收盘价", "点", "daily", "official_history", "2010-01-04",
       "腾讯行情（中证行业指数）", 1, is_proxy=True, note="行业趋势扩散率底料；东财板块日线不可达时的官方指数代理"),
    _s("industry.csi.000936.close", RAI_CYCLE, "中证电信业务指数 收盘价", "点", "daily", "official_history", "2010-01-04",
       "腾讯行情（中证行业指数）", 1, is_proxy=True, note="行业趋势扩散率底料；东财板块日线不可达时的官方指数代理"),
    _s("industry.csi.000937.close", RAI_CYCLE, "中证公用事业指数 收盘价", "点", "daily", "official_history", "2010-01-04",
       "腾讯行情（中证行业指数）", 1, is_proxy=True, note="行业趋势扩散率底料；东财板块日线不可达时的官方指数代理"),

    # ---- RAI 4. 国家队与托底指纹 ----
    _s("etf.pulse.{ticker}", RAI_TEAM, "宽基 ETF 尾盘脉冲强度", "倍", "daily", "self_built_forward", None,
       "mootdx 15 分钟线", 1, status="planned",
       note="盘中脉冲需当日 15 分钟线；历史可回溯范围有限"),

    # ---- RAI 5. 政策与流动性指引 ----
    _s("rate.dr007", RAI_LIQ, "DR007（银银间回购定盘利率 FDR007）", "%", "daily", "official_history", "2017-05-31",
       "中国货币网", 3, polarity="inverse",
       note="FDR007 定盘利率 2017-05-31 起发布，之前官方无同口径日频序列，V1 记 NA；FrrHis 单次查询不超 1 个月，需逐月回补"),
    _s("omo.net_injection", RAI_LIQ, "OMO 净投放", "亿元", "daily", "self_built_forward", None,
       "人民银行公开市场业务公告", 1, status="blocked",
       note="仅公告正文，无结构化接口；V1 记 NA，DR007 承担该模块"),

    # ---- MFI 1. 杠杆拥挤 ----
    _s("margin.sse.rzye", MFI_LEV, "沪市融资余额", "元", "daily", "official_history", "2010-03-31",
       "上海证券交易所", 2),
    _s("margin.szse.rzye", MFI_LEV, "深市融资余额", "元", "daily", "official_history", "2010-03-31",
       "深圳证券交易所", 2, status="planned",
       note="深交所仅提供逐日查询（一天一次请求），V1 用东财沪深合计余额，不单独回补深市"),

    _s("margin.total.rzye", MFI_LEV, "沪深合计融资余额", "元", "daily", "official_history", "2010-03-31",
       "东方财富两融历史", 2, note="RPTA_RZRQ_LSHJ，一次分页拉全史"),

    _s("margin.balance_ratio", MFI_LEV, "融资余额 / A 股流通市值", "%", "daily", "official_history", "2010-03-31",
       "派生指标（东财 RZYE / LTSZ）", 2, note="由 margin.total.rzye 与 mkt.float_mktcap 当日值派生"),
    _s("mkt.float_mktcap", MFI_LEV, "A 股流通市值", "元", "daily", "official_history", "2010-03-31",
       "东方财富两融历史 LTSZ", 2, note="融资余额占比的分母，随两融历史接口一并返回"),
    _s("margin.netbuy_ratio", MFI_LEV, "两融净买入 / 全 A 成交额", "%", "daily", "official_history", None,
       "派生指标", 2, status="planned", note="P3 由融资买入额与成交额派生"),

    # ---- MFI 2. 内部背离 ----
    _s("breadth.ma60", MFI_DIV, "全 A 站上 MA60 个股占比", "%", "daily", "official_history", None,
       "全 A 逐日行情", 1, status="planned", note="需全市场日线，回补成本高，P2.5 评估"),
    _s("team.pulse_freq", MFI_DIV, "国家队托底频次", "次", "daily", "self_built_forward", None,
       "派生指标", 5, status="planned"),

    # ---- MFI 4. 波动与尾部 ----
    _s("idx.000985.close", MFI_TAIL, "中证全指 收盘价", "点", "daily", "official_history", "2010-01-04",
       "中证指数官网", 1, note="同时用于 MA60 广度的指数基准"),

    # ---- MFI 5. 短端流动性压力 ----
    _s("mkt.turnover.total", MFI_FUND, "全 A 成交额", "元", "daily", "self_built_forward", "2026-12-16",
       "东方财富快照", 1, note="无免费历史接口，自接入日起逐日累积；历史缺口记 NA"),
    _s("mkt.turnover.shrink_days", MFI_FUND, "全 A 成交额连续萎缩天数", "日", "daily", "self_built_forward", None,
       "派生指标", 1, status="planned"),
]


def expanded_series() -> list[dict]:
    """展开 SERIES 中的 {ticker} 模板；无具体实现的模板（{board}、脉冲）不返回。"""
    out: list[dict] = []
    for item in SERIES:
        sid = item["series_id"]
        if "{ticker}" in sid:
            for ticker, exchange, name, _ in DEFENSIVE_ETFS:
                if f".{exchange}." not in sid:
                    continue
                out.append({
                    **item,
                    "series_id": sid.format(ticker=ticker),
                    "label": f"{item['label']} {ticker} {name}",
                })
            continue
        if "{" in sid:
            continue
        out.append(item)
    return out


def by_id(series_id: str) -> dict:
    for item in SERIES:
        if item["series_id"] == series_id:
            return item
    raise KeyError(series_id)


def etf_share_series(ticker: str, exchange: str) -> dict:
    template = f"etf.share.{exchange}.{{ticker}}"
    base = by_id(template)
    out = dict(base)
    out["series_id"] = template.format(ticker=ticker)
    out["label"] = f"{base['label']} {ticker}"
    return out


def industry_series(board: str, field: str) -> dict:
    template = f"industry.bk.{{board}}.{field}"
    base = by_id(template)
    out = dict(base)
    out["series_id"] = template.format(board=board)
    out["label"] = f"{base['label']} {board}"
    return out
