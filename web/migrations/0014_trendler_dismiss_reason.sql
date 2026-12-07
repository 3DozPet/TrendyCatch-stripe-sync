-- Trendler fulfilment queue now offers two separate dismiss buttons
-- ("Archive" and "Delete" — see migration 0013's trendler_dismissed flag),
-- so an order no longer just leaving the queue can also leave a note of
-- which one was meant. Purely informational: both buttons behave exactly
-- the same (hidden from the queue, recoverable only via a direct DB fix,
-- same as 0013) — this column just lets a later `SELECT ... WHERE id = ?`
-- say which button was pressed.
ALTER TABLE orders ADD COLUMN trendler_dismiss_reason TEXT;
