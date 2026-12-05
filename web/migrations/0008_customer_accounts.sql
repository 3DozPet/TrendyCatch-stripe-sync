-- Customer accounts (username/password, on top of the existing magic-link
-- sign-in) and a saved-address book, so a returning customer can store their
-- shipping details once instead of retyping them on every order.
--
-- customers.email is the primary key and always stored lowercased/trimmed,
-- matching how orders.customer_email is already matched elsewhere
-- (LOWER(customer_email) = ?). password_hash is nullable: a customer who has
-- only ever used the magic-link flow, or who has only saved an address
-- without setting a password, has no row at all until one is created for
-- them, and a row with a null password_hash simply can't sign in with a
-- password yet (password login and signup are the only things that set it).
--
-- stripe_customer_id is set once a customer has a default saved address, so
-- checkout can hand that Stripe Customer to a new Checkout Session and have
-- Stripe prefill name/phone/shipping on its own hosted page — never stored
-- or transmitted by our own code beyond that one Stripe API call.
CREATE TABLE IF NOT EXISTS customers (
  email TEXT PRIMARY KEY,
  password_hash TEXT,
  full_name TEXT,
  stripe_customer_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS customer_addresses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_email TEXT NOT NULL REFERENCES customers(email),
  label TEXT,
  full_name TEXT NOT NULL,
  phone TEXT,
  address_line1 TEXT NOT NULL,
  address_line2 TEXT,
  city TEXT NOT NULL,
  region TEXT,
  postal_code TEXT,
  country TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS customer_addresses_email ON customer_addresses(customer_email);
