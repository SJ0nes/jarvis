// The Skills menu on the main page: Jarvis's own features, started by typing the same request a user would say.

export type SkillId = 'review' | 'expected-move' | 'unattended' | 'morning-brief' | 'research'
export type ReviewChoice = 'daily' | 'weekly' | 'task' | 'deep'

export interface SkillItem {
  id: SkillId
  label: string
  /** One line saying what it does. */
  hint: string
  /** Present when the item needs a value first. */
  box?: { placeholder: string }
  /** Present when the item first asks which variant to run. */
  choices?: { id: ReviewChoice; label: string; hint: string; box?: { placeholder: string } }[]
}

export const SKILLS: SkillItem[] = [
  {
    id: 'review',
    label: 'Review',
    hint: 'How your work went, and where tokens were wasted.',
    choices: [
      { id: 'daily', label: 'Daily', hint: 'How yesterday went across your projects.' },
      { id: 'weekly', label: 'Weekly', hint: 'How the past week went.' },
      { id: 'task', label: 'Task debrief', hint: 'Token debrief for one lead or task.', box: { placeholder: 'Lead or task id' } },
      { id: 'deep', label: 'Deep token review', hint: 'Where the last two days of tokens were wasted.' }
    ]
  },
  { id: 'expected-move', label: 'Expected move', hint: 'The options-implied move for a ticker.', box: { placeholder: 'Ticker, e.g. NVDA' } },
  { id: 'unattended', label: 'Unattended run', hint: 'Set up work that runs while you are away.' },
  { id: 'morning-brief', label: 'Morning brief', hint: 'Run your morning brief now.' },
  { id: 'research', label: 'Research', hint: 'Look into a topic and report back.', box: { placeholder: 'What to research' } }
]

const TICKER = /^[A-Z][A-Z0-9.-]{0,9}$/
const MAX_TOPIC = 200
const MAX_TASK_ID = 80

/** A ticker as typed ("nvda", "$aapl") made canonical, or null when it is not one. */
export function cleanTicker(value: string): string | null {
  const t = value.trim().replace(/^\$/, '').toUpperCase()
  return TICKER.test(t) ? t : null
}

/** The typed request for a skill, or null when a needed box is empty or invalid. Each starts "Ask the Director: ". */
export function skillRequest(id: SkillId, value = '', choice?: ReviewChoice): string | null {
  switch (id) {
    case 'review':
      switch (choice) {
        case 'daily':
          return 'Ask the Director: how did yesterday go? Give me the daily review.'
        case 'weekly':
          return 'Ask the Director: give me the weekly review.'
        case 'task': {
          const t = value.trim()
          return t && t.length <= MAX_TASK_ID && !/[\r\n]/.test(t) ? `Ask the Director: give me the token debrief for ${t}.` : null
        }
        case 'deep':
          return 'Ask the Director: plan a deep review of the last two days. Tell me what it will cost before starting it, then walk me through what was wasted.'
        default:
          return null
      }
    case 'expected-move': {
      const t = cleanTicker(value)
      return t ? `Ask the Director: what is the expected move for ${t}?` : null
    }
    case 'unattended':
      return 'Ask the Director: I want to set up an unattended run. Ask me what it should cover.'
    case 'morning-brief':
      return 'Ask the Director: run my morning brief now.'
    case 'research': {
      const topic = value.trim()
      return topic && topic.length <= MAX_TOPIC ? `Ask the Director: research ${topic}.` : null
    }
  }
}
