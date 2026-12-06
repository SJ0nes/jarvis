// The particle orb from the approved design (design/jarvis-screen.dc.html), drawn on a canvas. It reads its mode
// and the live sound level each frame: a dense star when idle, a shimmering sphere with rings when speaking, a
// pulsing sphere when listening, a fast swirl when thinking, faint dust when off.
import { easeFactor, shouldDraw } from './orbFrame'

export type OrbMode = 'off' | 'starting' | 'idle' | 'listening' | 'hearing' | 'thinking' | 'speaking'

interface Particle { kind: 0 | 1 | 2; x: number; y: number; z: number; ring: number; ang: number; rnd: number; far: number; ph: number; sz: number }
interface Params { r: number; c: number; glow: number; spin: number; jitter: number; rings: number; dust: number }

const TARGETS: Record<OrbMode, (level: number) => Params> = {
  off: () => ({ r: 0.05, c: 1, glow: 0.12, spin: 0.05, jitter: 0, rings: 0, dust: 0.18 }),
  starting: () => ({ r: 0.32, c: 0.4, glow: 0.6, spin: 0.6, jitter: 0.1, rings: 0.6, dust: 0.5 }),
  idle: () => ({ r: 0.17, c: 1, glow: 0.42, spin: 0.12, jitter: 0.05, rings: 0, dust: 0.55 }),
  listening: (l) => ({ r: 0.3 + l * 0.1, c: 0.45, glow: 0.45 + l * 0.2, spin: 0.15, jitter: 0.05 + l * 0.2, rings: 0.5, dust: 0.6 }),
  // The user talking: a wider, warmer sphere that follows their voice.
  hearing: (l) => ({ r: 0.42 + l * 0.2, c: 0.1, glow: 0.5 + l * 0.4, spin: 0.25, jitter: 0.15 + l * 0.5, rings: 0.8, dust: 0.7 }),
  thinking: () => ({ r: 0.32, c: 0.35, glow: 0.5, spin: 1.4, jitter: 0.15, rings: 0.5, dust: 0.6 }),
  speaking: (l) => ({ r: 0.5 + l * 0.22, c: 0, glow: 0.55 + l * 0.45, spin: 0.35, jitter: 0.25 + l * 0.6, rings: 1, dust: 0.8 })
}

function makeParticles(n: number): Particle[] {
  const out: Particle[] = []
  const golden = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < n; i++) {
    const kind = (i % 10 < 7 ? 0 : i % 10 < 9 ? 1 : 2) as 0 | 1 | 2
    const y = 1 - (i / (n - 1)) * 2
    const rad = Math.sqrt(1 - y * y)
    const th = golden * i
    out.push({
      kind, x: Math.cos(th) * rad, y, z: Math.sin(th) * rad, ring: i % 3, ang: Math.random() * Math.PI * 2,
      rnd: Math.pow(Math.random(), 2.2), far: 1.25 + Math.random() * 1.1, ph: Math.random() * Math.PI * 2, sz: 0.6 + Math.random() * 1.2
    })
  }
  return out
}

export function startOrb(canvas: HTMLCanvasElement, read: () => { mode: OrbMode; level: number }): () => void {
  const parts = makeParticles(1300)
  const p: Params = { ...TARGETS.off(0) }
  // Particle colour eases between Jarvis's cyan and a warm gold while the user is talking.
  let warm = 0
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  let raf = 0
  // The canvas size is read when it changes, not every frame (a per-frame layout read stalls while panels animate).
  let cssW = 1
  let cssH = 1
  const ro = new ResizeObserver(([e]) => {
    cssW = e.contentRect.width
    cssH = e.contentRect.height
  })
  ro.observe(canvas)
  const ctx = canvas.getContext('2d', { alpha: true })
  let drawnAt = 0
  let changedAt = 0
  let lastMode: OrbMode = 'off'
  const frame = (now: number): void => {
    raf = requestAnimationFrame(frame)
    const { mode, level } = read()
    if (mode !== lastMode) {
      lastMode = mode
      changedAt = now
    }
    if (!shouldDraw(mode, now - drawnAt, now - changedAt)) return
    // Capped, so coming back from a hidden window still eases in instead of jumping.
    const elapsed = Math.min(100, now - drawnAt)
    drawnAt = now
    const tg = TARGETS[mode](level)
    const k = easeFactor(reduce ? 0.2 : 0.06, elapsed)
    for (const key of Object.keys(tg) as (keyof Params)[]) p[key] += (tg[key] - p[key]) * k
    warm += ((mode === 'hearing' ? 1 : 0) - warm) * easeFactor(0.08, elapsed)
    const main = `${Math.round(125 + 126 * warm)},${Math.round(211 - 20 * warm)},${Math.round(252 - 216 * warm)}`
    // Up to 1.5x pixel density: sharp enough for soft particles, and a quarter fewer pixels to fill than 2x.
    const dpr = Math.min(1.5, window.devicePixelRatio || 1)
    const w = Math.max(1, Math.round(cssW * dpr))
    const h = Math.max(1, Math.round(cssH * dpr))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    if (!ctx) return
    const t = now / 1000
    ctx.globalCompositeOperation = 'source-over'
    ctx.globalAlpha = 1
    ctx.clearRect(0, 0, w, h)
    const cx = w / 2
    const cy = h / 2
    const R = Math.min(w, h) * 0.5
    const ay = t * (reduce ? 0.03 : p.spin)
    const ax = 0.42 + Math.sin(t * 0.21) * 0.12
    const cyA = Math.cos(ay), syA = Math.sin(ay), cxA = Math.cos(ax), sxA = Math.sin(ax)
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * (0.18 + p.r * 0.7))
    g.addColorStop(0, `rgba(220,245,255,${(0.5 * p.glow).toFixed(3)})`)
    g.addColorStop(0.35, `rgba(56,189,248,${(0.22 * p.glow).toFixed(3)})`)
    g.addColorStop(1, 'rgba(56,189,248,0)')
    ctx.fillStyle = g
    ctx.fillRect(0, 0, w, h)
    ctx.globalCompositeOperation = 'lighter'
    const mainColour = `rgb(${main})`
    const dustColour = 'rgb(165,180,252)'
    for (const q of parts) {
      let px: number, py: number, pz: number, alpha: number
      const wob = 1 + p.jitter * 0.18 * Math.sin(t * 6 + q.ph * 3)
      if (q.kind === 0) {
        const rr = p.r * (p.c * (0.15 + q.rnd * 0.85) + (1 - p.c)) * wob
        px = q.x * rr; py = q.y * rr; pz = q.z * rr
        alpha = 0.35 + 0.55 * p.glow
      } else if (q.kind === 1) {
        const a = q.ang + t * (0.25 + q.ring * 0.12)
        const rr = p.r * 1.18 * wob
        const rx = Math.cos(a) * rr, ry = Math.sin(a) * rr * 0.08, tilt = q.ring * 1.05
        px = rx * Math.cos(tilt) - ry * Math.sin(tilt); py = rx * Math.sin(tilt) * 0.55 + ry; pz = Math.sin(a) * rr
        alpha = p.rings * 0.8
      } else {
        const fr = q.far * (0.35 + p.r * 0.9)
        px = q.x * fr + Math.sin(t * 0.05 + q.ph) * 0.02; py = q.y * fr; pz = q.z * fr
        alpha = p.dust * 0.35 * (0.5 + 0.5 * Math.sin(t * 0.8 + q.ph))
      }
      if (alpha < 0.02) continue
      const x1 = px * cyA + pz * syA
      const z1 = -px * syA + pz * cyA
      const y1 = py * cxA - z1 * sxA
      const z2 = py * sxA + z1 * cxA
      const persp = 1 / (1.9 - z2 * 0.6)
      const size = q.sz * dpr * persp * 1.5
      // One colour string per kind per frame and the alpha set separately: building a colour string for each of
      // 1,300 particles every frame was the costliest part of drawing.
      ctx.fillStyle = q.kind === 2 ? dustColour : mainColour
      ctx.globalAlpha = Math.min(1, alpha * (0.55 + 0.45 * (z2 + 1) / 2))
      ctx.fillRect(cx + x1 * R * persp * 1.6 - size / 2, cy + y1 * R * persp * 1.6 - size / 2, size, size)
    }
  }
  raf = requestAnimationFrame(frame)
  return () => {
    cancelAnimationFrame(raf)
    ro.disconnect()
  }
}
