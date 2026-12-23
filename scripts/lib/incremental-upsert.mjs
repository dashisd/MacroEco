/**
 * Compare incoming rows with the natural keys already stored and upsert only
 * rows that are missing.
 *
 * The comparison is exact by design: it never assumes "anything newer than the
 * max stored date is enough". This lets a sync fill historical holes as well as
 * append today's row.
 */

const DEFAULT_BATCH_SIZE = 400
const DEFAULT_PAGE_SIZE = 1000
const DEFAULT_KEY_GROUP_SIZE = 50
/** Hard ceiling on key-lookup pagination; a backend that ignores `range` can no longer loop forever. */
const MAX_KEY_LOOKUP_PAGES = 1000

function normalizeKeyPart(value) {
  if (value === undefined) return null
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return value
}

export function naturalKey(row, keyColumns) {
  return JSON.stringify(keyColumns.map((column) => normalizeKeyPart(row?.[column])))
}

/** Later rows replace earlier rows with the same natural key. */
export function dedupeByNaturalKey(rows, keyColumns) {
  const best = new Map()
  for (const row of rows) best.set(naturalKey(row, keyColumns), row)
  return [...best.entries()].map(([key, row]) => ({ key, row }))
}

function parseKeyColumns(onConflict) {
  const columns = String(onConflict ?? '')
    .split(',')
    .map((column) => column.trim())
    .filter(Boolean)
  if (!columns.length) throw new Error('incrementalUpsert requires onConflict columns')
  return columns
}

function chunk(items, size) {
  const out = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function minMax(values) {
  let min = null
  let max = null
  for (const value of values) {
    if (value == null) continue
    if (min == null || value < min) min = value
    if (max == null || value > max) max = value
  }
  return { min, max }
}

function buildGaps(missingRows, primaryColumn, dateColumn) {
  const grouped = new Map()
  for (const row of missingRows) {
    const key = row[primaryColumn] ?? '(null)'
    const current = grouped.get(key) ?? { key: String(key), count: 0, from: null, to: null }
    current.count += 1
    const date = dateColumn ? row[dateColumn] : null
    if (date != null) {
      if (current.from == null || date < current.from) current.from = date
      if (current.to == null || date > current.to) current.to = date
    }
    grouped.set(key, current)
  }
  return [...grouped.values()].sort((a, b) => a.key.localeCompare(b.key))
}

async function readExistingKeys(supabase, table, keyColumns, rows, pageSize, keyGroupSize) {
  const primaryColumn = keyColumns[0]
  const dateColumn = keyColumns.at(-1)
  const selectColumns = keyColumns.join(',')
  const existing = new Set()

  async function readMatching(buildQuery) {
    for (let pageIndex = 0; pageIndex < MAX_KEY_LOOKUP_PAGES; pageIndex += 1) {
      const from = pageIndex * pageSize
      let query = buildQuery()
      for (const column of keyColumns) query = query.order(column, { ascending: true })
      const { data, error } = await query.range(from, from + pageSize - 1)
      if (error) throw new Error(`${table} key lookup: ${error.message}`)
      const page = data ?? []
      for (const row of page) existing.add(naturalKey(row, keyColumns))
      if (page.length < pageSize) return
    }
    throw new Error(
      `${table} key lookup exceeded ${MAX_KEY_LOOKUP_PAGES} pages of ${pageSize} rows`,
    )
  }

  // Rows whose last key column is dated can be narrowed with a gte/lte window.
  const datedRows = rows.filter((row) => normalizeKeyPart(row[dateColumn]) != null)
  if (datedRows.length) {
    const primaryValues = [...new Set(datedRows.map((row) => row[primaryColumn]).filter((value) => value != null))]
    const { min, max } = minMax(datedRows.map((row) => normalizeKeyPart(row[dateColumn])))
    for (const group of chunk(primaryValues, keyGroupSize)) {
      await readMatching(() => {
        let query = supabase.from(table).select(selectColumns).in(primaryColumn, group)
        if (dateColumn !== primaryColumn && min != null) query = query.gte(dateColumn, min)
        if (dateColumn !== primaryColumn && max != null) query = query.lte(dateColumn, max)
        return query
      })
    }
  }

  // A NULL last key (e.g. observations.reference_period) never matches gte/lte,
  // so look those up explicitly with IS NULL.
  const nullDatedRows = rows.filter((row) => normalizeKeyPart(row[dateColumn]) == null)
  if (nullDatedRows.length) {
    const nullPrimaryValues = [...new Set(nullDatedRows.map((row) => row[primaryColumn]).filter((value) => value != null))]
    for (const group of chunk(nullPrimaryValues, keyGroupSize)) {
      await readMatching(() =>
        supabase.from(table).select(selectColumns).in(primaryColumn, group).is(dateColumn, null),
      )
    }
  }

  return existing
}

/**
 * @param {object} supabase Supabase client (or a compatible fake in tests).
 * @param {object} options
 * @param {string} options.table
 * @param {object[]} options.rows
 * @param {string} options.onConflict Comma-separated natural key, e.g. indicator_id,date
 * @param {object} [options.logger]
 * @param {number} [options.batchSize=400]
 * @param {number} [options.pageSize=1000]
 * @param {boolean} [options.ignoreDuplicates=false]
 */
export async function incrementalUpsert(supabase, {
  table,
  rows,
  onConflict,
  logger = console,
  batchSize = DEFAULT_BATCH_SIZE,
  pageSize = DEFAULT_PAGE_SIZE,
  keyGroupSize = DEFAULT_KEY_GROUP_SIZE,
  ignoreDuplicates = false,
} = {}) {
  if (!table) throw new Error('incrementalUpsert requires a table')
  const keyColumns = parseKeyColumns(onConflict)
  const sourceRows = Array.isArray(rows) ? rows : []
  const unique = dedupeByNaturalKey(sourceRows, keyColumns)
  const stats = {
    table,
    sourceRows: sourceRows.length,
    uniqueRows: unique.length,
    alreadyPresent: 0,
    missingRows: 0,
    writtenRows: 0,
    gaps: [],
  }
  if (!unique.length) {
    logger.log(`incremental ${table}: no rows`)
    return stats
  }

  const existing = await readExistingKeys(supabase, table, keyColumns, unique.map(({ row }) => row), pageSize, keyGroupSize)
  const missing = unique.filter(({ key }) => !existing.has(key)).map(({ row }) => row)
  stats.alreadyPresent = unique.length - missing.length
  stats.missingRows = missing.length
  stats.gaps = buildGaps(missing, keyColumns[0], keyColumns.at(-1))

  if (!missing.length) {
    logger.log(
      `incremental ${table}: source=${sourceRows.length} unique=${unique.length} existing=${stats.alreadyPresent} new=0 (up to date)`,
    )
    return stats
  }

  for (const part of chunk(missing, batchSize)) {
    const { error } = await supabase.from(table).upsert(part, { onConflict, ignoreDuplicates })
    if (error) throw new Error(`${table}: ${error.message}`)
    stats.writtenRows += part.length
  }

  logger.log(
    `incremental ${table}: source=${sourceRows.length} unique=${unique.length} existing=${stats.alreadyPresent} written=${stats.writtenRows}`,
  )
  return stats
}
