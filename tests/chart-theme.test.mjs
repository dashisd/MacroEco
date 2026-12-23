import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chartOptionForTheme } from '../src/lib/chartTheme.ts'

test('chartOptionForTheme returns the original option in dark mode', () => {
  const option = { backgroundColor: '#0f172a', series: [{ data: [1, 2, 3] }] }
  assert.equal(chartOptionForTheme(option, 'dark'), option)
})

test('chartOptionForTheme remaps colours without cloning series data arrays', () => {
  const data = [[1, 2], [3, 4]]
  const option = {
    backgroundColor: '#0f172a',
    series: [{ data, lineStyle: { color: '#22d3ee' } }],
  }
  const themed = chartOptionForTheme(option, 'light')
  assert.notEqual(themed, option)
  assert.equal(themed.backgroundColor, '#ffffff')
  assert.equal(themed.series[0].lineStyle.color, '#0891b2')
  assert.equal(themed.series[0].data, data, 'unchanged data arrays keep their reference')
})
