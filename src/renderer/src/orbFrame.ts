// When the orb draws: every animation frame while something is happening, about 30 fps once it is quiet.

/** How long after a mode change the orb is still visibly easing into its new shape. */
export const SETTLE_MS = 1500

// A little under 1/30 s, so a frame that arrives slightly early still counts (otherwise 60 Hz would drop to 20 fps).
const QUIET_GAP_MS = 1000 / 30 - 4

export function shouldDraw(mode: string, sinceDrawMs: number, sinceChangeMs: number): boolean {
  const quiet = (mode === 'off' || mode === 'idle') && sinceChangeMs >= SETTLE_MS
  return !quiet || sinceDrawMs >= QUIET_GAP_MS
}

/** An easing step written per 60 fps frame, rescaled to the time that really passed. */
export function easeFactor(perFrame: number, elapsedMs: number): number {
  return 1 - Math.pow(1 - perFrame, (elapsedMs * 60) / 1000)
}
