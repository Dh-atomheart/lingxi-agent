"""`lingxi plugin ...` in the terminal and `/plugin ...` in the dashboard chat
(spec 021 B2, B3). Both call `run()`, which returns what to print.

  lingxi plugin marketplace add <owner/repo[@ref] | folder>
  lingxi plugin marketplace list | remove <name>
  lingxi plugin install <plugin>@<marketplace>
  lingxi plugin list
  lingxi plugin update | remove | enable | disable <plugin>[@<marketplace>]

An install or update is staged and hashed before it is shown. The person
approves one plan (one release digest) and activation switches to that immutable
copy. The dashboard sends `/plugin ... --yes <plan>:<digest>` for the plan it
displayed; a digest alone is accepted only when it names one pending plan. A
new content digest always needs a fresh preview, never a blanket --yes. Plugins
load when Lingxi next starts, and a running session keeps its generation.
"""

from __future__ import annotations

import difflib
import hashlib
import json
import re
import secrets
import sys
import time
from collections.abc import Callable
from pathlib import Path

from lingxi.plugins import manifest, marketplace, store
from lingxi.plugins.marketplace import MarketplaceError

HOSTED_REFUSAL = ("Plugins are not available on hosted Lingxi. A hosted container's servers "
                  "and memory are set up when you sign in.")

USAGE = __doc__.split("\n\n")[1]


def preview(plugin: manifest.Plugin, market: str, *, include_skills: bool = True) -> str:
    """What the plugin brings, for the person to read before it is activated."""
    lines = [f"{plugin.name} {plugin.version}".strip() + f" from {market}"]
    if plugin.description:
        lines.append(plugin.description)
    if plugin.servers:
        lines.append("MCP servers Lingxi connects to when it starts:")
        for server in plugin.servers:
            if server.get("url"):
                how = ("signs in in your browser" if server.get("oauth")
                       else "uses the key in $" + server["auth_env"] if server.get("auth_env")
                       else "sends the plugin's own header")
                lines.append(f"  {server['name']}  {server['url']}  ({how})")
            else:
                program = " ".join([server.get("command", ""), *server.get("args", [])])
                lines.append(f"  {server['name']}  runs a program on this machine: {program}")
    for reason in plugin.refused:
        lines.append(f"  not connected: {reason}")
    if plugin.hooks:
        lines.append("Hooks, each a call to one of the servers above:")
        for event, hooks in plugin.hooks.items():
            for hook in hooks:
                lines.append(f"  {event}: {hook.get('server', '?')} {hook.get('tool', '?')}"
                             + ("" if hook.get("type") == "mcp_tool" else
                                f" (type {hook.get('type')!r}, which Lingxi does not run)"))
    elif plugin.hooks_skipped:
        lines.append("Hooks: skipped. This plugin has no .lingxi-plugin manifest, and its hooks "
                     "are written for Claude Code.")
    skills = sorted(plugin.skills_dir.rglob("SKILL.md")) if plugin.skills_dir else []
    if skills:
        lines.append("Skills: " + ", ".join(p.parent.name for p in skills))
        if include_skills:
            lines.append("Skill instructions supplied to the model:")
            for path in skills:
                try:
                    relative = path.relative_to(plugin.root).as_posix()
                    body = path.read_text(encoding="utf-8")
                except (OSError, ValueError, UnicodeError):
                    continue
                lines.extend(["", f"--- {relative} ---", body.rstrip()])
    return "\n".join(lines)


def digest(folder: Path) -> str:
    """Full SHA-256 of every installable byte in the folder."""
    return store.release_digest(folder)


def _manifest_digest(plugin: manifest.Plugin) -> str:
    """Digest of the parsed interfaces and every skill instruction file."""
    skills = {}
    raw = {}
    if plugin.skills_dir:
        for relative, path in store.release_files(plugin.root):
            if Path(relative).is_relative_to(plugin.skills_dir.relative_to(plugin.root)):
                skills[relative] = hashlib.sha256(path.read_bytes()).hexdigest()
    for relative in (".lingxi-plugin/plugin.json", ".claude-plugin/plugin.json", ".mcp.json"):
        path = plugin.root / relative
        if path.is_file():
            raw[relative] = hashlib.sha256(path.read_bytes()).hexdigest()
    payload = {"name": plugin.name, "version": plugin.version, "kind": plugin.kind,
               "servers": plugin.servers, "refused": plugin.refused, "hooks": plugin.hooks,
               "skills": skills, "raw_manifests": raw}
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def _file_digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def changes(old_root: Path | None, new_root: Path) -> str:
    """The complete list of installable changes, with text diffs."""
    old = {name: path for name, path in store.release_files(old_root)} if old_root else {}
    new = {name: path for name, path in store.release_files(new_root)}
    added = sorted(set(new) - set(old))
    removed = sorted(set(old) - set(new))
    changed = sorted(name for name in set(old) & set(new)
                     if _file_digest(old[name]) != _file_digest(new[name]))
    if not (added or removed or changed):
        return "Installable content is unchanged."
    lines = ["Installable content changes:"]
    lines += [f"  + {name}" for name in added]
    lines += [f"  - {name}" for name in removed]
    lines += [f"  ~ {name}" for name in changed]
    for name in sorted(added + removed + changed):
        before = old.get(name, Path()).read_bytes() if name in old else b""
        after = new.get(name, Path()).read_bytes() if name in new else b""
        try:
            before_text = before.decode("utf-8")
            after_text = after.decode("utf-8")
        except UnicodeDecodeError:
            lines.append(f"Binary {name}: {_file_digest(old[name])[:16] if name in old else 'new'} "
                         f"-> {_file_digest(new[name])[:16] if name in new else 'removed'}")
            continue
        diff = difflib.unified_diff(
            before_text.splitlines(keepends=True), after_text.splitlines(keepends=True),
            fromfile=f"a/{name}" if name in old else "/dev/null",
            tofile=f"b/{name}" if name in new else "/dev/null")
        lines.extend(line.rstrip("\n") for line in diff)
    return "\n".join(lines)


def _key(home: Path, given: str) -> str:
    """`lingxi` or `lingxi@lingxi-memory`, as the key installed.json uses."""
    records = store.read(home)
    if given in records:
        return given
    matches = [k for k in records if k.split("@", 1)[0] == given]
    if len(matches) == 1:
        return matches[0]
    raise MarketplaceError(f"no installed plugin '{given}'" if not matches
                           else f"'{given}' is installed from more than one marketplace: "
                                + ", ".join(matches))


def migrate_mcp_json(home: Path, plugin: manifest.Plugin) -> list[str]:
    """Spec 021 D3: an mcp.json entry the plugin now provides is removed."""
    config = home / "mcp.json"
    try:
        data = json.loads(config.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    servers = data.get("servers") if isinstance(data, dict) else None
    if not isinstance(servers, list):
        return []
    provided = {(s["name"], str(s.get("url", "")).rstrip("/")) for s in plugin.servers
                if s.get("url") and s.get("oauth")}
    moved = [s for s in servers if isinstance(s, dict) and s.get("oauth") and not s.get("auth_env")
             and (s.get("name"), str(s.get("url", "")).rstrip("/")) in provided]
    if not moved:
        return []
    data["servers"] = [s for s in servers if s not in moved]
    store.atomic_write(config, json.dumps(data, indent=2) + "\n")
    return [s["name"] for s in moved]


def _plan(home: Path, operation: str, target: str, key: str, name: str, market: str, entry: dict,
          plugin: manifest.Plugin, digest_value: str, previous_digest: str | None,
          shown: str) -> dict:
    plan_id = secrets.token_hex(8)
    plan = {
        "id": plan_id, "operation": operation, "target": target, "key": key,
        "name": name, "marketplace": market, "entry": entry, "ref": entry.get("ref") or "local",
        "version": plugin.version, "digest": digest_value, "previous_digest": previous_digest,
        "manifest_digest": _manifest_digest(plugin), "shown": shown, "created_at": int(time.time()),
    }
    plan["shown"] += f"\nPlan {plan_id} digest {digest_value}"
    store.save_plan(home, plan)
    return plan


def _apply_plan(home: Path, plan: dict, approved_digest: str) -> tuple[dict | None, manifest.Plugin | None, str]:
    """Verify and activate exactly one staged release. Returns (plan, plugin, problem)."""
    if approved_digest != plan.get("digest"):
        return None, None, "That approval names a different digest. Nothing was changed."
    with store.locked(home):
        fresh = store.read_plan(home, str(plan.get("id", "")))
        if fresh is None:
            return None, None, "That preview is no longer pending. Preview the plugin again."
        if fresh.get("digest") != approved_digest:
            return None, None, "The preview changed before approval. Preview the plugin again."
        digest_value = str(fresh["digest"])
        try:
            release = store.verify_release(home, digest_value)
            plugin = manifest.load(release)
        except (store.IntegrityError, OSError, ValueError) as exc:
            return None, None, f"The staged release failed verification: {exc}. Nothing was changed."
        if plugin is None:
            return None, None, "The staged release no longer has a plugin manifest; nothing was changed."
        records = store.read(home)
        key = str(fresh["key"])
        existing_record = records.get(key)
        existing_digest = None
        if isinstance(existing_record, dict):
            installed, _problem = store.load_plugin(home, existing_record)
            if installed is None:
                return None, None, "The installed plugin failed verification. Nothing was changed."
            existing_digest = installed.digest
        if existing_digest != fresh.get("previous_digest"):
            return None, None, "The plugin changed since that preview. Preview it again; nothing was changed."
        if fresh.get("operation") == "install":
            market = str(fresh["marketplace"])
            markets = marketplace.read(home)
            if market not in markets and market not in marketplace.KNOWN:
                markets[market] = dict(fresh["entry"])
                marketplace.write(home, markets)
        records[key] = {
            "name": fresh["name"], "marketplace": fresh["marketplace"],
            "path": store.release_relative(digest_value), "ref": fresh["ref"],
            "version": fresh["version"], "enabled": True,
            "digest": digest_value, "manifest_digest": fresh.get("manifest_digest", ""),
        }
        store.write(home, records)
        store.delete_plan(home, str(fresh["id"]))
    return fresh, plugin, ""


def _pending_plan(home: Path, token: str, operation: str, *, target: str | None = None,
                  key: str | None = None) -> tuple[dict | None, str]:
    plan_id, separator, digest_value = str(token).partition(":")
    if separator:
        plan = store.read_plan(home, plan_id)
        candidates = [plan] if plan else []
        if plan is not None:
            try:
                expired = time.time() - float(plan.get("created_at") or 0) > store.PLAN_TTL
            except (TypeError, ValueError):
                expired = True
            if expired:
                store.delete_plan(home, plan_id)
                candidates = []
    else:
        candidates = [p for p in store.pending_plans(home)
                      if p.get("digest") == token and p.get("operation") == operation]
    candidates = [p for p in candidates if p and p.get("operation") == operation
                  and p.get("digest") and (target is None or p.get("target") == target)
                  and (key is None or p.get("key") == key)]
    if (len(candidates) == 1 and separator
            and (candidates[0].get("id") != plan_id or candidates[0].get("digest") != digest_value)):
        return None, "That plan and digest do not match. Nothing was installed."
    if not candidates:
        return None, "There is no pending preview for that command. Preview the plugin again."
    if len(candidates) > 1:
        return None, "More than one preview has that digest. Use the full plan token."
    plan = candidates[0]
    if plan.get("digest") != token.split(":", 1)[-1]:
        return None, "That approval names a different digest. Nothing was changed."
    return plan, ""


def _finish_install(plan: dict, plugin: manifest.Plugin, home: Path) -> str:
    migration_error = ""
    try:
        with store.locked(home):
            moved = migrate_mcp_json(home, plugin)
    except (OSError, ValueError, TimeoutError) as exc:
        moved = []
        migration_error = f"mcp.json was left unchanged: {type(exc).__name__}: {exc}"
    lines = [plan["shown"], "", (f"Installed {plan['name']} from {plan['marketplace']}. "
                                  "It loads when Lingxi next starts.")]
    if moved:
        lines.append("Moved " + ", ".join(moved) + " from mcp.json to the plugin. "
                     "Your sign-in stays as it is.")
    if migration_error:
        lines.append(migration_error)
    lines += [line for line in (_follow(home),) if line]
    from lingxi.tools.mcp_cli import _auth_file

    for server in plugin.servers:
        if server.get("oauth") and not _auth_file(home, server["name"]).exists():
            lines.append(f"Sign in to {server['name']}: lingxi mcp login {server['name']}")
    return "\n".join(lines)


def install(home: Path, target: str, confirm: Callable[[str], bool], given: str | None = None,
            check: Callable[[manifest.Plugin], str | None] | None = None) -> str:
    """Stage first, preview the staged bytes, and activate only that plan."""
    name, _, market = target.partition("@")
    if not name or not market:
        return "Name the plugin and its marketplace: lingxi plugin install <plugin>@<marketplace>"
    if not (store.valid_name(name) and store.valid_name(market)):
        return (f"'{target}' is not a plugin name Lingxi installs. A name holds letters, "
                "digits, '.', '_' and '-', and does not start with a dot.")
    if given is not None:
        plan, problem = _pending_plan(home, given, "install", target=target)
        if plan is None:
            return problem
        applied, plugin, problem = _apply_plan(home, plan, str(given).rsplit(":", 1)[-1])
        if applied is None:
            return problem
        return _finish_install(applied, plugin, home)
    entry = marketplace.lookup(home, market)
    if entry is None:
        return (f"No marketplace named '{market}'. Add it first: "
                "lingxi plugin marketplace add <owner/repo>")
    with marketplace.fetch(entry) as root:
        catalog = marketplace.catalog(root)
        source = marketplace.plugin_folder(root, catalog, name)
        try:
            found, release = store.stage_release(home, source)
            plugin = manifest.load(release)
        except (store.IntegrityError, OSError, ValueError) as exc:
            return f"Could not stage '{name}': {exc}. Nothing was installed."
        if plugin is None:
            return f"'{name}' in '{market}' has no plugin manifest."
        shown = preview(plugin, market) + (
            f"\nVersion {marketplace.resolved(root, entry)}, digest {found}")
        reason = check(plugin) if check else None
        if reason:
            return shown + f"\n\n{reason} Nothing was installed."
        records = store.read(home)
        existing = records.get(f"{name}@{market}")
        previous = None
        if isinstance(existing, dict):
            installed, _problem = store.load_plugin(home, existing)
            previous = installed.digest if installed is not None else None
        plan = _plan(home, "install", target, f"{name}@{market}", name, market, entry, plugin,
                     found, previous, shown)
        shown = plan["shown"]
        if not confirm(shown):
            return shown + "\n\nNothing was installed."
        applied, plugin, problem = _apply_plan(home, plan, found)
        if applied is None:
            return problem
        return _finish_install(applied, plugin, home)


def update(home: Path, given: str, confirm: Callable[[str], bool] = lambda shown: False,
           digest_given: str | None = None) -> str:
    """Stage an update, review its complete changes, activate its approved plan."""
    key = _key(home, given)
    if digest_given is not None:
        plan, problem = _pending_plan(home, digest_given, "update", key=key)
        if plan is None:
            return problem
        applied, plugin, problem = _apply_plan(home, plan, str(digest_given).rsplit(":", 1)[-1])
        if applied is None:
            return problem
        return (f"Updated {key} to {applied['version'] or 'the latest version'}. "
                "It loads when Lingxi next starts.")
    record = store.read(home)[key]
    entry = marketplace.lookup(home, record["marketplace"])
    if entry is None:
        return f"The marketplace '{record['marketplace']}' is no longer recorded."
    current, current_problem = store.load_plugin(home, record)
    if current is None and record.get("digest"):
        return f"The installed plugin failed verification: {current_problem}. Nothing was updated."
    current_digest = current.digest if current is not None else None
    with marketplace.fetch(entry) as root:
        source = marketplace.plugin_folder(root, marketplace.catalog(root), record["name"])
        try:
            found, release = store.stage_release(home, source)
            plugin = manifest.load(release)
        except (store.IntegrityError, OSError, ValueError) as exc:
            return f"Could not stage the update: {exc}. Nothing was updated."
        if plugin is None:
            return f"'{record['name']}' no longer has a plugin manifest; nothing was changed."
        if current_digest == found:
            return f"{key} is already up to date at {found[:12]}. Nothing was updated."
        shown = ("This update changes the plugin's installable content.\n"
                 + preview(plugin, record["marketplace"], include_skills=False)
                 + "\n" + changes(store.inside(home, record["path"]) if current else None, release)
                 + f"\nVersion {marketplace.resolved(root, entry)}, digest {found}")
        plan = _plan(home, "update", given, key, record["name"], record["marketplace"], entry,
                     plugin, found, current_digest, shown)
        shown = plan["shown"]
        if not confirm(shown):
            return shown + "\n\nNothing was updated."
        applied, plugin, problem = _apply_plan(home, plan, found)
        if applied is None:
            return problem
        return (f"Updated {key} to {applied['version'] or 'the latest version'}. "
                "It loads when Lingxi next starts.")


def listing(home: Path) -> str:
    records = store.read(home)
    if not records:
        return "No plugins installed. Try: lingxi plugin install lingxi@lingxi-memory"
    from lingxi.tools.mcp_client import merge

    try:
        config = json.loads((home / "mcp.json").read_text(encoding="utf-8")).get("servers", [])
    except (OSError, ValueError):
        config = []
    _, skipped = merge(config, store.servers(home))
    lines = []
    for key, record in records.items():
        try:
            plugin, problem = store.load_plugin(home, record)
        except store.UnsafePath as exc:
            plugin, problem = None, str(exc)
        state = "enabled" if record.get("enabled", True) else "disabled"
        if plugin is None:
            lines.append(f"{key}  {state}  (unavailable: {problem or 'its folder is missing'})")
            continue
        lines.append(f"{key} {plugin.version}  {state}".rstrip())
        for server in plugin.servers:
            note = " (skipped: mcp.json names this id)" if (plugin.name, server["name"]) in skipped else ""
            lines.append(f"  server {server['name']}{note}")
        if plugin.hooks:
            lines.append("  hooks " + ", ".join(plugin.hooks))
        elif plugin.hooks_skipped:
            lines.append("  hooks skipped (a Claude Code plugin, with no .lingxi-plugin manifest)")
    return "\n".join(lines)


def _follow(home: Path) -> str:
    from lingxi.memory_choice import follow_plugins

    return follow_plugins(home)


def _set_enabled(home: Path, given: str, enabled: bool) -> str:
    key = _key(home, given)
    with store.locked(home):
        records = store.read(home)
        records[key]["enabled"] = enabled
        store.write(home, records)
    lines = [f"{'Enabled' if enabled else 'Disabled'} {key}. This takes effect when Lingxi next starts.",
             _follow(home)]
    return "\n".join(line for line in lines if line)


def remove(home: Path, given: str) -> str:
    key = _key(home, given)
    with store.locked(home):
        records = store.read(home)
        record = records.pop(key)
        store.inside(home, str(record.get("path", "")))
        store.write(home, records)
    # Generations are content-addressed and may still be read by a running
    # session. Removing the record withdraws it from new loads without pulling
    # the bytes out from under a session that already activated it.
    lines = [(f"Removed {key} ({record.get('digest', 'legacy')[:12] or 'legacy'}). "
              "Sign-ins in mcp-auth are kept; lingxi mcp login can replace one."),
             _follow(home)]
    return "\n".join(line for line in lines if line)


def _marketplace(home: Path, args: list[str]) -> str:
    action = args[0] if args else "list"
    if action == "add" and len(args) == 2:
        entry = marketplace.entry_for(args[1])
        with marketplace.fetch(entry) as root:
            catalog = marketplace.catalog(root)
        names = [p.get("name") for p in catalog.get("plugins") or [] if isinstance(p, dict)]
        with store.locked(home):
            refused = marketplace.claim(home, catalog["name"], entry)
            if refused:
                return refused
            marketplace.write(home, {**marketplace.read(home), catalog["name"]: entry})
        return f"Added marketplace {catalog['name']}. Its plugins: {', '.join(names) or 'none'}."
    if action == "remove" and len(args) == 2:
        with store.locked(home):
            entries = marketplace.read(home)
            recorded = entries.pop(args[1], None)
            if args[1] in marketplace.KNOWN:
                if recorded is not None:
                    marketplace.write(home, entries)
                return (f"{args[1]} is built in, so it stays available from "
                        f"{marketplace.KNOWN[args[1]].get('repo')}. Nothing else was changed.")
            if recorded is None:
                return f"No marketplace named '{args[1]}'."
            marketplace.write(home, entries)
        return f"Removed marketplace {args[1]}. Plugins installed from it stay installed."
    if action == "list":
        entries = {**marketplace.KNOWN, **marketplace.read(home)}
        return "\n".join(f"{name}  {e.get('repo') or e.get('path')}" for name, e in entries.items())
    return USAGE


def run(args: list[str], home: Path, confirm: Callable[[str], bool], hosted: bool = False,
        given: str | None = None) -> str:
    if hosted:
        return HOSTED_REFUSAL
    if not args:
        return USAGE
    command, rest = args[0], args[1:]
    try:
        if command == "marketplace":
            return _marketplace(home, rest)
        if command == "install" and len(rest) == 1:
            return install(home, rest[0], confirm, given)
        if command == "update" and len(rest) == 1:
            return update(home, rest[0], confirm, given)
        if command == "list":
            return listing(home)
        if command in ("remove", "enable", "disable") and len(rest) == 1:
            return {"remove": remove,
                    "enable": lambda h, g: _set_enabled(h, g, True),
                    "disable": lambda h, g: _set_enabled(h, g, False)}[command](home, rest[0])
    except (MarketplaceError, store.UnsafePath, store.IntegrityError) as exc:
        return str(exc)
    return USAGE


def chat(arg: str, home: Path, hosted: bool) -> str:
    """`/plugin <arg>` from the dashboard chat."""
    words = arg.split()
    given = None
    if "--yes" in words:
        at = words.index("--yes")
        given = words[at + 1] if at + 1 < len(words) else ""
        words = words[:at] + words[at + 2:]
    reply = run(words, home, lambda shown: False, hosted=hosted, given=given)
    for done in ("Nothing was installed.", "Nothing was updated."):
        if words[:1] in (["install"], ["update"]) and reply.endswith(done):
            match = re.search(r"^Plan ([0-9a-f]{16}) digest ([0-9a-f]{64})$", reply, re.MULTILINE)
            if not match:
                continue
            token = f"{match.group(1)}:{match.group(2)}"
            reply = reply.removesuffix(done) + (
                f"To go ahead, send: /plugin {' '.join(words)} --yes {token}")
    return reply


def cli_main(args: list[str]) -> int:
    from lingxi.config import load_settings

    home = load_settings().home

    def confirm(shown: str) -> bool:
        print(shown)
        if not sys.stdin.isatty():
            print("Not a terminal, so nothing is installed. Run this in a terminal to answer.")
            return False
        return input("\nActivate it? [y/N] ").strip().lower() in ("y", "yes")

    shown_once: list[str] = []

    def confirm_once(shown: str) -> bool:
        shown_once.append(shown)
        return confirm(shown)

    reply = run(args, home, confirm_once)
    if shown_once and reply.startswith(shown_once[-1]):
        reply = reply[len(shown_once[-1]):].lstrip("\n")
    print(reply)
    return 0
