/**
 * @deprecated
 *
 * The old WSJ/MarketWatch and Yahoo ^TNX loader wrote dgs10 from a market
 * OHLC feed. That source no longer matches the project's U.S. Treasury par
 * yield curve reference. Use the unified sync instead:
 *
 *   node scripts/sync/http.mjs [--full]
 *
 * The unified loader writes dgs10, dgs30, TIPS real yields and all rate
 * spreads from U.S. Treasury data. This stub refuses to write so an old
 * scheduled command cannot silently reintroduce the retired source.
 */
console.error(
  'Deprecated: WSJ/TNX dgs10 loader removed. Use `node scripts/sync/http.mjs` (U.S. Treasury source).',
)
process.exit(1)
