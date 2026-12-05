-- Trendler "Discover" — AI-assisted trending-product search, layered on top
-- of the existing supplier-fulfilment Trendler tables (0009). This never
-- places a supplier order itself; it only proposes new product listings for
-- the human to approve, same spirit as the fulfilment queue never checking
-- out on a supplier's site automatically.
--
-- trendler_settings: a tiny key/value table — today it holds just one
-- setting (how many new products the daily search should surface), kept as
-- a table rather than an env var so it's editable from the admin dashboard
-- without a redeploy.
CREATE TABLE IF NOT EXISTS trendler_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- trendler_discoveries: one row per AI-found candidate product, from the
-- moment it's found through to being published (or rejected). The actual
-- live catalog stays the static web/products.json file read by the site —
-- "published" here means this row's product object has been appended there
-- via a GitHub commit (see admin-trendler-discoveries.ts), not that this
-- table itself is read by the storefront.
CREATE TABLE IF NOT EXISTS trendler_discoveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id TEXT NOT NULL,          -- proposed slug for products.json's "id"
  title TEXT NOT NULL,               -- English only
  hook TEXT NOT NULL,                -- English only, one-line pitch
  bullets_json TEXT NOT NULL,        -- JSON array of strings, English only
  features_json TEXT,                -- JSON array of {icon,title,text}, optional
  faq_json TEXT,                     -- JSON array of {q,a}, optional
  images_json TEXT NOT NULL,         -- JSON array of image URLs
  prices_json TEXT NOT NULL,         -- JSON object, e.g. {"AU":29.95,"NZ":34.95,"US":19.95,"CA":26.95}
  supplier_platform TEXT NOT NULL CHECK (supplier_platform IN ('aliexpress', 'alibaba', 'shein', 'cjdropshipping', 'other')),
  supplier_product_url TEXT NOT NULL,
  source_note TEXT,                  -- why this was picked / trend signal, for the reviewer only — never shown on-site
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'published')),
  reject_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT
);
CREATE INDEX IF NOT EXISTS trendler_discoveries_status ON trendler_discoveries(status, created_at);
