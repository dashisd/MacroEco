/**
 * Canonical MacroEco ETF universe.
 *
 * Shared by scripts/ingest-etf.mjs (Yahoo/Nasdaq path) and
 * scripts/sync/futu-json.mjs (FUTU MCP export path) so the two loaders can
 * never drift apart. 36 tickers total. CQRI V1 adds XLRE, VLUE, DBMF, KMLM and DBC.
 */
export const ETF_UNIVERSE = [
  { ticker: 'SPY', name: 'SPDR S&P 500 ETF', group_id: 'broad', issuer: 'SSGA', sort_order: 10 },
  { ticker: 'RSP', name: 'Invesco S&P 500 Equal Weight', group_id: 'broad', issuer: 'Invesco', sort_order: 20 },
  { ticker: 'QQQ', name: 'Invesco QQQ', group_id: 'broad', issuer: 'Invesco', sort_order: 30 },
  { ticker: 'IWM', name: 'iShares Russell 2000', group_id: 'broad', issuer: 'iShares', sort_order: 40 },
  { ticker: 'XLK', name: 'Technology Select Sector SPDR', group_id: 'sector', issuer: 'SSGA', sort_order: 50 },
  { ticker: 'XLF', name: 'Financial Select Sector SPDR', group_id: 'sector', issuer: 'SSGA', sort_order: 60 },
  { ticker: 'XLI', name: 'Industrial Select Sector SPDR', group_id: 'sector', issuer: 'SSGA', sort_order: 70 },
  { ticker: 'XLE', name: 'Energy Select Sector SPDR', group_id: 'sector', issuer: 'SSGA', sort_order: 80 },
  { ticker: 'XLV', name: 'Health Care Select Sector SPDR', group_id: 'sector', issuer: 'SSGA', sort_order: 90 },
  { ticker: 'XLP', name: 'Consumer Staples Select Sector SPDR', group_id: 'sector', issuer: 'SSGA', sort_order: 100 },
  { ticker: 'XLU', name: 'Utilities Select Sector SPDR', group_id: 'sector', issuer: 'SSGA', sort_order: 110 },
  { ticker: 'XBI', name: 'SPDR S&P Biotech ETF', group_id: 'sector', issuer: 'SSGA', sort_order: 115 },
  { ticker: 'XLY', name: 'Consumer Discretionary Select Sector SPDR', group_id: 'sector', issuer: 'SSGA', sort_order: 116 },
  { ticker: 'XLC', name: 'Communication Services Select Sector SPDR', group_id: 'sector', issuer: 'SSGA', sort_order: 117 },
  { ticker: 'XLB', name: 'Materials Select Sector SPDR', group_id: 'sector', issuer: 'SSGA', sort_order: 118 },
  { ticker: 'XLRE', name: 'Real Estate Select Sector SPDR', group_id: 'sector', issuer: 'SSGA', sort_order: 119 },
  { ticker: 'HYG', name: 'iShares iBoxx High Yield Corporate', group_id: 'credit_rates', issuer: 'iShares', sort_order: 120 },
  { ticker: 'LQD', name: 'iShares iBoxx Investment Grade Corporate', group_id: 'credit_rates', issuer: 'iShares', sort_order: 130 },
  { ticker: 'TLT', name: 'iShares 20+ Year Treasury Bond', group_id: 'credit_rates', issuer: 'iShares', sort_order: 140 },
  { ticker: 'SGOV', name: 'iShares 0-3 Month Treasury Bond ETF', group_id: 'credit_rates', issuer: 'iShares', sort_order: 145 },
  { ticker: 'SCHD', name: 'Schwab US Dividend Equity ETF', group_id: 'style_theme', issuer: 'Schwab', sort_order: 160 },
  { ticker: 'MTUM', name: 'iShares MSCI USA Momentum Factor ETF', group_id: 'style_theme', issuer: 'iShares', sort_order: 170 },
  { ticker: 'VLUE', name: 'iShares MSCI USA Value Factor ETF', group_id: 'style_theme', issuer: 'iShares', sort_order: 175 },
  { ticker: 'QUAL', name: 'iShares MSCI USA Quality Factor ETF', group_id: 'style_theme', issuer: 'iShares', sort_order: 180 },
  { ticker: 'ARKK', name: 'ARK Innovation ETF', group_id: 'style_theme', issuer: 'ARK', sort_order: 190 },
  { ticker: 'VPU', name: 'Vanguard Utilities ETF', group_id: 'style_theme', issuer: 'Vanguard', sort_order: 200 },
  { ticker: 'VHT', name: 'Vanguard Health Care ETF', group_id: 'style_theme', issuer: 'Vanguard', sort_order: 210 },
  { ticker: 'VTV', name: 'Vanguard Value ETF', group_id: 'style_theme', issuer: 'Vanguard', sort_order: 220 },
  { ticker: 'VT', name: 'Vanguard Total World Stock ETF', group_id: 'style_theme', issuer: 'Vanguard', sort_order: 230 },
  { ticker: 'KBE', name: 'SPDR S&P Bank ETF', group_id: 'style_theme', issuer: 'SSGA', sort_order: 240 },
  { ticker: 'IGV', name: 'iShares Expanded Tech-Software Sector ETF', group_id: 'style_theme', issuer: 'iShares', sort_order: 250 },
  { ticker: 'VGT', name: 'Vanguard Information Technology ETF', group_id: 'style_theme', issuer: 'Vanguard', sort_order: 260 },
  { ticker: 'MAGS', name: 'Roundhill Magnificent Seven ETF', group_id: 'style_theme', issuer: 'Roundhill', sort_order: 270 },
  { ticker: 'DBMF', name: 'iMGP DBi Managed Futures Strategy ETF', group_id: 'style_theme', issuer: 'iMGP', sort_order: 280 },
  { ticker: 'KMLM', name: 'KraneShares Mount Lucas Managed Futures Index ETF', group_id: 'style_theme', issuer: 'KraneShares', sort_order: 290 },
  { ticker: 'DBC', name: 'Invesco DB Commodity Index Tracking Fund', group_id: 'style_theme', issuer: 'Invesco', sort_order: 300 },
]

export const ETF_TICKERS = ETF_UNIVERSE.map((row) => row.ticker)

const TICKER_SET = new Set(ETF_TICKERS)

export function normalizeTicker(value) {
  return String(value ?? '').trim().toUpperCase()
}

export function isKnownEtf(value) {
  return TICKER_SET.has(normalizeTicker(value))
}

/** Rows in the exact shape etf_universe.upsert expects. */
export function universeRows() {
  return ETF_UNIVERSE.map((row) => ({ ...row }))
}

