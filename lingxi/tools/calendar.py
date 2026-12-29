"""create_event — the flagship tool. "Did the meeting trigger?" is THE
deterministic eval: it either wrote the right row or it didn't.

Where events land:
  always      state.db (the eval asserts here) + calendar.ics (importable file)
  opt-in      Apple Calendar, in a dedicated "Lingxi" calendar, via AppleScript —
              set LINGXI_APPLE_CALENDAR=1. First use makes macOS ask permission
              for your terminal to control Calendar; approve once.
  opt-in      Google Calendar via LINGXI_GOOGLE_CALENDAR=1. Local files remain
              authoritative if credentials, the network, or Google fail.

The tool's return string always says exactly where the event went — the model
relays it, so Lingxi never over-claims what happened.
"""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from email.utils import parseaddr
from pathlib import Path

from lingxi.tools.apple import ensure_running
from lingxi.tools.registry import Tool, ToolContext, ToolOutput, as_output, failed

APPLE_CALENDAR_NAME = "Lingxi"
APPLE_CALENDAR_PROBE_TIMEOUT = 15
GOOGLE_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events"
GOOGLE_CALENDAR_TIMEOUT = 30


def _ics_text(value: str) -> str:
    """Escape an iCalendar TEXT value (RFC 5545 section 3.3.11)."""
    text = str(value).replace("\r\n", "\n").replace("\r", "\n")
    return (text.replace("\\", "\\\\").replace(";", "\\;")
            .replace(",", "\\,").replace("\n", "\\n"))


def _ics_datetime(value: str) -> str:
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is not None:
        return parsed.astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")
    return parsed.strftime("%Y%m%dT%H%M%S")


def _write_ics(home: Path, title: str, start: str, end: str, attendees: str) -> None:
    """Append a minimal VEVENT. ISO timestamps like 2026-07-14T09:00 become
    ICS's compact 20260714T090000 form."""
    ics_path = home / "calendar.ics"

    event = (
        "BEGIN:VEVENT\n"
        f"SUMMARY:{_ics_text(title)}\n"
        f"DTSTART:{_ics_datetime(start)}\n"
        f"DTEND:{_ics_datetime(end)}\n"
        f"DESCRIPTION:attendees: {_ics_text(attendees)}\n"
        "END:VEVENT\n"
    )
    if ics_path.exists():
        body = ics_path.read_text(encoding="utf-8").replace("END:VCALENDAR\n", "")
    else:
        body = "BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//lingxi-agent//EN\n"
    tmp = ics_path.with_name(f".{ics_path.name}.{os.getpid()}.tmp")
    try:
        tmp.write_text(body + event + "END:VCALENDAR\n", encoding="utf-8")
        os.replace(tmp, ics_path)
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def _applescript_date(var: str, iso: str) -> str:
    """Build an AppleScript date from ISO parts — immune to system locale
    (never feed AppleScript a formatted date string; parsing is locale-bound)."""
    d = datetime.fromisoformat(iso)
    # set day to 1 BEFORE month/year: prevents the classic AppleScript overflow
    # (if today is the 31st, setting month to a 30-day month rolls into next month)
    return (
        f"set {var} to current date\nset day of {var} to 1\n"
        f"set year of {var} to {d.year}\nset month of {var} to {d.month}\n"
        f"set day of {var} to {d.day}\nset hours of {var} to {d.hour}\n"
        f"set minutes of {var} to {d.minute}\nset seconds of {var} to 0\n"
    )


def probe_apple_calendar() -> None:
    """Verify Calendar.app automation access and find one writable calendar.

    This is deliberately read-only: Connections can test the integration
    without leaving a synthetic event or calendar behind.
    """
    if sys.platform != "darwin":
        raise RuntimeError("Apple Calendar probe is macOS-only.")
    ensure_running("Calendar")
    script = '''
tell application "Calendar"
  repeat with cal in calendars
    try
      if writable of cal then return name of cal
    end try
  end repeat
end tell
return ""'''
    try:
        result = subprocess.run(
            ["osascript", "-e", script],
            capture_output=True,
            text=True, encoding="utf-8", errors="replace",
            timeout=APPLE_CALENDAR_PROBE_TIMEOUT,
            check=False,
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError(
            f"Apple Calendar probe timed out after {APPLE_CALENDAR_PROBE_TIMEOUT}s; "
            "Calendar.app may be slow or waiting for Automation permission."
        ) from None
    except OSError as exc:
        raise RuntimeError(f"Apple Calendar probe could not run osascript ({exc}).") from None
    if result.returncode != 0:
        detail = (result.stderr or "failed").strip()[:200]
        raise RuntimeError(f"Apple Calendar probe failed: {detail}")
    if not (result.stdout or "").strip():
        raise RuntimeError("Apple Calendar has no writable calendars.")


def _record_apple_calendar_health(ok: bool, message: str) -> None:
    """Publish real runtime outcomes without making calendar sync depend on UI."""
    try:
        from lingxi.integrations import IntegrationState, IntegrationStatus, record_health

        state = IntegrationState.CONNECTED if ok else IntegrationState.ERROR
        record_health("apple_calendar", IntegrationStatus(state, message))
    except Exception:
        # A health-cache write must never change whether the user's event lands.
        pass


def sync_to_apple_calendar(title: str, start: str, end: str, notes: str = "") -> str:
    """Create the event in Calendar.app under the 'Lingxi' calendar (created on
    first use). Returns a short human-readable outcome for the tool output."""
    if sys.platform != "darwin":
        return "Apple Calendar sync skipped (not macOS)."
    safe_title = title.replace("\\", "").replace('"', "'")
    safe_notes = notes.replace("\\", "").replace('"', "'")
    # Prefer a dedicated "Lingxi" calendar, but macOS can't create calendars in
    # iCloud-only accounts via AppleScript — fall back to the first writable
    # calendar and report which one was actually used.
    ensure_running("Calendar")
    script = (
        _applescript_date("startDate", start)
        + _applescript_date("endDate", end)
        + f'''
tell application "Calendar"
  if not (exists calendar "{APPLE_CALENDAR_NAME}") then
    try
      make new calendar with properties {{name:"{APPLE_CALENDAR_NAME}"}}
      delay 1
    end try
  end if
  if exists calendar "{APPLE_CALENDAR_NAME}" then
    set targetCal to calendar "{APPLE_CALENDAR_NAME}"
  else
    set targetCal to first calendar whose writable is true
  end if
  tell targetCal
    make new event with properties {{summary:"{safe_title}", start date:startDate, end date:endDate, description:"{safe_notes}"}}
  end tell
  return name of targetCal
end tell'''
    )
    try:
        result = subprocess.run(
            ["osascript", "-e", script], capture_output=True,
            text=True, encoding="utf-8", errors="replace", timeout=30, check=False
        )
    except subprocess.TimeoutExpired:
        message = (
            "Apple Calendar sync timed out — this usually means macOS is showing a "
            "permission dialog ('would like to add to your Calendar'). The event is safe "
            "in the local calendar; approve the dialog and ask me to create it again."
        )
        _record_apple_calendar_health(False, message)
        return message
    except OSError as exc:
        message = f"Apple Calendar sync FAILED ({exc}) — the event is still in the local calendar."
        _record_apple_calendar_health(False, message)
        return message
    if result.returncode != 0:
        detail = (result.stderr or "").strip()[:120]
        message = (
            f"Apple Calendar sync FAILED ({detail}) — the event is still in the local "
            "calendar. If this is a permissions error, allow your terminal to control "
            "Calendar in System Settings > Privacy & Security > Automation."
        )
        _record_apple_calendar_health(False, message)
        return message
    used = (result.stdout or "").strip() or APPLE_CALENDAR_NAME
    _record_apple_calendar_health(True, f"Last write succeeded (calendar '{used}').")
    return f"Also added to Apple Calendar (calendar '{used}')."


def _google_event_body(
    title: str, start: str, end: str, attendees: str = "", notes: str = ""
) -> dict:
    """Map the stable create_event fields to Google Calendar's event shape."""

    def rfc3339(value: str) -> str:
        parsed = datetime.fromisoformat(value)
        if parsed.tzinfo is None:
            parsed = parsed.astimezone()
        return parsed.isoformat()

    body = {
        "summary": title,
        "start": {"dateTime": rfc3339(start)},
        "end": {"dateTime": rfc3339(end)},
    }
    if notes:
        body["description"] = notes
    emails = [parseaddr(item.strip())[1] for item in attendees.split(",")]
    emails = [email for email in emails if "@" in email]
    if emails:
        body["attendees"] = [{"email": email} for email in emails]
    return body


def probe_google_calendar(home: Path, calendar_id: str = "primary") -> None:
    """Verify cached OAuth access to a calendar without reading event data."""
    try:
        import google_auth_httplib2
        import httplib2
        from google.auth.transport.requests import Request
        from google.oauth2.credentials import Credentials
        from googleapiclient.discovery import build
        from googleapiclient.errors import HttpError
    except ImportError as exc:
        raise RuntimeError(
            "Google Calendar support is not installed; install with "
            "pip install -e '.[gcal]'"
        ) from exc

    token_path = home / "token.json"
    if not token_path.exists():
        raise RuntimeError(
            "Google Calendar is not authorized; complete OAuth with "
            f"{home / 'credentials.json'} and try again"
        )

    reauthorize = (
        "Google Calendar OAuth token is invalid; reauthorize with "
        f"{home / 'credentials.json'}"
    )
    try:
        credentials = Credentials.from_authorized_user_file(
            str(token_path), scopes=[GOOGLE_CALENDAR_SCOPE]
        )
    except Exception:
        raise RuntimeError(reauthorize) from None

    if credentials.expired and credentials.refresh_token:
        try:
            credentials.refresh(Request())
            token_path.write_text(credentials.to_json(), encoding="utf-8")
        except Exception:
            raise RuntimeError(reauthorize) from None
    if not credentials.valid:
        raise RuntimeError(reauthorize)

    try:
        bounded_http = httplib2.Http(timeout=GOOGLE_CALENDAR_TIMEOUT)
        authorized_http = google_auth_httplib2.AuthorizedHttp(
            credentials, http=bounded_http
        )
        service = build(
            "calendar",
            "v3",
            http=authorized_http,
            cache_discovery=False,
            static_discovery=True,
        )
        (
            service.events()
            .list(calendarId=calendar_id, maxResults=1, fields="kind")
            .execute(num_retries=0)
        )
    except HttpError as exc:
        status = getattr(getattr(exc, "resp", None), "status", None)
        reasons: set[str] = set()
        try:
            content = exc.content.decode() if isinstance(exc.content, bytes) else exc.content
            payload = json.loads(content)
            reasons = {
                item.get("reason", "")
                for item in payload.get("error", {}).get("errors", [])
                if isinstance(item, dict)
            }
        except (AttributeError, TypeError, ValueError, json.JSONDecodeError):
            pass
        if status == 401 or (
            status == 403
            and reasons.intersection({"authError", "insufficientPermissions"})
        ):
            raise RuntimeError(reauthorize) from None
        detail = (str(exc).strip() or type(exc).__name__)[:160]
        raise RuntimeError(f"Google Calendar probe failed ({detail})") from None
    except Exception as exc:
        detail = (str(exc).strip() or type(exc).__name__)[:160]
        raise RuntimeError(f"Google Calendar probe failed ({detail})") from None


def sync_to_google_calendar(
    title: str,
    start: str,
    end: str,
    attendees: str = "",
    notes: str = "",
    calendar_id: str = "primary",
    home: Path | None = None,
) -> str:
    """Create one Google Calendar event without changing the local-first contract."""
    try:
        import google.auth
        import google_auth_httplib2
        import httplib2
        from googleapiclient.discovery import build
    except ImportError:
        return (
            "Google Calendar sync FAILED (support is not installed; "
            "install with pip install -e '.[gcal]') — the event is still in the "
            "local calendar."
        )

    try:
        credentials = None
        if home is not None:
            try:
                from google.auth.transport.requests import Request
                from google.oauth2.credentials import Credentials
                from google_auth_oauthlib.flow import InstalledAppFlow
            except ImportError:
                return (
                    "Google Calendar sync FAILED (support is not installed; "
                    "install with pip install -e '.[gcal]') — the event is still in the "
                    "local calendar."
                )

            token_path = home / "token.json"
            creds_path = home / "credentials.json"

            if token_path.exists():
                try:
                    credentials = Credentials.from_authorized_user_file(
                        str(token_path), scopes=[GOOGLE_CALENDAR_SCOPE]
                    )
                except Exception:
                    credentials = None

            if credentials and credentials.expired and credentials.refresh_token:
                try:
                    credentials.refresh(Request())
                    token_path.parent.mkdir(parents=True, exist_ok=True)
                    token_path.write_text(credentials.to_json(), encoding="utf-8")
                except Exception:
                    credentials = None

            if not credentials or not credentials.valid:
                if not creds_path.exists():
                    root_creds = Path("credentials.json")
                    if root_creds.exists():
                        creds_path = root_creds
                    else:
                        return (
                            "Google Calendar sync FAILED (credentials.json not found in "
                            f"{home / 'credentials.json'}; download OAuth 2.0 Client ID "
                            "credentials from Google Cloud Console) — the event is still in the local calendar."
                        )
                flow = InstalledAppFlow.from_client_secrets_file(
                    str(creds_path), scopes=[GOOGLE_CALENDAR_SCOPE]
                )
                credentials = flow.run_local_server(port=0)
                token_path.parent.mkdir(parents=True, exist_ok=True)
                token_path.write_text(credentials.to_json(), encoding="utf-8")
        else:
            credentials, _ = google.auth.default(scopes=[GOOGLE_CALENDAR_SCOPE])

        bounded_http = httplib2.Http(timeout=GOOGLE_CALENDAR_TIMEOUT)
        authorized_http = google_auth_httplib2.AuthorizedHttp(
            credentials, http=bounded_http
        )
        service = build(
            "calendar",
            "v3",
            http=authorized_http,
            cache_discovery=False,
            static_discovery=True,
        )
        (
            service.events()
            .insert(
                calendarId=calendar_id,
                body=_google_event_body(title, start, end, attendees, notes),
                sendUpdates="none",
            )
            .execute(num_retries=0)
        )
    except Exception as exc:
        detail = (str(exc).strip() or type(exc).__name__)[:160]
        return (
            f"Google Calendar sync FAILED ({detail}) — the event is still in the "
            "local calendar."
        )
    return (
        f"Also added to Google Calendar (calendar '{calendar_id}'; "
        "attendee notifications suppressed)."
    )


def make_tool(
    conn: sqlite3.Connection,
    home: Path,
    apple_calendar: bool = False,
    google_calendar: bool = False,
    google_calendar_id: str = "primary",
) -> Tool:
    def create_event(
        title: str = "",
        start: str = "",
        end: str = "",
        attendees: str = "",
        notes: str = "",
    ) -> str | ToolOutput:
        # Defensive: models sometimes emit an empty/partial tool call. Return a
        # helpful message the model can recover from, not a raw Python TypeError.
        if not title or not start:
            text = ("create_event needs at least a title and a start time "
                    "(ISO 8601, e.g. 2026-07-14T09:00). Please call it again with both.")
            return ToolOutput(text=text, ok=False, error=text)
        try:
            start_dt = datetime.fromisoformat(str(start).strip())
            end_dt = (datetime.fromisoformat(str(end).strip()) if end
                      else start_dt + timedelta(hours=1))
        except ValueError as exc:
            text = f"create_event could not parse start/end as ISO 8601: {exc}. Nothing was saved."
            return ToolOutput(text=text, ok=False, error=str(exc))
        # A timezone-aware start and a naive end cannot be ordered. Treat that
        # as invalid input rather than letting Python raise halfway through.
        if (start_dt.tzinfo is None) != (end_dt.tzinfo is None) or end_dt <= start_dt:
            text = ("create_event needs end after start, with both times using the same "
                    "timezone rule. Nothing was saved.")
            return ToolOutput(text=text, ok=False, error=text)
        start = start_dt.isoformat(timespec="minutes")
        end = end_dt.isoformat(timespec="minutes")

        # idempotence guard: same title+start = same event. A confused model
        # (or an impatient user) must not be able to triple-book a meeting.
        existing = conn.execute(
            "SELECT id FROM calendar_events WHERE title = ? AND start = ?", (title, start)
        ).fetchone()
        if existing:
            return ToolOutput(
                text=f"Event '{title}' at {start} already exists (not duplicated).", ok=True)

        try:
            conn.execute(
                'INSERT INTO calendar_events (title, start, "end", attendees, notes) VALUES (?,?,?,?,?)',
                (title, start, end, attendees, notes),
            )
            _write_ics(home, title, start, end, attendees)
            conn.commit()
        except Exception as exc:
            try:
                conn.rollback()
            except Exception:
                pass
            text = (f"create_event was not saved: {type(exc).__name__}: {exc}. "
                    "Nothing was written to the local calendar.")
            return ToolOutput(text=text, ok=False, error=f"{type(exc).__name__}: {exc}")

        where = f"Saved to the local calendar ({home / 'calendar.ics'})."
        if apple_calendar:
            where += " " + sync_to_apple_calendar(title, start, end, notes)
        if google_calendar:
            where += " " + sync_to_google_calendar(
                title,
                start,
                end,
                attendees,
                notes,
                calendar_id=google_calendar_id,
                home=home,
            )
        if not apple_calendar and not google_calendar:
            where += (
                " Not synced to any calendar app (enable with LINGXI_APPLE_CALENDAR=1 "
                "or LINGXI_GOOGLE_CALENDAR=1, "
                f"or import manually: open {home / 'calendar.ics'})."
            )
        message = (
            f"Event created: '{title}' {start} → {end}"
            + (f" with {attendees}" if attendees else "")
            + f". {where}"
        )
        sync_failed = "FAILED" in where or "timed out" in where
        return ToolOutput(text=message, ok=not sync_failed,
                          error=where if sync_failed else None)

    return Tool(
        name="create_event",
        description=(
            "Create a calendar event on the user's local calendar. Use whenever the user "
            "wants to schedule, book, or plan something at a specific time."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Short event title"},
                "start": {"type": "string", "description": "Start time, ISO 8601, e.g. 2026-07-14T09:00"},
                "end": {"type": "string", "description": "End time, ISO 8601. Defaults to start + 1h."},
                "attendees": {"type": "string", "description": "Comma-separated names/emails"},
                "notes": {"type": "string", "description": "Optional context for the event"},
            },
            "required": ["title", "start"],
        },
        fn=create_event,
    )


def make_list_tool(conn: sqlite3.Connection, home: Path | None = None,
                   *, sources: tuple[str, ...] = ("google", "local")) -> Tool:
    """list_events — the read side of the calendar, across EVERY connected source.

    One tool, not one per backend. Two calendar tools with overlapping names is
    how the agent ends up answering "your calendar is clear" from a database of
    demo events while the user is staring at a full Thursday in Calendar.app —
    which is exactly what happened on 2026-07-30. The model should not have to
    guess which calendar means "mine".

    Order matters: Google first, because for anyone signed in that IS their real
    schedule; the local SQLite calendar second, because it only ever holds what
    lingxi itself created. Every source is LABELLED in the output, so the agent can
    say where an answer came from instead of implying it saw everything.

    Apple Calendar is deliberately not read here: going through AppleScript to
    reach Google-synced calendars measured ~51 seconds on a real Mac (472 events,
    two `whose` queries). It stays available as its own opt-in tool for genuinely
    local calendars. Google's API answers the same question in ~0.4s.
    """
    def local_events(start: str = "", end: str = "", limit: int = 20) -> str:
        query = 'SELECT title, start, "end", attendees FROM calendar_events'
        clauses, params = [], []
        if start:
            clauses.append("start >= ?")
            params.append(start[:10])                 # inclusive from the start of that day
        if end:
            clauses.append("start <= ?")
            params.append(end[:10] + "T23:59")        # inclusive through the end of that day
        if clauses:
            query += " WHERE " + " AND ".join(clauses)
        query += " ORDER BY start LIMIT ?"
        params.append(max(1, min(int(limit or 20), 100)))
        rows = conn.execute(query, params).fetchall()
        if not rows:
            return ""
        lines = []
        for r in rows:
            who = f" with {r['attendees']}" if r["attendees"] else ""
            lines.append(f"- {r['title']}: {r['start']} → {r['end']}{who}")
        return "\n".join(lines)

    def list_events(start: str = "", end: str = "", limit: int = 20) -> str:
        sections: list[str] = []
        checked: list[str] = []

        if home is not None and "google" in sources:
            from lingxi.tools.google_calendar import is_connected, list_google_events

            if is_connected(home):
                checked.append("Google Calendar")
                g = list_google_events(home, start, end, limit)
                # A "no events" sentence is not a section; only real rows are.
                if g and not g.startswith(("No Google", "Google Calendar unavailable")):
                    sections.append("From Google Calendar:\n" + g)

        if "local" in sources:
            checked.append("lingxi's local calendar")
            local = local_events(start, end, limit)
            if local:
                sections.append("From lingxi's local calendar (events lingxi created):\n" + local)

        if sections:
            return "\n\n".join(sections)
        window = f" between {start} and {end}" if (start or end) else ""
        # Name every source that was actually consulted. "Your calendar is clear"
        # is only honest if the user knows WHICH calendars that covers.
        return f"No events found{window}. Checked: {', '.join(checked)}."

    return Tool(
        name="list_events",
        description=(
            "Read the user's calendar across every connected source (Google Calendar "
            "when signed in, plus lingxi's own local calendar). "
            "Use whenever the user asks what's on their calendar / schedule for a day, "
            "week, yesterday, etc. Dates are ISO (e.g. 2026-07-10); omit both to list "
            "everything upcoming. For 'yesterday'/'today' resolve the date from the "
            "current time given in your system prompt. The result labels which "
            "calendar each event came from — repeat that when it matters."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "start": {"type": "string", "description": "earliest date to include, ISO (e.g. 2026-07-10)"},
                "end": {"type": "string", "description": "latest date to include, ISO (e.g. 2026-07-10)"},
                "limit": {"type": "integer", "description": "max events to return (default 20)"},
            },
            "required": [],
        },
        fn=list_events,
    )


def make_calendar_tool(
    conn: sqlite3.Connection,
    home: Path,
    apple_calendar: bool = False,
    google_calendar: bool = False,
    google_calendar_id: str = "primary",
) -> Tool:
    """One model-facing calendar tool: action=list reads, action=create writes."""
    create_fn = make_tool(
        conn, home, apple_calendar=apple_calendar,
        google_calendar=google_calendar, google_calendar_id=google_calendar_id,
    ).fn
    list_auto = make_list_tool(conn, home).fn
    list_local = make_list_tool(conn, home, sources=("local",)).fn
    list_google = make_list_tool(conn, home, sources=("google",)).fn

    def calendar(args: dict, ctx: ToolContext) -> ToolOutput:
        action = str(args.get("action") or "").lower()
        if action == "create":
            result = create_fn(
                title=args.get("title", ""),
                start=args.get("start", ""),
                end=args.get("end", ""),
                attendees=args.get("attendees", ""),
                notes=args.get("notes", ""),
            )
            return as_output(result)
        if action == "list":
            source = str(args.get("source") or "auto").lower()
            if source == "apple":
                from lingxi.tools import apple

                return as_output(apple.read_apple_calendar(
                    int(args.get("days_ahead") or 7)))
            if source not in ("auto", "local", "google"):
                return failed(f"calendar: unknown source '{source}'",
                              error_code="invalid_arguments")
            start = args.get("from_date", "")
            end = args.get("to_date", "")
            limit = args.get("limit", 20)
            fn = {"auto": list_auto, "local": list_local, "google": list_google}[source]
            text = fn(start=start, end=end, limit=limit)
            # A successful read can legitimately return no events or events
            # whose title says "failed"; the read itself succeeded.
            return ToolOutput(text=str(text), ok=True)
        return failed("calendar: action must be list or create",
                      error_code="invalid_arguments")

    return Tool(
        name="calendar",
        description=(
            "Read or create calendar events. action=list takes optional from_date/to_date, "
            "limit and source=auto|local|google|apple and labels each source. "
            "action=create needs title and start (ISO 8601) and saves locally, syncing "
            "to enabled calendar apps. Resolve relative dates from the clock."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "create"]},
                "from_date": {"type": "string", "description": "list: earliest ISO date"},
                "to_date": {"type": "string", "description": "list: latest ISO date"},
                "days_ahead": {"type": "integer", "minimum": 1, "maximum": 60,
                               "description": "list, source=apple: days to include (default 7)"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100},
                "source": {"type": "string", "enum": ["auto", "local", "google", "apple"],
                           "description": "list: where to read (default auto: Google + local)"},
                "title": {"type": "string", "description": "create: short event title"},
                "start": {"type": "string", "description": "create: ISO 8601 start"},
                "end": {"type": "string", "description": "create: ISO 8601 end (default +1h)"},
                "attendees": {"type": "string", "description": "create: comma-separated people"},
                "notes": {"type": "string", "description": "create: optional notes"},
            },
            "required": ["action"],
            "additionalProperties": False,
        },
        fn=calendar,
        wants_context=True,
        group="flagship",
        read_only=lambda args: args.get("action") == "list",
        validate=lambda args, ctx: (
            "title and start are required for action=create"
            if args.get("action") == "create" and (not args.get("title") or not args.get("start"))
            else None),
        guidance=(
            "\nUse calendar(action=list) to read the user's schedule and "
            "calendar(action=create) to book a new event; resolve relative dates first."
        ),
    )
