# Jarvis design

The interactive mockup was made on a Claude Design canvas; its source is copied here: `jarvis-screen.dc.html` (the screen, both layouts, `layout` prop) and `jarvis-phone.dc.html` (the 390 x 844 phone frame that mounts it). Status: approved for the build, 2026-11-23.

## Direction (2026-11-23)
Minimal, after a reference video: a dark full screen with a glowing particle orb and almost nothing else. Everything else lives in pop-up windows. Both a PC and a phone version.

## Look
- Deep navy-violet ground with a soft vignette; one light cyan (`#7dd3fc`) for the orb and accents; amber (`#fbbf24`) only for things waiting on the user.
- Type: Space Grotesk (light weight for Jarvis's words), JetBrains Mono for small labels.
- The orb is about 1,300 particles drawn on a canvas: a dense bright star when idle, a sphere with rings that swells and shimmers with the voice level when speaking, a smaller pulsing sphere when listening, a fast swirl when thinking, faint dust when off. In the app it follows the real WAV loudness and mic level.
- Touch targets at least 44 px; icon buttons have labels for screen readers; reduced motion slows the orb.

## Screen
- Top: the JARVIS wordmark with a Remote Control dot; on the right six icon buttons that open pop-ups: Sessions, Waiting for you (amber count), Plan limits, Done today, Conversation, Power.
- Centre: the orb (tap to start, then tap to talk), one state word, Jarvis's latest line.
- Bottom on PC: one floating dock with the text box, send, mute and a hold-to-talk mic. On the phone: a big mic in the thumb zone, a keyboard toggle that slides the text box up, and mute.
- A toast slides in when a lead needs the user and opens Waiting for you.
- Pop-ups are a centred glass window on PC and a bottom sheet on the phone. Sessions opens a session's progress (goal, done, next, blocked), its question, a message box and pause or wake.

## Behaviour in the mockup
Replies are canned, keyed on words such as "status", "what needs me", "limits", "pause" and "new project". Approving the recipe site's push or answering the garden planner's question updates that lead, the badge and Done today. All figures are sample data; the app shows "n/a" with a reason for anything it cannot read.
