# Issue tracker: local markdown

Tickets and specs for Jarvis live as markdown files in `.scratch/` (git-ignored; Jarvis has no GitHub remote yet, and creating one is the owner's call). Used by `to-tickets` and `implement-spec`.

- One feature per directory: `.scratch/<feature-slug>/`.
- The spec is `.scratch/<feature-slug>/spec.md`.
- One file per ticket: `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01` in dependency order. Never one combined tickets file.
- A `Status:` line near the top records state: `ready-for-agent`, `claimed`, `done`.
- A `Blocked by:` line lists the ticket numbers that gate it. The frontier is every open ticket whose blockers are all `done`.
- Comments append under a `## Comments` heading at the bottom of the file.

"Publish to the issue tracker" means create the file. "Close a ticket" means set `Status: done`. There are no pull requests: `implement-spec` merges into a local integration branch, and only the Director pushes (see the always-ask list in `docs/build-plan.md`).
