-- Backs the new "Products" sub-nav (Collections / Inventory / Purchase
-- orders / Transfers / Gift cards), mirroring Shopify's own Products
-- sub-nav on the 3Doz.pet store. See code comments in the matching
-- admin-*.ts files for how each table is used and why.

-- Collections are manually curated (our catalog in products.json has no
-- category/tag field to build "smart" automatic collections from, unlike
-- Shopify's own product metadata) -- so this is a title/description plus
-- an ordered list of product ids pulled from products.json.
CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collection_products (
  collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (collection_id, product_id)
);

-- Inventory: TrendyCatch is pure dropship (suppliers hold the real stock),
-- so there's no warehouse count to track -- same as 3Doz.pet's own
-- Shopify Inventory page, which shows a flat "50 on hand" placeholder for
-- every product rather than a real supplier feed. A product with no row
-- here just displays that same default (50) in the admin UI; a row only
-- exists once someone overrides it.
CREATE TABLE IF NOT EXISTS inventory_overrides (
  product_id TEXT PRIMARY KEY,
  quantity INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

-- Purchase orders: on the real 3Doz.pet store this page has never been
-- used (no bulk stock is ever ordered into a warehouse -- Trendler places
-- supplier orders per customer order instead). This table is a simple
-- manual log for the rare case of placing a bulk/sample order with a
-- supplier directly, not an automated reordering system.
CREATE TABLE IF NOT EXISTS purchase_orders (
  id TEXT PRIMARY KEY,
  supplier TEXT NOT NULL,
  product_id TEXT,
  product_title TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  unit_cost_cents INTEGER,
  currency TEXT NOT NULL DEFAULT 'usd',
  status TEXT NOT NULL DEFAULT 'pending', -- pending | received | cancelled
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  received_at TEXT
);

-- Gift cards: a real, sellable feature (unlike Transfers/Purchase orders)
-- but unused on 3Doz.pet too -- built here as admin-issued balances that
-- can be emailed to a recipient and redeemed by an admin against an order
-- at checkout-support time. Storefront self-checkout redemption is a
-- separate, bigger follow-on (would touch the live Stripe Checkout flow).
CREATE TABLE IF NOT EXISTS gift_cards (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  initial_balance_cents INTEGER NOT NULL,
  balance_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'usd',
  recipient_name TEXT,
  recipient_email TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'active', -- active | redeemed | void
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gift_card_redemptions (
  id TEXT PRIMARY KEY,
  gift_card_id TEXT NOT NULL REFERENCES gift_cards(id) ON DELETE CASCADE,
  order_reference TEXT,
  amount_cents INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_collection_products_collection ON collection_products(collection_id);
CREATE INDEX IF NOT EXISTS idx_purchase_orders_status ON purchase_orders(status);
CREATE INDEX IF NOT EXISTS idx_gift_card_redemptions_card ON gift_card_redemptions(gift_card_id);
