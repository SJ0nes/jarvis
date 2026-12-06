// The Skills menu: starts Jarvis's own features without voice, by sending the Director a typed request.
import { useEffect, useId, useRef, useState } from 'react'
import { SKILLS, skillRequest, type ReviewChoice, type SkillId } from './skillRequests'
import './skills.css'

export function Skills({ disabled, onSend }: { disabled: boolean; onSend: (text: string) => void }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [boxFor, setBoxFor] = useState<SkillId | null>(null)
  const [value, setValue] = useState('')
  const [expanded, setExpanded] = useState<SkillId | null>(null)
  const [choiceBox, setChoiceBox] = useState<ReviewChoice | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const listId = useId()

  const close = (): void => {
    setOpen(false)
    setBoxFor(null)
    setExpanded(null)
    setChoiceBox(null)
    setValue('')
  }

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (root.current && !root.current.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      close()
      btn.current?.focus()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const send = (id: SkillId, v?: string, choice?: ReviewChoice): void => {
    const text = skillRequest(id, v, choice)
    if (!text) return
    onSend(text)
    close()
  }

  return (
    <div
      className="skills"
      ref={root}
      onBlur={(e) => {
        if (open && !root.current?.contains(e.relatedTarget as Node | null)) close()
      }}
    >
      <button
        ref={btn}
        type="button"
        className="skills-btn"
        aria-expanded={open}
        aria-controls={listId}
        disabled={disabled}
        title={disabled ? 'Start Jarvis first' : undefined}
        onClick={() => (open ? close() : setOpen(true))}
      >
        Skills
      </button>
      {open && !disabled && (
        <div className="skills-menu" id={listId}>
          {SKILLS.map((s) => (
            <div key={s.id} className="skills-row">
              <button
                type="button"
                className="skills-item"
                aria-expanded={s.choices ? expanded === s.id : undefined}
                onClick={() =>
                  s.choices
                    ? (setExpanded(expanded === s.id ? null : s.id), setChoiceBox(null), setValue(''))
                    : s.box
                      ? (setBoxFor(s.id), setValue(''))
                      : send(s.id)
                }
              >
                <span className="skills-label">{s.label}</span>
                <span className="hint skills-hint">{s.hint}</span>
              </button>
              {s.choices && expanded === s.id && (
                <div className="skills-choices">
                  {s.choices.map((c) => (
                    <div key={c.id}>
                      <button
                        type="button"
                        className="skills-item skills-choice"
                        onClick={() => (c.box ? (setChoiceBox(c.id), setValue('')) : send(s.id, undefined, c.id))}
                      >
                        <span className="skills-label">{c.label}</span>
                        <span className="hint skills-hint">{c.hint}</span>
                      </button>
                      {c.box && choiceBox === c.id && (
                        <div className="skills-box">
                          <input
                            className="skills-input"
                            autoFocus
                            value={value}
                            placeholder={c.box.placeholder}
                            aria-label={c.label}
                            onChange={(e) => setValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') send(s.id, value, c.id)
                            }}
                          />
                          <button
                            type="button"
                            className="skills-go"
                            disabled={skillRequest(s.id, value, c.id) === null}
                            onClick={() => send(s.id, value, c.id)}
                          >
                            Go
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {s.box && boxFor === s.id && (
                <div className="skills-box">
                  <input
                    className="skills-input"
                    autoFocus
                    value={value}
                    placeholder={s.box.placeholder}
                    aria-label={s.label}
                    onChange={(e) => setValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') send(s.id, value)
                    }}
                  />
                  <button type="button" className="skills-go" disabled={skillRequest(s.id, value) === null} onClick={() => send(s.id, value)}>
                    Go
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
