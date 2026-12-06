import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error plain JavaScript hook script without types
import { decide, needsUser } from '../hooks/guard.mjs'

const allowed = (c: string) => assert.equal(needsUser('Bash', { command: c }), null, c)
const refusedFor = (c: string, why: RegExp) => assert.match(String(needsUser('Bash', { command: c })), why, c)
const ENV = /\.env or secrets/
const MERGE = /merging into main/
const RM = /deleting files recursively/

test('git merge-base only reads, so it runs, also in a chain like the one that was refused', () => {
  const real =
    'cat "C:/tmp/tasks/abc123.output"; date +%T; cd "D:/work/app/.claude/worktrees/feature" && git status --short && ' +
    'git log --oneline main..HEAD | head -3; cd ../../.. && git log --oneline -1 && git status --short && ' +
    'git diff --name-only $(git merge-base main worktree-feature) main'
  allowed(real)
  assert.equal(decide({ tool_name: 'Bash', tool_input: { command: real } }).allow, true)
  allowed('git merge-base main HEAD')
  allowed('git merge-base --is-ancestor main HEAD && git status')
  allowed('git checkout main && git merge-base main feature')
})

test('every other merge form into main is still refused', () => {
  for (const c of [
    'git merge feature main',
    'git merge --no-ff feature main',
    'git -C app merge feature main',
    'git checkout main && git merge feature',
    'git switch main; git merge-base main feature; git merge feature',
    'git merge-base main HEAD && git merge feature main',
    'git -c merge.ff=false merge feature main',
    'git merge-recursive base -- HEAD main',
    'git merge-ours main',
    'git merge-octopus base -- HEAD main',
    'git merge-tree base HEAD main',
    'git merge-file a base main',
    'git merge-base-x main',
    'git checkout main && git merge-recursive base -- HEAD feature'
  ]) refusedFor(c, MERGE)
})

test('reading a .env is still refused', () => {
  for (const c of [
    'cat .env',
    'cat \\.env',
    'cat "\\.env"',
    "cat '.env'",
    'cat ./.env',
    'grep KEY .env',
    'grep -f .env src/a.ts',
    'grep x "\\.env"'
  ]) refusedFor(c, ENV)
})

// Changed on purpose (27 Nov false refusals, case 4): only the search-pattern position of grep is exempt;
// a .env file operand, -f or redirect is still refused (tests/guardFalseRefusals27.test.ts).
test('a grep pattern naming process.env is a pattern, not a read of .env', () => {
  for (const c of [
    "grep -nE \"STATE|DATA_DIR|\\.json'|homedir|process\\.env\" src/{index,config}.ts | head -30; cat package.json | head -20",
    'grep -n "process\\.env" src/a.ts',
    'grep -rn process\\.env src',
    'grep -e "process\\.env" src/a.ts'
  ]) allowed(c)
})

// Stays refused on purpose (27 Nov case 2): cannot be made safe; message improved.
test('heredoc bodies written to a notes file are scanned, with a message that says to use Edit or Write', () => {
  refusedFor("cat > notes.md <<'EOF'\nrm -rf build\nEOF", RM)
  refusedFor("cat > notes.md <<'EOF'\nNever cat .env\nEOF", ENV)
  refusedFor('cat >> notes.md <<"EOF"\ngit merge feature main\nEOF', MERGE)
  const d = decide({ tool_name: 'Bash', tool_input: { command: "cat > notes.md <<'EOF'\nrm -rf build\nEOF" } })
  assert.match(String(d.message), /matched: `/)
  assert.match(String(d.message), /Edit or Write tool/)
  refusedFor("bash <<'EOF'\nrm -rf build\nEOF", RM)
  refusedFor("cat > run.sh <<'EOF'\nrm -rf build\nEOF\nbash run.sh", RM)
})

test('rm -rf chained after a harmless command is still refused', () => {
  for (const c of ['git status && rm -rf build', 'git merge-base main HEAD && rm -rf build', 'ls | grep x; rm -rf build'])
    refusedFor(c, RM)
})
