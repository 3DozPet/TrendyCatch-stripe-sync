// POST /admin-media-upload — accepts one uploaded image or video from the
// dashboard's product editor (multipart/form-data, field name "file") and
// stores it in the trendycatch-media R2 bucket, returning the
// https://trendycatch.us/media/<key> URL to paste straight into the
// product's Image URLs / video field — no separate image host, no
// committing files into the repo.

import { hasValidSession } from './_lib/auth'
import { logActivity } from './_lib/activity-log'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database; MEDIA_BUCKET?: R2Bucket }

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

const IMAGE_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
}
const VIDEO_TYPES: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
}
const MAX_IMAGE_BYTES = 15 * 1024 * 1024
const MAX_VIDEO_BYTES = 75 * 1024 * 1024

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) return reply({ error: 'Not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  if (!env.MEDIA_BUCKET) {
    return reply({ error: 'Media storage is not set up yet — create an R2 bucket named "trendycatch-media" in the Cloudflare dashboard, then try again.' }, 503)
  }

  let form: FormData
  try { form = await request.formData() } catch { return reply({ error: 'Invalid upload' }, 400) }

  const file = form.get('file')
  if (!(file instanceof File)) return reply({ error: 'No file received.' }, 400)

  const isImage = file.type in IMAGE_TYPES
  const isVideo = file.type in VIDEO_TYPES
  if (!isImage && !isVideo) {
    return reply({ error: `Unsupported file type (${file.type || 'unknown'}). Use JPEG, PNG, WEBP or GIF for photos, or MP4, WEBM or MOV for video.` }, 400)
  }
  const maxBytes = isImage ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES
  if (file.size > maxBytes) {
    return reply({ error: `${isImage ? 'Image' : 'Video'} is too large — max ${Math.round(maxBytes / (1024 * 1024))} MB.` }, 400)
  }

  const ext = isImage ? IMAGE_TYPES[file.type] : VIDEO_TYPES[file.type]
  const key = `products/${crypto.randomUUID()}.${ext}`

  await env.MEDIA_BUCKET.put(key, file.stream(), {
    httpMetadata: { contentType: file.type },
  })

  const url = `${new URL(request.url).origin}/media/${key}`
  await logActivity(env, 'robbie@trendycatch.us', 'media_uploaded', key, { kind: isImage ? 'image' : 'video', size: file.size })

  return reply({ ok: true, url, kind: isImage ? 'image' : 'video' })
}
