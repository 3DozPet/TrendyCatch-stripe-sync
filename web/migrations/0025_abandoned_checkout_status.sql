-- Abandoned checkouts (admin-abandoned-checkouts.ts) are read live from
-- Stripe every time -- there's no local row per checkout to add an
-- archived_at column to, the way 0019_order_archive.sql did for orders.
-- This table is that missing row: one per Stripe Checkout Session the
-- admin has chosen to archive (hide by default, same "Show archived"
-- pattern as Order history) or delete (hide permanently, no toggle brings
-- it back -- Stripe itself has no delete for an expired session, so this
-- only ever hides it from this dashboard, never touches Stripe).
--
-- Primary key is the Stripe session id alone (globally unique across both
-- connected Stripe accounts), so no separate id/account columns are needed.
CREATE TABLE IF NOT EXISTS abandoned_checkout_status (
  session_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('archived', 'deleted')),
  updated_at TEXT NOT NULL
);
