// Shared by visitor-ping.ts (writes) and admin-visitor-analytics.ts (reads).
//
// migrations/0024_daily_view_stats.sql defines this table, but Cloudflare
// Pages' Git-connected deploy does NOT run D1 migrations automatically —
// that's a separate manual step (wrangler d1 migrations apply, or the
// Cloudflare dashboard's D1 migrations tab), the same one-time provisioning
// this codebase already does by hand for new KV namespaces/D1
// databases/R2 buckets (see the comments in wrangler.toml). Forgetting that
// step meant this table quietly didn't exist in production: writes failed
// silently (caught and logged, same as every other write in visitor-ping.ts)
// and every /admin-visitor-analytics read returned "query failed", with the
// Analytics tab showing a plausible-looking but wrong "0 visits" instead of
// an error.
//
// CREATE TABLE/INDEX IF NOT EXISTS is idempotent and cheap, so rather than
// depend on that manual step ever happening, both files call this first —
// it creates the table (and its index) on first real use if the migration
// hasn't been applied yet, and is a no-op every time after.
export async function ensureDailyViewStatsTable(db: D1Database): Promise<void> {
  try {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS daily_view_stats (
           date TEXT NOT NULL,
           country TEXT NOT NULL,
           page TEXT NOT NULL,
           count INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (date, country, page)
         )`,
      )
      .run()
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_daily_view_stats_date ON daily_view_stats (date)`).run()
  } catch (err) {
    console.error("ensureDailyViewStatsTable failed:", (err as Error).message)
  }
}
