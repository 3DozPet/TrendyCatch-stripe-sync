-- Trendler — "Remove from queue" on a fulfilment-queue order card. This
-- never touches the order itself (its fulfillment_status, tracking, or any
-- other field used by Order history / Customers / the order map) — it only
-- hides that order from the Trendler fulfilment queue view. The order stays
-- fully visible and editable everywhere else; this is purely a Trendler-side
-- dismissal flag.
--
-- Additive, nullable-safe default (0 = still shown), so this is a plain
-- ALTER TABLE ADD COLUMN — safe to run on a live table with existing rows,
-- same as migration 0004.
ALTER TABLE orders ADD COLUMN trendler_dismissed INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS orders_trendler_dismissed ON orders(trendler_dismissed);
