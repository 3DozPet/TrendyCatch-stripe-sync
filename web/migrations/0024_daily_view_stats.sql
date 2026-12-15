-- Permanent, compact daily visitor-analytics aggregate.
--
-- product_view_events (0007) already logs "who looked at what, from where",
-- but admin-product-views.ts prunes it to a rolling 90-day window on every
-- read (see that file) so it never grows unbounded. That's fine for the
-- existing "pick a recent day" panel, but it means a day-by-day visits
-- graph built on top of it would quietly lose its own history past 90 days.
--
-- This table is the fix: one row per (date, country, page) with a running
-- count, upserted (incremented) by visitor-ping.ts at the same moment it
-- writes a product_view_events row — so it's never pruned and the size stays
-- bounded by (distinct days) x (distinct countries) x (distinct pages), not
-- one row per pageview. From this one table the admin dashboard can answer:
--   - a day-by-day visits graph, forever back
--   - total visits to date (SUM(count))
--   - country + product breakdown for any single day someone clicks on
--   - product visits by country, all-time (GROUP BY page, country)
--
-- `date` is the UTC calendar day (YYYY-MM-DD) the view happened on, derived
-- from the write-time epoch ms the same simple way the rest of this codebase
-- treats timestamps (no visitor-timezone awareness) -- see visitor-ping.ts.
CREATE TABLE IF NOT EXISTS daily_view_stats (
  date TEXT NOT NULL,
  country TEXT NOT NULL,
  page TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, country, page)
);
CREATE INDEX IF NOT EXISTS idx_daily_view_stats_date ON daily_view_stats (date);
