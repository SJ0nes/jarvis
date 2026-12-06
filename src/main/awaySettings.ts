/** Adds the away-mode pieces to a session's settings: the run log path and the PermissionRequest hook that refuses prompts. */
export function withAwayPrompt<S extends { hooks: Record<string, unknown[]>; env?: Record<string, string> }>(s: S, runLog: string, script: string): S & { env: Record<string, string> } {
  s.hooks.PermissionRequest = [...(s.hooks.PermissionRequest ?? []), { matcher: '*', hooks: [{ type: 'command', command: `node "${script}"`, timeout: 10 }] }]
  return Object.assign(s, { env: { ...(s.env ?? {}), JARVIS_RUN_LOG: runLog } })
}
