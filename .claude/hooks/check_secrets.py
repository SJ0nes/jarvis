"""Refuse a commit that would put a credential into git history.

Copied on 2026-11-23 from the author's other projects' commit guard,
with its server-only variable names swapped for Jarvis's. Tested by `test_check_secrets.py`
beside it.

Runs in two places:

  - As git's pre-commit hook (`.githooks/pre-commit` calls it with `--staged`). Git runs it
    on the real staged content however the commit was started, so this is the guard.
  - As a Claude Code PreToolUse hook on Bash, which reads the command text before it runs.
    That is an early warning only: `git add x && git commit` stages after it looks, and a
    newline, an env prefix or brackets can hide a commit from the parser.

It only inspects commits; everything else passes straight through. Two checks, both offline
and both cheap:

  1. Staged paths that look like credential files (service-account.json, *token*.txt,
     .env, *.pem, *passphrase*.txt ...). `.env.example` is allowed: it holds names only.
  2. Staged *content* matching a known credential shape (private key blocks, Anthropic
     and Resend keys, Google API keys, GitHub tokens, Supabase secret keys, legacy Supabase
     service-role JWTs, Stripe secret keys, AWS access keys, and a value assigned to one of
     Jarvis's server-only variable names).

A commit wrapped in `bash -c '...'`, `sh -c` or PowerShell's `-Command` is read too.

It never prints a matched value - only the file and which rule fired - because the hook
output is itself written into the transcript.

Exit 2 blocks the commit and hands the reason back to Claude. A credential in history is
not undone by a later commit, so this refuses rather than warns.

Three things this gets wrong if written the obvious way (found in an earlier version):

  - `git commit -a` / `-am` stages tracked files at commit time, so the index is empty
    when the hook runs. Reading `git diff --cached` alone lets a modified tracked file
    through. `-a` is swept in separately below.
  - A command is not `git commit` only when it starts with those two words. `git -C <dir>
    commit`, `git -c x=y commit` and `git --no-pager commit` all commit. The command is
    tokenised and the subcommand found past git's own options.
  - The repository comes from `-C` or the tool's working directory, never from this file's
    own path, or a commit in another repository is checked against the wrong index. On Windows
    a Git Bash `/c/...` path there is read as `C:/...`, unless PowerShell or cmd runs it.

Anything that stops it working out what will be committed exits 2, not 0: a guard that
fails open is worse than no guard.
"""

import base64
import functools
import json
import os
import re
import shlex
import subprocess
import sys
from pathlib import Path

PATH_RULES = [
    ("service account key", re.compile(r"service-account.*\.json$", re.I)),
    ("token file", re.compile(r"(^|/)[^/]*token[^/]*\.(txt|json)$", re.I)),
    ("dotenv", re.compile(r"(^|/)\.env(\.(?!example$)|$)", re.I)),
    ("private key", re.compile(r"\.(pem|p12|pfx|key)$", re.I)),
    ("api key file", re.compile(r"(^|/)[^/]*(api_key|apikey|secret)[^/]*\.(txt|json)$", re.I)),
    ("passphrase or password file", re.compile(r"(^|/)[^/]*(passphrase|password|passwd)[^/]*\.(txt|json)$", re.I)),
]

SERVER_ONLY = rb"(JARVIS_HOOK_TOKEN|JARVIS_STATUS_TOKEN)"

CONTENT_RULES = [
    ("PEM private key block", re.compile(rb"BEGIN [A-Z ]*PRIVATE KEY")),
    ("Anthropic API key", re.compile(rb"sk-ant-[A-Za-z0-9_\-]{16,}")),
    ("Resend API key", re.compile(rb"\bre_[A-Za-z0-9_\-]{20,}")),
    ("Google API key", re.compile(rb"\bAIza[A-Za-z0-9_\-]{30,}")),
    ("GitHub token", re.compile(rb"\bgh[pousr]_[A-Za-z0-9]{30,}")),
    ("Supabase secret key", re.compile(rb"\bsb_secret_[A-Za-z0-9_\-]{20,}")),
    ("Stripe secret key", re.compile(rb"\b[sr]k_live_[A-Za-z0-9]{20,}")),
    ("AWS access key", re.compile(rb"\bAKIA[0-9A-Z]{16}\b")),
    ("service account private_key field", re.compile(rb'"private_key"\s*:\s*"-----BEGIN')),
    # A literal value for a server-only name: quoted (`KEY = "..."`, `"KEY": "..."`) or an env-file
    # line (`KEY=...`). Code that reads the name (`process.env.JARVIS_HOOK_TOKEN`) and an empty
    # `.env.example` line both pass. `[ \t]` rather than `\s`, so a match never runs onto the next line.
    ("value for a server-only variable", re.compile(
        rb"\b" + SERVER_ONLY + rb"""["']?[ \t]*[:=][ \t]*["'`][A-Za-z0-9+/_\-=]{16,}["'`]""")),
    ("value for a server-only variable", re.compile(
        rb"(?m)^[ \t]*(export[ \t]+)?" + SERVER_ONLY + rb"[ \t]*=[ \t]*[A-Za-z0-9+/_\-=]{16,}")),
]

# Legacy Supabase keys are JWTs. The anon key is public by design; the service-role key is not,
# and only the decoded payload tells them apart.
JWT = re.compile(rb"\beyJ[A-Za-z0-9_\-]{10,}\.(eyJ[A-Za-z0-9_\-]{10,})\.[A-Za-z0-9_\-]{10,}")


def has_service_role_jwt(blob: bytes) -> bool:
    for match in JWT.finditer(blob):
        payload = match.group(1)
        try:
            claims = json.loads(base64.urlsafe_b64decode(payload + b"=" * (-len(payload) % 4)))
        except (ValueError, TypeError):
            continue
        if isinstance(claims, dict) and claims.get("role") == "service_role":
            return True
    return False

# No file is exempt, not even this one or its tests: an exempt file is exactly where a real key
# would be parked. The patterns above are written so they do not match themselves, and the tests
# build their fake keys from pieces.

# git's own options, before the subcommand. The ones that take a separate value have to be
# known as such, or the value gets read as the subcommand.
GIT_OPTS_WITH_VALUE = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"}

# Files are read whole. Past this size a file is refused unread rather than half-checked.
MAX_SCAN = 50_000_000
SHELLS = {"bash", "bash.exe", "sh", "sh.exe", "zsh", "pwsh", "pwsh.exe", "powershell", "powershell.exe",
          "cmd", "cmd.exe"}


def git(root, *args):
    """Run git in `root`. Returns stdout, or None if git could not answer."""
    try:
        done = subprocess.run(["git", *args], cwd=str(root), capture_output=True, timeout=20)
    except (OSError, subprocess.SubprocessError):
        return None
    if done.returncode != 0:
        return None
    return done.stdout


class Unreadable(Exception):
    """A shell-wrapped command that mentions a commit but cannot be split: refused, never waved through."""


def tokenise(command: str) -> list[str] | None:
    """Split a shell command into tokens, keeping quotes intact and operators separate."""
    try:
        lexer = shlex.shlex(command, posix=False, punctuation_chars=True)
        lexer.whitespace_split = True
        return list(lexer)
    except ValueError:
        return None


LINE = ";"  # what the shell reader emits for a newline
OPERATORS = ";&|()"


class Word(str):
    """A token from shell_words(): quoting already removed. `quoted` marks one that had any."""
    quoted = False


ANSI_C = re.compile(r"\$'((?:\\.|[^'\\])*)'", re.S)
ANSI_ESCAPE = re.compile(r"\\(x[0-9A-Fa-f]{1,2}|[0-7]{1,3}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|.)", re.S)


def ansi_character(escaped: re.Match) -> str:
    code = str(escaped[1])
    if code[0] in "xuU" and len(code) > 1:
        return chr(int(code[1:], 16))
    if code[0] in "01234567":
        return chr(int(code, 8))
    return {"n": "\n", "t": "\t", "r": "\r"}.get(code, code)


# A heredoc's body (operator line kept) and a PowerShell here-string: text, whose lone apostrophes
# would otherwise read as a quote left open.
HEREDOC = re.compile(r"""(?<!<)(<<-?[ \t]*(["']?)([A-Za-z_]\w*)\2[^\n]*\n)(?:.*?\n)??[ \t]*\3[ \t]*(?=\r?\n|$)""",
                     re.S)
HERE_STRING = re.compile(r"""@(["'])\r?\n.*?\r?\n\1@""", re.S)


def read_shell(command: str, reader) -> list[str] | None:
    """`reader(command)`, tried again without heredoc bodies when a quote is left open. The openers are
    found by pattern, so what is taken out may really be run: none of it may mention git with a commit
    or a way past the hooks."""
    words = reader(command)
    if words is not None or reader is tokenise:
        return words
    bodies = [m[0][len(m[1]):] for m in HEREDOC.finditer(command)]
    bodies += [m[0] for m in HERE_STRING.finditer(command)]
    if any(might_skip(body) for body in bodies):
        return None
    return reader(HERE_STRING.sub("_", HEREDOC.sub(r"\1", command)))


def shell_words(command: str, escape: str = "\\") -> list[str] | None:
    """The command's words as the shell would hand them over: quotes and escapes removed, wherever in a
    word they sit; `#` starts a comment only at the start of a word; a newline ends a command.
    `escape` is the backtick for PowerShell. None when a quote is left open.

    A second reading beside tokenise(): a skip found by either one refuses."""
    out: list[str] = []
    word: list[str] | None = None
    quoted = False
    i, end = 0, len(command)

    def flush():
        nonlocal word, quoted
        if word is not None:
            text = "".join(word)
            # A quoted or empty argument must not read as an operator.
            made = Word(text if text and not set(text) <= set(OPERATORS) else "_")
            made.quoted = quoted
            out.append(made)
        word, quoted = None, False

    while i < end:
        char = command[i]
        if char in " \t\r":
            flush()
        elif char == "\n" or char in OPERATORS or (char == "`" and escape != "`"):
            flush()
            out.append(char if char in "()" else LINE if char in "\n`" else char)
        elif char in "<>":
            if command.startswith("<#", i):  # a PowerShell block comment; a syntax error in bash
                flush()
                close = command.find("#>", i + 2)
                i = end if close < 0 else close + 2
                continue
            flush()
            out.append(char)
        elif char == "$" and escape == "\\" and command[i + 1:i + 2] == "'":
            quote = ANSI_C.match(command, i)  # bash's $'...', where a backslash also escapes the quote
            if quote is None:
                return None
            word, quoted = (word or []) + [ANSI_ESCAPE.sub(ansi_character, quote[1])], True
            i = quote.end()
            continue
        elif char == "$" and escape == "\\" and command[i + 1:i + 2] == '"':
            word = word or []  # bash's $"...": a double-quoted string
        elif char == "#" and word is None:
            newline = command.find("\n", i)
            i = end if newline < 0 else newline
            continue
        elif char == escape:
            following = command[i + 1:i + 3]
            if following.startswith("\n") or following == "\r\n":
                i += 1 + (2 if following == "\r\n" else 1)  # a continued line
                continue
            word = (word or []) + [command[i + 1:i + 2]]
            quoted = True
            i += 1
        elif char in "'\"":
            word, quoted = word or [], True
            i += 1
            while i < end and command[i] != char:
                if char == '"' and command[i] == escape and i + 1 < end:
                    if command[i + 1] == "\n":
                        i += 2
                        continue
                    if escape == "`" or command[i + 1] in '$`"\\':
                        i += 1
                word.append(command[i])
                i += 1
            if i >= end:
                return None
        else:
            word = (word or []) + [char]
        i += 1
    flush()
    return out


def might_skip(command: str) -> bool:
    """For a command that cannot be parsed: does it mention git together with a commit or a way past
    the hooks? Also read with quotes and escapes taken out, so `com''mit` still counts."""
    return any(re.search(r"\bgit\b", text)
               and re.search(r"\bcommit\b|(?i:hookspath)|--no-v|--config-env|GIT_(CONFIG|DIR|COMMON_DIR)", text)
               for text in (command, re.sub(r"[\"'`\\]", "", command)))


class Invocation(list):
    """One git invocation's tokens, with the directory changes that came before it."""
    moves: tuple = ()


CD = {"cd", "chdir", "pushd", "popd", "set-location", "sl", "push-location", "pop-location"}
# Words that can stand before the command a segment runs.
BEFORE_COMMAND = {"builtin", "command", "exec", "time", "{", "then", "do", "else", "if", "elif", "while", "until", "!"}
# Programs that run the command named after them.
RUNNERS = BEFORE_COMMAND | {"env", "timeout", "nice", "nohup", "sudo", "stdbuf", "setsid", "winpty"}


def shell_place(segment: list[str], reader) -> int | None:
    """Where the segment names a shell (or, for the shell reading, `eval`) that it runs: first, or for
    the shell reading also behind runners and their options, as in `env X=1 bash -c`."""
    for i, token in enumerate(segment):
        name = Path(token.strip("'\"")).name.lower()
        if name in SHELLS or (name == "eval" and reader is not tokenise):
            if i == 0 or (reader is not tokenise
                          and Path(segment[0]).name.lower() in RUNNERS
                          and all(Path(t).name.lower() in RUNNERS or t.startswith("-") or "=" in t
                                  or re.fullmatch(r"\d+(\.\d+)?[smhd]?", t) for t in segment[:i])):
                return i
    return None


def directory_change(segment: list[str]) -> tuple[str, str | None] | None:
    """("cd" | "pushd" | "popd", target) when this command changes folder."""
    i = 0
    while i < len(segment) and segment[i] in BEFORE_COMMAND:
        i += 1
    if i >= len(segment) or segment[i].lower() not in CD:
        return None
    verb = segment[i].lower()
    if verb in ("popd", "pop-location"):
        return "popd", None
    args = [t for t in segment[i + 1:] if t == "-" or not (t.startswith("-") or t.lower() == "/d")
            or re.fullmatch(r"/[dD]/.*", t)]
    target = args[0] if args and args[0] not in ("<", ">") else "~"
    return ("pushd" if verb in ("pushd", "push-location") else "cd"), target


def follow(moves: tuple, cwd: Path, msys: bool) -> Path:
    """The folder after these directory changes. A target the hook cannot work out (a variable, say)
    gives a folder that does not exist, which is refused."""
    here, before, stack = cwd, cwd, []
    for verb, target in moves:
        if verb == "popd":
            if stack:
                before, here = here, stack.pop()
            continue
        if target == "-":
            before, here = here, before
            continue
        if verb == "pushd":
            stack.append(here)
        given = Path(os.path.expanduser(from_git_bash(target) if msys else target))
        before, here = here, given if given.is_absolute() else here / given
    return here


def folder_for(tokens: list[str], sub: str, cwd: Path, msys: bool) -> Path:
    """Where an invocation read by shell_words() runs: its directory changes, then git's own options
    before the subcommand, each `-C` starting from the one before, as git reads them."""
    read = from_git_bash if msys else str
    here = follow(getattr(tokens, "moves", ()), cwd, msys)
    options = tokens[:tokens.index(sub)] if sub in tokens else tokens
    git_dir = None
    for i, token in enumerate(options):
        value = options[i + 1] if i + 1 < len(options) else None
        if token == "-C" and value is not None:
            here = here / read(value)
        elif token == "--git-dir" and value is not None:
            git_dir = read(value)
        elif token.startswith("--git-dir="):
            git_dir = read(token.split("=", 1)[1])
    return (here / git_dir).parent if git_dir else here


def moves_may_not_run(words: list[str]) -> bool:
    """True when these words hold something under which a `cd` may not happen: a pipeline, a list,
    a branch, a loop or a function body (`f() {`, `function f {`)."""
    if any(w in ("&", "|", "if", "while", "until", "for", "case") for w in words):
        return True
    if any(w in ("{", "function") and not getattr(w, "quoted", False) for w in words):
        return True
    return any(pair == ("(", ")") for pair in zip(words, words[1:]))


def commits(tokens: list[str], sub: str = "commit", reader=tokenise, moves: list | None = None,
            doubts: list | None = None) -> list[Invocation]:
    """Every `git ... commit ...` invocation in the command, as its own token list.

    A command may hold several, separated by `;`, `&&`, `|` and friends. A commit message
    that happens to contain the words stays inside one quoted token and is not a command.
    `doubts` gets a mark when any level read here, eval and wrapped shells included, holds
    something under which a folder change may not run.
    """
    if doubts is not None and moves_may_not_run(tokens):
        doubts.append(True)
    found = []
    moves = [] if moves is None else moves
    outer: list[list] = []  # the folder changes to return to when a `( ... )` closes
    segments: list[list[str]] = [[]]
    ends: list[str] = []
    for token in tokens:
        if token in (";", "&&", "||", "|", "&", "\n", "(", ")") or set(token) <= {";", "&", "|", "(", ")"}:
            segments.append([])
            ends.append(token)
        else:
            segments[-1].append(token)

    for number, segment in enumerate(segments):
        for mark in ends[number - 1] if number else "":
            if mark == "(":
                outer.append(list(moves))
            elif mark == ")" and outer:
                moves[:] = outer.pop()
        # `FOO=1 git commit`: the assignments come first. Keep them with the invocation so
        # skips_hooks() can see a GIT_* override.
        env = []
        while segment and ASSIGNMENT.match(unquote(segment[0])):
            env.append(segment.pop(0))
        if not segment:
            continue
        change = directory_change(segment)
        if change:
            moves.append(change)
        place = shell_place(segment, reader)
        if place is not None:
            # `bash -c 'git commit ...'` or `pwsh -Command "..."`: the commit is one quoted token, read it too.
            name = Path(segment[place].strip("'\"")).name.lower()
            if name == "eval" and reader is not tokenise:
                # The shell joins eval's words and runs them itself, so a `cd` there stays.
                text = " ".join(segment[place + 1:])
                inner = read_shell(text, reader)
                if inner is None:
                    if might_skip(text):
                        raise Unreadable(text)
                    continue
                found += commits(inner, sub, reader, moves, doubts)
                continue
            for token in segment[place + 1:]:
                if getattr(token, "quoted", False):
                    text = str(token)  # shell_words() has already removed the quotes
                elif token[:1] not in "'\"" or len(token) < 2 or token[-1] != token[0]:
                    continue
                else:
                    text = token[1:-1]  # exactly one pair of quotes
                within = reader
                if reader is not tokenise and name in WINDOWS_SHELLS:
                    within = functools.partial(shell_words, escape="`")  # `\` is part of a path there
                inner = read_shell(text, within)
                if inner is None:
                    if might_skip(text):
                        raise Unreadable(text)
                    continue
                found += commits(inner, sub, within, list(moves), doubts)
            continue
        # git need not come first: `command git commit`, `env X=1 git commit`, `{ git commit; }`.
        # Every bare git token counts; reading a non-commit as a commit only costs a scan.
        for start, token in enumerate(segment):
            if Path(unquote(token)).name.lower() not in ("git", "git.exe"):
                continue
            rest = segment[start + 1:]
            i = 0
            while i < len(rest):
                option = rest[i]
                if not option.startswith("-"):
                    break
                if option in GIT_OPTS_WITH_VALUE:
                    i += 2
                    continue
                i += 1
            if i < len(rest) and rest[i] == sub:
                invocation = Invocation(env + segment[:start] + rest)
                invocation.moves = tuple(moves)
                found.append(invocation)
    return found


ASSIGNMENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*\+?=")


def skips_hooks(tokens: list[str], sub: str) -> bool:
    """True when this commit or push would not run the hooks in .githooks/.

    Git accepts any unambiguous prefix of a long option (`--no-ver`), short options in a
    cluster (`-nm` on commit), a config override for core.hooksPath, and GIT_* environment
    overrides that point git somewhere else. All of them count.
    """
    for i, raw in enumerate(tokens):
        token = unquote(raw)
        if re.match(r"GIT_[A-Za-z0-9_]*\+?=", token, re.I):
            return True
        name = token.split("=", 1)[0]
        if len(name) >= len("--no-v") and "--no-verify".startswith(name):
            return True
        if name == "--config-env":
            return True
        if token == "-c" and i + 1 < len(tokens) and unquote(tokens[i + 1]).lower().startswith("core.hookspath"):
            return True
        if token.lower().startswith("-ccore.hookspath"):
            return True
        if sub == "commit" and token.startswith("-") and not token.startswith("--"):
            # Walk the cluster as git does: `-nm x` skips the hooks, `-mn` is the message "n".
            for letter in token[1:]:
                if letter == "n":
                    return True
                if letter in COMMIT_SHORT_WITH_VALUE or not letter.isalpha():
                    break
    return False


# Short commit options that take a value; the rest of a cluster after one of these is that value.
COMMIT_SHORT_WITH_VALUE = set("mFcCtSu")


def hooks_off(root: Path) -> bool:
    """True when this repo ships git hooks in .githooks/ but git is not pointed at them.

    That covers a fresh clone where hooksPath was never set and a `git config core.hooksPath ...`
    run earlier, which no reading of this one command could see.
    """
    top = git(root, "rev-parse", "--show-toplevel")
    if top is None:
        return True  # cannot tell where the repo starts: treat the hooks as off
    top_dir = Path(top.decode().strip())
    if not (top_dir / ".githooks" / "pre-commit").is_file():
        return False
    configured = git(top_dir, "config", "--get", "core.hooksPath")
    if configured is None:
        return True
    value = configured.decode().strip()
    if same_folder(value, top_dir / ".githooks", top_dir):
        return False
    # A linked worktree: --show-toplevel is the worktree, so an absolute path to the main checkout's
    # .githooks reads as another folder. It is the same hooks, so accept it (and only it).
    main = main_checkout(top_dir)
    if (main is not None and (main / ".githooks" / "pre-commit").is_file()
            and same_folder(value, main / ".githooks", top_dir)):
        return False
    return True


def main_checkout(top_dir: Path) -> Path | None:
    """The main checkout's folder when `top_dir` is a linked worktree, else None."""
    git_dir = git(top_dir, "rev-parse", "--git-dir")
    common = git(top_dir, "rev-parse", "--git-common-dir")
    if git_dir is None or common is None:
        return None
    resolve = lambda raw: Path(os.path.normcase(os.path.abspath(top_dir / raw.decode().strip())))  # noqa: E731
    git_dir_path, common_path = resolve(git_dir), resolve(common)
    if git_dir_path == common_path or common_path.name.lower() != ".git":
        return None
    return common_path.parent


def same_folder(configured: str, hooks_dir: Path, top_dir: Path) -> bool:
    """True when the configured hooks path, read as git reads it (a relative one starts at the repo top),
    is exactly this repo's own .githooks folder. Separators, case (Windows) and a trailing slash do not
    matter; unset, empty, another folder and a path outside the repo do not match."""
    if not configured:
        return False
    given = Path(configured)
    if not given.is_absolute():
        given = top_dir / given
    norm = lambda p: os.path.normcase(os.path.normpath(os.path.abspath(str(p))))  # noqa: E731
    return norm(given) == norm(hooks_dir)


CONFIG_READ_MODIFIERS = {"--local", "--global", "--system", "--worktree", "--show-origin", "--show-scope",
                         "--includes", "--null", "-z", "--name-only"}
# Read actions, with how many positionals each takes. The `get` subcommand is handled by its place.
CONFIG_READ_ACTIONS = {"--get": 1, "--get-all": 1, "--get-regexp": 1, "-l": 0, "--list": 0}
CONFIG_NAME = re.compile(r"[A-Za-z0-9_.\-^\\*+?\[\]|]+\$?")
# A `-C` folder with nothing the shell could expand into further arguments.
CONFIG_DIR = re.compile(r"[\w./:\\ ~-]+")


def is_pure_config_read(tokens: list[str]) -> bool:
    """True only for `git [-C <dir>]... config <read>`: a strict whitelist. `commits()` hands over the
    tokens without the `git` word itself, so a prefix (env assignment, `-c` override, another git option),
    a write, a value argument, a redirect or anything else unlisted is not a read."""
    i = 0
    while i + 1 < len(tokens) and tokens[i] == "-C":
        if not CONFIG_DIR.fullmatch(unquote(tokens[i + 1])):
            return False
        i += 2
    rest = [unquote(t) for t in tokens[i:]]
    if rest[:1] != ["config"]:
        return False
    wanted: list[int] = []  # one entry per read action
    names: list[str] = []
    for place, token in enumerate(rest[1:]):
        if token == "get" and place == 0:
            wanted.append(1)
        elif token in CONFIG_READ_ACTIONS:
            wanted.append(CONFIG_READ_ACTIONS[token])
        elif token not in CONFIG_READ_MODIFIERS:
            if token.startswith("-") or not CONFIG_NAME.fullmatch(token):
                return False
            names.append(token)
    return wanted == [len(names)]


def unquote(token: str) -> str:
    return token.strip("'\"")


# Under these, `/c/x` does not mean drive C.
WINDOWS_SHELLS = {"pwsh", "pwsh.exe", "powershell", "powershell.exe", "cmd", "cmd.exe"}


def names_windows_shell(tokens: list[str]) -> bool:
    """True when PowerShell or cmd is named in the command, also inside a quoted shell-wrapped one."""
    names = {Path(unquote(t)).name.lower() for t in tokens}
    if names & WINDOWS_SHELLS:
        return True
    return bool(names & SHELLS) and any(
        names_windows_shell(tokenise(t[1:-1]) or []) for t in tokens if t[:1] in ("'", '"') and len(t) > 2)


def from_git_bash(path: str) -> str:
    """Git Bash's `/c/x` (or bare `/c`) as `C:/x`."""
    drive = re.fullmatch(r"/([A-Za-z])(/.*)?", path)
    return f"{drive[1].upper()}:{drive[2] or '/'}" if drive else path


def repo_for(tokens: list[str], cwd: Path, msys: bool) -> Path:
    """Where the commit will run: `-C <dir>` if given, otherwise the tool's directory.
    With `msys`, a Git Bash drive path is read as the Windows one."""
    read = from_git_bash if msys else str
    for i, token in enumerate(tokens):
        if token == "-C" and i + 1 < len(tokens):
            given = Path(read(unquote(tokens[i + 1])))
            return given if given.is_absolute() else (cwd / given)
        if token.startswith("--git-dir="):
            return Path(read(unquote(token.split("=", 1)[1]))).parent
    return cwd


def sweeps_tracked(tokens: list[str]) -> bool:
    """True when the commit stages tracked files itself, i.e. carries -a / --all."""
    for token in tokens:
        if token in ("--all", "--patch"):
            return True
        if token.startswith("--"):
            continue
        if token.startswith("-") and "a" in token[1:]:
            return True
    return False


def changed(root: Path, dash_a: bool) -> list[str] | None:
    """The paths this commit will write. None when git could not say.

    `-z` keeps names raw. Without it git quotes unusual names (a name with an accent comes
    back as an escaped, quoted string), the quoted name cannot be read back, and the file
    would be skipped unchecked.
    """
    staged = git(root, "diff", "--cached", "--name-only", "-z", "--diff-filter=d")
    if staged is None:
        return None
    paths = [p for p in staged.decode("utf-8", "surrogateescape").split("\0") if p]
    if dash_a:
        unstaged = git(root, "diff", "--name-only", "-z", "--diff-filter=d")
        if unstaged is None:
            return None
        paths += [p for p in unstaged.decode("utf-8", "surrogateescape").split("\0") if p]
    return sorted(set(paths))


def content(root: Path, path: str, dash_a: bool) -> bytes | None:
    """What will land in the commit for `path`: the working copy under -a, else the index."""
    if dash_a:
        try:
            with open(root / path, "rb") as handle:
                return handle.read(MAX_SCAN + 1)
        except OSError:
            pass
    return git(root, "show", f":{path}")


def refuse(reasons: list[str]) -> int:
    print("Refusing this commit: a staged file looks like a credential.\n", file=sys.stderr)
    for reason in reasons:
        print(f"  {reason}", file=sys.stderr)
    print(
        "\nA credential in git history is not undone by a later commit - it stays in every clone "
        "and every backup of the repo. Unstage it (`git restore --staged <file>`), confirm it is "
        "covered by .gitignore, and rotate the credential if it ever left this machine.\n"
        "If this is a false positive, say so to the owner and let them decide; do not work around this hook.",
        file=sys.stderr,
    )
    return 2


def stopped(why: str) -> int:
    """The guard itself could not do its job: stop the command rather than wave it through (exit 2)."""
    print(f"The commit guard stopped this command: {why}. Tell the owner; do not work around the hook.",
          file=sys.stderr)
    return 2


def powershell_overrides(words: list[str]) -> list[str]:
    """`$env:GIT_DIR = x` with spaces round the `=`, and `Set-Item Env:GIT_DIR x`."""
    sets = any(w.lower() in ("set-item", "si", "new-item", "ni", "set-content") for w in words)
    drive = any(re.fullmatch(r"env:[\\/]?", w, re.I) for w in words)  # `-Path Env: -Name GIT_DIR`
    found = []
    for word, following in zip(words, words[1:] + [""]):
        if (re.fullmatch(r"\$\{?env:GIT_(CONFIG|DIR|COMMON_DIR)\w*\}?", word, re.I)
                and following.startswith(("=", "+="))):
            found.append(word)
        elif sets and re.match(r"env:[\\/]?GIT_(CONFIG|DIR|COMMON_DIR)", word, re.I):
            found.append(word)
        elif sets and drive and re.match(r"GIT_(CONFIG|DIR|COMMON_DIR)", word, re.I):
            found.append(word)
    return found


def main() -> int:
    try:
        event = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError):
        return stopped("its input could not be read")

    command = (event.get("tool_input") or {}).get("command") or ""
    tokens = tokenise(command)
    if tokens is None:
        # Unbalanced quotes. If it could commit or skip the hooks, stop it: a command this hook
        # cannot read is a command it cannot clear.
        if might_skip(command):
            return refuse(["this command could not be parsed, so what it would commit is unknown"])
        return 0

    escape = "`" if event.get("tool_name") == "PowerShell" else "\\"
    reader = functools.partial(shell_words, escape=escape)
    words = read_shell(command, reader)
    if words is None and might_skip(command):
        return refuse(["this command could not be parsed, so what it would commit is unknown"])
    try:
        invocations = commits(tokens)
        pushes = commits(tokens, "push")
        configs = commits(tokens, "config")
        doubts: list = []  # marked when a folder change in the shell reading may not run
        read_commits = commits(words or [], "commit", reader, doubts=doubts)
        read_pushes = commits(words or [], "push", reader, doubts=doubts)
        read_configs = commits(words or [], "config", reader)
    except Unreadable:
        return refuse(["a shell-wrapped command mentions a commit but could not be parsed"])

    # Skipping the git hooks in .githooks/ (the real guard) is for the owner to decide, never Claude.
    skipping = [t for t in invocations + read_commits if skips_hooks(t, "commit")]
    skipping += [t for t in pushes + read_pushes if skips_hooks(t, "push")]
    # `git config core.hooksPath x && git commit`: the change lands after hooks_off() looks.
    # A pure read (`git config --get core.hooksPath`) changes nothing and is let through.
    skipping += [t for t in configs
                 if any("hookspath" in unquote(x).lower() for x in t) and not is_pure_config_read(t)]
    skipping += [t for t in read_configs
                 if any("hookspath" in x.lower() for x in t) and not is_pure_config_read(t)]
    # `export GIT_DIR=x; git commit`: the override sits in a command of its own.
    if read_commits + read_pushes:
        skipping += [w for w in words or [] if re.match(r"(\$env:)?GIT_(CONFIG|DIR|COMMON_DIR)\w*\+?=", w, re.I)]
        skipping += powershell_overrides(words or [])
    if skipping:
        return stopped("it skips the git hooks (--no-verify, a hooksPath override or a GIT_* setting), "
                       "and only the owner may decide to do that")

    cwd = Path(event.get("cwd") or Path.cwd())
    # MSYS_NO_PATHCONV and MSYS2_ARG_CONV_EXCL stop Git Bash converting paths, so then neither does this.
    msys = (sys.platform == "win32" and event.get("tool_name") != "PowerShell" and not names_windows_shell(tokens)
            and not re.search(r"\bMSYS(_NO_PATHCONV|2_ARG_CONV_EXCL)=", command))
    # Every folder either reading says git may run in is checked.
    committing = [(repo_for(t, cwd, msys), sweeps_tracked(t)) for t in invocations]
    # A token with a space is a message, not a flag.
    committing += [(folder_for(t, "commit", cwd, msys), sweeps_tracked([x for x in t if " " not in x]))
                   for t in read_commits]
    pushing = [repo_for(t, cwd, msys) for t in pushes]
    pushing += [folder_for(t, "push", cwd, msys) for t in read_pushes]
    # Where a `cd` may not happen (`false && cd x`, a pipeline, a branch, a function body), every repository
    # along the chain of folder changes must have its hooks on too.
    if "`" in command or doubts:
        for sub, found in (("commit", read_commits), ("push", read_pushes)):
            for t in found:
                for count in range(len(t.moves) + 1):
                    earlier = Invocation(t)
                    earlier.moves = t.moves[:count]
                    root = folder_for(earlier, sub, cwd, msys)
                    if root.is_dir() and git(root, "rev-parse", "--show-toplevel") is not None and hooks_off(root):
                        return stopped(f"git may run in {root}, which is not using the hooks in .githooks/. "
                                       "Run the commit from its own folder, in a command of its own")
    for root in [root for root, _ in committing] + pushing:
        if not root.is_dir():
            return stopped(f"it cannot tell which folder git would run in ({root} is not a folder). "
                           "Give the folder as a plain path that already exists")
        if hooks_off(root):
            return stopped(f"git in {root} is not using the hooks in .githooks/. Ask the owner to run "
                           "`git config core.hooksPath .githooks` themselves in a terminal outside Claude Code "
                           "(PowerShell or cmd in that folder); sessions may not run it. Then try again")
    if not committing:
        return 0

    findings: list[str] = []

    for root, dash_a in dict.fromkeys(committing):
        if not (root / ".git").exists() and git(root, "rev-parse", "--git-dir") is None:
            return refuse([f"{root} is not a git repository this hook can read"])

        paths = changed(root, dash_a)
        if paths is None:
            return refuse([f"git could not say what {root} would commit"])

        findings += scan(paths, lambda path, r=root, a=dash_a: content(r, path, a))

    if not findings:
        return 0
    return refuse(list(dict.fromkeys(findings)))


def scan(paths: list[str], read, where: str = "") -> list[str]:
    """Every reason to refuse these paths. `read(path)` gives a file's bytes, or None if it
    cannot. A file that cannot be read is a reason to refuse too."""
    findings: list[str] = []
    for path in paths:
        for label, rule in PATH_RULES:
            if rule.search(path):
                findings.append(f"{where}{path}  <- path looks like a {label}")
                break

    for path in paths:
        blob = read(path)
        if blob is None:
            findings.append(f"{where}{path}  <- could not be read, so it could not be checked")
            continue
        if len(blob) > MAX_SCAN:
            findings.append(f"{where}{path}  <- too large to check for credentials")
            continue
        for label, rule in CONTENT_RULES:
            if rule.search(blob):
                findings.append(f"{where}{path}  <- content matches {label}")
                break
        else:
            if has_service_role_jwt(blob):
                findings.append(f"{where}{path}  <- content holds a Supabase service-role key")
    return findings


def staged_mode() -> int:
    """git pre-commit: check the index of the repository git is running in."""
    root = Path.cwd()
    paths = changed(root, dash_a=False)
    if paths is None:
        return stopped("git could not say what this commit would write")
    findings = scan(paths, lambda path: content(root, path, False))
    return refuse(findings) if findings else 0


ZERO = re.compile(r"^0+$")


def pushed_mode() -> int:
    """git pre-push: check every commit about to leave this machine.

    Catches what pre-commit cannot see: a rebase that never runs pre-commit, and a commit
    made with --no-verify. Git sends one line per ref on stdin:
    `<local ref> <local sha> <remote ref> <remote sha>`.
    """
    root = Path.cwd()
    findings: list[str] = []
    for line in sys.stdin.read().splitlines():
        parts = line.split()
        if len(parts) != 4:
            continue
        _, local, _, remote = parts
        if ZERO.match(local):
            continue  # deleting a remote branch sends nothing
        span = [local, "--not", "--remotes"] if ZERO.match(remote) else [f"{remote}..{local}"]
        listed = git(root, "rev-list", *span)
        if listed is None:
            return stopped(f"git could not list the commits being pushed ({line.strip()}); try `git fetch` first")
        for sha in listed.decode().split():
            # `-m` lists a merge commit's files against each parent; without it a merge shows
            # nothing, and a key added while resolving a conflict would go unread.
            names = git(root, "diff-tree", "-r", "-m", "--root", "--no-commit-id", "--name-only", "-z",
                        "--diff-filter=d", sha)
            if names is None:
                return stopped(f"git could not list the files in commit {sha[:12]}")
            paths = sorted({n for n in names.decode("utf-8", "surrogateescape").split("\0") if n})
            findings += scan(paths, lambda path, c=sha: git(root, "show", f"{c}:{path}"), f"{sha[:12]} ")
    if not findings:
        return 0
    print("Refusing this push: a commit in it holds what looks like a credential.\n", file=sys.stderr)
    for finding in findings:
        print(f"  {finding}", file=sys.stderr)
    print("\nThe commit has to be rewritten before it is pushed, and the credential rotated if it ever "
          "left this machine. Tell the owner; do not work around the hook.", file=sys.stderr)
    return 2


MODES = {"--staged": staged_mode, "--pushed": pushed_mode}

if __name__ == "__main__":
    try:
        mode = MODES.get(sys.argv[1]) if len(sys.argv) == 2 else None
        sys.exit(mode() if mode else main())
    except Exception as exc:  # noqa: BLE001 - any fault in the guard blocks; exit 1 would let the command run
        sys.exit(stopped(f"the guard failed ({type(exc).__name__})"))
