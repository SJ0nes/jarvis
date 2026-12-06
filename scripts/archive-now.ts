// One market-archive run by hand: today's option chains, Yahoo bars and FRED VIXCLS for SPY, QQQ, the profile's archiveSymbols and any broker tickers given.
// Run: node scripts/archive-now.ts <data dir> [NVDA_US_EQ ...]. It reads no keys: the core's daily run adds the holdings itself.
import { archiveDir, archiveSymbols, lastArchiveText, runArchive } from '../src/main/archive.ts'
import { localParts } from '../src/main/brief.ts'
import { loadProfile } from '../src/main/profile.ts'

const [dataDir, ...tickers] = process.argv.slice(2)
if (!dataDir) throw new Error('usage: node scripts/archive-now.ts <data dir> [broker tickers]')
const now = new Date()
const profile = loadProfile(dataDir)
const date = localParts(now, profile?.brief?.timeZone ?? '').date
const { symbols, skipped } = archiveSymbols(tickers, profile?.archiveSymbols)
const dir = archiveDir(dataDir)
console.log(`Archiving ${symbols.map((s) => s.symbol).join(', ')} for ${date} into ${dir}`)
// partial: no holdings were read, so the core's own run still adds them today.
await runArchive(dir, symbols, { now, date, skipped, partial: true })
console.log(lastArchiveText(dir))
