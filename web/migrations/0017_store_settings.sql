-- store_settings: a general-purpose key/value table for the admin
-- dashboard's new Settings panel — the same key/value pattern already used
-- by trendler_settings (0010_trendler_discovery.sql), kept as its own table
-- so Trendler's settings and the store's general settings stay separate
-- concerns. Values are always stored as text; callers parse/serialize
-- whatever shape a given key needs (a plain number as a string, "true"/
-- "false" for a toggle, etc.).
CREATE TABLE IF NOT EXISTS store_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
