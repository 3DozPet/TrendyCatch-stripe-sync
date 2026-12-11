-- products: lets the dashboard's new Products panel add/edit/delete the
-- storefront catalog directly, instead of hand-editing web/products.json
-- and committing/deploying through GitHub. Each row is one product's full
-- JSON object stored verbatim (data_json) -- the same shape products.json
-- already uses (id, title, hook, images, variant, prices, compareAt, and
-- whatever richer fields a given product has: variants, detail, bundleItems,
-- saleTimerHours...). Storing the whole object, not individual columns,
-- means nothing about the existing rich/bundle product shapes is lost or
-- has to be redesigned into a rigid schema.
--
-- This table starts empty on a fresh database. GET /products.json and the
-- admin dashboard both fall back to the original static products.json
-- (read via the Pages Functions ASSETS binding) until it has rows, and the
-- first save or delete made from the dashboard copies the full static
-- catalog in here (see _lib/products.ts ensureProductsSeeded) before
-- applying that one change -- so the table is always either empty (static
-- file is still the source of truth) or a complete copy of the catalog
-- (never a partial one).
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  data_json TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS products_position ON products(position ASC, id ASC);
