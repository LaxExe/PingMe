import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const publicDir = path.resolve(__dirname, '../public')

// CRC32 table for PNG chunks
const crcTable = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  }
  crcTable[n] = c >>> 0
}

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  const combined = Buffer.concat([typeBuf, data])
  crcBuf.writeUInt32BE(crc32(combined), 0)
  return Buffer.concat([len, typeBuf, data, crcBuf])
}

function encodePNG(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0 // filter type None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride)
  }

  const compressed = zlib.deflateSync(raw, { level: 9 })
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0))
  ])
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0))
  return t * t * (3 - 2 * t)
}

/**
 * Renders the crisp minimalist PingMe icon (concentric ping waves + core dot + notification badge)
 * on a deep zinc (#09090b) background, anti-aliased with supersampling.
 */
function renderIcon(size, { maskable = false, rounded = false } = {}) {
  const rgba = Buffer.alloc(size * size * 4)
  const scale = maskable ? 0.78 : 1.0
  const bgR = 9, bgG = 9, bgB = 11 // #09090b
  const cornerRadius = rounded ? size * 0.22 : 0

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Normalize to 512x512 virtual canvas centered at (256, 256)
      const nx = ((x + 0.5) / size - 0.5) / scale * 512 + 256
      const ny = ((y + 0.5) / size - 0.5) / scale * 512 + 256
      const aa = 512 / size / scale // 1px feather in virtual units

      // Rounded-rect alpha if requested (for standard favicon; iPad/maskable use full bleed square)
      let bgAlpha = 1
      if (cornerRadius > 0) {
        const half = size / 2
        const px = Math.abs(x + 0.5 - half) - (half - cornerRadius)
        const py = Math.abs(y + 0.5 - half) - (half - cornerRadius)
        const dist = Math.hypot(Math.max(px, 0), Math.max(py, 0)) + Math.min(Math.max(px, py), 0) - cornerRadius
        bgAlpha = 1 - smoothstep(-0.7, 0.7, dist)
      }

      const dCenter = Math.hypot(nx - 256, ny - 256)

      // Outer subtle ping ring (r=168, stroke=18, opacity=0.22)
      const outerRingDist = Math.abs(dCenter - 168) - 9
      const outerAlpha = (1 - smoothstep(-aa * 0.7, aa * 0.7, outerRingDist)) * 0.22

      // Middle ping ring (r=114, stroke=22, opacity=0.55)
      const midRingDist = Math.abs(dCenter - 114) - 11
      const midAlpha = (1 - smoothstep(-aa * 0.7, aa * 0.7, midRingDist)) * 0.55

      // Core notification dot (r=54, opacity=1.0)
      const coreAlpha = 1 - smoothstep(54 - aa * 0.7, 54 + aa * 0.7, dCenter)

      // Top-right notification ping badge (cx=358, cy=154, r=24, opacity=1.0)
      const dBadge = Math.hypot(nx - 358, ny - 154)
      const badgeAlpha = 1 - smoothstep(24 - aa * 0.7, 24 + aa * 0.7, dBadge)

      // Composite white layers over #09090b
      const fgAlpha = clamp01(Math.max(outerAlpha, midAlpha, coreAlpha, badgeAlpha))
      const r = Math.round(bgR * (1 - fgAlpha) + 255 * fgAlpha)
      const g = Math.round(bgG * (1 - fgAlpha) + 255 * fgAlpha)
      const b = Math.round(bgB * (1 - fgAlpha) + 255 * fgAlpha)
      const a = Math.round(bgAlpha * 255)

      const idx = (y * size + x) * 4
      rgba[idx] = r
      rgba[idx + 1] = g
      rgba[idx + 2] = b
      rgba[idx + 3] = a
    }
  }

  return encodePNG(size, size, rgba)
}

fs.mkdirSync(publicDir, { recursive: true })

const targets = [
  { name: 'apple-touch-icon.png', size: 180, opts: { maskable: false, rounded: false } },
  { name: 'icon-192.png', size: 192, opts: { maskable: false, rounded: false } },
  { name: 'icon-512.png', size: 512, opts: { maskable: false, rounded: false } },
  { name: 'icon-maskable-512.png', size: 512, opts: { maskable: true, rounded: false } },
  { name: 'favicon.png', size: 64, opts: { maskable: false, rounded: true } }
]

for (const t of targets) {
  const png = renderIcon(t.size, t.opts)
  fs.writeFileSync(path.join(publicDir, t.name), png)
}

console.log(`Generated ${targets.length} PingMe PWA icons in ${publicDir}`)
