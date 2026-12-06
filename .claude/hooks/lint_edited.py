"""Lint just the TypeScript or JavaScript file Claude has edited, and say so straight away.

Copied on 2026-11-23 from the author's Python version, with
ruff swapped for oxlint (the linter an earlier app used).

Runs as a PostToolUse hook. It only ever reads and reports: it never rewrites a file, so
oxlint's `--fix` is deliberately not used here.

Exit 2 hands the message back to Claude; anything else is silent.
"""

import json
import subprocess
import sys
from pathlib import Path

EXTENSIONS = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs")


def main() -> int:
    try:
        event = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError):
        return 0

    path = (event.get("tool_input") or {}).get("file_path") or ""
    if not path.endswith(EXTENSIONS):
        return 0

    target = Path(path)
    root = Path(__file__).resolve().parent.parent.parent
    try:
        target.resolve().relative_to(root)
    except ValueError:
        return 0  # not ours
    if not target.exists():
        return 0

    # Only the project's own oxlint: no download, no global install. Until `npm install` has
    # run there is nothing to call, and that is not this hook's job to shout about.
    bins = root / "node_modules" / ".bin"
    oxlint = next((p for p in (bins / "oxlint.cmd", bins / "oxlint") if p.exists()), None)
    if oxlint is None:
        return 0

    try:
        # oxlint exits 0 on warnings, so --deny-warnings makes a warning count; unix format keeps it to one line each.
        done = subprocess.run([str(oxlint), "--deny-warnings", "--format", "unix", str(target)], cwd=str(root), capture_output=True, text=True,
                              timeout=30, encoding="utf-8", errors="replace")
    except (OSError, subprocess.SubprocessError):
        return 0

    out = (done.stdout or "").strip()
    if done.returncode == 0 or not out:
        return 0

    print(f"oxlint on {target.name}:\n{out}\n", file=sys.stderr)
    print(
        "Fix what your edit introduced. Pre-existing problems in this file are not yours to "
        "clean up unless asked - say they are there and move on. Do not run `oxlint --fix`.",
        file=sys.stderr,
    )
    return 2


if __name__ == "__main__":
    sys.exit(main())
