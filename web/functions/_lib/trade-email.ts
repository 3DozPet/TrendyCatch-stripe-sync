// Shared Trade Account email helper. Trade Account correspondence (the
// application-received confirmation, and the approved/rejected decision) is
// kept on its own address, trade@trendycatch.us, separate from the general
// support@ customer inbox — so an applicant's reply lands in the dedicated
// "Messages" thread on the admin dashboard's Trade accounts panel rather than
// mixed into the ordinary customer inbox. Resend's domain-wide MX already
// accepts any address at trendycatch.us (see admin-inbox.ts), so no DNS
// change is needed to receive at trade@ — this only changes which address
// sends.
//
// Best-effort throughout, same pattern as _lib/order-email.ts: a missing
// RESEND_API_KEY or a failed send never fails the caller's own request (the
// application still saves / the approval still takes effect) — it's a
// courtesy email, not a required step.

export interface TradeEmailEnv {
  RESEND_API_KEY?: string
}

export type TradeEmailKind = 'received' | 'approved' | 'rejected'

const FROM = 'TrendyCatch Trade Accounts <trade@trendycatch.us>'

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[c])
}

function buildHtml(businessName: string, kind: TradeEmailKind, discountPercent?: number): { subject: string; html: string } {
  const name = businessName ? escapeHtml(businessName) : 'there'
  if (kind === 'approved') {
    const pct = typeof discountPercent === 'number' ? discountPercent : null
    return {
      subject: 'Your TrendyCatch Trade Account is approved',
      html: `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;color:#222;">
        <h2 style="margin-bottom:4px;">You're approved, ${name}!</h2>
        <p>Your Trade Account is active. Sign in at <a href="https://trendycatch.us/my-trade-account.html">trendycatch.us/my-trade-account.html</a> with the email and password you applied with, and every product page will show your trade price${pct !== null ? ` — <strong>${pct}% off</strong> the listed price` : ''} automatically.</p>
        <p>No credit terms — your card is still charged in full at checkout, just at your trade rate.</p>
        <p style="color:#666;font-size:13px;margin-top:24px;">Questions about your Trade Account? Just reply to this email — we're at trade@trendycatch.us.</p>
      </div>`,
    }
  }
  if (kind === 'rejected') {
    return {
      subject: 'About your TrendyCatch Trade Account application',
      html: `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;color:#222;">
        <h2 style="margin-bottom:4px;">We couldn't approve this application</h2>
        <p>Hi ${name}, we weren't able to verify your Trade Account application against the details provided. If you think this was a mistake, or your details have changed, just reply to this email and we'll take another look.</p>
        <p style="color:#666;font-size:13px;margin-top:24px;">trade@trendycatch.us</p>
      </div>`,
    }
  }
  return {
    subject: "We've received your TrendyCatch Trade Account application",
    html: `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;color:#222;">
      <h2 style="margin-bottom:4px;">Thanks, ${name} — application received</h2>
      <p>We're reviewing your ABN${'' /* ACN/licence mentioned conditionally by caller if needed */}now and usually turn applications around within one business day. You're signed in already, so feel free to browse at the standard price while you wait — your pricing switches on automatically the moment you're approved.</p>
      <p style="color:#666;font-size:13px;margin-top:24px;">Questions in the meantime? Just reply to this email — we're at trade@trendycatch.us.</p>
    </div>`,
  }
}

export async function sendTradeEmail(
  env: TradeEmailEnv,
  to: string,
  businessName: string,
  kind: TradeEmailKind,
  discountPercent?: number,
): Promise<void> {
  if (!env.RESEND_API_KEY) return
  try {
    const { subject, html } = buildHtml(businessName, kind, discountPercent)
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [to], subject, html }),
    })
  } catch {
    // Best-effort — never block the application/review on an email failure.
  }
}
