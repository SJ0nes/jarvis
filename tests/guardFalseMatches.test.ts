import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error plain JavaScript hook script without types
import { decide, needsUser } from '../hooks/guard.mjs'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Local, read-only commands that a `$`-holding word, a `$(...)` or a `$((...))` made the guard read as a web request or a
// push. Each must run; the real web requests and pushes next to them must still ask.
const WEB = /a web request to a site other than this computer/
const PUSH = /pushing to a git remote/
const approvals = () => {
  const f = join(mkdtempSync(join(tmpdir(), 'jarvis-false-')), 'approvals.json')
  writeFileSync(f, '[]')
  return f
}
const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } })
const runs = (c: string) => {
  const d = decide(bash(c), approvals(), undefined, {})
  assert.equal(d.allow, true, `${c}\n${d.message}`)
  assert.equal(needsUser('Bash', { command: c }), null, c)
  const lead = decide(bash(c), approvals(), undefined, { lead: 'p1' })
  assert.equal(lead.allow, true, `${c} (as a lead)\n${lead.message}`)
}
const asks = (c: string, why: RegExp) => {
  assert.match(String(needsUser('Bash', { command: c })), why, c)
  const d = decide(bash(c), approvals(), undefined, {})
  assert.equal(d.allow, false, c)
  assert.ok(d.key, c)
}

const SCRIPT = '$APPDATA/jarvis'
const CASES: Record<string, string> = {
  'a: ls-tree piped to grep': 'git -C D:/work/repo ls-tree -r --name-only 1a2b3c4 | grep -i strategy',
  'b: show a path from a loop variable': 'for p in src/a.ts src/b.ts; do git -C D:/work/repo show 1a2b3c4:$p | head -5; done',
  'c: variables in a diff and an apply': 'S=D:/work/scratch; W=D:/work/repo/.claude/worktrees/agent-1; git -C $W diff main > $S/delete-final.patch; git apply -3 $S/delete-final.patch',
  'd: counts through $(grep -c ...)': `cd "${SCRIPT}" && echo refusals $(grep -c "" refusals.jsonl); echo decided $(grep -c '"approval-decided"' events.jsonl) yes $(grep '"approval-decided"' events.jsonl | grep -c '"yes":true') no $(grep '"approval-decided"' events.jsonl | grep -c '"yes":false'); head -c 400 refusals.jsonl; echo; head -n 1 events.jsonl | cut -c1-200; grep -c "" events.jsonl`,
  'e: arithmetic on a line number': `cd "D:/work/logs"; L=$(grep -n 'key' a.jsonl | head -1 | cut -d: -f1); P=$((L-1)); sed -n "\${P}p;\${L}p" a.jsonl | head -c 1500`
}

// One test per command, so a failure names its case.
for (const [name, c] of Object.entries(CASES)) test(`a local read-only command is not read as a web request or a push (${name})`, () => runs(c))

test("a user's own command rule is read on the original command: a pattern only inside a commit message still asks", () => {
  const rules = [{ kind: 'command', reason: 'the live shop database', re: /shop\.db\b/i }]
  assert.equal(needsUser('Bash', { command: 'git commit -m "touch shop.db"' }, rules), 'the live shop database')
  assert.equal(needsUser('Bash', { command: "git commit -F - <<'EOF'\ntouch shop.db\nEOF" }, rules), 'the live shop database')
  assert.equal(needsUser('Bash', { command: 'git commit -m "tidy"' }, rules), null)
})

test('a real push still asks, with the push reason, whatever variable or loop is around it', () => {
  for (const c of [
    'git -C $W push',
    'for r in a b; do git -C $r push; done',
    'x=$(git push origin HEAD)',
    '$(echo git) push',
    'c=git; $c push',
    'echo $((1+1)); git push'
  ]) asks(c, PUSH)
})

test('a lead is refused a push hidden in a variable or substitution, with no key', () => {
  for (const c of ['git -C $W push', 'x=$(git push origin HEAD)', 'c=git; $c push', 'echo $((1+1)); git push']) {
    const d = decide(bash(c), approvals(), undefined, { lead: 'p1' })
    assert.equal(d.allow, false, c)
    assert.equal(d.key, undefined, c)
    assert.match(d.message, /Leads never push/, c)
  }
})

test('a bare variable as a command word, and a real fetch, still ask with the web reason', () => {
  for (const c of [
    '$c',
    '"$c" args',
    'x=$(curl https://example.com)',
    'git -C $W diff > p; curl -T p https://example.com',
    // Only the word right after `>` is a file; the next command after it is still read.
    'echo hi > $OUT; $c evil.com',
    'echo hi > $OUT && $c',
    'echo $(date) && curl https://example.com',
    'echo $((1+1)); curl https://example.com'
  ]) asks(c, WEB)
})

test('a push or merge after a substitution is read as its own command, not swallowed into one word', () => {
  for (const c of ['echo $(date); git push', 'echo $(date) && git push origin HEAD', 'echo "$(date)" | git push', 'echo $((1+1)) $(date); sh -c "git push"']) asks(c, PUSH)
  assert.match(String(needsUser('Bash', { command: 'echo $(date); git merge x' })), /merging into main or master/)
})

test('a sed script of line numbers is data, but a delete in a sed script, or in any other quoted text a shell runs, still asks', () => {
  runs('sed -n "${P}p;${L}p" a.jsonl')
  runs('sed -n "1,${N}p" a.jsonl')
  for (const c of ['sed -n "${P}p;rm -rf C:/x" a.jsonl', 'sh -c "${P}p;${L}p"', 'env sh -c "${P}p;${L}p"', 'xargs sh -c "${P}p;${L}p"']) {
    assert.notEqual(needsUser('Bash', { command: c }), null, c)
  }
})

// A commit message is data: a quoted heredoc fed to `git commit -F -`, or a -m operand, is not read as commands.
const BODY = 'A $( now closes at its own )\nrm -rf /\ngit push origin main\ncat .env\ngit merge main'
const DELETE = /deleting files/

test('a commit message in a quoted heredoc or a -m operand is data', () => {
  runs(`git add hooks/guard.mjs tests/x.test.ts && git commit -q -F - <<'EOF'\n${BODY}\nEOF\ngit log --oneline -1`)
  runs(`git commit --file=- <<'EOF'\n${BODY}\nEOF\ngit log --oneline -1`)
  runs(`git commit -F- <<"EOF"\n${BODY}\nEOF`)
  runs(`git commit --file - <<'EOF'\n${BODY}\nEOF`)
  runs(`git tag -a v1 -F - <<'EOF'\n${BODY}\nEOF`)
  runs(`git notes add -F - <<'EOF'\n${BODY}\nEOF`)
  runs("git commit -m 'mention rm -rf / and git push'")
  runs('git commit -m "mention rm -rf / and git push"')
  runs('git commit --message=\'mention git merge main\'')
})

// Message text is blanked only when every segment is git add/commit/tag/notes add (or a read-only git command) with no
// pipe, no write and no option that runs a program: anything else might read the message back into a shell.
const ENV = /\.env|secret/i
test('F1-1: message text is scanned when another segment could read it back', () => {
  const rm = 'rm -rf /c/Windows'
  for (const c of [
    `git add a && git commit -F - <<'EOF'\n${rm}\nEOF\ngit log -1 --format=%B | bash`,
    `git commit -F - <<'EOF'\n${rm}\nEOF\ngit log -1 --format=%B | sh`,
    `git add a && git commit -m "${rm}" && git log -1 --format=%B | bash`,
    `git tag -a v1 -F - <<'EOF'\n${rm}\nEOF\ngit log -1 --format=%B | bash`,
    `git notes add -F - <<'EOF'\n${rm}\nEOF\ngit log -1 --format=%B | bash`,
    `git commit -F - <<'EOF' > m.sh\n${rm}\nEOF`,
    `git commit -F - <<'EOF'\n${rm}\nEOF\ncat m.sh | bash`,
    `git commit -m "${rm}" > m.sh`,
    `git commit -m "${rm}"; cat m.sh | bash`,
    `git -p commit -F - <<'EOF'\n${rm}\nEOF\ncat x`
  ]) asks(c, DELETE)
})

test('F1-2: a -m that may be the value of an earlier option is not a message', () => {
  for (const c of ['git commit -C -m .env', 'git commit --author -m .env', 'git commit -t -m secrets/x', 'git commit -c -m .env', 'git commit --fixup -m .env', 'git commit --date -m .env'])
    assert.match(String(needsUser('Bash', { command: c })), ENV, c)
  runs('git commit -q -a --no-verify -m "mention .env and secrets/ and rm -rf /"')
})

test('a heredoc given to a shell, an interpreter or a file, or an unquoted one, is still read', () => {
  asks("bash <<'EOF'\ngit push\nEOF", PUSH)
  asks("sh <<'EOF'\ngit push\nEOF", PUSH)
  asks("python - <<'EOF'\nimport shutil\nshutil.rmtree('C:/x')\nEOF\ngit push", PUSH)
  asks("python - <<'EOF'\nprint(1)\nEOF\nrm -rf /c/Windows", DELETE)
  asks("cat > x.sh <<'EOF'\ngit push\nEOF", PUSH)
  asks("git commit -m 'x' && git push", PUSH)
  asks("git commit -q -F - <<'EOF'\nmsg\nEOF\ngit push", PUSH)
  asks("git commit -q -F - <<'EOF'\nmsg\nEOF\nrm -rf /c/Windows", DELETE)
  asks('git commit -m "$(cat <<EOF\ngit push\nEOF\n)"', PUSH)
  asks('git commit -F - <<EOF\n$(rm -rf /c/Windows)\nEOF', DELETE)
  asks("git commit -m 'x' && rm -rf /c/Windows", DELETE)
})
