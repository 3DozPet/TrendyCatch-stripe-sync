-- Logs each genuinely new page view by a live visitor (country + what page/
-- product they landed on), so the admin dashboard can answer "how many
-- visitors from which country looked at what product" for a chosen day --
-- not just the live-right-now snapshot live_visitors already covers.
--
-- Written by visitor-ping.ts, but only once per real pageview (deduped the
-- same way the live-activity toast dedupes: a visitor's first ping, or a
-- ping where their page actually changed) -- not once per ~20s heartbeat,
-- or this table would balloon with repeat pings from someone just sitting on
-- one product page.
--
-- Pruned to a rolling 90-day window by admin-product-views.ts on every read,
-- the same opportunistic-cleanup pattern live-visitors.ts uses for
-- live_visitors, so this never grows unbounded.
CREATE TABLE IF NOT EXISTS product_view_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  country TEXT,
  region TEXT,
  page TEXT
);
CREATE INDEX IF NOT EXISTS idx_product_view_events_ts ON product_view_events (ts);
