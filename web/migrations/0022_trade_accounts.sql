-- Trade Accounts: a B2B pricing tier on top of the existing password
-- customer accounts (see 0008_customer_accounts.sql). A trade applicant
-- fills in their business name and ABN alongside a normal email/password
-- signup; the dashboard's "Trade accounts" panel reviews the ABN and either
-- approves (with a per-account discount percent) or rejects the
-- application. Deliberately built as extra columns on the existing
-- `customers` table rather than a new table: it's the same row, the same
-- email, the same password — a trade account is just a customer account
-- with a status and a discount attached, so every existing login/session/
-- address/order path needs zero changes to keep working.
--
-- trade_status: NULL (never applied) | 'pending' | 'approved' | 'rejected'.
-- trade_discount_percent is only meaningful once trade_status = 'approved'
-- (set by the admin at approval time, editable later); it is never trusted
-- from the browser — create-checkout.ts re-reads it from this table at
-- checkout time, same principle as unitPrice already being re-read from
-- products.json rather than the request body.
ALTER TABLE customers ADD COLUMN business_name TEXT;
ALTER TABLE customers ADD COLUMN abn TEXT;
ALTER TABLE customers ADD COLUMN trade_phone TEXT;
ALTER TABLE customers ADD COLUMN trade_status TEXT;
ALTER TABLE customers ADD COLUMN trade_discount_percent REAL;
ALTER TABLE customers ADD COLUMN trade_applied_at TEXT;
ALTER TABLE customers ADD COLUMN trade_reviewed_at TEXT;
ALTER TABLE customers ADD COLUMN trade_notes TEXT;

CREATE INDEX IF NOT EXISTS customers_trade_status ON customers(trade_status);
