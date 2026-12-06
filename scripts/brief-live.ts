// Live check of the morning brief session without a broker key: real Yahoo moves and a real one-off session.
// Run: node scripts/brief-live.ts <out dir> [--sample]. With --sample, three made-up holdings (a sample, not anyone's
// account) stand in for the broker, so the per-holding news search is exercised; their moves are real.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { dataText, gather, parseBrief, readRules, runBriefSession, sections } from '../src/main/brief.ts'
import { readMove } from '../src/main/connectors/quotes.ts'
import { research, researchText } from '../src/main/research.ts'
import { readSummary, toHolding, type Holding } from '../src/main/connectors/trading212.ts'

const out = process.argv[2]
const sample = process.argv.includes('--sample')
const weekly = process.argv.includes('--weekly')
mkdirSync(out, { recursive: true })
const holdings = ['NVDA_US_EQ', 'AAPL_US_EQ', 'VODl_EQ'].map((t) => toHolding({ ticker: t, quantity: 1, currentPrice: 1, averagePrice: 1 }) as Holding)
const gathered = await gather(sample ? { key: 'sample', env: 'demo' } : null, sample ? { read: { holdings: async () => ({ holdings, skipped: 0 }), summary: readSummary, move: readMove } } : {})
const data = dataText(gathered, weekly) + researchText(await research(gathered, { chartsDir: join(out, 'cwd', 'charts') }))
const settings = join(out, 'settings.json')
writeFileSync(settings, JSON.stringify({ env: { CLAUDE_CODE_USE_POWERSHELL_TOOL: '0' } }))
const name = (t: string): string => t.replace(/\{\{\s*name\s*\}\}/g, 'the user')
const prompt = `${name(readFileSync(weekly ? 'director/weekly.md' : 'director/brief.md', 'utf8'))}

## The user's rules for the brief
${name(readRules(out, process.cwd()))}`
const t0 = Date.now()
// Sample record and feedback, so the checks and the rule suggestions are exercised too.
const extra = weekly
  ? `\n\nThe brief's record so far: No calls checked yet.\n\nThe user's feedback this week:\n- 2026-11-24: less on currencies\n- 2026-11-24: more detail on earnings dates`
  : `\n\nEarlier calls to check (CHECKS):\n- 2026-11-23 AAPL_US_EQ, +1.90% last session: "broad tech rebound after last week's sell-off" (medium)`
const text = await runBriefSession(data + extra, { prompt, settingsFile: settings, cwd: join(out, 'cwd') })
writeFileSync(join(out, 'raw.md'), text)
const p = parseBrief(text)
console.log(`took ${Math.round((Date.now() - t0) / 1000)} s; parsed: ${!!p}`)
console.log('DATA:\n' + data)
console.log('SPOKEN: ' + (p?.spoken ?? '(none)'))
const sec = sections(text)
console.log('CALLS: ' + (sec.CALLS ?? '(none)'))
console.log('CHECKS: ' + (sec.CHECKS ?? '(none)'))
console.log('RULES: ' + (sec.RULES ?? '(none)'))
