"""Synthetic regression test for import-filtered.py and Atuin's record filters.

Uses generated histories and fake credentials in a temporary ATUIN_HOME. It
never reads real history, never touches ~/.atuin, and prints test names and
counts only. Run it after every Atuin upgrade; a pass on the installed version
is what allows adding that version to VALIDATED_ATUIN in import-filtered.py.

    python3 -I ~/dotfiles/config/atuin/test_import_filtered.py
"""

from __future__ import annotations

import contextlib
import glob
import importlib.util
import io
import os
import random
import shutil
import stat
import string
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True  # loading import-filtered.py must not leave __pycache__ in dotfiles
HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "import-filtered.py")
spec = importlib.util.spec_from_file_location("import_filtered", SCRIPT)
imp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(imp)

FAKES: list[str] = []  # every generated value; none may reach a store or output


def fake(n: int = 40, alphabet: str = string.ascii_letters + string.digits) -> str:
    value = "".join(random.SystemRandom().choice(alphabet) for _ in range(n))
    FAKES.append(value)
    return value


SAFE = ["ls -la", "git status", 'git commit -m "token handling cleanup"', "env FOO=bar node x.js",
        "pnpm test --filter api"]


def secret_commands() -> dict[str, str]:
    return {
        "openai-key": f"export OPENAI_API_KEY=sk-proj-{fake(48)}",
        "anthropic-key": f"ANTHROPIC_API_KEY=sk-ant-api03-{fake(90)} pi",
        "github-token-bare": f"echo ghp_{fake(36)}",
        "aws-key-bare": f"aws s3 ls # AKIA{fake(16, string.ascii_uppercase + string.digits)}",
        "api-token": f"API_TOKEN={fake()} ./deploy.sh",
        "context-secret": f"CONTEXT_SECRET={fake()} node server.js",
        "admin-secret": f"ADMIN_SECRET={fake()} pnpm admin",
        "mastra-token": f"MASTRA_CLOUD_ACCESS_TOKEN={fake()} mastra deploy",
        "mastra-other": f"MASTRA_PROJECT_KEY={fake()} mastra dev",
        "token-flag": f"tool login --token {fake()}",
        "bearer-header": f'curl -H "Authorization: Bearer {fake()}" https://api.example.test',
        "url-password": f"psql postgres://app:{fake()}@db.example.test/app",
        "posthog-key": f"echo phx_{fake()}",
        "jwt": f"curl -d eyJ{fake(20)}.eyJ{fake(20)}.{fake(20)} https://x.example.test",
        "op-read": f"op read op://Agents/{fake(12)}/credential",
        "op-item-get": f'op item get "{fake(12)}" --fields credential',
        "gh-auth-token": f"gh auth token # {fake(12)}",
        "printenv": f"printenv # {fake(12)}",
        "env-dump": f"env | grep -i key # {fake(12)}",
        "cat-agents-env": f"cat ~/.config/op/agents.env # {fake(12)}",
        "cat-dotenv": f"cat .env # {fake(12)}",
        "railway-variables": f"railway variables # {fake(12)}",
        "admin-cli-env": f"admin-cli env list proj-{fake(12)}",
    }


def metafy(raw: bytes) -> bytes:
    out = bytearray()
    for b in raw:
        out += bytes([0x83, b ^ 32]) if b >= 0x83 else bytes([b])
    return bytes(out)


def zsh_history(secrets: dict[str, str]) -> tuple[bytes, list[str]]:
    lines = [f": {1764600000 + i}:0;{c}\n".encode() for i, c in enumerate(SAFE + list(secrets.values()))]
    lines += [
        b": 1764600100:0;echo one\\\n", b"echo two\n",
        b": 1764600101:0;docker run \\\n", f"  -e API_TOKEN={fake()} img\n".encode(),
        b"uptime\n",  # no prefix after a finished entry: Atuin reads it as its own command
        b": 1764600102:0;" + metafy("echo café ✓".encode()) + b"\n",
        b": 1764600103:0;echo no-newline-at-end",  # Atuin skips an unterminated last line
    ]
    return b"".join(lines), SAFE + ["echo one\necho two", "uptime", "echo café ✓"]


def bash_history(secrets: dict[str, str]) -> tuple[bytes, list[str]]:
    lines = [f"#{1764600000 + i}\n{c}\n".encode() for i, c in enumerate(SAFE + list(secrets.values()))]
    # bash writes a heredoc as one line per row; only the secret line may go.
    lines += [b"#1764600200\n", b"cat <<EOF\n", f"API_TOKEN={fake()}\n".encode(), b"EOF\n", b"\n",
              b"echo no-newline-at-end"]
    return b"".join(lines), SAFE + ["cat <<EOF", "EOF"]


def leaked(*texts: str | bytes) -> int:
    blob = "".join(t.decode("latin1") if isinstance(t, bytes) else t for t in texts)
    return sum(v in blob for v in FAKES)


def store_files(home: str) -> bytes:
    return b"".join(open(f, "rb").read() for f in glob.glob(f"{home}/**/*", recursive=True) if os.path.isfile(f))


def new_store(root: str, name: str) -> str:
    home = os.path.join(root, name)
    os.mkdir(home)
    shutil.copy(os.path.join(HERE, "config.toml"), os.path.join(home, "config.toml"))
    return home


def test_record_filter(atuin: str, root: str) -> None:
    """What the zsh and Pi hooks rely on: `history start` drops secrets."""
    oracle = imp.Oracle(atuin, os.path.join(HERE, "config.toml"), root)
    secrets = secret_commands()
    passed = sorted(label for label, c in secrets.items() if oracle.accepts(c))
    assert not passed, f"history start kept secret commands: {passed}"
    rejected = [c for c in SAFE if not oracle.accepts(c)]
    assert not rejected, f"history start dropped safe commands: {rejected}"
    assert not oracle.accepts(f"docker run \\\n  -e API_TOKEN={fake()} img"), "multiline secret kept"
    print(f"ok record filter: {len(secrets)} secret commands dropped, {len(SAFE)} safe kept")


def test_import(atuin: str, root: str, shell: str) -> None:
    secrets = secret_commands()
    data, expected = (zsh_history if shell == "zsh" else bash_history)(secrets)
    histfile = os.path.join(root, f"{shell}_history")
    with open(histfile, "wb") as f:
        f.write(data)
    home = new_store(root, f"store-{shell}")
    os.environ.update(ATUIN_HOME=home, HISTFILE=histfile)
    sys.argv = ["import-filtered.py", shell]
    out = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
        code = imp.main()
    report = out.getvalue()
    assert code == 0, f"{shell} import exited {code}"
    assert not leaked(report), f"{shell} import output contains a fake value"
    listing = subprocess.run([atuin, "history", "list", "--cmd-only", "--print0"], capture_output=True,
                             text=True, check=True, env=dict(os.environ, ATUIN_SESSION="0" * 32)).stdout
    rows = [r for r in listing.split("\0") if r]
    assert not leaked(store_files(home)), f"{shell} store files contain a fake value"
    unexpected = [r for r in rows if r not in expected]
    assert not unexpected, f"{shell} store has {len(unexpected)} unexpected rows"
    missing = [c for c in expected if c not in rows]
    assert not missing, f"{shell} import dropped safe commands: {missing}"
    assert not glob.glob(os.path.join(root, "atuin-import-*")), f"{shell} import left its scratch folder"
    print(f"ok {shell} import: {report.strip().splitlines()[0]}; store rows match the {len(expected)} safe commands")


def test_version_gate(root: str, shell: str) -> None:
    """An unvalidated atuin must stop the import before any other atuin call."""
    fake_bin = os.path.join(root, "fake-bin")
    log = os.path.join(root, f"fake-atuin-{shell}.log")
    os.makedirs(fake_bin, exist_ok=True)
    stub = os.path.join(fake_bin, "atuin")
    with open(stub, "w") as f:
        f.write('#!/bin/sh\necho "$1" >> "$FAKE_ATUIN_LOG"\n'
                'if [ "$1" = --version ]; then echo "atuin 99.0.0"; else echo 01fakeid; fi\n')
    os.chmod(stub, stat.S_IRWXU)
    home = new_store(root, f"store-gate-{shell}")
    histfile = os.path.join(root, f"{shell}_history")
    env = dict(os.environ, PATH=fake_bin + os.pathsep + os.environ["PATH"], ATUIN_HOME=home, HISTFILE=histfile,
               FAKE_ATUIN_LOG=log)
    out = subprocess.run([sys.executable, "-I", SCRIPT, shell], env=env, capture_output=True, text=True,
                         stdin=subprocess.DEVNULL)
    calls = open(log).read().split()
    assert out.returncode != 0, "import ran on an unvalidated atuin"
    assert calls == ["--version"], f"unvalidated atuin was called with: {calls}"
    assert "has not passed" in out.stderr, "refusal message missing"
    assert not leaked(out.stdout, out.stderr), "refusal output contains a fake value"
    assert os.listdir(home) == ["config.toml"], "unvalidated run created store files"
    print(f"ok version gate ({shell}): atuin 99.0.0 refused, only `atuin --version` ran, store untouched")


def main() -> int:
    atuin = shutil.which("atuin")
    assert atuin, "atuin is not on PATH"
    version = imp.atuin_version(atuin)
    root = tempfile.mkdtemp(prefix="atuin-test-")
    tempfile.tempdir = root  # import-filtered.py's scratch folder lands here, so the test can see it go
    os.environ.pop("ATUIN_CONFIG_DIR", None)
    listed = "listed" if version in imp.VALIDATED_ATUIN else "NOT listed"
    imp.VALIDATED_ATUIN.add(version)  # this run is what validates the installed version
    try:
        test_record_filter(atuin, root)
        for shell in ("zsh", "bash"):
            test_import(atuin, root, shell)
        for shell in ("zsh", "bash"):
            test_version_gate(root, shell)
    except AssertionError as failure:
        print(f"FAIL on atuin {version}: {failure}")
        return 1
    finally:
        tempfile.tempdir = None
        shutil.rmtree(root)
    print(f"all passed on atuin {version} ({listed} in VALIDATED_ATUIN)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
