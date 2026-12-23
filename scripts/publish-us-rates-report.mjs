/**
 * Publish one self-contained US Rates HTML report to public.us_rates_reports.
 *
 *   node scripts/publish-us-rates-report.mjs <html-file> <report-date> <title>
 *
 * Reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from the local .env.
 * The upsert is keyed by report_date and never deletes historical rows.
 */
import { createClient } from '@supabase/supabase-js'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadEnvFile } from './db-admin.mjs'

const [htmlFile, reportDate, title] = process.argv.slice(2)
if (!htmlFile || !reportDate || !title) {
  console.error('usage: node scripts/publish-us-rates-report.mjs <html-file> <report-date> <title>')
  process.exit(1)
}

const html = readFileSync(resolve(htmlFile), 'utf8')
if (html.includes('$html$')) {
  throw new Error('HTML contains the reserved Postgres dollar-quote token $html$')
}
if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) {
  throw new Error(`invalid report date: ${reportDate}`)
}

loadEnvFile()
const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
const key = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !key) {
  throw new Error('Need SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY')
}

const supabase = createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false },
})
const row = { report_date: reportDate, title, html, updated_at: new Date().toISOString() }
const { data, error } = await supabase
  .from('us_rates_reports')
  .upsert(row, { onConflict: 'report_date' })
  .select('report_date,title')

if (error) throw new Error(error.message)
console.log(
  JSON.stringify({
    table: 'us_rates_reports',
    report_date: data?.[0]?.report_date ?? reportDate,
    title: data?.[0]?.title ?? title,
    html_chars: html.length,
  }),
)
