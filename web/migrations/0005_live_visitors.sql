-- Live-visitor heartbeats, moved here from Workers KV.
--
-- KV is eventually consistent across Cloudflare's edge: a write can take up
-- to ~60s to become visible to a read from a different location. The old
-- visitor-ping/live-visitors pair wrote heartbeats to KV with a 60s TTL (KV's
-- own minimum) -- so an entry could expire before it ever became visible to
-- the admin dashboard's list() scan, especially when the visitor and the
-- admin viewer were in different regions. That's why "Live on site" kept
-- showing 0 even with real ad traffic landing on the pages. D1 has no such
-- propagation lag (reads see the latest write immediately), so it's the
-- right store for data this short-lived.
CREATE TABLE IF NOT EXISTS live_visitors (
  visitor_id TEXT PRIMARY KEY,
  country TEXT,
  city TEXT,
  lat REAL,
  lon REAL,
  page TEXT,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS live_visitors_last_seen ON live_visitors(last_seen_at);
