-- Adds region (state/province) and postal code to live_visitors, so the
-- admin map's live-activity toast can show something closer to a suburb than
-- city alone -- e.g. "Bondi Beach, NSW 2026" instead of just "Sydney".
--
-- Worth being upfront about the limit here: Cloudflare's edge geolocation
-- (request.cf) is IP-based, not GPS, and it does not expose a "suburb" field
-- at all -- city is usually as fine-grained as it gets, sometimes with a
-- postal code attached. In Australia postcodes often line up closely with a
-- specific suburb, so adding postalCode gets us noticeably closer to
-- suburb-level without claiming a precision IP geolocation can't actually
-- offer. These columns are nullable because Cloudflare doesn't always
-- populate them (smaller towns, some countries, VPN traffic, etc).
ALTER TABLE live_visitors ADD COLUMN region TEXT;
ALTER TABLE live_visitors ADD COLUMN postal_code TEXT;
