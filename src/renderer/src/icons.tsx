// Outline icons (24px grid, 1.6 stroke), drawn inline so they follow the text colour.
import type { ReactElement } from 'react'

const paths: Record<string, ReactElement> = {
  sessions: <><rect x="4" y="4" width="6" height="6" rx="1.5" /><rect x="14" y="4" width="6" height="6" rx="1.5" /><rect x="4" y="14" width="6" height="6" rx="1.5" /><rect x="14" y="14" width="6" height="6" rx="1.5" /></>,
  bell: <><path d="M10 5a2 2 0 0 1 4 0a7 7 0 0 1 4 6v3a4 4 0 0 0 2 3H4a4 4 0 0 0 2-3v-3a7 7 0 0 1 4-6" /><path d="M9 17v1a3 3 0 0 0 6 0v-1" /></>,
  gauge: <><path d="M5.6 18.4a9 9 0 1 1 12.8 0" /><path d="M12 13l3.5-3.5" /><circle cx="12" cy="13" r="1" /></>,
  list: <><path d="M4 6l1.5 1.5L8 5" /><path d="M4 12l1.5 1.5L8 11" /><path d="M4 18l1.5 1.5L8 17" /><path d="M11 6h9M11 12h9M11 18h9" /></>,
  chat: <path d="M4 20l1.3-3.9A8 8 0 1 1 8 19z" />,
  power: <><path d="M7 6a7.75 7.75 0 1 0 10 0" /><path d="M12 4v8" /></>,
  send: <path d="M5 12h14M13 6l6 6l-6 6" />,
  mic: <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0" /><path d="M12 18v3" /></>,
  micOff: <><path d="M3 3l18 18" /><path d="M9 5a3 3 0 0 1 6 0v5m-1 3.5A3 3 0 0 1 9 11V9" /><path d="M5 11a7 7 0 0 0 11.5 5.3M19 11a7 7 0 0 1-.7 3" /><path d="M12 18v3" /></>,
  sound: <><path d="M4 9v6h4l5 4V5L8 9H4z" /><path d="M16 8a5 5 0 0 1 0 8" /><path d="M18.5 5.5a9 9 0 0 1 0 13" /></>,
  muted: <><path d="M4 9v6h4l5 4V5L8 9H4z" /><path d="M16 9l5 6M21 9l-5 6" /></>,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  settings: <><path d="M10.3 4.3a1.7 1.7 0 0 1 3.4 0a1.7 1.7 0 0 0 2.6 1.1a1.7 1.7 0 0 1 2.4 2.4a1.7 1.7 0 0 0 1 2.5a1.7 1.7 0 0 1 0 3.4a1.7 1.7 0 0 0-1 2.6a1.7 1.7 0 0 1-2.4 2.4a1.7 1.7 0 0 0-2.6 1a1.7 1.7 0 0 1-3.4 0a1.7 1.7 0 0 0-2.5-1a1.7 1.7 0 0 1-2.4-2.4a1.7 1.7 0 0 0-1.1-2.6a1.7 1.7 0 0 1 0-3.4a1.7 1.7 0 0 0 1.1-2.5a1.7 1.7 0 0 1 2.4-2.4a1.7 1.7 0 0 0 2.5-1.1z" /><circle cx="12" cy="12" r="3" /></>,
  back: <path d="M15 6l-6 6l6 6" />,
  chevron: <path d="M9 6l6 6l-6 6" />,
  pause: <><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></>,
  thumbUp: <><path d="M7 11v9H4v-9z" /><path d="M7 11l4-7a2 2 0 0 1 2 2v4h6a2 2 0 0 1 2 2l-1.5 6.5a2 2 0 0 1-2 1.5H7" /></>,
  thumbDown: <g transform="rotate(180 12 12)"><path d="M7 11v9H4v-9z" /><path d="M7 11l4-7a2 2 0 0 1 2 2v4h6a2 2 0 0 1 2 2l-1.5 6.5a2 2 0 0 1-2 1.5H7" /></g>,
  stop: <rect x="6" y="6" width="12" height="12" rx="2" />,
  todo: <><path d="M9 5H7a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2" /><rect x="9" y="3" width="6" height="4" rx="1.5" /><path d="M8.5 13.5l2.5 2.5l4.5-4.5" /></>,
}

export function Icon({ name, size = 20 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  )
}
