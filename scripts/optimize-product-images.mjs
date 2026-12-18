#!/usr/bin/env node
// One-off (re-runnable) migration: pulls every hotlinked AliExpress/Alibaba
// product photo out of web/products.json, shrinks it to the size the
// storefront actually displays, re-encodes it as WebP, uploads the result
// into the existing trendycatch-media R2 bucket (the same bucket
// admin-media-upload.ts/functions/media already serve from), and rewrites
// products.json to point at the new trendycatch.us/media/... URL.
//
// Why: PageSpeed Insights flagged "Improve image delivery" as the single
// biggest mobile-performance item on trendycatch.us (2.6-4.4MB of savings)
// -- these are 3200x3200 source photos displayed at anywhere from 36px
// (card thumbnails) up to roughly a 560px square (the product page's main
// image). This script downsizes every image to the largest size actually
// used (1000px on the long side, comfortably covering a 2x-retina main
// image) and compresses it, cutting typical file size by 90%+ with no
// visible quality loss at the sizes shoppers actually see.
//
// Run from GitHub Actions (optimize-product-images.yml), not from a
// sandboxed environment without internet access to the AliExpress/Alibaba
// CDNs and the Cloudflare API.
//
// Requires: CLOUDFLARE_API_TOKEN (R2 Edit permission) and
// CLOUDFLARE_ACCOUNT_ID in the environment, plus `sharp` and `wrangler`
// available (installed as a step in the workflow).

import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import sharp from 'sharp'

const execFileAsync = promisify(execFile)

const PRODUCTS_JSON = new URL('../web/products.json', import.meta.url)
const BUCKET = 'trendycatch-media'
const R2_PREFIX = 'products/optimized'
const MAX_DIMENSION = 1000 // px, long side -- see rationale above
const WEBP_QUALITY = 78

// Hosts we rewrite. cdn.shopify.com is left alone -- Shopify's own CDN
// already resizes/serves those efficiently via URL params.
const OPTIMIZE_HOSTS = new Set([
  'ae-pic-a1.aliexpress-media.com',
  's.alicdn.com',
  'sc04.alicdn.com',
])

function shouldOptimize(url) {
  try {
    return OPTIMIZE_HOSTS.has(new URL(url).hostname)
  } catch {
    return false
  }
}

async function downloadImage(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TrendyCatchImageOptimizer/1.0)' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`)
  return Buffer.from(await res.arrayBuffer())
}

async function uploadToR2(tmpDir, key, bytes) {
  const filePath = join(tmpDir, key.replaceAll('/', '_'))
  await writeFile(filePath, bytes)
  await execFileAsync('npx', [
    'wrangler', 'r2', 'object', 'put',
    `${BUCKET}/${key}`,
    '--file', filePath,
    '--content-type', 'image/webp',
    '--remote',
  ], { env: process.env })
}

async function main() {
  const raw = await readFile(PRODUCTS_JSON, 'utf8')
  const products = JSON.parse(raw)

  // Collect every unique URL that needs optimizing, across every product.
  const urls = new Set()
  for (const product of products) {
    const images = [...(product.images || []), product.image].filter(Boolean)
    for (const url of images) if (shouldOptimize(url)) urls.add(url)
  }

  console.log(`Found ${urls.size} unique hotlinked product images to optimize.`)

  const tmpDir = await mkdtemp(join(tmpdir(), 'tc-img-'))
  const urlMap = new Map() // old URL -> new URL
  let totalBefore = 0
  let totalAfter = 0
  let failed = 0

  let i = 0
  for (const url of urls) {
    i += 1
    try {
      const original = await downloadImage(url)
      const resized = await sharp(original)
        .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: WEBP_QUALITY })
        .toBuffer()

      const hash = createHash('sha256').update(resized).digest('hex').slice(0, 24)
      const key = `${R2_PREFIX}/${hash}.webp`
      await uploadToR2(tmpDir, key, resized)

      const newUrl = `https://trendycatch.us/media/${key}`
      urlMap.set(url, newUrl)
      totalBefore += original.length
      totalAfter += resized.length

      console.log(
        `[${i}/${urls.size}] ${(original.length / 1024).toFixed(0)}KB -> ${(resized.length / 1024).toFixed(0)}KB  ${newUrl}`
      )
    } catch (err) {
      failed += 1
      console.error(`[${i}/${urls.size}] FAILED: ${url}\n  ${err.message}`)
    }
  }

  await rm(tmpDir, { recursive: true, force: true })

  // Rewrite products.json with the new URLs. Anything that failed to
  // download/upload is left pointing at its original hotlinked URL rather
  // than breaking the listing.
  let changed = 0
  for (const product of products) {
    if (Array.isArray(product.images)) {
      product.images = product.images.map((u) => {
        if (urlMap.has(u)) { changed += 1; return urlMap.get(u) }
        return u
      })
    }
    if (product.image && urlMap.has(product.image)) {
      changed += 1
      product.image = urlMap.get(product.image)
    }
  }

  await writeFile(PRODUCTS_JSON, JSON.stringify(products, null, 2) + '\n', 'utf8')

  console.log('')
  console.log(`Done. ${urlMap.size}/${urls.size} images optimized and uploaded (${failed} failed).`)
  console.log(`${changed} image references rewritten in products.json.`)
  console.log(`Total size: ${(totalBefore / 1024 / 1024).toFixed(2)}MB -> ${(totalAfter / 1024 / 1024).toFixed(2)}MB`)

  if (failed > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
