// Cloudflare D1 caps the number of bound parameters per statement well
// under what plain SQLite normally allows -- confirmed against production:
// an `IN (...)` list built from 183 real abandoned-checkout session ids
// failed with "D1_ERROR: too many SQL variables". Anything that builds a
// `WHERE col IN (?, ?, ...)` from a list whose size the caller doesn't
// control (every abandoned-checkout session id, every distinct email seen
// today) needs to chunk it and merge results, rather than assuming it'll
// fit in one query.
const MAX_IN_CLAUSE_SIZE = 90 // comfortably under the limit actually hit in production

export async function queryInChunks<T = any>(
  db: D1Database,
  values: string[],
  buildSql: (placeholders: string) => string,
): Promise<T[]> {
  const out: T[] = []
  for (let i = 0; i < values.length; i += MAX_IN_CLAUSE_SIZE) {
    const chunk = values.slice(i, i + MAX_IN_CLAUSE_SIZE)
    if (!chunk.length) continue
    const placeholders = chunk.map(() => '?').join(',')
    const rows = await db.prepare(buildSql(placeholders)).bind(...chunk).all()
    out.push(...((rows.results || []) as T[]))
  }
  return out
}
