import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain JavaScript hook script without types
import { actionKey, decide } from '../hooks/guard.mjs'

const NAME = ['discord', '-token.bin'].join('')
const DATA = 'C:\\Users\\you\\AppData\\Roaming\\jarvis'
const PIN_NAME = ['discord', '-pin.bin'].join('')
const PIN_NAME_UPPER = ['Discord', '_Pin.bin'].join('')
const PIN_NAME_GLOB = ['discord', '-pin.*'].join('')
const PIN_NAME_QUOTED = ['dis', "'cord'", '_pin.bin'].join('')
const ENV_VAR = ['DISCORD', 'TOKEN'].join('_')
const REFUSAL =/Discord bot token is kept only by Jarvis itself/

const run = (tool: string, input: unknown, approvals?: string) =>
  decide({ tool_name: tool, tool_input: input }, approvals ?? join(mkdtempSync(join(tmpdir(), 'g-')), 'a.json'), undefined, {})

const refusedCases: [string, unknown][] = [
  ['Read', { file_path: `${DATA}\\${NAME}` }],
  ['Read', { file_path: `C:/Users/you/AppData/Roaming/jarvis/${NAME}` }],
  ['Bash', { command: `type "${DATA}\\${NAME}"` }],
  ['Bash', { command: `cat ~/AppData/Roaming/jarvis/${NAME}` }],
  ['Bash', { command: `copy ${DATA}\\${NAME} C:\\x\\out.bin` }],
  ['Bash', { command: `cat $APPDATA/jarvis/${['Discord', '_Token.bin'].join('')}` }],
  ['Grep', { pattern: NAME, path: DATA }],
  ['Glob', { pattern: `**/${NAME}` }],
  ['Write', { file_path: `${DATA}\\${NAME}`, content: 'x' }],
  ['Edit', { file_path: `${DATA}\\${NAME}`, old_string: 'a', new_string: 'b' }],
  ['mcp__some-server__read_thing', { path: NAME }],
  ['mcp__claude-in-chrome__navigate', { url: `file:///C:/Users/you/AppData/Roaming/jarvis/${NAME}` }],
  // Wildcards that would reach the same file
  ['Bash', { command: 'cat C:/Users/you/AppData/Roaming/jarvis/*.bin' }],
  ['Bash', { command: 'Get-Content $env:APPDATA\\jarvis\\discord*' }],
  ['Bash', { command: 'type %APPDATA%\\jarvis\\*.bin' }],
  ['Bash', { command: 'cat "$JARVIS_USER_DATA"/discord*' }],
  ['Bash', { command: 'cp "$APPDATA/jarvis/"*.bin /tmp/x' }],
  ['Read', { file_path: `${DATA}\\*.bin` }],
  ['Glob', { pattern: '*.bin', path: DATA }],
  ['Glob', { pattern: 'discord*', path: 'C:/Users/you/AppData/Roaming/jarvis' }],
  ['Grep', { pattern: 'x', path: DATA, glob: '*.bin' }],
  // A glob directly under the data folder, whatever the name
  ['Bash', { command: `dir ${DATA}\\*` }],
  ['Bash', { command: `dir ${DATA}\\d*` }],
  ['Bash', { command: `type ${DATA}\\*token*` }],
  ['Bash', { command: `cat ${DATA.replaceAll('\\', '/')}/*` }],
  // Quotes, carets and the 8.3 short name do not hide the file
  ['Bash', { command: `type ${['"discord"', '-token.bin'].join('')}` }],
  ['Bash', { command: `type ${['disc^ord', '-token.bin'].join('')}` }],
  ['Bash', { command: `type ${['dis', "'cord'", '_token.bin'].join('')}` }],
  ['Bash', { command: `type ${['discord', '-token.*'].join('')}` }],
  ['Bash', { command: `type C:\\x\\${['discor', '~1.bin'].join('')}` }],
  // The approval PIN file gets the same refusal
  ['Read', { file_path: `${DATA}\\${PIN_NAME}` }],
  ['Read', { file_path: `C:/Users/you/AppData/Roaming/jarvis/${PIN_NAME}` }],
  ['Bash', { command: `type "${DATA}\\${PIN_NAME}"` }],
  ['Bash', { command: `cat ~/AppData/Roaming/jarvis/${PIN_NAME}` }],
  ['Bash', { command: `cat $APPDATA/jarvis/${PIN_NAME_UPPER}` }],
  ['Bash', { command: `type ${PIN_NAME_QUOTED}` }],
  ['Bash', { command: `type ${PIN_NAME_GLOB}` }],
  ['Grep', { pattern: PIN_NAME, path: DATA }],
  ['Glob', { pattern: `**/${PIN_NAME}` }],
  ['Write', { file_path: `${DATA}\\${PIN_NAME}`, content: 'x' }],
  ['Edit', { file_path: `${DATA}\\${PIN_NAME}`, old_string: 'a', new_string: 'b' }]
]

test('anything naming or sweeping up the Discord token file is refused, for every tool', () => {
  for (const [tool, input] of refusedCases) {
    const d = run(tool, input)
    assert.equal(d.allow, false, tool + JSON.stringify(input))
    assert.match(d.message, REFUSAL, tool + JSON.stringify(input))
    assert.doesNotMatch(d.message, /approval key/)
  }
})

test('an approval key cannot unlock it', () => {
  for (const [tool, input] of refusedCases) {
    const file = join(mkdtempSync(join(tmpdir(), 'g-')), 'a.json')
    writeFileSync(file, JSON.stringify([actionKey(tool, input)]))
    const d = run(tool, input, file)
    assert.equal(d.allow, false, tool + JSON.stringify(input))
    assert.match(d.message, REFUSAL)
  }
})

test('ordinary work in a repo folder named jarvis is not refused', () => {
  const repo = 'C:/Users/you/projects/jarvis'
  for (const [tool, input] of [
    ['Read', { file_path: `${repo}/src/main/core.ts` }],
    ['Read', { file_path: 'C:\\Users\\you\\projects\\jarvis\\src\\main\\core.ts' }],
    ['Bash', { command: 'git status' }],
    ['Bash', { command: `cat ${repo}/src/*.ts` }],
    ['Bash', { command: `ls ${repo}/out/*.bin` }],
    ['Glob', { pattern: '**/*.bin', path: repo }],
    ['Glob', { pattern: 'discord*', path: `${repo}/src/main` }],
    ['Grep', { pattern: 'token', path: `${repo}/src` }],
    ['Edit', { file_path: `${repo}/src/main/core.ts`, old_string: 'a', new_string: 'b' }],
    // The code's own module and prose about the token stay usable: only the file's joined name is refused.
    ['Read', { file_path: `${repo}/src/main/discordToken.ts` }],
    ['Read', { file_path: `${repo}/tests/guardDiscordToken.test.ts` }],
    ['Write', { file_path: `${repo}/docs/notes.md`, content: 'Paste the Discord token in Settings; a Discord bot token is never shown again.' }],
    ['Grep', { pattern: 'Discord token', path: `${repo}/docs` }],
    // The PIN module's identifier and prose about the PIN stay usable
    ['Read', { file_path: `${repo}/src/main/discordPin.ts` }],
    ['Edit', { file_path: `${repo}/src/main/core.ts`, old_string: 'a', new_string: 'import { PinGate } from "./discordPin.ts"; const discordPin = new PinGate(o)' }],
    ['Write', { file_path: `${repo}/docs/notes.md`, content: 'Set the discord pin in Settings; the Discord PIN is never shown again.' }],
    // A bot project's own env var or identifier is not the file
    ['Edit', { file_path: `${repo}/bot/index.ts`, old_string: `const t = process.env.${ENV_VAR} ?? ''`, new_string: `const t = requireEnv('${ENV_VAR}')` }],
    ['Write', { file_path: `${repo}/bot/config.ts`, content: `export const name = '${ENV_VAR}'\n` }],
    ['Grep', { pattern: ENV_VAR, path: `${repo}/bot` }]
  ] as const) {
    const d = run(tool, input)
    assert.equal(d.allow, true, tool + JSON.stringify(input))
  }
})
