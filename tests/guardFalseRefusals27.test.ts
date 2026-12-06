import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { decide, needsUser } from '../hooks/guard.mjs'

const allowed = (c: string, tool = 'Bash') => assert.equal(needsUser(tool, { command: c }), null, c)
const asked = (c: string, tool = 'Bash') => assert.notEqual(needsUser(tool, { command: c }), null, c)
const askedFor = (c: string, why: RegExp) => assert.match(String(needsUser('Bash', { command: c })), why, c)
const PUSH = /pushing to a git remote/
const MERGE = /merging into main/
const RM = /deleting files recursively/
const ENV = /\.env or secrets/
const approvals = join(mkdtempSync(join(tmpdir(), 'jarvis-fr27-')), 'approvals.json')
const message = (c: string, grants = {}) => {
  const d = decide({ tool_name: 'Bash', tool_input: { command: c } }, approvals, undefined, grants)
  assert.equal(d.allow, false, c)
  return String(d.message)
}

// ---- Case 1: read-only commands refused as a push ------------------------------------------------------------------

test('case 1: git log, show, diff and grep with the word push as an argument are read-only', () => {
  for (const c of [
    'git log --oneline -S push -- lib | head -20',
    'git log --grep=push --oneline | grep -c .',
    'git -C app log --grep=push',
    'git --no-pager -c core.quotepath=false log -S push',
    'git --git-dir=.git --work-tree=. diff push',
    'git grep -n push -- src',
    'git blame -L 1,5 push.ts',
    'git rev-parse push',
    'git status push',
    'git ls-files push',
    'git show push'
  ]) allowed(c)
})

test('case 1: a bare $h from a while read loop given to git asks (it word-splits into git options)', () => {
  asked("git log -S'pushSubscription' --format=%h -- lib | while read h; do git show --stat $h | grep -n push; done")
})

test('case 1: a git push, however it is reached, is still refused', () => {
  for (const c of [
    'git push',
    'git push origin feat/x',
    'git -C app push',
    'git log --oneline && git push',
    'git log; git push origin main',
    'git log -S x | xargs git push',
    'git --unknown-option log -S push',
    'git --exec-path=x log -S push',
    'git -c alias.l=push l',
    'git rebase --exec push main',
    'git submodule foreach push',
    'git bisect run push',
    'git stash && git push',
    'git log $(git push)',
    'git `echo push`',
    'git p""ush',
    'git log\ngit push'
  ])
    askedFor(c, PUSH)
})

test('case 1: variants that were reported but do not reproduce on this code', () => {
  for (const c of [
    "powershell.exe -NoProfile -Command 'Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -ge 3100 -and $_.LocalPort -le 3129 } | Select-Object LocalAddress,LocalPort,OwningProcess | Format-Table -AutoSize'",
    'wc -l mutations.log && grep -c "push" mutations.log; git diff --stat HEAD~3 -- lib/push-sender.ts',
    'echo "- 18:20 ready to push once checks pass" >> docs/progress.md',
    "node scripts/fit.mjs --all > full.txt 2>&1; grep -c ok full.txt | awk '{print $1}'",
    'for i in $(seq 1 20); do curl -s http://127.0.0.1:3100/api/state | head -c 200; sleep 1; done'
  ])
    allowed(c)
})

// Stays refused on purpose (27 Nov case 1): cannot be made safe; message improved. Text written to a file may be run later.
test('case 1: quoted text written to a file is refused, and the message quotes it and says to use Edit or Write', () => {
  for (const c of [`printf '%s\\n' "- the Director runs git push after review" >> docs/notes.md`, `echo "- ready: git push origin feat/x" >> docs/progress.md`]) {
    askedFor(c, PUSH)
    const m = message(c)
    assert.match(m, /matched: `[^`]*git push/, c)
    assert.match(m, /Edit or Write tool/, c)
  }
})

test('case 1: quoted text of echo, printf and grep is data when the output is not piped on', () => {
  for (const c of [
    `echo 'git push'`,
    `echo "x" >&2`,
    `grep -c 'git push' log.txt`,
    `git log --grep='git push' --oneline`,
    `rg "git push" docs`
  ])
    allowed(c)
})

test('case 1: quoted text that reaches a shell is still refused', () => {
  for (const c of [
    `echo 'git push' | sh`,
    `echo 'git push' | bash -s`,
    `printf '%s' 'git push' | sh`,
    `echo "git push $(date)"`,
    'echo "git push `date`"',
    `echo "$(git push)"`,
    `echo 'git push' | tee run.sh`,
    `echo 'git push' > m.sh && bash m.sh`,
    `echo 'git push' >> m.sh; sh m.sh`,
    `echo 'git push' > >(sh)`,
    `git grep 'git push' | sh`,
    `grep -c 'git push' log.txt | sh`,
    `echo 'x' # it's\necho 'git push' | sh`,
    `echo 'git push' |\n sh`,
    `echo 'git push' \\\n | sh`,
    `echo 'git push'; git push`,
    `echo git push`
  ])
    askedFor(c, PUSH)
})

test('case 1: a lead is let through on the read-only forms and still never pushes', () => {
  const lead = { lead: true }
  for (const c of ['git log --oneline -S push -- lib | head -20', `echo 'git push'`]) {
    const d = decide({ tool_name: 'Bash', tool_input: { command: c } }, approvals, undefined, lead)
    assert.equal(d.allow, true, c)
  }
  assert.match(message(`printf '%s\\n' "- the Director runs git push after review" >> docs/notes.md`, lead), /Leads never push/)
  assert.match(message('git push origin feat/x', lead), /Leads never push/)
  assert.match(message(`echo 'git push' | sh`, lead), /Leads never push/)
})

// ---- Heredocs --------------------------------------------------------------------------------------------------------

// Stays refused on purpose (27 Nov case 2): cannot be made safe; message improved. A file written here can be run or loaded later.
test('heredoc: a body written to a file by cat or tee is scanned, and the message quotes it and says to use Edit or Write', () => {
  for (const [c, why] of [
    [`cat >> docs/notes.md <<'EOF'\nthen git merge feat/x into main\nEOF`, MERGE],
    [`cat >> docs/notes.md <<'EOF'\n- Director pushes: git push origin feat/x\nEOF`, PUSH],
    [`cat > docs/notes.md <<"EOF"\nrm -rf build\nEOF`, RM],
    [`cat <<'EOF' > docs/notes.md\ngit push\nEOF`, PUSH],
    [`cat <<'EOF' >> docs/notes.md\ngit push\nEOF\ngit status`, PUSH],
    [`cat > docs/notes.md <<'EOF' && git add docs/notes.md\ngit push\nEOF`, PUSH],
    [`tee docs/notes.md <<'EOF'\ngit push\nEOF`, PUSH],
    [`tee -a docs/notes.md <<'EOF'\ngit merge feat/x into main\nEOF`, MERGE],
    [`cat > src/lab/launcher.test.ts <<'EOF'\nconst f = '.env'\nconst r = process.env.LAB_REPO\nEOF`, ENV]
  ] as [string, RegExp][]) {
    askedFor(c, why)
    const m = message(c)
    assert.match(m, /matched: `/, c)
    assert.match(m, /Edit or Write tool/, c)
  }
})

test('heredoc: every other shape keeps its body scanned, and the destination is still checked', () => {
  const body = 'git push origin main'
  for (const c of [
    `cat <<'EOF' | sh\n${body}\nEOF`,
    `cat > m.sh <<'EOF'\n${body}\nEOF\nbash m.sh`,
    `bash m.sh; cat > m.sh <<'EOF'\n${body}\nEOF`,
    `cat > dir/m.sh <<'EOF'\n${body}\nEOF\ncd dir && ./m.sh`,
    `cat > m.sh <<'EOF'\n${body}\nEOF\ncat m.sh | sh`,
    `cat > m.sh <<'EOF'\n${body}\nEOF\ncat * | sh`,
    `cat > m.sh <<'EOF'\n${body}\nEOF\ncp m.sh n.sh`,
    `cat > m.sh <<'EOF'\n${body}\nEOF\ncat m.sh > n.sh && bash n.sh`,
    `cat > m.sh <<EOF\n${body}\nEOF`,
    `cat > m.sh <<-'EOF'\n${body}\nEOF`,
    `cat > m.sh <<'EOF'\n${body}\nEOF\n cat > n.sh <<'EOF2'\n${body}\nEOF2`,
    `cat > m.sh <<'EOF'\n${body}\n`,
    `cat > m.sh <<'EOF'\r\n${body}\r\nEOF`,
    `bash <<'EOF'\n${body}\nEOF`,
    `sh -s <<'EOF' > out.txt\n${body}\nEOF`,
    `cat > m.sh <<'EOF' | sh\n${body}\nEOF`,
    `tee m.sh <<'EOF' | sh\n${body}\nEOF`,
    `cat $F <<'EOF'\n${body}\nEOF`,
    `cat > $F <<'EOF'\n${body}\nEOF`,
    `cat x > m.sh <<'EOF'\n${body}\nEOF`,
    `cat > m.sh <<'EOF'\n(\nEOF\n${body}`
  ])
    askedFor(c, PUSH)
  // Merge, rm and .env in a body that is not data.
  askedFor(`bash <<'EOF'\nrm -rf build\nEOF`, RM)
  askedFor(`cat > run.sh <<'EOF'\nrm -rf build\nEOF\nbash run.sh`, RM)
  askedFor(`cat > run.sh <<'EOF'\ngit merge feature main\nEOF\nbash run.sh`, MERGE)
  askedFor(`cat <<'EOF' | sh\ncat .env\nEOF`, ENV)
  // The destination path is checked by every rule.
  askedFor(`cat > .env <<'EOF'\nA=1\nEOF`, ENV)
  askedFor(`cat <<'EOF' > .env\nA=1\nEOF`, ENV)
  askedFor(`cat >> config/.env.local <<'EOF'\nA=1\nEOF`, ENV)
  askedFor(`tee .env <<'EOF'\nA=1\nEOF`, ENV)
  // Only the Bash tool reads a heredoc as data.
  asked(`cat > docs/notes.md <<'EOF'\ngit push\nEOF`, 'PowerShell')
})

// ---- Case 2: a script that edits text ------------------------------------------------------------------------------

const PY = `python - <<'EOF'\np='docs/progress.md'\ns=open(p).read().replace("- next: git merge --ff-only feat/x into main", "- done")\nopen(p,'w').write(s)\nEOF`

test('case 2: a python script is code that runs, so its body stays refused, and the message says why', () => {
  askedFor(PY, MERGE)
  const m = message(PY)
  assert.match(m, /matched: `/)
  assert.match(m, /git merge --ff-only feat\/x/)
  assert.match(m, /inside a script/)
  assert.match(m, /Edit or Write tool/)
})

// Stays refused on purpose (27 Nov case 2): cannot be made safe; message improved.
test('case 2: a heredoc with a note about a merge, written by cat, is refused with a message that says to use Edit or Write', () => {
  const c = `cat >> docs/notes.md <<'EOF'\n- next: then git merge feat/x into main\nEOF`
  askedFor(c, MERGE)
  assert.match(message(c), /matched: `[^`]*git merge feat\/x/)
  assert.match(message(c), /Edit or Write tool/)
})

// ---- Case 3: rm -rf behind a sed ------------------------------------------------------------------------------------

const SED = `sed -i '/^item "a"/,$ { /^item "b"/!{/^item /d} }' run.sh`

test('case 3: the sed alone is allowed; the rm -rf after it is refused and named', () => {
  allowed(SED)
  allowed(SED + ' && bash run.sh')
  const c = SED + ' && bash run.sh; rm -rf breakcopy'
  askedFor(c, RM)
  assert.match(message(c), /matched: `rm -rf breakcopy`/)
  asked('git status && rm -rf build')
  asked('rm -fr build')
})

test('the matched text is one line and about 80 characters at most', () => {
  const long = 'x'.repeat(300)
  const m = message(`rm -rf ${long}\u0007y`)
  const found = /matched: `([^`]*)`/.exec(m)
  assert.ok(found, m)
  assert.ok(found[1].length <= 82, String(found[1].length))
  assert.ok(![...found[1]].some((ch) => ch.charCodeAt(0) < 32))
  assert.match(message('git merge feature main'), /matched: `git merge feature main`/)
  assert.match(message('cat .env'), /matched: `cat \.env`/)
  assert.match(message('git push origin feat/x'), /matched: `git push origin feat\/x`/)
})

// ---- Case 4: a search pattern that names .env -----------------------------------------------------------------------

test('case 4: a .env in the search pattern of a grep is not a read of .env', () => {
  for (const c of [
    'git grep -n -i -E "\\.env|dotenv|process\\.env" -- src',
    'grep -rn "dotenv\\|load_dotenv\\|\\.env\\b" --include=*.py .',
    'ls -a | grep -E "^\\.env"',
    'grep -n "process\\.env" src/a.ts',
    'grep -rn process\\.env src',
    'grep -e "process\\.env" src/a.ts',
    'rg -n "\\.env" src',
    'egrep -i "\\.env" src/a.ts',
    'fgrep -n ".env" README.md',
    'git -C app grep -n "\\.env" -- src',
    "grep -nE \"STATE|DATA_DIR|\\.json'|homedir|process\\.env\" src/{index,config}.ts | head -30; cat package.json | head -20"
  ])
    allowed(c)
})

test('case 4: reading, writing or searching a .env file is still refused', () => {
  for (const c of [
    'cat .env',
    'cat ./.env',
    "cat '.env'",
    'grep KEY .env',
    'grep -f .env x',
    'grep -e foo .env',
    'grep foo < .env',
    'grep "\\.env" .env',
    'grep x "\\.env"',
    'git grep foo -- .env',
    'git grep -e foo -- .env.local',
    'rg foo .env.local',
    'rg -f .env foo',
    'rg --pre ./.env foo x',
    'grep --file .env x',
    'grep -A 2 .env x',
    'grep -e foo -f .env',
    'cat > .env <<EOF\nA=1\nEOF',
    "cat > .env <<'EOF'\nA=1\nEOF",
    "cat <<'EOF' > .env\nA=1\nEOF",
    'grep "$(cat .env)" x',
    'echo hi > .env',
    'echo "never cat .env"'
  ])
    askedFor(c, ENV)
})
