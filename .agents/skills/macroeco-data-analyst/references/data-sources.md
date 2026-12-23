# MacroEco 数据源清单（已验证结论）

> 现状快照 2026-12。改数据源前先重读 `README.md`；这里只记结论和坑。

## 美股 / 美债 / 宏观

入口：`scripts/sync/http.mjs`（rates）、`scripts/ingest-etf.mjs`（etf）、`scripts/sync/futu-json.mjs`（futu）、`scripts/sync/options.mjs`（options）。

| 数据 | 源 | 备注 |
|---|---|---|
| 美债 par yield 3M/1Y/2Y/10Y/30Y；实际利率 5Y/10Y | U.S. Treasury | 直接抓 Treasury；2008 起；日常刷新当年+上一年，`--full` 回补 2008 起；`series_1y` id：dgs3m, dgs1, dgs2, dgs10, dgs30, dfii5, dfii10 |
| SOFR / EFFR | NY Fed Markets API | 派生 sofr_iorb, sofr_effr |
| ACM 期限溢价 acmtp10 | NY Fed term-premia workbook | |
| IORB、T10YIE、T5YIE、HY/IG OAS、DEXJPUS | FRED | OAS 仅 2023-11-27 起 |
| WALCL / WDTGAL / RRPONTSYD → fed_net_liq | FRED | 派生 fed_net_liq |
| vixeq / skew / dspx | Cboe | vixeq_vix_ratio 为派生 |
| btc | OKX | |
| sp500 US..SPX、nasdaq US..IXIC、dji US..DJI、vix US..VIX、gold_comex US.GCmain、wti US.CLmain、brent US.BZmain、usd_jpy/n225/usd_eur/usd_hkd/hsi/usd_cny/csi300 | FUTU 行情（token 由 orchestrator 自动续期） | futu stage |
| 36 只美股 ETF 日线（前复权 autype=1） | FUTU → 回退 Yahoo adjusted close → Nasdaq OHLC | `etf_prices`，约 10 年 |
| 期权结构序列 | `scripts/sync/options.mjs` | options stage，10 条 × 10 年 |

已知限制：

- FRED 的 ICE BofA HY/IG OAS 只有 2023-11-27 起 → `hy_oas`/`ig_oas`/`hy_ig` 只有该窗口。
- `stoxx50` 无免费 Euro Stoxx 50 现金指数，不在管道内。
- CQRI V1 的代理：`sofr_iorb` 代替 3M SOFR-OIS；`breadth_200ma` = 11 只行业 ETF 在 200MA 之上的占比（不是成分股广度）；CTA = 跨资产趋势一致性（SPY/TLT/DBC/USDJPY 20/60/120D + DBMF 回撤 + 5D Sharpe z）。
- 浏览器只用 anon key（只读）；写库要 service_role（本地 .env 或自动化）。

## A 股（`scripts/arari/`、`scripts/erp/`，全部免费无 token）

| 用途 | 入口 | 备注 |
|---|---|---|
| 指数日线（000300 / 000905 …） | 东财 `push2his.eastmoney.com/api/qt/stock/kline/get`（secid=1.000300） | 2010-01-04 起；限流严，串行 + 退避 |
| 指数日线备用 | 新浪 `finance.sina.com.cn/.../klc_kl.js` | 压缩编码 |
| 中证指数官方（估值 / ERP） | csindex.com.cn `csindex-home/perf/index-perf` | 密集回补会限流 |
| 全 A 成交额 | 东财 `push2.eastmoney.com/api/qt/ulist.np/get`（f6） | 无免费历史；2026-12-16 接入日起自建 |
| 行业板块 | 东财 `clist/get`（fs=m:90+t:2）；板块日线 secid=90.BK#### | 496 板块 |
| 沪市 ETF 份额 | 上交所 `query.sse.com.cn/commonQuery.do`，sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L | 2012-01-04 起，单位万份 ×10000 |
| 深市 ETF 份额 | 深交所 `www.szse.cn/api/report/ShowReport`，CATALOGID=scsj_fund_jjgm | 只做当日快照，2026-12-16 起自建；更早 NA |
| DR007 | 中国货币网 FDR007 csv / POST FrrHis | 官方 2017-05-31 起；更早 NA，不插值 |
| 两融 | 上交所 queryMargin.do（需 Referer https://www.sse.com.cn/）；深交所 CATALOGID=1837_xxpl | 2010 起 |
| 国家队净申购 | 510300 / 510330 / 159919 / 510310 | `scripts/arari/team_flow.py` → `public/data/national-team-flow.json` |

已知限制（详见 `docs/arari-data-sources.md`）：

- 30 大中城市商品房周度成交：无稳定免费源 → NA。
- 南华工业品指数 NHCI：官网不稳 → 用东财煤炭/有色/石油行业指数合成动量，`is_proxy=true`。
- 中证2000：2013-12-31 起（基日）。

## 环境注意

- 沙箱内直连外网会被拦：采集 / 探测用 `require_escalated` 重试；历史探测用过本机代理 `curl -x http://127.0.0.1:7892`。
- 东财需要 UA + Referer，且对并发敏感。