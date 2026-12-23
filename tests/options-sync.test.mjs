import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseCboePcCsv,
  parseCboeDailyPc,
  parseYahooChart,
  parseCboeCloseCsv,
  computeRatioSeries,
  fetchFutuHistoryPages,
  pickPcDates,
  weekdayDates,
  tenYearStart,
  isoDaysAgo,
} from '../scripts/sync/options.mjs'

test('parseCboePcCsv skips the prose preamble and finds the header row', () => {
  const text = [
    'Cboe Global Markets',
    'Total put/call ratio history',
    '',
    'DATE,TOTAL PUT/CALL RATIO',
    '11/01/2016,0.85',
    '11/02/2016,0.9',
    '11/03/2016,N/A',
  ].join('\r\n')
  const rows = parseCboePcCsv(text)
  assert.deepEqual(rows, [
    { date: '2016-11-01', value: 0.85 },
    { date: '2016-11-02', value: 0.9 },
  ])
})

test('parseCboePcCsv returns an empty list when no header exists', () => {
  assert.deepEqual(parseCboePcCsv('no header here'), [])
})

test('parseCboeDailyPc decodes escaped JSON and &quot; payloads', () => {
  const html = [
    'self.__next_f.push([1,"{\\"optionsData\\":{\\"ratios\\":[' ,
    '{\\"name\\":\\"TOTAL PUT/CALL RATIO\\",\\"value\\":\\"0.91\\"},',
    '{\\"name\\":\\"INDEX PUT/CALL RATIO\\",\\"value\\":\\"1.32\\"},',
    '{\\"name\\":\\"EQUITY PUT/CALL RATIO\\",\\"value\\":\\"0.62\\"}]}}"])',
  ].join('')
  assert.deepEqual(parseCboeDailyPc(html), { total: 0.91, index: 1.32, equity: 0.62 })
  const entity = '{"name":"TOTAL PUT/CALL RATIO","value":"0.80"}'
  assert.deepEqual(parseCboeDailyPc(entity.replace(/"/g, '&quot;')), {
    total: 0.8,
    index: null,
    equity: null,
  })
})

test('parseCboeDailyPc yields nulls for a holiday shell page', () => {
  assert.deepEqual(parseCboeDailyPc('<html><body>Market closed</body></html>'), {
    total: null,
    index: null,
    equity: null,
  })
})

test('parseYahooChart reads timestamps and closes into sorted ISO rows', () => {
  const json = {
    chart: {
      result: [
        {
          timestamp: [1479168000, 1479081600, 1479254400],
          indicators: { quote: [{ close: [40.5, 41.2, null] }] },
        },
      ],
    },
  }
  assert.deepEqual(parseYahooChart(json), [
    { date: '2016-11-14', value: 41.2 },
    { date: '2016-11-15', value: 40.5 },
  ])
  assert.deepEqual(parseYahooChart({}), [])
})

test('parseCboeCloseCsv handles the DATE,<VALUE> archive layout', () => {
  const text = ['DSPX History', 'DATE,DSPX', '12/14/2016,31.2', '12/15/2016,33.05'].join('\n')
  assert.deepEqual(parseCboeCloseCsv(text), [
    { date: '2016-12-14', value: 31.2 },
    { date: '2016-12-15', value: 33.05 },
  ])
})

test('computeRatioSeries drops missing legs and zero denominators', () => {
  const numerator = [
    { date: '2026-12-01', value: 20 },
    { date: '2026-12-02', value: 22 },
    { date: '2026-12-03', value: 18 },
    { date: '2026-12-04', value: 19 },
  ]
  const denominator = [
    { date: '2026-12-01', value: 0 },
    { date: '2026-12-02', value: 20 },
    { date: '2026-12-03', value: null },
  ]
  assert.deepEqual(computeRatioSeries(numerator, denominator), [
    { date: '2026-12-02', value: 1.1 },
  ])
})

test('fetchFutuHistoryPages paginates, dedupes, and stops at the start date', async () => {
  const calls = []
  const pages = [
    {
      ret_code: 0,
      data: {
        kline_list: [
          { date: 20261211, close: 23.25 },
          { date: 20261210, close: 22.9 },
        ],
      },
      pagination: { has_more: true, next_page_token: 'p2' },
    },
    {
      ret_code: 0,
      data: {
        kline_list: [
          { date: 20261210, close: 22.9 },
          { date: 20261209, close: 22.5 },
        ],
      },
      pagination: { has_more: true, next_page_token: 'p3' },
    },
  ]
  const client = {
    async callTool(name, args) {
      calls.push({ name, args })
      return pages[calls.length - 1] ?? { ret_code: 0, data: { kline_list: [] }, pagination: { has_more: false } }
    },
  }
  const result = await fetchFutuHistoryPages({
    client,
    symbol: 'US..VIX',
    start: '2026-12-09',
    end: '2026-12-31',
    full: true,
  })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].name, 'quote_history_kline')
  assert.equal(calls[0].args.symbol, 'US..VIX')
  assert.equal(calls[1].args.page_token, 'p2')
  assert.deepEqual(result.rows, [
    { date: '2026-12-09', value: 22.5 },
    { date: '2026-12-10', value: 22.9 },
    { date: '2026-12-11', value: 23.25 },
  ])
  assert.equal(result.pages, 2)
})

test('fetchFutuHistoryPages throws on a non-zero ret_code', async () => {
  await assert.rejects(
    fetchFutuHistoryPages({
      client: { callTool: async () => ({ ret_code: 401, ret_msg: 'invalid_token' }) },
      symbol: 'US..VIX',
      start: '2026-01-01',
      end: '2026-12-31',
    }),
    /invalid_token/,
  )
})

test('fetchFutuHistoryPages stops after one page when full is false', async () => {
  let calls = 0
  const client = {
    async callTool() {
      calls += 1
      return {
        ret_code: 0,
        data: { kline_list: [{ date: 20261211, close: 23.25 }] },
        pagination: { has_more: true, next_page_token: 'more' },
      }
    },
  }
  const result = await fetchFutuHistoryPages({
    client,
    symbol: 'US..VIX',
    start: '2016-12-14',
    end: '2026-12-31',
    full: false,
  })
  assert.equal(calls, 1)
  assert.equal(result.rows.length, 1)
})

test('weekdayDates skips weekends', () => {
  assert.deepEqual(weekdayDates('2026-12-11', '2026-12-15'), [
    '2026-12-11',
    '2026-12-14',
    '2026-12-15',
  ])
})

test('pickPcDates full backfills every missing weekday, incremental stays recent', () => {
  const start = '2026-12-01'
  const end = '2026-12-10'
  const csvDates = new Set(['2026-12-01', '2026-12-02'])
  const full = pickPcDates({ start, end, csvDates, full: true })
  assert.deepEqual(full, [
    '2026-12-03',
    '2026-12-04',
    '2026-12-07',
    '2026-12-08',
    '2026-12-09',
    '2026-12-10',
  ])
  const existing = new Set(['2026-12-09'])
  const incremental = pickPcDates({ start, end, csvDates, existing, full: false, refreshDays: 2 })
  assert.deepEqual(incremental, ['2026-12-08', '2026-12-10'])
})

test('tenYearStart and isoDaysAgo are UTC-day stable', () => {
  const now = new Date('2026-12-14T06:30:00Z')
  assert.equal(tenYearStart(now), '2016-12-14')
  assert.equal(isoDaysAgo(21, now), '2026-11-23')
})
