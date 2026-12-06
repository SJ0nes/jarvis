// Plain-word labels and tooltips for the top-left corner of the main screen. Pure, so they are tested without Electron.

export interface Label {
  text: string
  title: string
}

const part = (name: string, model: string): string => (model ? `${name} (${model})` : name)

/** The voice mode (src/shared/voiceMode.ts modeText) as "Replies: ..."; text it does not know passes through. */
export function voiceModeLabel(mode: string): Label {
  const both = /^Auto: front voice(?: (.+?))? \+ Director(?: (.+))?$/.exec(mode)
  if (both) {
    return {
      text: `Replies: ${part('quick voice', both[1] ?? '')} + ${part('Director', both[2] ?? '')}`,
      title: 'Who answers you now. The quick voice replies at once to simple things; the Director handles the work and the projects.'
    }
  }
  const frontOnly = /^Auto: front voice(?: (.+?))?, Director not started yet$/.exec(mode)
  if (frontOnly) {
    return { text: `Replies: ${part('quick voice', frontOnly[1] ?? '')}; Director starting`, title: 'The quick voice answers you now. The Director, which handles the work, is not up yet.' }
  }
  const directorAuto = /^Auto: Director(?: (.+?))? only, front voice not running$/.exec(mode)
  if (directorAuto) {
    return { text: `Replies: ${part('Director', directorAuto[1] ?? '')} only`, title: 'The Director answers you directly, so replies can be slower. The quick voice is not running.' }
  }
  const only = /^Director only \((.+)\)$/.exec(mode)
  if (only) return { text: `Replies: ${part('Director', only[1])} only`, title: 'The Director answers you directly. There is no separate quick voice.' }
  return { text: mode, title: 'Who answers you now, from the sessions that are running' }
}

/** The Claude Remote Control link, which lets the user talk to Jarvis from the Claude app on their phone. */
export function phoneLabel(state: string): Label {
  if (state === 'connected') return { text: 'Phone app linked', title: 'Linked to the Claude app on your phone. You can talk to Jarvis from there.' }
  if (state === 'connecting') return { text: 'Linking phone app…', title: 'Linking Jarvis to the Claude app on your phone. Talking to Jarvis from the phone works once it is linked.' }
  if (state === 'lost') return { text: 'Phone app link lost: tap to relink', title: 'The link to the Claude app on your phone dropped, so you cannot talk to Jarvis from there. Tap to link it again.' }
  return { text: state, title: 'The link to the Claude app on your phone' }
}

/** Spoken replies queued behind the one being heard. */
export function waitingRepliesLabel(n: number, holding: boolean): Label {
  return {
    text: `${n} ${n === 1 ? 'reply' : 'replies'} waiting to be spoken · say “next”`,
    title: holding ? 'Jarvis is waiting for your answer before the next one. Say “next” to hear it now.' : 'Replies Jarvis has not read out yet. Say “next” to hear the next one.'
  }
}

export const micMutedLabel: Label = { text: 'Mic muted', title: 'Jarvis is not listening. Tap to unmute your mic.' }

export const topicLabel = { label: 'Topic', title: 'The project Jarvis is talking about now. You are still talking to the same Jarvis.' }
