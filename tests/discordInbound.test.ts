import test from 'node:test'
import assert from 'node:assert/strict'
import { hideLongNumbers, Inbound, isAllowedDm, type Decision, type GatewayMessage, type InboundDeps, type InboxItem, type PinResult } from '../src/main/discordInbound.ts'

const USER = '111111111111111111'
const PIN = '482915'
// A made-up key-shaped string, built from parts so the repo's secrets check does not mistake the fixture for a credential.
const FAKE_KEY = ['sk', 'ant', 'api03', 'abcdefghijklmnop'].join('-')

const msg = (content: string, o: Partial<GatewayMessage> = {}): GatewayMessage => ({ id: 'm1', channelId: 'c1', authorId: USER, authorBot: false, guildId: null, content, type: 0, ...o })
const item = (o: Partial<InboxItem> = {}): InboxItem => ({ id: 'q12', kind: 'question', project: 'alpha', urgency: 'now', question: 'Ship it?', options: ['a', 'b'], approval: false, ...o })

function rig(items: InboxItem[] = [], o: { verify?: (p: string) => PinResult; pinSet?: boolean; tell?: (t: string) => Promise<boolean> } = {}) {
  const replies: string[] = []
  const decided: Array<[string, Decision, string, boolean]> = []
  const told: string[] = []
  const clock = { t: 1_000_000 }
  const deps: InboundDeps = {
    allowedUserId: () => USER,
    list: () => items,
    decide: (id, d, w, v) => {
      decided.push([id, d, w, v])
      return `done ${id}`
    },
    tell: o.tell ?? (async (t) => {
      told.push(t)
      return true
    }),
    pin: {
      verify: o.verify ?? ((p) => (p === PIN ? 'ok' : 'wrong')),
      isSet: () => o.pinSet ?? true,
    },
    reply: (t) => replies.push(t),
    now: () => clock.t,
  }
  return { inbound: new Inbound(deps), replies, decided, told, clock }
}
const approval = () => item({ approval: true, question: 'Run the deploy?' })

test('isAllowedDm accepts only the exact user in a plain DM', () => {
  assert.equal(isAllowedDm(msg('hi'), USER), true)
  assert.equal(isAllowedDm(msg('hi', { type: 19 }), USER), true)
  assert.equal(isAllowedDm(msg('hi', { authorId: '222222222222222222' }), USER), false)
  assert.equal(isAllowedDm(msg('hi', { authorBot: true }), USER), false)
  assert.equal(isAllowedDm(msg('hi', { guildId: '5' }), USER), false)
  assert.equal(isAllowedDm(msg(''), USER), false)
  assert.equal(isAllowedDm(msg('hi', { type: 7 }), USER), false)
  assert.equal(isAllowedDm(msg('hi'), null), false)
  assert.equal(isAllowedDm(msg('hi', { authorId: '123' }), '123'), false)
  assert.equal(isAllowedDm(msg('hi', { authorId: 'abc' }), 'abc'), false)
})

test('messages from others are dropped silently', async () => {
  const r = rig([item()])
  await r.inbound.handle(msg('inbox', { authorId: '222222222222222222' }))
  await r.inbound.handle(msg('hello', { guildId: '9' }))
  assert.deepEqual([r.replies, r.told, r.decided], [[], [], []])
})

test('allowed user is read at handle time', async () => {
  let allowed: string | null = USER
  const replies: string[] = []
  const ib = new Inbound({ allowedUserId: () => allowed, list: () => [], decide: () => '', tell: async () => true, pin: { verify: () => 'wrong', isSet: () => true }, reply: (t) => replies.push(t) })
  await ib.handle(msg('inbox'))
  allowed = null
  await ib.handle(msg('inbox'))
  assert.equal(replies.length, 1)
})

test('help, inbox and list', async () => {
  const r = rig([item({ id: 'q1', urgency: 'whenever' }), item({ id: 'q2', urgency: 'now', project: null }), approval()])
  await r.inbound.handle(msg('HELP'))
  assert.match(r.replies[0], /inbox/)
  await r.inbound.handle(msg('inbox'))
  const lines = r.replies[1].split('\n')
  assert.match(lines[0], /^q2 \[now\] General: Ship it\? \(options a \/ b\)$/)
  assert.match(lines[1], /^q12 \[now\] alpha: approval waiting \(yes q12, then your PIN\)$/)
  assert.match(lines[2], /^q1 \[whenever\]/)
  await r.inbound.handle(msg('list'))
  assert.equal(r.replies[2], r.replies[1])
})

test('empty inbox and long inbox', async () => {
  const e = rig([])
  await e.inbound.handle(msg('inbox'))
  assert.equal(e.replies[0], 'Nothing is waiting for you.')
  const many = rig(Array.from({ length: 20 }, (_, i) => item({ id: `q${i + 1}` })))
  await many.inbound.handle(msg('inbox'))
  const lines = many.replies[0].split('\n')
  assert.equal(lines.length, 16)
  assert.equal(lines[15], '…and 5 more')
})

test('inbox cuts long questions', async () => {
  const r = rig([item({ question: 'word '.repeat(100) })])
  await r.inbound.handle(msg('inbox'))
  assert.ok(r.replies[0].length < 250)
})

test('open by word or bare id, and unknown id', async () => {
  const r = rig([item({ default: 'a' }), item({ id: 'q13', approval: true, question: 'Deploy?' })])
  await r.inbound.handle(msg('open q12'))
  assert.match(r.replies[0], /alpha[\s\S]*Ship it\?[\s\S]*Options: a \/ b[\s\S]*Default: a/)
  await r.inbound.handle(msg('Q13'))
  assert.match(r.replies[1], /Deploy\?[\s\S]*To approve: yes q13, then your PIN/)
  await r.inbound.handle(msg('open q99'))
  assert.equal(r.replies[2], 'No inbox item q99.')
})

test('yes, no and answer on plain questions', async () => {
  const r = rig([item()])
  await r.inbound.handle(msg('yes q12 go for it'))
  await r.inbound.handle(msg('approve q12'))
  await r.inbound.handle(msg('no q12 too risky'))
  await r.inbound.handle(msg('reject q12'))
  await r.inbound.handle(msg('answer q12 option b please'))
  assert.deepEqual(r.decided, [
    ['q12', 'approve', 'go for it', false],
    ['q12', 'approve', '', false],
    ['q12', 'reject', 'too risky', false],
    ['q12', 'reject', '', false],
    ['q12', 'answer', 'option b please', false],
  ])
  assert.equal(r.replies.at(-1), 'done q12')
  assert.deepEqual(r.told, [])
})

test('unknown id on a command is reported, not guessed', async () => {
  const r = rig([item()])
  await r.inbound.handle(msg('yes q77'))
  assert.equal(r.replies[0], 'No inbox item q77.')
  assert.deepEqual(r.decided, [])
})

test('approval: yes starts a PIN prompt, right PIN decides with pinVerified', async () => {
  const r = rig([approval()])
  await r.inbound.handle(msg('yes q12'))
  assert.match(r.replies[0], /Send your PIN to approve q12 \(within 2 minutes\), or 'cancel'\./)
  assert.deepEqual(r.decided, [])
  await r.inbound.handle(msg(PIN))
  assert.deepEqual(r.decided, [['q12', 'approve', '', true]])
  assert.equal(r.replies[1], 'done q12')
  assert.deepEqual(r.told, [])
  // The prompt is used up.
  await r.inbound.handle(msg(PIN))
  assert.equal(r.decided.length, 1)
})

test('ok on an approval behaves like yes', async () => {
  const r = rig([approval()])
  await r.inbound.handle(msg('ok q12'))
  assert.match(r.replies[0], /Send your PIN/)
  assert.deepEqual(r.decided, [])
})

test('approval with no PIN set', async () => {
  const r = rig([approval()], { pinSet: false })
  await r.inbound.handle(msg('yes q12'))
  assert.equal(r.replies[0], 'Set a PIN in Jarvis Settings > Discord to approve from here.')
})

test('wrong PIN keeps the prompt open', async () => {
  const r = rig([approval()])
  await r.inbound.handle(msg('yes q12'))
  await r.inbound.handle(msg('999999'))
  assert.equal(r.replies[1], 'Wrong PIN.')
  await r.inbound.handle(msg(PIN))
  assert.deepEqual(r.decided, [['q12', 'approve', '', true]])
})

test('locked, off and unset PIN results never decide', async () => {
  const cases: Array<[PinResult, RegExp]> = [
    ['locked', /locked for 15 minutes/],
    ['off', /PIN approvals are off/],
    ['unset', /Set a PIN in Jarvis Settings/],
  ]
  for (const [result, re] of cases) {
    const r = rig([approval()], { verify: () => result })
    await r.inbound.handle(msg('yes q12'))
    await r.inbound.handle(msg('123456'))
    assert.match(r.replies[1], re)
    assert.deepEqual(r.decided, [])
  }
})

test('answer on an approval is refused and never decides', async () => {
  const r = rig([approval()])
  await r.inbound.handle(msg('answer q12 yes'))
  assert.equal(r.replies[0], 'q12 is an approval: reply yes q12 or no q12.')
  assert.deepEqual(r.decided, [])
})

test('reject an approval needs no PIN', async () => {
  const r = rig([approval()])
  await r.inbound.handle(msg('no q12 not now'))
  assert.deepEqual(r.decided, [['q12', 'reject', 'not now', false]])
})

test('digits alone are never told, with and without a prompt', async () => {
  const r = rig([approval()])
  await r.inbound.handle(msg('1234'))
  await r.inbound.handle(msg('12 34 56'))
  await r.inbound.handle(msg('yes q12'))
  await r.inbound.handle(msg('12345')) // 5 digits in a prompt: not a PIN attempt, still not passed on
  await r.inbound.handle(msg('1234567890'))
  assert.deepEqual(r.told, [])
  assert.equal(r.replies[0], 'Numbers on their own aren\'t passed to Jarvis, in case they\'re your PIN.')
  assert.equal(r.replies[1], r.replies[0])
  assert.equal(r.replies[3], r.replies[0])
  assert.equal(r.replies[4], 'Wrong PIN.')
  assert.deepEqual(r.decided, [])
})

test('long numbers are left out of what is told, whatever they are', async () => {
  const r = rig([])
  await r.inbound.handle(msg(`my pin is ${PIN} ok`))
  await r.inbound.handle(msg('call 123-456 or 1.2.3.4.5.6 now'))
  assert.deepEqual(r.told, ['my pin is [number left out] ok', 'call [number left out] or [number left out] now'])
  assert.deepEqual(r.replies, [])
})

test('hideLongNumbers: 6 or more digits, split by single separators or not; shorter numbers stay', () => {
  assert.equal(hideLongNumbers('123456'), '[number left out]')
  assert.equal(hideLongNumbers('123 456'), '[number left out]')
  assert.equal(hideLongNumbers('123-456'), '[number left out]')
  assert.equal(hideLongNumbers('1.2.3.4.5.6'), '[number left out]')
  for (const v of ['123  456', '123, 456', '123_456', '123/456', '123–456', '123—456', '1 . 2 , 3 _ 4 / 5 - 6']) assert.equal(hideLongNumbers(v), '[number left out]', v)
  assert.equal(hideLongNumbers('a 12345 b 99 88 c'), 'a 12345 b 99 88 c')
  assert.equal(hideLongNumbers('x 1234567890123 y'), 'x [number left out] y')
})

test('digits alone with separators are not told; a prompt accepts separators', async () => {
  const r = rig([approval()])
  await r.inbound.handle(msg('12-34'))
  await r.inbound.handle(msg('1.2.3.4'))
  assert.deepEqual(r.told, [])
  assert.equal(r.replies[0], "Numbers on their own aren't passed to Jarvis, in case they're your PIN.")
  await r.inbound.handle(msg('yes q12'))
  await r.inbound.handle(msg('482 915'))
  assert.deepEqual(r.decided, [['q12', 'approve', '', true]])
})

test('ok on a plain question is refused; answer on a report is refused', async () => {
  const r = rig([item(), item({ id: 'q13', kind: 'report', options: ['Approve', 'Reject'] }), item({ id: 'q14', kind: 'default' })])
  await r.inbound.handle(msg('ok q12'))
  assert.equal(r.replies[0], 'Use yes, no or answer for q12.')
  await r.inbound.handle(msg('answer q13 fine'))
  assert.equal(r.replies[1], 'q13 is a report: reply yes q13 or no q13 with why.')
  await r.inbound.handle(msg('ok q14'))
  await r.inbound.handle(msg('answer q14 other'))
  await r.inbound.handle(msg('answer q12 yes please'))
  assert.deepEqual(r.decided, [['q14', 'ok', '', false], ['q14', 'answer', 'other', false], ['q12', 'answer', 'yes please', false]])
  await r.inbound.handle(msg('q13'))
  assert.match(r.replies[r.replies.length - 1], /Reply: yes q13 or no q13 with why\./)
})

test('PIN prompt expires', async () => {
  const r = rig([approval()])
  await r.inbound.handle(msg('yes q12'))
  r.clock.t += 2 * 60_000 + 1
  await r.inbound.handle(msg(PIN))
  assert.deepEqual(r.decided, [])
  assert.equal(r.replies[1], "Numbers on their own aren't passed to Jarvis, in case they're your PIN.")
  assert.deepEqual(r.told, [])
})

test('cancel ends a prompt; other text ends it and is handled normally', async () => {
  const r = rig([approval()])
  await r.inbound.handle(msg('yes q12'))
  await r.inbound.handle(msg('cancel'))
  assert.equal(r.replies[1], 'Cancelled.')
  await r.inbound.handle(msg(PIN))
  assert.deepEqual(r.decided, [])
  await r.inbound.handle(msg('yes q12'))
  await r.inbound.handle(msg('what is the weather'))
  assert.deepEqual(r.told, ['what is the weather'])
  await r.inbound.handle(msg('654321'))
  assert.deepEqual(r.decided, [])
})

test('free text goes to the Director, command words in sentences included', async () => {
  const r = rig([item()])
  await r.inbound.handle(msg('how is alpha going?'))
  await r.inbound.handle(msg('list the open pull requests'))
  await r.inbound.handle(msg('no thanks'))
  assert.deepEqual(r.told, ['how is alpha going?', 'list the open pull requests', 'no thanks'])
})

test('tell returning false is reported', async () => {
  const r = rig([], { tell: async () => false })
  await r.inbound.handle(msg('hello'))
  assert.equal(r.replies[0], 'Jarvis couldn\'t take that just now; try again in a moment.')
})

test('rate limit: six forwards a minute', async () => {
  const r = rig()
  for (let i = 0; i < 7; i++) await r.inbound.handle(msg(`hello ${i}`))
  assert.equal(r.told.length, 6)
  assert.equal(r.replies[0], 'Slow down a little; Jarvis got your last messages.')
  r.clock.t += 61_000
  await r.inbound.handle(msg('again'))
  assert.equal(r.told.length, 7)
})

test('too long messages are dropped', async () => {
  const r = rig()
  await r.inbound.handle(msg('a '.repeat(800)))
  assert.deepEqual(r.told, [])
  assert.equal(r.replies[0], 'That message is too long for Jarvis (1500 characters at most).')
})

test('control characters are stripped before use', async () => {
  const r = rig()
  await r.inbound.handle(msg('hi\u0007 there\n'))
  assert.deepEqual(r.told, ['hi  there'])
})

test('a throwing dep gives a calm reply and handle never rejects', async () => {
  const r = rig([item()], { tell: async () => { throw new Error('boom') } })
  await r.inbound.handle(msg('hello'))
  assert.equal(r.replies[0], 'Something went wrong; nothing was changed.')
  const bad = new Inbound({ allowedUserId: () => USER, list: () => { throw new Error(`x ${PIN}`) }, decide: () => '', tell: async () => true, pin: { verify: () => 'wrong', isSet: () => true }, reply: () => { throw new Error('send failed') } })
  await bad.handle(msg('inbox'))
  await bad.handle(msg('yes q1'))
})

test('messages are handled in order', async () => {
  const order: string[] = []
  let release: () => void = () => {}
  const gate = new Promise<void>((res) => { release = res })
  const r = rig([], { tell: async (t) => { if (t === 'first') await gate; order.push(t); return true } })
  const a = r.inbound.handle(msg('first'))
  const b = r.inbound.handle(msg('second'))
  release()
  await Promise.all([a, b])
  assert.deepEqual(order, ['first', 'second'])
})

test('replies are cleaned: a key in an item does not come out', async () => {
  const r = rig([item({ question: `Use ${FAKE_KEY} for the run?`, options: [FAKE_KEY, 'no'] })])
  await r.inbound.handle(msg('inbox'))
  await r.inbound.handle(msg('open q12'))
  for (const x of r.replies) assert.ok(!x.includes(FAKE_KEY) && !x.includes('abcdefghijklmnop'), x)
})

test('words after a command have long numbers left out before they are decided; the id is untouched', async () => {
  const r = rig([item({ id: 'q123456' }), item({ id: 'q13', kind: 'report' })])
  await r.inbound.handle(msg('no q123456 wrong, my pin is 482 915'))
  await r.inbound.handle(msg('yes q13 ok 482-915 thanks'))
  await r.inbound.handle(msg('answer q123456 use 4,8,2,9,1,5 please'))
  assert.deepEqual(r.decided, [
    ['q123456', 'reject', 'wrong, my pin is [number left out]', false],
    ['q13', 'approve', 'ok [number left out] thanks', false],
    ['q123456', 'answer', 'use [number left out] please', false],
  ])
})

test('digits alone with wider separators are not told; a prompt accepts them', async () => {
  const r = rig([approval()])
  await r.inbound.handle(msg('12_34'))
  await r.inbound.handle(msg('12/34'))
  assert.deepEqual(r.told, [])
  await r.inbound.handle(msg('yes q12'))
  await r.inbound.handle(msg('482, 915'))
  assert.deepEqual(r.decided, [['q12', 'approve', '', true]])
})

function holdRig(items: InboxItem[] = [], o: { verify?: (p: string) => PinResult; pinSet?: boolean } = {}) {
  const replies: string[] = []
  const told: string[] = []
  const decided: string[] = []
  const tried: string[] = []
  const calls = { resume: 0 }
  const clock = { t: 1_000_000 }
  const inbound = new Inbound({
    allowedUserId: () => USER, list: () => items,
    decide: (id) => { decided.push(id); return `done ${id}` },
    tell: async (t) => { told.push(t); return true },
    pin: { verify: (p) => { tried.push(p); return o.verify ? o.verify(p) : p === PIN ? 'ok' : 'wrong' }, isSet: () => o.pinSet ?? true },
    reply: (t) => replies.push(t),
    resumePlan: () => { calls.resume++; return 'Resumed.' },
    now: () => clock.t,
  })
  return { inbound, replies, told, decided, tried, calls, clock }
}
const ASK_RESUME = "Nothing is resumed yet. Send your PIN to resume (within 2 minutes), or 'cancel'."
const NO_PIN_RESUME = 'Nothing is resumed. Set a PIN in Jarvis Settings > Discord, or resume at the desk.'

test('resume only opens a PIN prompt; nothing is resumed without the PIN', async () => {
  for (const w of ['resume', 'Resume everything.', 'RESUME!']) {
    const r = holdRig()
    await r.inbound.handle(msg(w))
    assert.deepEqual(r.replies, [ASK_RESUME], w)
    assert.equal(r.calls.resume, 0)
    assert.deepEqual([r.told, r.tried], [[], []])
  }
})

test('resume with the right PIN calls resumePlan exactly once; the PIN is never passed on or echoed', async () => {
  const r = holdRig([approval()])
  await r.inbound.handle(msg('resume'))
  await r.inbound.handle(msg('482 915'))
  assert.equal(r.calls.resume, 1)
  assert.equal(r.replies[1], 'Resumed.')
  await r.inbound.handle(msg(PIN))
  assert.equal(r.calls.resume, 1)
  assert.deepEqual(r.tried, [PIN])
  assert.deepEqual([r.told, r.decided], [[], []])
  for (const x of r.replies) assert.ok(!x.includes(PIN) && !x.includes('482 915'), x)
})

test('resume with a wrong PIN is refused with a fixed line; the prompt stays for the right one', async () => {
  const r = holdRig()
  await r.inbound.handle(msg('resume'))
  await r.inbound.handle(msg('999999'))
  assert.equal(r.replies[1], 'Wrong PIN. Nothing is resumed.')
  assert.equal(r.calls.resume, 0)
  await r.inbound.handle(msg(PIN))
  assert.equal(r.calls.resume, 1)
})

test('resume with a locked, off, unset or odd PIN result never resumes and ends the prompt', async () => {
  const cases: Array<[PinResult, string]> = [
    ['locked', 'PIN checks are locked for 15 minutes after too many wrong tries. Nothing is resumed.'],
    ['off', 'PIN checks are off after too many wrong tries. Nothing is resumed. Set the PIN again in Jarvis Settings > Discord, or resume at the desk.'],
    ['unset', NO_PIN_RESUME],
    ['maybe' as PinResult, 'Something went wrong; nothing was changed.'],
  ]
  for (const [result, line] of cases) {
    const r = holdRig([], { verify: () => result })
    await r.inbound.handle(msg('resume'))
    await r.inbound.handle(msg(PIN))
    await r.inbound.handle(msg(PIN))
    assert.equal(r.replies[1], line)
    assert.equal(r.tried.length, 1)
    assert.equal(r.calls.resume, 0)
  }
})

test('resume with no PIN set is refused and opens no prompt', async () => {
  const r = holdRig([], { pinSet: false })
  await r.inbound.handle(msg('resume'))
  await r.inbound.handle(msg(PIN))
  assert.equal(r.replies[0], NO_PIN_RESUME)
  assert.deepEqual(r.tried, [])
  assert.equal(r.calls.resume, 0)
})

test('a resume prompt expires', async () => {
  const r = holdRig()
  await r.inbound.handle(msg('resume'))
  r.clock.t += 2 * 60_000
  await r.inbound.handle(msg(PIN))
  assert.deepEqual(r.tried, [])
  assert.equal(r.calls.resume, 0)
  assert.deepEqual(r.told, [])
})

test('cancel and any other message end a resume prompt', async () => {
  const r = holdRig()
  await r.inbound.handle(msg('resume'))
  await r.inbound.handle(msg('cancel'))
  assert.equal(r.replies[1], 'Cancelled.')
  await r.inbound.handle(msg(PIN))
  await r.inbound.handle(msg('resume'))
  await r.inbound.handle(msg('what is the weather'))
  await r.inbound.handle(msg(PIN))
  assert.deepEqual(r.tried, [])
  assert.equal(r.calls.resume, 0)
})

test('a PIN with no prompt open does nothing', async () => {
  const r = holdRig([approval()])
  await r.inbound.handle(msg(PIN))
  assert.deepEqual([r.tried, r.told, r.decided], [[], [], []])
  assert.equal(r.calls.resume, 0)
})

test('a resume prompt never approves, and an approval prompt never resumes', async () => {
  const a = holdRig([approval()])
  await a.inbound.handle(msg('yes q12'))
  await a.inbound.handle(msg('resume'))
  await a.inbound.handle(msg(PIN))
  assert.deepEqual(a.decided, [])
  assert.equal(a.calls.resume, 1)
  const b = holdRig([approval()])
  await b.inbound.handle(msg('resume'))
  await b.inbound.handle(msg('yes q12'))
  await b.inbound.handle(msg(PIN))
  assert.deepEqual(b.decided, ['q12'])
  assert.equal(b.calls.resume, 0)
})

test('pause, resume and safe are coded: pause and safe need no PIN, nothing told to Jarvis', async () => {
  const replies: string[] = []
  const told: string[] = []
  const calls: string[] = []
  const ib = new Inbound({
    allowedUserId: () => USER, list: () => [], decide: () => '', tell: async (t) => { told.push(t); return true },
    pin: { verify: () => 'wrong', isSet: () => true }, reply: (t) => replies.push(t),
    pausePlan: () => { calls.push('pause'); return 'Paused.' },
    resumePlan: () => { calls.push('resume'); return 'Resumed.' },
    shutNow: async () => ({ safe: false, at: 1, summary: 'Not safe: 1 of 2 leads.', rows: [{ id: 'a', name: 'alpha', verdict: 'no', reasons: ['uncommitted files', 'branch not pushed'] }, { id: 'b', name: 'beta', verdict: 'n/a', reasons: [] }] })
  })
  for (const w of ['pause', 'Pause everything', 'resume', 'safe', 'safe to shut down?']) await ib.handle(msg(w))
  assert.deepEqual(calls, ['pause', 'pause'])
  assert.deepEqual(told, [])
  assert.deepEqual(replies.slice(0, 3), ['Paused.', 'Paused.', ASK_RESUME])
  assert.equal(replies[3], 'Not safe: 1 of 2 leads.\nalpha: no (uncommitted files; branch not pushed)\nbeta: n/a')
  assert.equal(replies[4], replies[3])
  await ib.handle(msg('please pause the build'))
  assert.deepEqual(told, ['please pause the build'])
})

test('up and down give a thumb by code: lead or task id, then words; nothing is told to Jarvis', async () => {
  const replies: string[] = []
  const told: string[] = []
  const calls: unknown[] = []
  const ib = new Inbound({
    allowedUserId: () => USER, list: () => [], decide: () => '', tell: async (t) => { told.push(t); return true },
    pin: { verify: () => 'wrong', isSet: () => true }, reply: (t) => replies.push(t),
    rateTask: (w, u, x) => { calls.push([w, u, x]); return 'Thumb noted.' }
  })
  await ib.handle(msg('up alpha nice and quick'))
  await ib.handle(msg('Down t-12'))
  assert.deepEqual(calls, [['alpha', true, 'nice and quick'], ['t-12', false, '']])
  assert.deepEqual(replies, ['Thumb noted.', 'Thumb noted.'])
  assert.deepEqual(told, [])
})

test('up or down alone thumbs the latest task; a second word that names no finished task is a normal message', async () => {
  const replies: string[] = []
  const told: string[] = []
  const calls: unknown[] = []
  const ib = new Inbound({
    allowedUserId: () => USER, list: () => [], decide: () => '', tell: async (t) => { told.push(t); return true },
    pin: { verify: () => 'wrong', isSet: () => true }, reply: (t) => replies.push(t),
    rateTask: (w, u, x) => { calls.push([w, u, x]); return 'Thumb noted.' },
    knowsTask: (w) => w === 'alpha' || w === 't-12'
  })
  await ib.handle(msg('up'))
  await ib.handle(msg('Down'))
  await ib.handle(msg('up alpha well done'))
  await ib.handle(msg('up next, please look at the logs'))
  await ib.handle(msg('down to you, pick the plan'))
  await ib.handle(msg('up alpha, great work'))
  assert.deepEqual(calls, [['', true, ''], ['', false, ''], ['alpha', true, 'well done'], ['alpha', true, 'great work']])
  assert.deepEqual(told, ['up next, please look at the logs', 'down to you, pick the plan'])
})

test('todo passes the words on with long numbers left out, says the reply and tells Jarvis nothing', async () => {
  const replies: string[] = []
  const told: string[] = []
  const added: string[] = []
  const ib = new Inbound({
    allowedUserId: () => USER, list: () => [], decide: () => '', tell: async (t) => { told.push(t); return true },
    pin: { verify: () => 'wrong', isSet: () => true }, reply: (t) => replies.push(t),
    addTodo: (w) => { added.push(w); return 'Added.' }
  })
  await ib.handle(msg('Todo alpha ring 123 456 789 today'))
  await ib.handle(msg('todo q12 yes'))
  await ib.handle(msg('todo'))
  assert.deepEqual(added, ['alpha ring [number left out] today', 'q12 yes', ''])
  assert.deepEqual(replies, ['Added.', 'Added.', 'Added.'])
  assert.deepEqual(told, [])
  await ib.handle(msg('help'))
  assert.match(replies[3], /todo <project> <text>/)
})

test('stop and stop the run call stopRun by code; longer messages go to Jarvis', async () => {
  const replies: string[] = []
  const told: string[] = []
  let stops = 0
  const ib = new Inbound({
    allowedUserId: () => USER, list: () => [], decide: () => '', tell: async (t) => { told.push(t); return true },
    pin: { verify: () => 'wrong', isSet: () => true }, reply: (t) => replies.push(t),
    stopRun: () => { stops++; return 'Stopped.' }
  })
  for (const w of ['stop', 'Stop the run.', 'stop the build', 'help']) await ib.handle(msg(w))
  assert.equal(stops, 2)
  assert.deepEqual(told, ['stop the build'])
  assert.match(replies[2], /stop the run/)
})

const OUT_REPLY = 'Claude is logged out on the PC. Log in at the desk. Your message was not passed on.'

test('while Claude is logged out nothing is passed on: one fixed line each time, until it is back', async () => {
  const replies: string[] = []
  const told: string[] = []
  let out = true
  const ib = new Inbound({
    allowedUserId: () => USER, list: () => [], decide: () => '', tell: async (t) => { told.push(t); return true },
    pin: { verify: () => 'wrong', isSet: () => true }, reply: (t) => replies.push(t),
    loggedOut: () => out, rateTask: () => 'Thumb noted.', knowsTask: () => false
  })
  const sent = ['how is alpha going?', 'log in', 'login', 'up next, please look at the logs', 'stop the build', 'two', 'three', 'four']
  for (const w of sent) await ib.handle(msg(w))
  assert.deepEqual(told, [])
  assert.deepEqual(replies, sent.map(() => OUT_REPLY))
  out = false
  await ib.handle(msg('how is alpha going?'))
  // Messages that were never passed on use up none of the minute's forwards.
  assert.deepEqual(told, ['how is alpha going?'])
  assert.equal(replies.length, sent.length)
})

test('while Claude is logged out the commands code answers still work', async () => {
  const replies: string[] = []
  const told: string[] = []
  const calls: string[] = []
  const decided: string[] = []
  const ib = new Inbound({
    allowedUserId: () => USER, list: () => [item()], decide: (id, d) => { decided.push(`${d} ${id}`); return `done ${id}` }, tell: async (t) => { told.push(t); return true },
    pin: { verify: () => 'ok', isSet: () => true }, reply: (t) => replies.push(t),
    loggedOut: () => true,
    pausePlan: () => { calls.push('pause'); return 'Paused.' },
    resumePlan: () => { calls.push('resume'); return 'Resumed.' },
    stopRun: () => { calls.push('stop'); return 'Stopped.' },
    rateTask: () => { calls.push('rate'); return 'Thumb noted.' },
    addTodo: () => { calls.push('todo'); return 'Added.' },
    shutNow: async () => { calls.push('safe'); return { safe: true, at: 1, summary: 'Safe.', rows: [] } }
  })
  // A resume still needs the PIN while logged out.
  for (const w of ['help', 'inbox', 'q12', 'yes q12', 'pause', 'resume', '123456', 'stop', 'safe', 'up', 'todo alpha x', 'cancel']) await ib.handle(msg(w))
  assert.deepEqual(calls, ['pause', 'resume', 'stop', 'safe', 'rate', 'todo'])
  assert.deepEqual(decided, ['approve q12'])
  assert.deepEqual(told, [])
  assert.ok(!replies.includes(OUT_REPLY))
})

test('plan words without deps get a calm reply, and help lists them', async () => {
  const r = rig([])
  await r.inbound.handle(msg('pause'))
  assert.match(r.replies[0], /cannot/)
  assert.deepEqual(r.told, [])
  await r.inbound.handle(msg('help'))
  assert.match(r.replies[1], /pause/)
  assert.match(r.replies[1], /resume \(or resume everything\): lift the pause, after your PIN/)
  assert.match(r.replies[1], /safe to shut down/)
})
