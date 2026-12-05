-- Trendler: the "Supplier links" admin tool. A supplier_mapping record is
-- purely administrative — it stores a product/variant's shopping link on a
-- supplier site (AliExpress, Shein, Temu, etc.) so the order-fulfilment
-- queue can show it. Adding a mapping, or marking an order's item
-- "ordered", never submits an order, transfers customer data to the
-- supplier, or places any purchase automatically — every order on the
-- supplier site is still placed by a human, by hand.

-- 0002_supplier_mapping.sql locked supplier_platform to ('aliexpress',
-- 'alibaba'). SQLite can't ALTER a CHECK constraint in place, so the table
-- is recreated here with the wider list Trendler needs. The table has no
-- rows yet (no UI ever wrote to it), so there is nothing to migrate.
DROP TABLE IF EXISTS supplier_mappings;
CREATE TABLE supplier_mappings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id TEXT NOT NULL,
  -- The order_items.variant label text this mapping applies to (e.g.
  -- "10Pcs 30x34cm"), or '' for a product with no variant. Matched as
  -- exact text against order_items.variant at queue time — order_items
  -- only ever stores the free-text variant label, not a sku, so matching
  -- on the sku itself isn't possible without changing what Stripe records.
  variant_label TEXT NOT NULL DEFAULT '',
  supplier_platform TEXT NOT NULL CHECK (supplier_platform IN ('aliexpress', 'alibaba', 'shein', 'temu', 'cjdropshipping', 'eprolo', 'other')),
  supplier_product_url TEXT NOT NULL,
  note TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (product_id, variant_label)
);
CREATE INDEX IF NOT EXISTS supplier_mappings_product ON supplier_mappings(product_id, active);

-- One row per order_item once its supplier order has been placed by hand
-- and logged here — purely a "done" checkbox + note for the queue, not a
-- purchase record.
CREATE TABLE IF NOT EXISTS supplier_order_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_item_id INTEGER NOT NULL UNIQUE REFERENCES order_items(id),
  platform TEXT NOT NULL,
  supplier_url TEXT,
  note TEXT,
  placed_at TEXT NOT NULL
);
