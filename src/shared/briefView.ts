// The written brief as a document the inbox card can lay out: sections of paragraphs, lists, tables and one block per
// name (a "###" heading with "- Label: value" bullets). Pure text in, data out; briefs written before the fixed
// layout have no headings and still read as paragraphs, lists and tables.

export type Confidence = 'high' | 'medium' | 'low'

export type BriefBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'table'; header: string[]; rows: string[][] }
  | { kind: 'name'; ticker: string; name: string; fields: [string, string][]; confidence: Confidence | null; move: number | null }

export interface BriefSection { title: string; blocks: BriefBlock[] }
export interface BriefDoc { sections: BriefSection[] }

const SECTION = /^#{1,2}\s+(.*?)\s*#*\s*$/
const NAME = /^#{3,6}\s+(.*?)\s*#*\s*$/
const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/
const isTableLine = (l: string): boolean => /^\s*\|.*\|\s*$/.test(l)
const isRule = (cells: string[]): boolean => cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c))

const cells = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())

function field(text: string): [string, string] {
  const m = /^\*{0,2}([^:*]{1,40}?)\*{0,2}\s*:\s*(.*)$/.exec(text)
  return m ? [m[1].trim(), m[2].trim()] : ['', text.trim()]
}

function moveOf(value: string): number | null {
  const m = /^([+\-−]?)\s*(\d+(?:\.\d+)?)\s*%/.exec(value.trim())
  if (!m) return null
  const n = Number(m[2])
  return m[1] === '-' || m[1] === '−' ? -n : n
}

function confidenceOf(value: string): Confidence | null {
  const w = /^\W*(high|medium|low)\b/i.exec(value.trim())
  return w ? (w[1].toLowerCase() as Confidence) : null
}

function nameBlock(heading: string, lines: string[]): BriefBlock {
  const at = heading.indexOf(' · ')
  const ticker = (at < 0 ? heading : heading.slice(0, at)).trim()
  const name = at < 0 ? '' : heading.slice(at + 3).trim()
  const fields: [string, string][] = []
  for (const l of lines) {
    const b = BULLET.exec(l)
    const text = (b ? b[1] : l).trim()
    if (text) fields.push(field(text))
  }
  const get = (label: string): string | undefined => fields.find((f) => f[0].toLowerCase() === label)?.[1]
  return { kind: 'name', ticker, name, fields, confidence: confidenceOf(get('confidence') ?? ''), move: moveOf(get('move') ?? '') }
}

function blocksOf(lines: string[]): BriefBlock[] {
  const out: BriefBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    const heading = NAME.exec(line)
    if (heading) {
      const body: string[] = []
      i++
      while (i < lines.length && !NAME.test(lines[i])) body.push(lines[i++])
      out.push(nameBlock(heading[1], body))
    } else if (isTableLine(line)) {
      const rows: string[][] = []
      while (i < lines.length && isTableLine(lines[i])) rows.push(cells(lines[i++]))
      const rule = rows.length > 1 && isRule(rows[1])
      out.push({ kind: 'table', header: rule ? rows[0] : [], rows: rule ? rows.slice(2) : rows.filter((r) => !isRule(r)) })
    } else if (BULLET.test(line)) {
      const items: string[] = []
      while (i < lines.length && lines[i].trim() && !NAME.test(lines[i])) {
        const b = BULLET.exec(lines[i])
        if (b) items.push(b[1].trim())
        else if (items.length) items[items.length - 1] += ' ' + lines[i].trim()
        i++
      }
      out.push({ kind: 'list', items })
    } else {
      const text: string[] = []
      while (i < lines.length && lines[i].trim() && !NAME.test(lines[i]) && !isTableLine(lines[i]) && !BULLET.test(lines[i])) text.push(lines[i++].trim())
      out.push({ kind: 'paragraph', text: text.join(' ') })
    }
  }
  return out
}

export function readBrief(text: string): BriefDoc {
  const sections: BriefSection[] = []
  let title = ''
  let lines: string[] = []
  const flush = (): void => {
    const blocks = blocksOf(lines)
    if (title || blocks.length) sections.push({ title, blocks })
  }
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const h = SECTION.exec(line)
    if (h) { flush(); title = h[1]; lines = [] } else lines.push(line)
  }
  flush()
  return { sections }
}
