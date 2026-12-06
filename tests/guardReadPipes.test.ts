import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide } from '../hooks/guard.mjs'

// Part B false matches: a read-only awk print, `node --test` piped to grep and head, and a quoted-heredoc append to a
// project .md file were all asked about as "deleting files outside the project". Each must run; the near misses ask.
const base = mkdtempSync(join(tmpdir(), 'jarvis-readpipes-'))
const project = join(base, 'proj')
mkdirSync(join(project, 'docs'), { recursive: true })
mkdirSync(join(project, 'hooks'), { recursive: true })
writeFileSync(join(project, 'hooks', 'guard.mjs'), 'x\n')
writeFileSync(join(project, 'docs', 'notes.md'), 'x\n')
const approvals = join(base, 'approvals.json')
writeFileSync(approvals, '[]')

const ask = (command: string) =>
  decide({ tool_name: 'Bash', tool_input: { command }, cwd: project, session_id: 'sess-rp' }, approvals, undefined, { project, sessionId: 'sess-rp' })
const runs = (c: string) => {
  const d = ask(c)
  assert.equal(d.allow, true, `${c}\n${d.message}`)
}
const asks = (c: string) => {
  const d = ask(c)
  assert.equal(d.allow, false, c)
  assert.match(String(d.key), /^[0-9a-f]{16}$/, c)
}

test('e: awk printing a line range of a project file runs', () => {
  runs(`awk 'NR>=1100 && NR<=1112 {print NR": "substr($0,1,260)}' hooks/guard.mjs`)
  runs(`awk 'NR>=3 && NR<=9 {print}' hooks/guard.mjs`)
  runs(`awk -F: '$1 == "a" && NR>=2 {print $2}' hooks/guard.mjs`)
})

test('e: an awk program that runs a command, writes a file, reads from a command or loads a program file still asks', () => {
  asks(`awk 'NR>=1 && NR<=2 {system("rm -rf /")}' hooks/guard.mjs`)
  asks(`awk 'NR>=1 {print $0 | "sh"}' hooks/guard.mjs`)
  asks(`awk 'NR>=1 {print $0 > "out.txt"}' hooks/guard.mjs`)
  asks(`awk 'NR>=1 {print $0 >> "out.txt"}' hooks/guard.mjs`)
  asks(`awk 'BEGIN {"date" | getline d; print d}'`)
  asks(`awk 'BEGIN { while (("ls" | getline f) > 0) print f }'`)
  asks(`awk -f prog.awk hooks/guard.mjs`)
  asks(`awk -fprog.awk hooks/guard.mjs`)
  asks(`awk --file=prog.awk hooks/guard.mjs`)
})

test('f: node --test on one file piped to grep and head runs', () => {
  runs('node --test --test-force-exit tests/guardMain.test.ts | grep -E "^# (pass|fail)" | head -5')
  runs('node --test tests/guardMain.test.ts | grep -n fail | head')
})

test('f: a delete in the same pipeline still asks', () => {
  asks('node --test tests/guardMain.test.ts | grep fail | head -5; rm -rf /etc/x')
})

const HEREDOC = (target: string, tag = "'EOF'", op = '>>') => `cat ${op} ${target} <<${tag}\nsome text with rm -rf and $HOME\n${tag.replace(/["']/g, '')}`

test('g: cat >> a project .md file with a quoted heredoc runs', () => {
  runs(HEREDOC('docs/notes.md'))
  runs(HEREDOC('docs/new-doc.md'))
  runs(HEREDOC('docs/notes.md', "'END_1'"))
})

test('g: every other shape of that command still asks', () => {
  asks(HEREDOC('docs/notes.md', 'EOF')) // unquoted: expands
  asks(HEREDOC('docs/notes.md', '"EOF"')) // only the single-quoted tag is the narrow shape
  asks(HEREDOC('docs/notes.md', "'EOF'", '>')) // truncates a file that exists
  asks(HEREDOC('../outside.md')) // outside the project
  asks(HEREDOC(join(base, 'other', 'x.md').replace(/\\/g, '/')))
  asks(HEREDOC('docs/../../outside.md'))
  asks(HEREDOC('.git/notes.md'))
  asks(HEREDOC('.claude/notes.md'))
  asks(HEREDOC('hooks/notes.md'))
  asks(HEREDOC('docs/notes.txt'))
  asks(HEREDOC('docs/run.sh'))
  asks(HEREDOC('docs/$X.md'))
  asks(`${HEREDOC('docs/notes.md')}\nrm -rf /etc/x`) // a second command after the terminator
  asks(`cd .. && ${HEREDOC('docs/notes.md')}`)
  asks(`echo hi; ${HEREDOC('docs/notes.md')}`)
  asks(`cat >> docs/notes.md <<'EOF' && rm -rf /etc/x\ntext\nEOF`)
  asks(`cat >> docs/notes.md >> other.txt <<'EOF'\nrm -rf /etc/x\nEOF`)
  asks(`cat >> docs/notes.md docs/other.md <<'EOF'\nrm -rf /etc/x\nEOF`)
  asks(`cat docs/notes.md >> docs/notes.md <<'EOF'\nrm -rf /etc/x\nEOF`)
  asks(`cat >>docs/notes.md <<'EOF'\nrm -rf /etc/x\nEOF`)
})
