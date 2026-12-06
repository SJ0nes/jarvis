// Draws Jarvis's icon (a glowing cyan core with a particle ring on the app's dark ground) as build/icon.png and a
// Windows build/icon.ico holding that PNG. No image library: the PNG is written by hand with zlib.
// Run: node scripts/make-icon.mjs
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'

const S = 256
const px = Buffer.alloc(S * S * 4)
const c = S / 2
let seed = 7
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)

for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const d = Math.hypot(x - c, y - c) / c
    // Rounded square ground with a soft violet vignette.
    const corner = Math.max(Math.abs(x - c), Math.abs(y - c)) / c
    const inside = corner < 0.94 || Math.hypot(Math.max(0, Math.abs(x - c) - 0.62 * c), Math.max(0, Math.abs(y - c) - 0.62 * c)) < 0.32 * c
    const i = (y * S + x) * 4
    if (!inside) continue
    const glow = Math.exp(-((d / 0.28) ** 2))
    const halo = Math.exp(-((d / 0.55) ** 2)) * 0.35
    px[i] = Math.min(255, 12 + glow * 225 + halo * 40)
    px[i + 1] = Math.min(255, 12 + glow * 240 + halo * 150)
    px[i + 2] = Math.min(255, 30 + glow * 250 + halo * 220)
    px[i + 3] = 255
  }
}
// Particle ring.
for (let k = 0; k < 900; k++) {
  const a = rand() * Math.PI * 2
  const r = c * (0.5 + (rand() - 0.5) * 0.12)
  const x = Math.round(c + Math.cos(a) * r)
  const y = Math.round(c + Math.sin(a) * r * 0.92)
  const i = (y * S + x) * 4
  if (px[i + 3] === 0) continue
  px[i] = Math.min(255, px[i] + 90)
  px[i + 1] = Math.min(255, px[i + 1] + 190)
  px[i + 2] = Math.min(255, px[i + 2] + 230)
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let v = n
  for (let k = 0; k < 8; k++) v = v & 1 ? 0xedb88320 ^ (v >>> 1) : v >>> 1
  return v >>> 0
})
const crc = (b) => {
  let v = 0xffffffff
  for (const x of b) v = crcTable[(v ^ x) & 0xff] ^ (v >>> 8)
  return (v ^ 0xffffffff) >>> 0
}
const chunk = (type, data) => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type), data])
  const sum = Buffer.alloc(4)
  sum.writeUInt32BE(crc(td))
  return Buffer.concat([len, td, sum])
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(S, 0)
ihdr.writeUInt32BE(S, 4)
ihdr[8] = 8
ihdr[9] = 6
const raw = Buffer.alloc(S * (S * 4 + 1))
for (let y = 0; y < S; y++) px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4)
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])

const ico = Buffer.alloc(22)
ico.writeUInt16LE(1, 2)
ico.writeUInt16LE(1, 4)
ico.writeUInt16LE(32, 12)
ico.writeUInt32LE(png.length, 14)
ico.writeUInt32LE(22, 18)
const dir = join(import.meta.dirname, '..', 'build')
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'icon.png'), png)
writeFileSync(join(dir, 'icon.ico'), Buffer.concat([ico, png]))
console.log('wrote build/icon.png and build/icon.ico')
