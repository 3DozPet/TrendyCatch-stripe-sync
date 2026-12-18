// POST /subscribe — the storefront's "get 10% off" email capture. Public and
// anonymous (anyone browsing can sign up), but what it stores is NOT public:
// the signup list is only ever read back through /admin-subscribers, which is
// gated the same way as the rest of the dashboard (hasValidSession).
// Dedupes by email so submitting twice just refreshes the record instead of
// creating duplicates.
//
// Welcome coupon: the first signup for an email address is issued one
// single-use code (10% off, capped at 4.95 off, in the shopper's own
// currency — only redeemable on an order of 49.95 or more; see
// WELCOME_MIN_SPEND in create-checkout.ts, which owns the discount maths)
// and it is emailed straight away via Resend.
// An address that already has a code never gets a second one — this holds
// for good, across any number of unsubscribe/resubscribe cycles, not just
// while the address stays subscribed. The code is redeemed in
// /create-checkout, which owns the discount maths.
//
// Resubscribing after an unsubscribe (submitting this form again with the
// same address) does flip the address's marketing-opt-in status back to
// subscribed — see the "unsubscribed" field below — but it never generates
// or re-sends a new coupon: `alreadyHadCode` and `eligibleToSend` below are
// keyed off whether a code already exists / was already emailed, not off
// the current subscribed/unsubscribed flag.

import { createSubscribedCookie } from "./_lib/subscribe-cookie"

interface Env {
  ORDERS_KV?: KVNamespace
  RESEND_API_KEY?: string
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) return json({ error: "Server not configured." }, 500)

  let body: { email?: string; source?: string; landingUrl?: string } = {}
  try {
    body = await request.json()
  } catch {
    // ignore, validated below
  }

  const email = (body.email || "").trim().toLowerCase()
  if (!isLikelyEmail(email)) {
    return json({ error: "Please enter a valid email address." }, 400)
  }

  const country = (request as any).cf?.country ?? "UNKNOWN"
  const key = `subscriber:${await sha256Hex(email)}`

  const existingRaw = await env.ORDERS_KV.get(key)
  const existing = existingRaw ? JSON.parse(existingRaw) : null
  const createdAt = existing ? existing.createdAt : new Date().toISOString()

  // One code per email address, ever: reuse the one already on file.
  const alreadyHadCode = Boolean(existing && existing.couponCode)
  const couponCode: string = alreadyHadCode ? existing.couponCode : newCouponCode()

  const record = {
    email,
    country,
    source: (body.source || "direct").toString().slice(0, 100),
    landingUrl: (body.landingUrl || "").toString().slice(0, 500),
    createdAt,
    updatedAt: new Date().toISOString(),
    couponCode,
    couponEmailedAt: existing?.couponEmailedAt ?? null,
    // Submitting this form IS the resubscribe action, so it always clears
    // unsubscribed — even for an address that opted out before. That's what
    // flips the subscribed/unsubscribed status shown elsewhere back to
    // subscribed. It does NOT reopen the coupon: alreadyHadCode (above) and
    // neverSuccessfullyEmailed (below) are what gate the email/code, and
    // neither of those is affected by this flag.
    unsubscribed: false,
  }

  // Welcome codes expire 30 days after they're issued (not 30 days from
  // signup, which is the same moment for a brand-new code anyway — this
  // field is only ever written once, here, and never refreshed by a later
  // resubscribe). create-checkout.ts checks this at redemption time.
  const COUPON_VALID_DAYS = 30
  const couponExpiresAt = new Date(Date.now() + COUPON_VALID_DAYS * 24 * 60 * 60 * 1000).toISOString()

  if (!alreadyHadCode) {
    await env.ORDERS_KV.put(`coupon:${couponCode}`, JSON.stringify({ subscriberKey: key, status: "unused", createdAt: record.updatedAt, expiresAt: couponExpiresAt }))
  }

  // One email, one coupon, sent once — full stop. Signing up again with the
  // same address never generates a new code and never re-triggers the
  // email, whether the code has been used or is still sitting unused. The
  // only exception: if the very first send never actually went out
  // (couponEmailedAt is still null — Resend wasn't configured yet, or the
  // provider rejected it), that one real attempt still hasn't happened, so
  // it's retried here rather than leaving the signup silently coupon-less.
  let couponStatus = "unused"
  if (alreadyHadCode) {
    const couponRaw = await env.ORDERS_KV.get(`coupon:${couponCode}`)
    if (couponRaw) {
      try {
        couponStatus = JSON.parse(couponRaw).status || "unused"
      } catch {
        couponStatus = "unused"
      }
    }
  }

  const alreadyUsed = alreadyHadCode && couponStatus === "used"
  const neverSuccessfullyEmailed = !record.couponEmailedAt
  // No unsubscribed check needed here: record.unsubscribed is always false
  // at this point (this request is the resubscribe action), so it can never
  // be the reason to withhold the email — alreadyUsed and
  // neverSuccessfullyEmailed are what still gate it.
  const eligibleToSend = !alreadyUsed && (!alreadyHadCode || neverSuccessfullyEmailed)

  // emailStatus says why an email did or didn't go (no secrets in it), so a
  // failed send — or a deliberate skip — can be diagnosed from the response
  // instead of guessing.
  // record.unsubscribed is always false at this point (set above — submitting
  // this form is the resubscribe action), so there's no "unsubscribed" skip
  // reason to report here anymore; that status still exists over in
  // admin-customer-coupon.ts, which reports it as a point-in-time read of
  // the stored record rather than a reason an email didn't just go out.
  let emailed = false
  let emailStatus = alreadyUsed
    ? "already_used"
    : alreadyHadCode && !neverSuccessfullyEmailed
      ? "already_sent"
      : "not_configured"
  if (eligibleToSend && env.RESEND_API_KEY) {
    emailStatus = await sendCouponEmail(env.RESEND_API_KEY, email, couponCode)
    emailed = emailStatus === "sent"
    if (emailed) record.couponEmailedAt = new Date().toISOString()
  }

  // Signups never expire — this is a durable list, not a rolling feed.
  await env.ORDERS_KV.put(key, JSON.stringify(record))

  // Also keep a single "subscribers:all" index (newest first, deduped by
  // email) so /admin-subscribers can read it with one get() instead of
  // list()-ing every subscriber: key — see admin-subscribers.ts for why
  // list() must stay off this endpoint.
  try {
    const indexRaw = await env.ORDERS_KV.get("subscribers:all")
    let all: any[] = []
    if (indexRaw) {
      try {
        const parsed = JSON.parse(indexRaw)
        if (Array.isArray(parsed)) all = parsed
      } catch {
        all = []
      }
    }
    all = all.filter((s) => s?.email !== email)
    all.unshift(record)
    await env.ORDERS_KV.put("subscribers:all", JSON.stringify(all))
  } catch (err) {
    console.error("subscribers:all index update failed (signup was still recorded):", (err as Error).message)
  }

  // Every successful subscribe sets the signed tc_subscribed cookie,
  // regardless of whether this is a brand-new signup, a resubscribe, or a
  // repeat submit of an address that already has a coupon — subscribing is
  // what unlocks the flash-clearance discount at checkout (see
  // _lib/subscribe-cookie.ts and create-checkout.ts), and that should hold
  // every time this endpoint succeeds, not only on a subscriber's first-ever
  // signup.
  return json(
    { ok: true, alreadySubscribed: alreadyHadCode, emailed, emailStatus, couponUsed: alreadyUsed },
    200,
    { "Set-Cookie": await createSubscribedCookie(env.ORDERS_KV) },
  )
}

// Unambiguous characters only (no 0/O, 1/I/L) so a code is easy to type.
function newCouponCode(): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
  const bytes = crypto.getRandomValues(new Uint8Array(6))
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join("")
}

async function sendCouponEmail(apiKey: string, to: string, code: string): Promise<string> {
  const unsubscribeUrl = `https://trendycatch.us/unsubscribe?email=${encodeURIComponent(to)}`
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:520px;margin:0 auto;color:#2b2230;">
    <h2 style="font-size:22px;margin:0 0 12px;">Welcome to TrendyCatch</h2>
    <p style="font-size:15px;line-height:1.6;">Thanks for signing up. Here is your welcome code:</p>
    <p style="font-size:24px;font-weight:800;letter-spacing:2px;background:#f1eaff;border:1px dashed #5a3ec8;border-radius:12px;padding:14px;text-align:center;color:#43299e;">${code}</p>
    <p style="font-size:15px;line-height:1.6;">It takes 10% off (up to 4.95 off, in your own currency) on orders of 49.95 or more. Enter it on any product page before you tap Add to cart.</p>
    <p style="font-size:13px;line-height:1.6;color:#6e6480;">One code per email address, valid for one order of 49.95 or more. Expires 30 days from today.</p>
    <p style="font-size:14px;"><a href="https://trendycatch.us/" style="color:#5a3ec8;font-weight:700;">Shop TrendyCatch</a></p>
    <p style="font-size:11px;line-height:1.6;color:#9b93a8;margin-top:24px;border-top:1px solid #eee;padding-top:12px;">You're getting this because you asked for a welcome code at trendycatch.us. <a href="${unsubscribeUrl}" style="color:#9b93a8;">Unsubscribe</a></p>
  </div>`
  try {
    // List-Unsubscribe + List-Unsubscribe-Post (RFC 8058) give Gmail/Yahoo/etc
    // a one-click opt-out they can act on without the customer ever opening
    // the email — mailboxes increasingly use the presence (and use) of this
    // pair as a deliverability signal for anything that looks promotional,
    // and this coupon email is the only promotional mail this domain sends
    // (shipping/confirmation emails are transactional and don't need it).
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey.trim()}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "TrendyCatch <support@trendycatch.us>",
        to: [to],
        subject: "Your TrendyCatch welcome code",
        html,
        headers: {
          "List-Unsubscribe": `<${unsubscribeUrl}>, <mailto:support@trendycatch.us?subject=unsubscribe>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
      }),
    })
    return res.ok ? "sent" : `provider_rejected_${res.status}`
  } catch {
    return "provider_unreachable"
  }
}

function isLikelyEmail(value: string): boolean {
  return /^[^\s@<>"'&]+@[^\s@<>"'&]+\.[^\s@<>"'&]+$/.test(value) && value.length <= 254
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input)
  const digest = await crypto.subtle.digest("SHA-256", data)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...extraHeaders } })
}
