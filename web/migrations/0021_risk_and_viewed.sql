-- Two unrelated additions bundled together since both are small, additive
-- columns on `orders`:
--
-- stripe_risk_level / stripe_risk_score / stripe_outcome_message: Stripe's
--   own fraud read on the charge (outcome.risk_level is "normal" /
--   "elevated" / "highest" on every account; risk_score is 0-100 and only
--   populated for accounts with Radar for Fraud Teams — stays NULL
--   otherwise). Captured once, right when the order is synced from Stripe
--   (see stripe-orders.ts), same as every other order field.
--
-- admin_last_viewed_at: when this order's detail page was last opened in
--   the dashboard. Compared against order_events.created_at to decide
--   whether to show a "new activity" dot on the order row (a status
--   change, a sent/received email, a fraud flag — anything logged to
--   order_events after this order was last looked at).
ALTER TABLE orders ADD COLUMN stripe_risk_level TEXT;
ALTER TABLE orders ADD COLUMN stripe_risk_score INTEGER;
ALTER TABLE orders ADD COLUMN stripe_outcome_message TEXT;
ALTER TABLE orders ADD COLUMN admin_last_viewed_at TEXT;
