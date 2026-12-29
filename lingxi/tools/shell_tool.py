"""run_command — run a shell command inside a sandbox, and read what it printed.

Hermes calls this its Terminal tool. The hard part was never the subprocess; it
was the surface around it, so that is what this file is mostly made of:

  JAIL      every command STARTS inside ``$LINGXI_HOME/sandbox`` (created 0700).
            ``cwd`` is resolved under it and a path that escapes is refused —
            no absolute paths, no ``..``, no symlink that leaves the jail.
            Inside the command string, ``cd ..`` / ``pushd`` / drive letters are
            refused too — but say it honestly: this tier is a POLICY around a
            normal process. A determined command can still step out, because
            Windows confinement needs a container or an AppContainer token. The
            docker backend below is the only wall that is actually a wall.
  ENV       the child gets PATH, PATHEXT, SYSTEMROOT, TEMP/TMP, LANG and HOME
            pointed AT the sandbox. Everything else — every API key in .env —
            is dropped, so ``echo $ANTHROPIC_API_KEY`` prints nothing.
  NETWORK   off by default. Commands that reach outside (curl, wget, ssh, git
            push, pip install, npm i, docker pull …) are refused unless the
            caller passes allow_network. This is a policy, not a kernel wall;
            when a container backend is available the wall becomes real.
  LIMITS    a hard timeout (default 20 s, max 120 s) and an 8 000-character
            output cap, with the truncation stated rather than silently cut.
  DENY      a small list of commands nothing good comes from (rm -rf /, mkfs,
            diskpart, shutdown, fork bombs, piping a download into a shell).
            Refusals explain why and what to do instead.

Two backends, picked automatically:

  docker   if ``LINGXI_SHELL_DOCKER=1`` and the docker CLI works, the command
           runs in ``--network none --read-only`` with only the sandbox mounted.
           That is a real sandbox: no home directory to reach, no network.
  local    otherwise, the jail + env scrub + limits above, running as you.

The tool is opt-in (LINGXI_SHELL_TOOL=1): every registered tool ships in every
prompt, and a terminal is a capability a person should ask for.
"""

from __future__ import annotations

import os
import platform
import re
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

from lingxi.tools.registry import Tool, ToolOutput

MAX_OUTPUT = 8000
DEFAULT_TIMEOUT = 20
MAX_TIMEOUT = 120

DENY = [
    (r"\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+/(\s|$)", "delete the filesystem root"),
    (r"\bmkfs(\.\w+)?\b", "format a filesystem"),
    (r"\bdd\b.*\bof=/dev/", "write raw bytes to a device"),
    (r":\s*\(\s*\)\s*\{.*\}\s*;?\s*:", "fork-bomb the machine"),
    (r"\bdiskpart\b", "repartition a disk"),
    (r"\bformat\s+[a-zA-Z]:", "format a drive"),
    (r"\bshutdown\b|\breboot\b|\bhalt\b", "shut the machine down"),
    (r"\breg\s+delete\s+HKLM", "delete a machine-wide registry key"),
    (r"\b(vssadmin|cipher\s+/w)\b", "wipe free space"),
    (r"\btakeown\b|\bicacls\b.*\bgrant\b", "take ownership of system files"),
    (r"(curl|wget|iwr|invoke-webrequest)[^|]*\|\s*(ba|z|da)?sh\b", "pipe a download into a shell"),
    (r"\bpowershell(\.exe)?\b.*\s-(enc|encodedcommand)\b", "run an encoded PowerShell payload"),
    (r"\bchmod\s+(-R\s+)?777\s+/(\s|$)", "make the filesystem world-writable"),
]

# The box is a STARTING directory, not a kernel wall: on Windows a child can
# still `cd ..` its way out, because confinement needs a container or an
# AppContainer token, not an env var. These patterns refuse the obvious exits so
# the common accident cannot happen, and the tool description says plainly that
# the wall is the docker backend, not this list.

NETWORK = re.compile(
    r"\b(curl|wget|ssh|scp|sftp|ftp|nc|ncat|telnet|ping|dig|nslookup|gh|aws|gcloud|az)\b"
    r"|\bgit\s+(push|pull|fetch|clone|remote)\b"
    r"|\b(pip|pip3|npm|pnpm|yarn|uv|poetry|conda)\s+(install|add|sync|update|upgrade)\b"
    r"|\bdocker\s+(pull|push|run|build)\b"
    r"|\bhttps?://",
    re.IGNORECASE,
)


@dataclass
class Result:
    ok: bool
    text: str


def sandbox_dir(home: Path) -> Path:
    box = home / "sandbox"
    box.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(box, 0o700)
    except OSError:   # Windows has no 0700; the ACL is the user's own profile
        pass
    return box


def _jail(box: Path, cwd: str | None) -> Path:
    """The directory the command runs in — always inside the box."""
    if not cwd:
        return box
    candidate = Path(cwd)
    if candidate.is_absolute():
        raise ValueError("cwd is relative to the sandbox — absolute paths are refused")
    target = (box / candidate).resolve()
    real_box = box.resolve()
    if target != real_box and real_box not in target.parents:
        raise ValueError(f"cwd escapes the sandbox: {cwd}")
    if not target.is_dir():
        raise ValueError(f"no such directory in the sandbox: {cwd}")
    return target


def _child_env(box: Path) -> dict[str, str]:
    keep = ("PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC",
            "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "TERM", "NUMBER_OF_PROCESSORS")
    env = {k: v for k, v in os.environ.items() if k in keep}
    env["HOME"] = str(box)
    env["USERPROFILE"] = str(box)
    env["TMPDIR"] = str(box / ".tmp")
    env["TEMP"] = str(box / ".tmp")
    env["TMP"] = str(box / ".tmp")
    env["LINGXI_SANDBOX"] = str(box)
    (box / ".tmp").mkdir(exist_ok=True)
    return env


def _docker_available() -> bool:
    if os.getenv("LINGXI_SHELL_DOCKER", "") not in ("1", "true", "yes"):
        return False
    return shutil.which("docker") is not None


def _clip(text: str) -> str:
    if len(text) <= MAX_OUTPUT:
        return text
    head = text[:MAX_OUTPUT]
    return head + f"\n… truncated: {len(text) - MAX_OUTPUT} more characters " \
                  f"(raise max_output only by writing a file and reading it back)"


def _shell() -> list[str]:
    if platform.system() == "Windows":
        return [os.environ.get("COMSPEC", "cmd.exe"), "/c"]
    return ["/bin/sh", "-c"]


def _escape_reason(command: str) -> str | None:
    """Why this command leaves the box, or None.

    The box is a STARTING directory, not a kernel wall: on Windows a child can
    still walk out, because confinement needs a container or an AppContainer
    token. So this reads the command the way a shell splits it and refuses the
    exits that actually appear in practice. It is a policy — the tool
    description says so, and the docker backend is the only real wall.
    """
    # Split every compound-command separator, including single &, pipes and
    # newlines. A check that only knows "&&" misses `cd .. & ...`.
    for segment in re.split(r"&&|\|\||[&|\n\r]", command):
        low = segment.strip().strip(chr(34)).strip(chr(39)).strip().lower()
        matched = re.match(r"^(cd|pushd|chdir)(.*)$", low)
        if not matched:
            continue
        rest = matched.group(2)
        if rest and rest[0] not in " \t/\\." + chr(34) + chr(39):
            continue  # `cdrom`, not cd with an argument
        target = rest.strip().strip(chr(34)).strip(chr(39))
        segments = [part for part in re.split(r"[\\/]+", target) if part]
        escapes = (
            not target
            or target in ("-", "..")
            or target.startswith(("~", "/", chr(92), chr(37), "$", "`"))
            or (len(target) > 1 and target[0].isalpha() and target[1] == ":")
            or ".." in segments
        )
        if escapes:
            return ("Refused: this command would leave the sandbox with cd. The sandbox "
                    "is the directory the command starts in, so leaving it means leaving "
                    "the one boundary there is. Work inside it (relative paths), or ask "
                    "the person to move what you need into the sandbox.")
    return None


def run(home: Path, command: str, timeout_s: int = DEFAULT_TIMEOUT,
        cwd: str | None = None, allow_network: bool = False) -> Result:
    command = (command or "").strip()
    if not command:
        return Result(False, "Empty command — nothing ran.")
    if len(command) > 4000:
        return Result(False, "Command is too long (4000 characters max).")

    for pattern, why in DENY:
        if re.search(pattern, command, re.IGNORECASE):
            return Result(False,
                          f"Refused: this command would {why}. It is on the deny list, "
                          "and no flag turns it off. Write a script that does only the part "
                          "you need, or ask the person to run it themselves.")

    if (reason := _escape_reason(command)) is not None:
        return Result(False, reason)

    if NETWORK.search(command) and not allow_network:
        return Result(False,
                      "Refused: this command reaches the network and allow_network was not set. "
                      "Call it again with allow_network=true if the person asked for that, "
                      "or use search_web for a read-only lookup.")

    box = sandbox_dir(home)
    try:
        workdir = _jail(box, cwd)
    except ValueError as exc:
        return Result(False, str(exc))

    timeout_s = max(1, min(int(timeout_s or DEFAULT_TIMEOUT), MAX_TIMEOUT))
    env = _child_env(box)

    if _docker_available():
        argv = ["docker", "run", "--rm", "--network", "none", "--read-only",
                "--tmpfs", "/tmp:rw,size=64m", "-v", f"{box}:/work", "-w",
                "/work" + (f"/{cwd}" if cwd else ""), "alpine:3.20",
                "/bin/sh", "-lc", command]
        use_shell = False
        runner_desc = "docker (network none, read-only root, sandbox mounted at /work)"
    else:
        # A STRING with shell=True, not a list. On Windows Python quotes each
        # list element for CreateProcess, and cmd.exe then re-parses those
        # quotes: a nested `powershell -Command "..."` arrives mangled — the
        # script's `$_` is eaten and cmd just echoes the line back. Passing the
        # command through verbatim is the only way the child sees what the
        # person (or the model) actually wrote.
        argv = command
        use_shell = True
        runner_desc = "local process (env scrubbed, cwd jailed, limits enforced)"

    popen_kwargs = {"cwd": workdir, "env": env, "stdout": subprocess.PIPE,
                    "stderr": subprocess.PIPE, "text": True, "errors": "replace",
                    "shell": use_shell}
    if platform.system() == "Windows":
        popen_kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        popen_kwargs["start_new_session"] = True
    try:
        proc = subprocess.Popen(argv, **popen_kwargs)
    except FileNotFoundError as exc:
        return Result(False, f"Could not start the shell: {exc}")

    try:
        out, err = proc.communicate(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        # Kill the TREE. On Windows the shell is cmd.exe and the real work is a
        # grandchild; killing only cmd.exe leaves it running and holds our pipe
        # open, which is why a 1 s timeout used to take 5 s. taskkill /T is the
        # only reliable tree kill there; POSIX gets a process group.
        if platform.system() == "Windows":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                           capture_output=True, check=False)
        else:
            import signal
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            except OSError:
                proc.kill()
        try:
            proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            pass
        return Result(False, f"Timed out after {timeout_s}s and the whole process tree was "
                             f"killed. Backend: {runner_desc}. Narrow the command or raise "
                             f"timeout_s (max {MAX_TIMEOUT}).")

    out = (out or "").rstrip()
    err = (err or "").rstrip()
    body = []
    if out:
        body.append(out)
    if err:
        body.append(("stderr:\n" if out else "") + err)
    text = "\n".join(body) or "(no output)"
    status = "exit 0" if proc.returncode == 0 else f"exit {proc.returncode}"
    return Result(proc.returncode == 0,
                  f"{status} · {runner_desc}\ncwd: {workdir}\n{_clip(text)}")


def make_tool(home: Path) -> Tool:
    def run_command(command: str, timeout_s: int = DEFAULT_TIMEOUT,
                    cwd: str = "", allow_network: bool = False) -> ToolOutput:
        result = run(home, command, timeout_s=timeout_s, cwd=cwd or None,
                     allow_network=allow_network)
        # `Result.ok` already knows whether the command ran (exit 0) or failed
        # (non-zero exit, refusal, timeout). Keep that verdict instead of
        # making the loop infer success from the first line of output.
        return ToolOutput(text=result.text, ok=result.ok,
                          error=None if result.ok else result.text)

    return Tool(
        name="run_command",
        description=(
            "Run a shell command in Lingxi's sandbox directory and read its output. "
            "The command STARTS in a dedicated folder under the Lingxi home, with every API "
            "key stripped from its environment and no network unless allow_network is true. "
            "Leaving that folder is refused (cd .., pushd, drive letters) — but be precise about "
            "what this is: a policy around a normal process, not a kernel sandbox. With "
            "LINGXI_SHELL_DOCKER=1 it runs in a container (no network, read-only root) and only "
            "then is the boundary enforced by the OS. Use it to inspect files you put there, "
            "run a test, or convert data — not to manage the machine. Commands time out "
            "(20 s default, 120 s max) and output is capped at 8000 characters. "
            "Destructive commands (rm -rf /, mkfs, format, shutdown, piping a download "
            "into a shell) are refused outright."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "command": {"type": "string",
                            "description": "The shell command to run. One command line; "
                                           "use && for a sequence."},
                "timeout_s": {"type": "integer", "minimum": 1, "maximum": MAX_TIMEOUT,
                              "description": "Seconds before the process is killed (default 20)."},
                "cwd": {"type": "string",
                        "description": "Working directory, relative to the sandbox (e.g. \"proj\"). "
                                       "Absolute paths are refused."},
                "allow_network": {"type": "boolean",
                                  "description": "Set true only when the person asked for a "
                                                 "command that reaches the internet."},
            },
            "required": ["command"],
        },
        fn=run_command,
        group="terminal",
        destructive=True,
        open_world=True,
        guidance=("\nUse run_command only for commands inside the sandbox; it is a "
                  "policy-bounded local process, not a kernel sandbox."),
    )
