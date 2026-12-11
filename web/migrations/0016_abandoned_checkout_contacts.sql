-- Stripe never gives us back customer_details for a Checkout Session that
-- never completed (confirmed by hand against production: it's null on
-- every one of 183 real abandoned sessions, on both the list endpoint and
-- a single-session fetch). So to actually know who abandoned a cart, we
-- have to capture the email ourselves, at checkout-creation time, before
-- the shopper ever reaches Stripe's hosted page -- either because they're
-- a signed-in customer (we already know their email) or because they typed
-- it into the small "keep my cart" prompt on the storefront. See
-- create-checkout.ts, which writes this row right after Stripe hands back
-- the new session id.
CREATE TABLE IF NOT EXISTS abandoned_checkout_contacts (
  session_id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  created_at TEXT NOT NULL
);
