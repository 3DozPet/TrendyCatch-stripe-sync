-- Trade Account verification fields: an optional ACN for applicants who are
-- a registered company (as distinct from the ABN every business must have),
-- and an optional trade/builder's licence number + issuing state, so the
-- admin "Trade accounts" panel can link straight to that state's free public
-- licence register during review (same manual-link pattern already used for
-- the ABN check against abr.business.gov.au).
ALTER TABLE customers ADD COLUMN acn TEXT;
ALTER TABLE customers ADD COLUMN licence_number TEXT;
ALTER TABLE customers ADD COLUMN licence_state TEXT;
