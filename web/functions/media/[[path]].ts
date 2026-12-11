// GET /media/<key> — serves a file uploaded from the dashboard's product
// editor (admin-media-upload.ts) straight out of the trendycatch-media R2
// bucket, so an uploaded photo or video has an ordinary trendycatch.us URL
// instead of needing a separate storage domain. Public, no session: these
// are the same product photos/videos that already show on the storefront.

interface Env {
  MEDIA_BUCKET?: R2Bucket
}

export const onRequestGet: PagesFunction<Env> = async ({ params, env }) => {
  if (!env.MEDIA_BUCKET) return new Response('Not found', { status: 404 })

  const pathParam = params.path
  const key = Array.isArray(pathParam) ? pathParam.join('/') : String(pathParam || '')
  if (!key) return new Response('Not found', { status: 404 })

  const object = await env.MEDIA_BUCKET.get(key)
  if (!object) return new Response('Not found', { status: 404 })

  const headers = new Headers()
  object.writeHttpMetadata(headers)
  headers.set('etag', object.httpEtag)
  // Uploaded media is immutable (each upload gets its own unique key), so a
  // long, public cache is safe and keeps repeat product-page loads fast.
  headers.set('cache-control', 'public, max-age=31536000, immutable')

  return new Response(object.body, { headers })
}
