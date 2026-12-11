-- activity_log: a store-wide audit trail for the admin dashboard's Settings
-- > Activity log panel, modeled on Shopify's own "Store activity log"
-- (Settings > General > Resources). order_events (0001_orders.sql) already
-- logs order-scoped events for the order-detail timeline and emails; this
-- table is the separate, broader admin-wide feed -- logins, settings
-- changes, and order actions taken from the dashboard -- with who did it
-- and what it touched, independent of any one order.
CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  resource TEXT,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS activity_log_created_at ON activity_log(created_at DESC, id DESC);
