import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide } from '../hooks/guard.mjs'

const dir = mkdtempSync(join(tmpdir(), 'jarvis-readonly-'))
const run = (tool: string, command: string) => {
  const approvals = join(mkdtempSync(join(dir, 'a-')), 'approvals.json')
  writeFileSync(approvals, '[]')
  return decide({ tool_name: tool, cwd: dir, tool_input: { command } }, approvals, undefined, { lead: 'L1', project: dir })
}

const RUNS: Array<[string, string]> = [
  ['Bash', 'git merge-base --is-ancestor a b'],
  ['Bash', 'git log main..feat'],
  ['Bash', 'git diff main...feat'],
  ['Bash', 'git merge-tree a b'],
  ['Bash', 'git status'],
  ['Bash', 'git status -sb'],
  ['Bash', 'git status --short'],
  ['Bash', 'gh pr view 3'],
  ['Bash', 'gh pr list'],
  ['Bash', 'gh run list'],
  ['Bash', 'gh repo view'],
  ['PowerShell', 'Get-NetTCPConnection -LocalPort 5173'],
  ['Bash', 'curl -s http://localhost:5173/health'],
  ['Bash', 'grep -n merge src/x.ts'],
  ['Bash', 'git diff $(git diff --name-only HEAD~1) | grep foo'],
]

const ASKS: Array<[string, string]> = [
  ['Bash', 'git merge feat'],
  ['Bash', 'git push'],
  ['Bash', 'gh pr merge 3'],
  ['Bash', 'curl -X POST https://example.com'],
  ['Bash', 'rm -rf $(git diff --name-only)'],
]

for (const [tool, command] of RUNS) {
  test(`read-only runs without asking: ${command}`, () => {
    const d = run(tool, command)
    assert.equal(d.allow, true, d.allow ? '' : `asked: ${d.reason ?? d.message}`)
  })
}

for (const [tool, command] of ASKS) {
  test(`still asks: ${command}`, () => {
    assert.equal(run(tool, command).allow, false)
  })
}
