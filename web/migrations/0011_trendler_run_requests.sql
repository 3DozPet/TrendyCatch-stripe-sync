-- Trendler — "Run now" on-demand search requests, layered on top of the
-- daily-count setting (0010). The admin dashboard has a "Products to find"
-- number box + "Run now" button next to the daily search; clicking it just
-- writes one row here. It does not run the search itself — a separate
-- scheduled poller picks up the pending row (see admin-trendler-run.ts) and
-- kicks off one extra, one-off search using the chosen count, then marks the
-- row consumed. Only one request is "pending" at a time by design.
CREATE TABLE IF NOT EXISTS trendler_run_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requested_count INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'consumed', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS trendler_run_requests_status ON trendler_run_requests(status, created_at);
