"""Import zsh or bash history into Atuin without the commands its filters reject.

`atuin import` skips history_filter and secrets_filter (Atuin 18.25.1), so this
asks Atuin's own filter about each entry, imports only the accepted ones, and
prints counts, never commands. The original history file is only read. It
refuses Atuin versions missing from VALIDATED_ATUIN.

    python3 -I ~/dotfiles/config/atuin/import-filtered.py zsh|bash [--dry-run]
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import tempfile
import uuid

# Atuin versions test_import_filtered.py has passed on. Import refuses any
# other, because the safety here depends on how that release parses history
# files and applies its filters.
VALIDATED_ATUIN = {"18.25.1"}

ZSH_PREFIX = re.compile(rb"^: [^:\n]*:[^;\n]*;")
BASH_TIME = re.compile(rb"^#\d+$")


def history_lines(data: bytes) -> list[bytes]:
    # Like Atuin: split on \n only, and drop a last line that has none.
    return [line + b"\n" for line in data.split(b"\n")[:-1]]


def split_zsh(data: bytes) -> list[list[bytes]]:
    # An entry ends at the first line that does not end in a backslash.
    entries: list[list[bytes]] = []
    current: list[bytes] = []
    for line in history_lines(data):
        current.append(line)
        if not line.endswith(b"\\\n"):
            entries.append(current)
            current = []
    return entries


def split_bash(data: bytes) -> list[list[bytes]]:
    # Every line is its own command; a "#<seconds>" line stamps the next one.
    entries: list[list[bytes]] = []
    stamp: list[bytes] = []
    for line in history_lines(data):
        if BASH_TIME.match(line[:-1]):
            stamp = [line]
        elif line != b"\n":
            entries.append(stamp + [line])
            stamp = []
    return entries


def unmetafy(raw: bytes) -> bytes:
    # zsh stores bytes >= 0x83 as 0x83 followed by the byte xor 32.
    out, it = bytearray(), iter(raw)
    for b in it:
        out.append((next(it, 0) ^ 32) if b == 0x83 else b)
    return bytes(out)


def command_text(shell: str, entry: list[bytes]) -> str:
    if shell == "bash":
        return entry[-1][:-1].decode("utf-8", "replace")
    raw = b"".join(unmetafy(line[:-2] + b"\n" if line.endswith(b"\\\n") else line[:-1]) for line in entry)
    return ZSH_PREFIX.sub(b"", raw, count=1).rstrip().decode("utf-8", "replace")


def atuin_version(atuin: str) -> str:
    out = subprocess.run([atuin, "--version"], capture_output=True, text=True, timeout=30,
                         stdin=subprocess.DEVNULL)
    words = out.stdout.split()
    return words[1] if out.returncode == 0 and len(words) > 1 and words[0] == "atuin" else "unknown"


class Oracle:
    """Atuin with the user's config and an in-memory store: `history start`
    prints an id only for a command the filters let through."""

    def __init__(self, atuin: str, config: str, scratch: str):
        self.atuin, self.home = atuin, os.path.join(scratch, "oracle")
        os.mkdir(self.home)
        with open(config) as src, open(os.path.join(self.home, "config.toml"), "w") as dst:
            dst.write('db_path = ":memory:"\nrecord_store_path = ":memory:"\n' + src.read())
        self.env = dict(os.environ, ATUIN_HOME=self.home, ATUIN_SESSION=uuid.uuid4().hex)
        self.env.pop("ATUIN_CONFIG_DIR", None)

    def accepts(self, command: str) -> bool:
        try:
            out = subprocess.run([self.atuin, "history", "start", "--", command], env=self.env,
                                 cwd=self.home, capture_output=True, text=True, timeout=30)
        except subprocess.TimeoutExpired:
            # The default message repeats the command, which may hold a secret.
            raise RuntimeError("atuin history start timed out; nothing imported") from None
        return out.returncode == 0 and bool(out.stdout.strip())


def atuin_env(home: str | None) -> dict[str, str]:
    env = dict(os.environ, ATUIN_SESSION=uuid.uuid4().hex)
    if home:
        env["ATUIN_HOME"] = home
        env.pop("ATUIN_CONFIG_DIR", None)
    return env


def main() -> int:
    shell = sys.argv[1] if len(sys.argv) > 1 else ""
    if shell not in ("zsh", "bash"):
        sys.exit(__doc__)
    dry_run = "--dry-run" in sys.argv
    atuin = shutil.which("atuin") or sys.exit("atuin is not on PATH")
    version = atuin_version(atuin)
    if version not in VALIDATED_ATUIN:
        sys.exit(f"atuin {version} has not passed test_import_filtered.py; nothing imported. "
                 "Run that test, then add the version to VALIDATED_ATUIN.")
    histfile = os.environ.get("HISTFILE") or os.path.expanduser(
        "~/.zsh_history" if shell == "zsh" else "~/.bash_history")
    home = os.environ.get("ATUIN_HOME") or os.path.expanduser("~/.atuin")
    config = os.path.join(os.environ.get("ATUIN_CONFIG_DIR") or home, "config.toml")
    if not os.path.isfile(config):
        sys.exit(f"no Atuin config at {config}; link it before importing")

    with open(histfile, "rb") as f:
        entries = (split_zsh if shell == "zsh" else split_bash)(f.read())

    scratch = tempfile.mkdtemp(prefix="atuin-import-")  # mode 0700
    try:
        oracle = Oracle(atuin, config, scratch)
        kept = [e for e in entries if oracle.accepts(command_text(shell, e))]
        filtered = os.path.join(scratch, "history")
        with open(filtered, "wb") as f:
            for entry in kept:
                f.write(b"".join(entry))

        # Import into a throwaway store first and recheck every stored row,
        # so nothing the filters reject can reach the real store.
        check_home = os.path.join(scratch, "check")
        os.mkdir(check_home)
        shutil.copy(config, os.path.join(check_home, "config.toml"))
        def run(home_dir: str | None, *args: str) -> subprocess.CompletedProcess[str]:
            return subprocess.run([atuin, *args], env=dict(atuin_env(home_dir), HISTFILE=filtered),
                                  capture_output=True, text=True, check=True, stdin=subprocess.DEVNULL)

        run(check_home, "import", shell)
        rows = run(check_home, "history", "list", "--cmd-only", "--print0").stdout.split("\0")
        rows = [r for r in rows if r]
        rejected = sum(not oracle.accepts(r) for r in rows)

        print(f"{shell}: {len(entries)} entries read, {len(kept)} kept, "
              f"{len(entries) - len(kept)} excluded, {len(rows)} rows in check store, "
              f"{rejected} rejected on recheck")
        if rejected:
            print("recheck failed; nothing imported", file=sys.stderr)
            return 1
        if dry_run:
            return 0
        run(os.environ.get("ATUIN_HOME"), "import", shell)
        print(f"{shell}: imported {len(rows)} rows into {home}")
        return 0
    finally:
        shutil.rmtree(scratch)


if __name__ == "__main__":
    sys.exit(main())
