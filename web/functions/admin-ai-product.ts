// POST /admin-ai-product — the dashboard's "AI suggestions" button. Given a
// product's current title/tagline and its photos, asks Claude for a better
// title, tagline, SEO listing, search keywords, and which photo to use as
// the main one -- the dashboard then shows these as suggestions the user
// applies (or edits) before saving, nothing is written automatically.

import { hasValidSession } from './_lib/auth'

interface Env { ORDERS_KV?: KVNamespace; ANTHROPIC_API_KEY?: string; AI_MODEL?: string }

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

const MAX_IMAGES = 4

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) return reply({ error: 'Not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  if (!env.ANTHROPIC_API_KEY) {
    return reply({ error: 'AI suggestions aren’t set up yet — add an ANTHROPIC_API_KEY secret in Cloudflare Pages → Settings → Environment variables, then try again.' }, 503)
  }

  let input: Record<string, unknown>
  try { input = await request.json() } catch { return reply({ error: 'Invalid request body' }, 400) }

  const title = typeof input.title === 'string' ? input.title.trim().slice(0, 200) : ''
  const hook = typeof input.hook === 'string' ? input.hook.trim().slice(0, 500) : ''
  const notes = typeof input.notes === 'string' ? input.notes.trim().slice(0, 1000) : ''
  const images = Array.isArray(input.images)
    ? input.images.map((u: unknown) => String(u || '').trim()).filter(Boolean).slice(0, MAX_IMAGES)
    : []

  if (!title && !hook && !notes && images.length === 0) {
    return reply({ error: 'Give the AI something to work with — a title, a few words of notes, or at least one photo.' }, 400)
  }

  const content: Array<Record<string, unknown>> = []
  for (const url of images) {
    try { if (new URL(url).protocol !== 'https:') continue } catch { continue }
    content.push({ type: 'image', source: { type: 'url', url } })
  }
  const textParts = [
    'Here is what we have so far for one product on an online store (TrendyCatch, a general-goods storefront):',
    title ? `Current title: ${title}` : 'Current title: (none yet)',
    hook ? `Current short tagline: ${hook}` : 'Current short tagline: (none yet)',
    notes ? `Notes from the store owner (what it is, who it's for, selling points): ${notes}` : '',
    images.length ? `${images.length} product photo(s) are attached, in order.` : 'No photos were provided.',
  ].filter(Boolean)
  content.push({ type: 'text', text: textParts.join('\n') })

  const system = `You are helping a small e-commerce store owner fill in one product's listing. Look at the photo(s) and any notes given, then reply with ONLY a single JSON object (no markdown fences, no commentary) with exactly these keys:
{
  "title": "a clear, appealing product title, under 80 characters",
  "hook": "a short one-line tagline/selling point, under 140 characters",
  "seoTitle": "a search-engine-friendly page title, under 70 characters",
  "seoDescription": "a meta description that would make someone want to click, under 320 characters",
  "keywords": ["5 to 8 short search terms/keywords a buyer might search for this product"],
  "mainImageIndex": 0,
  "reasoning": "one short sentence on why you picked that main photo (omit if there is only one photo or none)"
}
mainImageIndex is the 0-based index of the attached photo (in the order given) that looks the clearest, most attractive and most buyer-facing main photo (not a packaging shot, not blurry, not cropped oddly) -- use 0 if there is only one photo or none attached. Base every field only on what you can actually see or were told; do not invent specs, materials or brand claims that aren't visible or stated. If a title or tagline already exists and is already good, you may keep it close to the original rather than changing it just to change it.`

  const model = env.AI_MODEL || 'claude-sonnet-4-5'
  let aiRes: Response
  try {
    aiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 1024,
        system,
        messages: [{ role: 'user', content }],
      }),
    })
  } catch {
    return reply({ error: 'Could not reach the AI service. Try again in a moment.' }, 502)
  }

  if (!aiRes.ok) {
    const errText = await aiRes.text().catch(() => '')
    return reply({ error: `AI service error (${aiRes.status}). ${errText.slice(0, 200)}` }, 502)
  }

  const data = await aiRes.json().catch(() => null) as { content?: Array<{ type: string; text?: string }> } | null
  const text = data?.content?.find((b) => b.type === 'text')?.text || ''
  let parsed: Record<string, unknown>
  try {
    const match = text.match(/\{[\s\S]*\}/)
    parsed = JSON.parse(match ? match[0] : text)
  } catch {
    return reply({ error: 'The AI reply could not be read. Try again.' }, 502)
  }

  const keywords = Array.isArray(parsed.keywords)
    ? parsed.keywords.map((k: unknown) => String(k || '').trim()).filter(Boolean).slice(0, 10)
    : []
  const mainImageIndex = Number.isInteger(parsed.mainImageIndex) && (parsed.mainImageIndex as number) >= 0 && (parsed.mainImageIndex as number) < Math.max(images.length, 1)
    ? parsed.mainImageIndex as number
    : 0

  return reply({
    ok: true,
    suggestion: {
      title: typeof parsed.title === 'string' ? parsed.title.slice(0, 200) : '',
      hook: typeof parsed.hook === 'string' ? parsed.hook.slice(0, 500) : '',
      seoTitle: typeof parsed.seoTitle === 'string' ? parsed.seoTitle.slice(0, 70) : '',
      seoDescription: typeof parsed.seoDescription === 'string' ? parsed.seoDescription.slice(0, 320) : '',
      keywords,
      mainImageIndex,
      reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning.slice(0, 300) : '',
    },
  })
}
