"""Checks that check_secrets.py blocks what it must and lets through what it must not.

Run: `py -3 .claude/hooks/test_check_secrets.py` (or `python3 ...` where the `py` launcher is missing).
Each case builds a throwaway git repository in a temp folder, so the real repo is never touched.
Fake keys are assembled from pieces so this file never holds a credential-shaped string.
"""

import base64
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HOOK = Path(__file__).with_name("check_secrets.py")
FAKE = "A1b2C3d4E5f6G7h8J9k0L1m2N3p4"

results: list[tuple[str, bool]] = []


def run_hook(command: str, cwd: Path, tool_name: str | None = None) -> int:
    event = {"tool_input": {"command": command}, "cwd": str(cwd)}
    if tool_name:
        event["tool_name"] = tool_name
    done = subprocess.run([sys.executable, str(HOOK)], input=json.dumps(event), capture_output=True, text=True)
    return done.returncode


def run_staged(cwd: Path) -> int:
    done = subprocess.run([sys.executable, str(HOOK), "--staged"], cwd=cwd, capture_output=True, text=True)
    return done.returncode


def run_pushed(cwd: Path) -> int:
    """Feed --pushed what git's pre-push sends for a new branch: every local commit is new."""
    head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=cwd, capture_output=True, text=True, check=True).stdout.strip()
    line = f"refs/heads/main {head} refs/heads/main {'0' * 40}\n"
    done = subprocess.run([sys.executable, str(HOOK), "--pushed"], cwd=cwd, input=line, capture_output=True, text=True)
    return done.returncode


def repo() -> Path:
    root = Path(tempfile.mkdtemp(prefix="hooktest-"))
    for args in (["init", "-q"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"]):
        subprocess.run(["git", *args], cwd=root, check=True)
    return root


def repo_with_hooks_off() -> Path:
    root = repo()
    (root / ".githooks").mkdir()
    (root / ".githooks/pre-commit").write_text("#!/bin/sh\n", encoding="utf-8")
    return root


def stage(root: Path, name: str, text: str) -> None:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    subprocess.run(["git", "add", name], cwd=root, check=True)


def check(label: str, got: int, want: int) -> None:
    results.append((label, got == want))
    print(f"{'ok  ' if got == want else 'FAIL'} {label} (exit {got}, want {want})")


def main() -> int:
    r = repo()
    stage(r, "app/page.tsx", "export default function Page() { return null }\n")
    check("a clean commit passes", run_hook('git commit -m "x"', r), 0)
    check("a command that is not a commit passes", run_hook("git status", r), 0)

    stage(r, ".env.example", "JARVIS_STATUS_TOKEN=\nJARVIS_HOOK_TOKEN=\n")
    check(".env.example with names only passes", run_hook('git commit -m "x"', r), 0)

    cases = [
        ("a staged .env.local is refused", ".env.local", "X=1\n"),
        ("a staged .env is refused", ".env", "X=1\n"),
        ("a staged .pem file is refused", "certs/server.pem", "x\n"),
        ("a Supabase secret key in content is refused", "lib/a.ts", "const k = '" + "sb_" + "secret_" + FAKE + "'\n"),
        ("an Anthropic key in content is refused", "lib/b.ts", "const k = '" + "sk-" + "ant-" + FAKE + "'\n"),
        ("a GitHub token in content is refused", "lib/c.ts", "const k = '" + "gh" + "p_" + FAKE + "AbCd'\n"),
        ("a private key block is refused", "lib/d.txt", "-----BEGIN " + "PRIVATE KEY-----\n"),
    ]
    for label, name, text in cases:
        r = repo()
        stage(r, name, text)
        check(label, run_hook('git commit -m "x"', r), 2)

    r = repo()
    stage(r, "lib/e.ts", "export const a = 1\n")
    subprocess.run(["git", "commit", "-q", "-m", "first"], cwd=r, check=True)
    (r / "lib/e.ts").write_text("const k = '" + "sb_" + "secret_" + FAKE + "'\n", encoding="utf-8")
    check("git commit -am sweeps a modified tracked file", run_hook('git commit -am "x"', r), 2)
    check("git -C <dir> commit is read", run_hook(f'git -C "{r}" commit -am "x"', Path(tempfile.gettempdir())), 2)
    check("bash -c wrapping is read", run_hook("bash -c 'git commit -am x'", r), 2)
    check("a commit outside any repository is refused", run_hook('git commit -m "x"', Path(tempfile.mkdtemp())), 2)

    # Legacy Supabase keys are JWTs: the service-role one is refused, the public anon one is not.
    def jwt(role: str) -> str:
        part = lambda d: base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")  # noqa: E731
        return f"{part({'alg': 'HS256', 'typ': 'JWT'})}.{part({'iss': 'supabase', 'role': role})}.{FAKE}"

    r = repo()
    stage(r, "lib/anon.ts", f"const anon = '{jwt('anon')}'\n")
    check("a Supabase anon JWT passes", run_hook('git commit -m "x"', r), 0)
    stage(r, "lib/service.ts", f"const k = '{jwt('service' + '_role')}'\n")
    check("a Supabase service-role JWT is refused", run_hook('git commit -m "x"', r), 2)

    r = repo()
    stage(r, "notes.txt", "JARVIS_STATUS_" + "TOKEN=" + FAKE + "\n")
    check("an env-file value for a server-only variable is refused", run_hook('git commit -m "x"', r), 2)
    r = repo()
    stage(r, "settings.json", '{ "JARVIS_HOOK_' + 'TOKEN": "' + FAKE + '" }\n')
    check("a JSON value for a server-only variable is refused", run_hook('git commit -m "x"', r), 2)
    r = repo()
    stage(r, "lib/h.ts", "const s = { JARVIS_HOOK_" + "TOKEN: `" + FAKE + "` }\n")
    check("a backtick value for a server-only variable is refused", run_hook('git commit -m "x"', r), 2)

    r = repo()
    stage(r, ".env.example", "# names only\nJARVIS_STATUS_TOKEN=\nJARVIS_HOOK_TOKEN=\n")
    stage(r, "lib/env.ts", "const a = process.env.JARVIS_HOOK_TOKEN!\nconst b = { JARVIS_HOOK_TOKEN: process.env.JARVIS_HOOK_TOKEN }\n")
    check("a names-only .env.example and code that reads the names pass", run_hook('git commit -m "x"', r), 0)

    for label, command in [
        ("git commit --no-verify is refused", 'git commit --no-verify -m "x"'),
        ("git commit -n is refused", 'git commit -n -m "x"'),
        ("git push --no-verify is refused", "git push --no-verify"),
        ("a short-option cluster with n is refused", 'git commit -nm "x"'),
        ("an abbreviated --no-verify is refused", 'git commit --no-ver -m "x"'),
        ("an abbreviated --no-verify on push is refused", "git push --no-v origin main"),
        ("a core.hooksPath override is refused", 'git -c core.hooksPath=/dev/null commit -m "x"'),
        ("a joined core.hooksPath override is refused", 'git -ccore.hooksPath=x commit -m "x"'),
        ("--config-env is refused", 'git --config-env=core.hooksPath=H commit -m "x"'),
        ("a GIT_* environment override is refused", 'GIT_CONFIG_COUNT=1 git commit -m "x"'),
        ("a commit inside brackets with an override is refused", '(GIT_DIR=x git commit -m "x")'),
        ("a lower-case git_* override is refused", 'git_dir=x git commit -m "x"'),
        ("env before git with an override is refused", 'env GIT_DIR=x git commit -m "x"'),
        ("command git commit --no-verify is refused", 'command git commit --no-verify -m "x"'),
        ("a brace group with --no-verify is refused", '{ git commit --no-verify -m "x"; }'),
    ]:
        check(label, run_hook(command, r), 2)
    check("a plain git push passes the Claude hook", run_hook("git push", r), 0)
    check("-mn is a message, not a skip", run_hook("git commit -mn", r), 0)
    check("-am stages and does not skip", run_hook('git commit -am "x"', r), 0)

    # A repo that ships .githooks/ must have git pointed at it, or nothing guards the commit.
    r = repo()
    (r / ".githooks").mkdir()
    (r / ".githooks/pre-commit").write_text("#!/bin/sh\n", encoding="utf-8")
    stage(r, "app/page.tsx", "export default function Page() { return null }\n")
    check("a commit with the hooks not turned on is refused", run_hook('git commit -m "x"', r), 2)
    check("a push with the hooks not turned on is refused", run_hook("git push", r), 2)
    subprocess.run(["git", "config", "core.hooksPath", ".githooks"], cwd=r, check=True)
    check("the same commit passes once the hooks are on", run_hook('git commit -m "x"', r), 0)
    stage(r, "lib/j.ts", "const k = '" + "sb_" + "secret_" + FAKE + "'\n")
    check("command git commit is still scanned", run_hook('command git commit -m "x"', r), 2)
    subprocess.run(["git", "rm", "-q", "--cached", "lib/j.ts"], cwd=r, check=True)
    check("changing core.hooksPath is refused", run_hook("git config core.hooksPath x", r), 2)
    (r / "app/sub").mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "config", "--unset", "core.hooksPath"], cwd=r, check=True)
    check("hooks off is caught from a subfolder", run_hook('git commit -m "x"', r / "app/sub"), 2)

    # hooksPath may be written relative or absolute; only this repo's own .githooks folder counts as on.
    for label, value, want in (
        ("relative hooksPath is on", ".githooks", 0),
        ("relative with ./ and a trailing slash is on", "./.githooks/", 0),
        ("absolute hooksPath is on", str(r / ".githooks"), 0),
        ("absolute with forward slashes is on", (r / ".githooks").as_posix(), 0),
        ("absolute with a different case is on (Windows)", str(r / ".githooks").upper() if sys.platform == "win32" else str(r / ".githooks"), 0),
        ("absolute with a trailing slash is on", str(r / ".githooks") + "/", 0),
        ("absolute path to another folder is off", str(r / "app"), 2),
        ("a different folder inside the repo is off", ".githooks-old", 2),
        ("a path outside the repo is off", str(Path(tempfile.gettempdir())), 2),
        ("an empty value is off", "", 2),
        ("a .. segment that returns to .githooks is on", "app/../.githooks", 0),
        ("a .. segment that leaves the repo is off", "../.githooks", 2),
    ):
        subprocess.run(["git", "config", "core.hooksPath", value], cwd=r, check=True)
        check(label, run_hook('git commit -m "x"', r), want)
    subprocess.run(["git", "config", "--unset", "core.hooksPath"], cwd=r, check=True)
    check("unset is off", run_hook('git commit -m "x"', r), 2)

    # Linked worktrees: --show-toplevel is the worktree, so the main checkout's absolute .githooks must count as on.
    main_repo = repo()
    (main_repo / ".githooks").mkdir()
    (main_repo / ".githooks/pre-commit").write_text("#!/bin/sh\n", encoding="utf-8")
    stage(main_repo, "app/page.tsx", "export default function Page() { return null }\n")
    stage(main_repo, ".githooks/pre-commit", "#!/bin/sh\n")
    subprocess.run(["git", "commit", "-q", "--no-verify", "-m", "base"], cwd=main_repo, check=True)
    wt = Path(tempfile.mkdtemp(prefix="hooktest-wt-")) / "wt"
    subprocess.run(["git", "worktree", "add", "-q", "-b", "wt-branch", str(wt)], cwd=main_repo, check=True)
    stage(wt, "lib/new.ts", "export const a = 1\n")
    main_hooks = str(main_repo / ".githooks")
    for label, value, want in (
        ("worktree: the main checkout's absolute .githooks is on", main_hooks, 0),
        ("worktree: the main checkout's .githooks with forward slashes is on", (main_repo / ".githooks").as_posix(), 0),
        ("worktree: a relative .githooks is on", ".githooks", 0),
        ("worktree: another folder is off", str(main_repo / "app"), 2),
        ("worktree: a path outside is off", str(Path(tempfile.gettempdir())), 2),
        ("worktree: an empty value is off", "", 2),
    ):
        subprocess.run(["git", "config", "core.hooksPath", value], cwd=main_repo, check=True)
        check(label, run_hook('git commit -m "x"', wt), want)
    subprocess.run(["git", "config", "--unset", "core.hooksPath"], cwd=main_repo, check=True)
    check("worktree: unset is off", run_hook('git commit -m "x"', wt), 2)
    subprocess.run(["git", "config", "core.hooksPath", main_hooks], cwd=main_repo, check=True)
    check("main checkout with its own absolute .githooks is still on", run_hook('git commit -m "x"', main_repo), 0)
    # A worktree's own .githooks absolute path is accepted as before.
    subprocess.run(["git", "config", "core.hooksPath", str(wt / ".githooks")], cwd=main_repo, check=True)
    check("worktree: its own absolute .githooks is on", run_hook('git commit -m "x"', wt), 0)
    subprocess.run(["git", "config", "core.hooksPath", str(wt / ".githooks")], cwd=main_repo, check=True)
    check("main checkout pointed at a worktree's .githooks is off", run_hook('git commit -m "x"', main_repo), 2)
    subprocess.run(["git", "config", "core.hooksPath", main_hooks], cwd=main_repo, check=True)

    # Git Bash writes drive C as /c/: read that way in -C and --git-dir=, but not for PowerShell or cmd.
    if sys.platform == "win32":
        def msys(path: Path) -> str:
            drive, rest = path.as_posix().split(":", 1)
            return "/" + drive.lower() + rest

        away = Path(tempfile.mkdtemp(prefix="hooktest-away-"))
        commit = f"git -C {msys(wt)} commit -m x"
        check("git -C /c/... commit is read", run_hook(commit, away), 0)
        check("git -C \"/c/...\" quoted is read", run_hook(f'git -C "{msys(wt)}" commit -m x', away), 0)
        check("--git-dir=/c/... is read", run_hook(f"git --git-dir={msys(main_repo)}/.git commit -m x", away), 0)
        check("the Bash tool name converts /c/", run_hook(commit, away, "Bash"), 0)
        check("PowerShell tool: /c/ is not drive C", run_hook(commit, away, "PowerShell"), 2)
        for shell in ("pwsh -Command", "powershell.exe -Command", "cmd /c"):
            check(f"{shell}: /c/ is not drive C", run_hook(f'{shell} "{commit}"', away), 2)
        check("cmd inside bash -c: /c/ is not drive C", run_hook(f"bash -c 'cmd /c \"{commit}\"'", away), 2)
        subprocess.run(["git", "config", "--unset", "core.hooksPath"], cwd=main_repo, check=True)
        check("git -C /c/... with hooks unset is off", run_hook(commit, away), 2)
        subprocess.run(["git", "config", "core.hooksPath", main_hooks], cwd=main_repo, check=True)
        stage(wt, "lib/leak.ts", "const k = '" + "sb_" + "secret_" + FAKE + "'\n")
        check("a staged key reached through /c/ is refused", run_hook(commit, away), 2)
        subprocess.run(["git", "rm", "-q", "--cached", "lib/leak.ts"], cwd=wt, check=True)
        for setting in ("MSYS_NO_PATHCONV=1", "export MSYS2_ARG_CONV_EXCL='*';"):
            check(f"{setting} turns /c/ reading off", run_hook(f"{setting} {commit}", away), 2)

    # hooksPath reads pass; every write, unset, override or compound is refused.
    for label, command, want in (
        ("git config --get core.hooksPath passes", "git config --get core.hooksPath", 0),
        ("git config --get-all core.hooksPath passes", "git config --get-all core.hooksPath", 0),
        ("git config get core.hooksPath passes", "git config get core.hooksPath", 0),
        ("a write is refused", "git config core.hooksPath x", 2),
        ("--unset is refused", "git config --unset core.hooksPath", 2),
        ("--add is refused", "git config --add core.hooksPath x", 2),
        ("--replace-all is refused", "git config --replace-all core.hooksPath x", 2),
        ("--get with a value is refused", "git config --get core.hooksPath x", 2),
        ("--get with --global passes", "git config --global --get core.hooksPath", 0),
        ("--show-origin --get passes", "git config --show-origin --get core.hooksPath", 0),
        ("--get-all passes with modifiers after it", "git config --get-all core.hooksPath --show-scope -z", 0),
        ("--get-regexp passes", r"git config --get-regexp 'core\.hooksPath'", 0),
        ("--list passes", "git config --list", 0),
        ("-l passes", "git config -l", 0),
        ("-C <worktree> config --get passes", f'git -C "{wt}" config --get core.hooksPath', 0),
        ("--unset-all is refused", "git config --unset-all core.hooksPath", 2),
        ("--edit is refused", "git config --edit core.hooksPath", 2),
        ("--edit in place of a name is refused", "git config --get --edit core.hooksPath", 2),
        ("an option as the name is refused", "git config get --edit --name-only core.hooksPath", 2),
        ("get with a value is refused", "git config get core.hooksPath x", 2),
        ("--get-regexp with a value is refused", r"git config --get-regexp 'core\.hooksPath' x", 2),
        ("--list followed by a name is refused", "git config --list core.hooksPath", 2),
        ("two read actions are refused", "git config --list --get core.hooksPath", 2),
        ("--file is refused", "git config --file x --get core.hooksPath", 2),
        ("a redirect is refused", "git config --get core.hooksPath > x", 2),
        ("a newline-separated list then a write is refused", "git config --list\ngit config core.hooksPath x", 2),
        ("a -c override before --list is refused", "git -c core.hooksPath=x config --list", 2),
        ("a command substitution in the name is refused", 'git config --get "$(git config core.hooksPath x)"', 2),
        ("a command substitution in -C is refused",
         'git -C "$(git config core.hooksPath x)" config --get core.hooksPath', 2),
        ("a backtick in -C is refused", 'git -C "`x`" config --get core.hooksPath', 2),
        ("a brace expansion in -C is refused",
         "git -C {.,-c,core.hooksPath=x,commit,-mx,--} config --get core.hooksPath", 2),
        ("a variable in -C is refused", "git -C .$IFS-c config --get core.hooksPath", 2),
        ("a -c override before config is refused", "git -c core.hooksPath=x config --get core.hooksPath", 2),
        ("an env override before config is refused", "GIT_DIR=x git config --get core.hooksPath", 2),
        ("a read then a write is refused", "git config --get core.hooksPath && git config core.hooksPath x", 2),
        ("a write then a read is refused", "git config core.hooksPath x; git config --get core.hooksPath", 2),
        ("a wrapped write is refused", "bash -c 'git config core.hooksPath x'", 2),
    ):
        check(label, run_hook(command, main_repo), want)
    leak = repo_with_hooks_off()
    subprocess.run(["git", "config", "core.hooksPath", ".githooks"], cwd=leak, check=True)
    stage(leak, "lib/k.ts", "const k = '" + "sb_" + "secret_" + FAKE + "'\n")
    check("a hooksPath read chained before a commit with a staged key is refused",
          run_hook('git config --get core.hooksPath && git commit -m "x"', leak), 2)
    # The main checkout's .githooks must hold a pre-commit, or git runs no hook at all.
    hook_file = main_repo / ".githooks/pre-commit"
    hook_file.unlink()
    check("worktree: main checkout's .githooks without a pre-commit is off", run_hook('git commit -m "x"', wt), 2)
    hook_file.write_text("#!/bin/sh\n", encoding="utf-8")
    off =subprocess.run([sys.executable, str(HOOK)], capture_output=True, text=True,
                         input=json.dumps({"tool_input": {"command": 'git commit -m "x"'}, "cwd": str(repo_with_hooks_off())}))
    check("the hooks-off message says to run it outside Claude Code", 0 if "outside Claude Code" in off.stderr else 1, 0)

    # Older gaps: each of these skipped the hooks, or hid a commit, without being read.
    other = repo_with_hooks_off()  # hooks never switched on
    plain = repo()
    (main_repo / "sub dir").mkdir()
    for label, command, want in (
        # 1. quoting around the subcommand, an option or a name
        ("a quoted subcommand with --no-verify is refused", "git 'commit' --no-verify -m x", 2),
        ("a partly quoted subcommand is refused", 'git com"mit" --no-verify -m x', 2),
        ("a partly quoted flag is refused", 'git commit --no-"verify" -m x', 2),
        ("an escaped flag is refused", r"git commit --no-veri\fy -m x", 2),
        ("a quoted -C before a skip is refused", 'git "-C" . commit -n -m x', 2),
        ("a quoted config subcommand is refused", 'git "config" core.hooksPath x', 2),
        ("a split hooksPath name is refused", 'git config core.hooks""Path x', 2),
        ("a quoted subcommand inside bash -c is refused", "bash -c \"git 'commit' -n -m x\"", 2),
        ("eval of a skip is refused", "eval 'git commit --no-verify -m x'", 2),
        ("a continued line before the subcommand is refused", "git \\\ncommit --no-verify -m x", 2),
        ("a quoted honest commit passes", "git 'commit' -m x", 0),
        ("a message of operators passes", 'git commit -m ";" -m ""', 0),
        # 2. `#` that does not start a comment
        ("a # inside a word hides nothing", "echo a#; git commit --no-verify -m x", 2),
        ("a # inside quotes in a word hides nothing", 'echo a" # "; git commit --no-verify -m x', 2),
        ("mid-word quotes hide nothing", 'echo a" "; git commit -n -m x; echo b" "', 2),
        ("a PowerShell block comment hides nothing", "<# a #> git commit --no-verify -m x", 2),
        ("a real comment naming a skip passes", "git status # never git commit --no-verify", 0),
        ("a real comment with an apostrophe passes", "git commit -m x # don't worry", 0),
        # 3. a command that cannot be parsed
        ("unparseable hooksPath write is refused", 'git config core.hooksPath x; echo a" "b"', 2),
        ("unparseable split hooksPath is refused", "git config core.hooks''Path x; echo \"", 2),
        ("unparseable push --no-verify is refused", 'git push --no-verify; echo "', 2),
        ("unparseable quoted commit is refused", "git com''mit -n; echo \"", 2),
        ("unparseable wrapped write is refused", "bash -c 'git config core.hooksPath x; echo \"'", 2),
        ("unparseable command with nothing to skip passes", 'git status; echo "', 0),
        # 4. the folder the commit runs in
        ("cd to a repo with hooks off is refused", f'cd "{other.as_posix()}" && git commit -m x', 2),
        ("cd on its own line is followed", f'cd "{other.as_posix()}"\ngit commit -m x', 2),
        ("pushd is followed", f'pushd "{other.as_posix()}"; git push', 2),
        ("cd inside bash -c is followed", f"bash -c 'cd \"{other.as_posix()}\" && git commit -m x'", 2),
        ("cd then a wrapped commit is followed", f"cd \"{other.as_posix()}\" && bash -c 'git commit -m x'", 2),
        ("cd to an unknown folder is refused", 'cd "$ELSEWHERE" && git commit -m x', 2),
        ("a second -C is followed", f'git -C . -C "{other.as_posix()}" commit -m x', 2),
        ("a separate --git-dir is followed", f'git --git-dir "{other.as_posix()}/.git" commit -m x', 2),
        ("cd within the repo passes", 'cd "sub dir" && git commit -m x', 0),
        ("cd after the commit is not followed", f'git commit -m x && cd "{other.as_posix()}"', 0),
        ("a subshell cd ends with the subshell", f'(cd "{other.as_posix()}"); git commit -m x', 0),
        ("popd returns", f'pushd "{other.as_posix()}"; popd; git commit -m x', 0),
        ("cd to a plain repo and back passes", f'cd "{plain.as_posix()}"; cd -; git commit -m x', 0),
        ("an exported config override before a commit is refused",
         "export GIT_CONFIG_PARAMETERS=x; git commit -m x", 2),
        # review findings
        ("a $'...' quote hides nothing", "git c\\ommit -n -m $'\\''", 2),
        ("a $'...' escaped flag is read", "git commit $'\\x2dn' -m x", 2),
        ("a skip the shell reading cannot parse is refused", "git c\\ommit -n -m a\\\"b\"", 2),
        ("a heredoc message with an apostrophe passes", "git commit -F - <<'EOF'\nfix: don't crash\nEOF", 0),
        ("a skip beside a heredoc apostrophe is refused",
         "git 'commit' -n -F - <<'EOF'\ndon't\nEOF", 2),
        ("cd after if is followed", f'if cd "{other.as_posix()}"; then git commit -m x; fi', 2),
        ("a shell behind env is read", "env bash -c 'git commit -n -m x'", 2),
        ("a shell behind timeout is read", "timeout 9 sh -c 'git commit -n -m x'", 2),
        ("a shell behind command is read", "command bash -c 'git commit -n -m x'", 2),
        ("a shell named as an argument is not run", "echo bash 'git commit -n'", 0),
        # re-review findings
        ("a skip inside a heredoc fed to a shell is refused",
         "bash <<'EOF'\ngit c\\ommit --no-verify -m x\necho don't\nEOF", 2),
        ("a fake heredoc opener hides nothing",
         "echo \"<<EOF\"\ngit c\\ommit -n -m x\nEOF\ncat <<EOF\ndon't\nEOF", 2),
        ("a wrapped heredoc message with an apostrophe passes",
         "bash -c \"git commit -F - <<'EOF'\ndon't\nEOF\"", 0),
        ("a long $'...' escape is decoded", "git commit $'\\U2d'-no-verify -m x", 2),
        ('a $"..." quote hides nothing', 'git commit $"--no-verify" -m x', 2),
        ("eval's words are joined", "eval git c\\\\ommit --no-verify -m x", 2),
        ("a cd through eval is followed", f'eval cd "{other.as_posix()}"; git commit -m x', 2),
        ("a cd that may not run is not trusted",
         f'cd "{other.as_posix()}"; false && cd "{plain.as_posix()}"; git c\\ommit -m x', 2),
        ("a cd in a pipeline is not trusted",
         f'cd "{other.as_posix()}"; cd "{plain.as_posix()}" | cat; git c\\ommit -m x', 2),
        ("an exported common dir before a commit is refused", "export GIT_COMMON_DIR=x; git commit -m x", 2),
        # a cd that only a function body or a conditional eval holds
        ("a cd in a f(){ body is not trusted",
         f'cd "{other.as_posix()}"; f(){{ cd "{plain.as_posix()}"; }}; git commit -m x', 2),
        ("a cd in a spaced f() { body is not trusted",
         f'cd "{other.as_posix()}"; f() {{ cd "{plain.as_posix()}"; }}; git commit -m x', 2),
        ("a cd in a function keyword body is not trusted",
         f'cd "{other.as_posix()}"; function f {{ cd "{plain.as_posix()}"; }}; git commit -m x', 2),
        ("a later cd in a function keyword body is not trusted",
         f'cd "{other.as_posix()}"; function f {{ true; cd "{plain.as_posix()}"; }}; git commit -m x', 2),
        ("a conditional cd inside eval is not trusted",
         f"cd \"{other.as_posix()}\"; eval 'false && cd \"{plain.as_posix()}\"'; git commit -m x", 2),
        ("a function cd inside eval is not trusted",
         f"cd \"{other.as_posix()}\"; eval 'f() {{ cd \"{plain.as_posix()}\"; }}'; git commit -m x", 2),
        # += on a git override
        ("an appended override before a commit is refused", "GIT_CONFIG_PARAMETERS+=x git commit -m x", 2),
        ("an exported appended override is refused", "export GIT_DIR+=x; git commit -m x", 2),
        ("a shell behind an appended assignment is read", "X+=1 bash -c 'git commit -n -m x'", 2),
        # honest commands
        ("a message with a brace and parentheses passes", 'git commit -m "fix { the f() (thing)"', 0),
        ("add then commit passes", "git add f && git commit -m x", 0),
    ):
        check(label, run_hook(command, main_repo), want)
    for label, command, want in (
        ("New-Item of a git override is refused", "New-Item -Path Env: -Name GIT_DIR; git commit -m x", 2),
        ("a spaced PowerShell GIT_DIR is refused", '$env:GIT_DIR = "x"; git commit -m x', 2),
        ("Set-Item of a git override is refused", "Set-Item Env:GIT_DIR x; git commit -m x", 2),
        ("printing a PowerShell git variable passes", "echo $env:GIT_DIR; git commit -m x", 0),
        ("an unspaced PowerShell append is refused", '$env:GIT_CONFIG_PARAMETERS+="x"; git commit -m x', 2),
        ("a spaced PowerShell append is refused", '$env:GIT_CONFIG_PARAMETERS += "x"; git commit -m x', 2),
        ("a half-spaced PowerShell append is refused", '$env:GIT_DIR+= "x"; git commit -m x', 2),
    ):
        check(label, run_hook(command, main_repo, "PowerShell"), want)
    stage(plain, "lib/k.ts", "const k = '" + "sb_" + "secret_" + FAKE + "'\n")
    check("a staged key reached through cd is refused",
          run_hook(f'cd "{plain.as_posix()}" && git commit -m x', main_repo), 2)

    # pre-push: every commit being pushed is read, so a key that got past pre-commit is still caught.
    r = repo()
    stage(r, "app/page.tsx", "export default function Page() { return null }\n")
    subprocess.run(["git", "commit", "-q", "--no-verify", "-m", "clean"], cwd=r, check=True)
    check("--pushed passes clean commits", run_pushed(r), 0)
    stage(r, "lib/i.ts", "const k = '" + "sb_" + "secret_" + FAKE + "'\n")
    subprocess.run(["git", "commit", "-q", "--no-verify", "-m", "leak"], cwd=r, check=True)
    stage(r, "lib/i.ts", "export const fixed = true\n")
    subprocess.run(["git", "commit", "-q", "--no-verify", "-m", "remove it again"], cwd=r, check=True)
    check("--pushed refuses a key in an earlier commit of the push", run_pushed(r), 2)
    check("a commit message mentioning -n is not a skip", run_hook('git commit -m "drop the -n flag"', r), 0)

    # A key added while resolving a merge lives only in the merge commit.
    r = repo()
    stage(r, "a.txt", "base\n")
    subprocess.run(["git", "commit", "-q", "--no-verify", "-m", "base"], cwd=r, check=True)
    subprocess.run(["git", "checkout", "-q", "-b", "side"], cwd=r, check=True)
    stage(r, "a.txt", "side\n")
    subprocess.run(["git", "commit", "-q", "--no-verify", "-m", "side"], cwd=r, check=True)
    subprocess.run(["git", "checkout", "-q", "-"], cwd=r, check=True)
    stage(r, "a.txt", "main\n")
    subprocess.run(["git", "commit", "-q", "--no-verify", "-m", "main"], cwd=r, check=True)
    subprocess.run(["git", "merge", "-q", "--no-verify", "side"], cwd=r, capture_output=True)
    stage(r, "a.txt", "const k = '" + "sb_" + "secret_" + FAKE + "'\n")
    subprocess.run(["git", "commit", "-q", "--no-verify", "-m", "merge"], cwd=r, check=True)
    check("--pushed refuses a key added in a merge commit", run_pushed(r), 2)

    r = repo()
    stage(r, "lib/café.ts", "const k = '" + "sb_" + "secret_" + FAKE + "'\n")
    check("a key in a file with an accented name is refused", run_hook('git commit -m "x"', r), 2)
    check("--staged reads the accented name too", run_staged(r), 2)

    r = repo()
    stage(r, "app/page.tsx", "export default function Page() { return null }\n")
    check("--staged passes a clean index", run_staged(r), 0)
    stage(r, "lib/f.ts", "const k = '" + "sb_" + "secret_" + FAKE + "'\n")
    check("--staged refuses a staged key", run_staged(r), 2)

    # End to end through git itself: the pre-commit hook catches `git add x && git commit`,
    # which the Claude Code hook cannot see because the file is staged after it looks.
    r = repo()
    (r / ".claude/hooks").mkdir(parents=True)
    shutil.copy(HOOK, r / ".claude/hooks/check_secrets.py")
    shutil.copytree(HOOK.parents[2] / ".githooks", r / ".githooks")
    subprocess.run(["git", "config", "core.hooksPath", ".githooks"], cwd=r, check=True)
    stage(r, "lib/g.ts", "const k = '" + "sb_" + "secret_" + FAKE + "'\n")
    done = subprocess.run(["git", "commit", "-q", "-m", "x"], cwd=r, capture_output=True)
    check("git's pre-commit hook refuses a staged key", 2 if done.returncode != 0 else 0, 2)

    failed = sum(1 for _, ok in results if not ok)
    print(f"\n{len(results) - failed}/{len(results)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
