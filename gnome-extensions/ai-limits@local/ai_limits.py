#!/usr/bin/env python3
"""Collect Claude, Codex, and Google (Antigravity) subscription usage limits.

Commands:
  collect                      Print the state JSON and cache it.
  show                         Collect and print a human-readable summary.
  codex-reset [--credit-id ID] Redeem one Codex rate-limit reset credit.
                               Irreversible: spends a real credit.
  handshake claude|codex|google
                               Start an idle 5h window with a minimal request.
                               Does nothing (no request) while the window runs.

Sources:
  Claude: the OAuth usage endpoint used by Claude Code's /usage, with the
          token from ~/.claude/.credentials.json. The token is never refreshed
          here (that could log Claude Code out); when it is expired the data
          falls back to the Claude Code statusline snapshot or the cache.
  Codex:  the official `codex app-server` JSON-RPC API
          (account/rateLimits/read, account/rateLimitResetCredit/consume),
          with CODEX_HOME=~/.codex. Falls back to the cache and session logs.
  Google: local language server of a running `agy` instance (loopback ports
          discovered via ~/.gemini/antigravity/daemon/hub_*.json and /proc).
"""

import argparse
import json
import os
import select
import shutil
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime
from pathlib import Path

HOME = Path.home()
CLAUDE_DIR = HOME / ".claude"
CODEX_HOME = HOME / ".codex"
CACHE_DIR = Path(os.environ.get("XDG_CACHE_HOME") or HOME / ".cache") / "ai-limits"
STATE_FILE = CACHE_DIR / "state.json"

CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
HTTP_TIMEOUT = 20
RPC_TIMEOUT = 45
# Data younger than this is shown as live even when it came from a fallback.
FRESH_SECONDS = 600
NOTICE_SIGNIN_SECONDS = 7 * 86400
# An idle window has no fixed reset time: Codex reports it as "now + window
# length", which slides with the clock. A window whose reset time is within
# this many seconds of a full window, at 0 percent, counts as idle.
IDLE_SLACK_SECONDS = 60

# Handshake: the smallest real request that starts a 5h window.
HANDSHAKE_TIMEOUT = 90
HANDSHAKE_INSTRUCTIONS = "Reply with exactly OK. Do not use tools."
HANDSHAKE_INPUT = "Reply OK."
CLAUDE_HANDSHAKE_MODEL = "haiku"
# Same model and effort as the codex-agent-control-plane account handshake.
CODEX_HANDSHAKE_MODEL = "gpt-6.1-sol"
CODEX_HANDSHAKE_EFFORT = "low"
HANDSHAKE_PROVIDERS = ("claude", "codex", "google")
# Google: the cheapest model of each quota group. agy loads every configured MCP
# server per run and has no switch to skip them, so a handshake is a heavy but
# short, on-demand run, and only for groups whose 5h window is idle.
GOOGLE_HANDSHAKE_MODELS = {
    "Gemini": "gemini-4-hydrogen-low",
    "Claude/GPT": "claude-sonnet-5-5-low",
}
GOOGLE_HANDSHAKE_DIR = CACHE_DIR / "google-handshake"

# Google (Antigravity): read from the local language server of a running agy.
AGY_BINARY = HOME / ".gemini" / "bin" / "agy"
AGY_DAEMON_DIR = HOME / ".gemini" / "antigravity" / "daemon"
LS_SERVICE = "exa.language_server_pb.LanguageServerService"
LS_TIMEOUT = 4

WINDOW_LABELS = {300: "5h", 10080: "week"}


def now() -> int:
    return int(time.time())


def iso_to_unix(value):
    if not value:
        return None
    try:
        return int(datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp())
    except ValueError:
        return None


def to_int(value):
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


def to_float(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def window_label(minutes) -> str:
    if minutes in WINDOW_LABELS:
        return WINDOW_LABELS[minutes]
    if not minutes:
        return "window"
    if minutes % 1440 == 0:
        return f"{minutes // 1440}d"
    if minutes % 60 == 0:
        return f"{minutes // 60}h"
    return f"{minutes}m"


def provider(pid: str, name: str) -> dict:
    return {
        "id": pid,
        "name": name,
        "plan": None,
        "status": "error",
        "error": None,
        "fetched_at": None,
        "windows": [],
        "limit_reached": None,
        "resets": None,
    }


def short_error(exc) -> str:
    text = str(exc).strip().splitlines()[0] if str(exc).strip() else type(exc).__name__
    return text[:120]


def load_cache() -> dict:
    try:
        data = json.loads(STATE_FILE.read_text())
        return {p["id"]: p for p in data.get("providers", []) if isinstance(p, dict) and "id" in p}
    except (OSError, ValueError, KeyError, TypeError):
        return {}


def save_state(state: dict) -> None:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=1))
    os.replace(tmp, STATE_FILE)


def mark_fallback(p: dict, error: str) -> dict:
    """Mark a provider built from non-live data; fresh enough data stays 'ok'."""
    p["error"] = error
    age = now() - (p.get("fetched_at") or 0)
    p["status"] = "ok" if age < FRESH_SECONDS else "stale"
    return p


def drop_passed_resets(p: dict) -> dict:
    """In stale data a window whose reset time has passed is back at 0 percent."""
    t = now()
    for w in p.get("windows", []):
        if w.get("resets_at") and w["resets_at"] <= t:
            w["used_percent"] = 0
            w["resets_at"] = None
    resets = p.get("resets")
    if isinstance(resets, dict):
        live = [c for c in resets.get("credits") or [] if not c.get("expires_at") or c["expires_at"] > t]
        expired = len(resets.get("credits") or []) - len(live)
        p["resets"] = {"available": max(0, (resets.get("available") or 0) - expired), "credits": live}
    return p


# ---------------------------------------------------------------- Claude


def claude_from_usage(data: dict) -> list:
    windows = []
    limits = data.get("limits")
    if isinstance(limits, list) and limits:
        for item in limits:
            kind = str(item.get("kind") or item.get("group") or "limit")
            if kind == "session":
                key, label, minutes = "5h", "5h", 300
            elif kind == "weekly_all":
                key, label, minutes = "week", "week", 10080
            else:
                key = kind
                label = kind.replace("weekly_", "week ").replace("_", " ")
                minutes = 10080 if item.get("group") == "weekly" else None
            windows.append({
                "key": key,
                "label": label,
                "used_percent": to_float(item.get("percent")),
                "resets_at": iso_to_unix(item.get("resets_at")),
                "window_minutes": minutes,
            })
        return windows
    legacy = [
        ("five_hour", "5h", "5h", 300),
        ("seven_day", "week", "week", 10080),
        ("seven_day_opus", "week_opus", "week opus", 10080),
        ("seven_day_sonnet", "week_sonnet", "week sonnet", 10080),
    ]
    for field, key, label, minutes in legacy:
        item = data.get(field)
        if isinstance(item, dict):
            windows.append({
                "key": key,
                "label": label,
                "used_percent": to_float(item.get("utilization")),
                "resets_at": iso_to_unix(item.get("resets_at")),
                "window_minutes": minutes,
            })
    return windows


def claude_statusline_snapshot(cached):
    """Snapshot written by the Claude Code statusline script, if any."""
    path = CLAUDE_DIR / "state" / "rate_limits.json"
    try:
        snap = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    written = to_int(snap.get("written_at"))
    five = to_float(snap.get("five_hour_used"))
    if written is None or five is None:
        return None
    week_resets = None
    if cached:
        for w in cached.get("windows", []):
            if w.get("key") == "week" and (w.get("resets_at") or 0) > now():
                week_resets = w["resets_at"]
    p = provider("claude", "Claude")
    p["plan"] = cached.get("plan") if cached else None
    p["fetched_at"] = written
    p["windows"] = [
        {"key": "5h", "label": "5h", "used_percent": five,
         "resets_at": to_int(snap.get("five_hour_resets_at")), "window_minutes": 300},
        {"key": "week", "label": "week", "used_percent": to_float(snap.get("seven_day_used")),
         "resets_at": week_resets, "window_minutes": 10080},
    ]
    return p


def claude_credentials() -> dict:
    return json.loads((CLAUDE_DIR / ".credentials.json").read_text())["claudeAiOauth"]


def claude_notice():
    """Warn when the Claude sign-in (refresh token) is about to end."""
    try:
        ends = (to_int(claude_credentials().get("refreshTokenExpiresAt")) or 0) / 1000
    except (OSError, ValueError, KeyError, TypeError):
        return None
    left = ends - now()
    if not ends or left > NOTICE_SIGNIN_SECONDS:
        return None
    if left <= 0:
        return "Claude sign-in ended, run: claude auth login"
    return f"Claude sign-in ends within {int(left // 86400) + 1}d, renew: claude auth login"


class TokenExpired(RuntimeError):
    pass


def fetch_claude_windows(creds: dict) -> list:
    expires_at = (to_int(creds.get("expiresAt")) or 0) / 1000
    if expires_at <= now() + 60:
        raise TokenExpired("token expired, open Claude Code to refresh")
    req = urllib.request.Request(CLAUDE_USAGE_URL, headers={
        "Authorization": "Bearer " + creds["accessToken"],
        "anthropic-beta": "oauth-2025-04-20",
        "Content-Type": "application/json",
        "User-Agent": "ai-limits/1.0",
    })
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as resp:
        return claude_from_usage(json.load(resp))


def collect_claude(cached) -> dict:
    p = provider("claude", "Claude")
    error = None
    try:
        creds = claude_credentials()
        p["plan"] = creds.get("subscriptionType")
        p["windows"] = fetch_claude_windows(creds)
        if not p["windows"]:
            raise RuntimeError("usage response has no windows")
        p["fetched_at"] = now()
        p["status"] = "ok"
        if any((w.get("used_percent") or 0) >= 100 for w in p["windows"]):
            p["limit_reached"] = "rate_limit_reached"
        return p
    except FileNotFoundError:
        try:
            find_binary("claude")
            error = "not signed in, run: claude auth login"
        except RuntimeError:
            error = "Claude CLI not installed"
    except urllib.error.HTTPError as exc:
        error = "sign-in rejected, run: claude auth login" if exc.code == 401 else f"HTTP {exc.code}"
    except urllib.error.URLError:
        error = "offline, will retry"
    except (OSError, ValueError, KeyError, RuntimeError) as exc:
        error = short_error(exc)

    # Fallbacks: the fresher of the statusline snapshot and the cache.
    candidates = [c for c in (claude_statusline_snapshot(cached), cached) if c and c.get("fetched_at")]
    if not candidates:
        p["error"] = error
        return p
    best = dict(max(candidates, key=lambda c: c["fetched_at"]))
    best["plan"] = best.get("plan") or p["plan"]
    return drop_passed_resets(mark_fallback(best, error))


# ---------------------------------------------------------------- Codex


def codex_binary() -> str:
    return find_binary("codex")


class CodexRpc:
    """Minimal JSON-RPC client for `codex app-server` over stdio."""

    def __init__(self):
        env = dict(os.environ, CODEX_HOME=str(CODEX_HOME))
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        self.proc = subprocess.Popen(
            [codex_binary(), "app-server"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, bufsize=1, env=env, cwd=str(CACHE_DIR),
        )
        self.next_id = 0
        self.request("initialize", {
            "clientInfo": {"name": "ai_limits", "version": "1.0"},
            "capabilities": {"experimentalApi": True},
        })
        self.notify("initialized")

    def _send(self, msg: dict) -> None:
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()

    def notify(self, method: str) -> None:
        self._send({"method": method})

    def request(self, method: str, params: dict) -> dict:
        rid = self.next_id
        self.next_id += 1
        self._send({"method": method, "id": rid, "params": params})
        deadline = time.monotonic() + RPC_TIMEOUT
        while time.monotonic() < deadline:
            ready, _, _ = select.select([self.proc.stdout], [], [], 1)
            if not ready:
                if self.proc.poll() is not None:
                    raise RuntimeError("codex app-server exited")
                continue
            line = self.proc.stdout.readline()
            if not line:
                raise RuntimeError("codex app-server closed the connection")
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if msg.get("id") != rid or "method" in msg:
                continue
            if "error" in msg:
                err = msg["error"]
                raise RuntimeError(str(err.get("message") if isinstance(err, dict) else err)[:120])
            return msg.get("result") or {}
        raise RuntimeError(f"{method} timed out")

    def close(self) -> None:
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.terminate()
            self.proc.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            self.proc.kill()


def codex_windows(snapshot: dict, prefix: str = "") -> list:
    windows = []
    for slot in ("primary", "secondary"):
        w = snapshot.get(slot)
        if not isinstance(w, dict):
            continue
        minutes = to_int(w.get("windowDurationMins"))
        label = window_label(minutes)
        windows.append({
            "key": (prefix + "_" if prefix else "") + label.replace(" ", "_"),
            "label": (prefix + " " if prefix else "") + label,
            "used_percent": to_float(w.get("usedPercent")),
            "resets_at": to_int(w.get("resetsAt")),
            "window_minutes": minutes,
        })
    return windows


def codex_from_rate_limits(result: dict) -> dict:
    p = provider("codex", "Codex")
    main = result.get("rateLimits") or {}
    p["plan"] = main.get("planType")
    p["windows"] = codex_windows(main)
    main_id = main.get("limitId")
    for limit_id, snap in (result.get("rateLimitsByLimitId") or {}).items():
        if limit_id == main_id or not isinstance(snap, dict):
            continue
        p["windows"].extend(codex_windows(snap, prefix=snap.get("limitName") or limit_id))
    reached = main.get("rateLimitReachedType")
    if not reached and result.get("ordinaryUsageAllowed") is False:
        reached = "usage_not_allowed"
    p["limit_reached"] = reached
    summary = result.get("rateLimitResetCredits")
    if isinstance(summary, dict):
        credits = [
            {
                "id": c.get("id"),
                "title": c.get("title"),
                "granted_at": to_int(c.get("grantedAt")),
                "expires_at": to_int(c.get("expiresAt")),
            }
            for c in (summary.get("credits") or [])
            if isinstance(c, dict) and c.get("status") == "available" and c.get("id")
            and (to_int(c.get("expiresAt")) is None or to_int(c.get("expiresAt")) > now())
        ]
        credits.sort(key=lambda c: (c["expires_at"] is None, c["expires_at"] or 0))
        p["resets"] = {"available": to_int(summary.get("availableCount")) or 0, "credits": credits}
    p["fetched_at"] = now()
    p["status"] = "ok"
    return p


def codex_session_snapshot():
    """Latest rate_limits event from Codex session logs (written by the CLI)."""
    sessions = CODEX_HOME / "sessions"
    try:
        files = sorted(sessions.glob("*/*/*/*.jsonl"), key=lambda f: f.stat().st_mtime, reverse=True)[:3]
    except OSError:
        return None
    for f in files:
        last = None
        try:
            with f.open() as fh:
                for line in fh:
                    if '"rate_limits"' in line:
                        last = line
        except OSError:
            continue
        if not last:
            continue
        try:
            msg = json.loads(last)
            limits = msg.get("payload", {}).get("rate_limits") or msg.get("rate_limits")
            if not isinstance(limits, dict):
                payload = msg.get("payload", {})
                limits = payload.get("info", {}).get("rate_limits") if isinstance(payload, dict) else None
            if not isinstance(limits, dict):
                continue
        except (ValueError, AttributeError):
            continue
        p = provider("codex", "Codex")
        windows = []
        for slot in ("primary", "secondary"):
            w = limits.get(slot)
            if isinstance(w, dict):
                minutes = to_int(w.get("window_minutes"))
                windows.append({
                    "key": window_label(minutes), "label": window_label(minutes),
                    "used_percent": to_float(w.get("used_percent")),
                    "resets_at": to_int(w.get("resets_at")), "window_minutes": minutes,
                })
        p["windows"] = windows
        p["fetched_at"] = int(f.stat().st_mtime)
        return p
    return None


def fetch_codex() -> dict:
    rpc = CodexRpc()
    try:
        return codex_from_rate_limits(rpc.request("account/rateLimits/read", {}))
    finally:
        rpc.close()


def collect_codex(cached) -> dict:
    rpc = None
    try:
        rpc = CodexRpc()
        return codex_from_rate_limits(rpc.request("account/rateLimits/read", {}))
    except (OSError, ValueError, RuntimeError) as exc:
        error = short_error(exc)
        if "authentication required" in error or "not logged in" in error.lower():
            error = "not signed in, run: codex login"
        elif "binary not found" in error:
            error = "Codex CLI not installed"
    finally:
        if rpc:
            rpc.close()
    session = codex_session_snapshot()
    candidates = [c for c in (session, cached) if c and c.get("fetched_at")]
    if not candidates:
        p = provider("codex", "Codex")
        p["error"] = error
        return p
    best = dict(max(candidates, key=lambda c: c["fetched_at"]))
    if cached:
        best["plan"] = best.get("plan") or cached.get("plan")
        if best is not cached and best.get("resets") is None:
            best["resets"] = cached.get("resets")
    return drop_passed_resets(mark_fallback(best, error))


# ---------------------------------------------------------------- Google


def agy_binary() -> str:
    if AGY_BINARY.exists():
        return str(AGY_BINARY)
    return find_binary("agy")


def agy_installed() -> bool:
    try:
        agy_binary()
        return True
    except RuntimeError:
        return False


def _loopback_listen_ports(pid: str) -> list:
    """Ports a process listens on at 127.0.0.1 or ::1 (pure /proc, no tools)."""
    inodes = set()
    try:
        for fd in os.listdir(f"/proc/{pid}/fd"):
            try:
                link = os.readlink(f"/proc/{pid}/fd/{fd}")
            except OSError:
                continue
            if link.startswith("socket:["):
                inodes.add(link[8:-1])
    except OSError:
        return []
    ports = []
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            rows = Path(table).read_text().splitlines()[1:]
        except OSError:
            continue
        for row in rows:
            f = row.split()
            if len(f) < 10 or f[3] != "0A" or f[9] not in inodes:
                continue
            addr, port = f[1].split(":")
            if addr in ("0100007F", "00000000000000000000000001000000"):
                ports.append(int(port, 16))
    return ports


def agy_endpoints() -> list:
    """Local language-server endpoints of an Antigravity that is already running.

    Never starts anything: the agy CLI (and the IDE) serve the language-server
    API on loopback ports while they run; the IDE hub also writes its ports and
    CSRF token to ~/.gemini/antigravity/daemon/hub_*.json.
    """
    endpoints = []
    for f in sorted(AGY_DAEMON_DIR.glob("hub_*.json")):
        try:
            hub = json.loads(f.read_text())
        except (OSError, ValueError):
            continue
        if not hub.get("pid") or not Path(f"/proc/{hub['pid']}").exists():
            continue
        csrf = hub.get("csrfToken")
        if hub.get("httpPort"):
            endpoints.append(("http", int(hub["httpPort"]), csrf))
        if hub.get("httpsPort"):
            endpoints.append(("https", int(hub["httpsPort"]), csrf))
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            comm = Path(f"/proc/{pid}/comm").read_text().strip()
        except OSError:
            continue
        if comm != "agy" and not comm.startswith("language_server"):
            continue
        csrf = None
        try:
            args = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
            if b"--csrf_token" in args:
                csrf = args[args.index(b"--csrf_token") + 1].decode()
        except (OSError, IndexError, UnicodeDecodeError):
            pass
        for port in _loopback_listen_ports(pid):
            endpoints.append(("http", port, csrf))
            endpoints.append(("https", port, csrf))
    return endpoints


def ls_call(endpoint, method: str) -> dict:
    scheme, port, csrf = endpoint
    headers = {"Content-Type": "application/json", "Connect-Protocol-Version": "1"}
    if csrf:
        headers["X-Codeium-Csrf-Token"] = csrf
    handlers = [urllib.request.ProxyHandler({})]
    if scheme == "https":
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE  # loopback self-signed certificate
        handlers.append(urllib.request.HTTPSHandler(context=ctx))
    req = urllib.request.Request(f"{scheme}://127.0.0.1:{port}/{LS_SERVICE}/{method}",
                                 data=b"{}", headers=headers)
    with urllib.request.build_opener(*handlers).open(req, timeout=LS_TIMEOUT) as resp:
        return json.load(resp)


def google_group_label(name: str) -> str:
    name = name.strip()
    for suffix in (" Models", " models"):
        name = name.removesuffix(suffix)
    return name.replace(" and ", "/") or "models"


def google_window_label(window) -> str:
    w = str(window or "").lower()
    if "week" in w:
        return "week"
    if "day" in w:
        return "day"
    if "hour" in w or "5" in w:
        return "5h"
    return w or "window"


def google_from_quota(summary: dict, status) -> dict:
    p = provider("google", "Google")
    tier = ((status or {}).get("userStatus") or {}).get("userTier") or {}
    p["plan"] = (tier.get("id") or "").removesuffix("-tier") or None
    minutes = {"5h": 300, "day": 1440, "week": 10080}
    for group in (summary.get("response") or {}).get("groups") or []:
        name = google_group_label(group.get("displayName") or "")
        buckets = group.get("buckets") or []
        group_windows = []
        for b in buckets:
            wl = google_window_label(b.get("window"))
            reset = iso_to_unix(b.get("resetTime"))
            frac = b.get("remainingFraction")
            # proto3 JSON omits zero values: no fraction but a reset time means 0 left.
            used = None if frac is None and reset is None else round((1 - float(frac or 0)) * 100, 1)
            group_windows.append({
                "key": b.get("bucketId") or name,
                "label": name if len(buckets) == 1 else f"{name} {wl}",
                "used_percent": used,
                "resets_at": reset,
                "window_minutes": minutes.get(wl),
                "group": name,
            })
        group_windows.sort(key=lambda w: w.get("window_minutes") or 10**9)
        p["windows"].extend(group_windows)
    if not p["windows"]:
        raise RuntimeError("no quota buckets in the response")
    if any((w["used_percent"] or 0) >= 100 for w in p["windows"]):
        p["limit_reached"] = "rate_limit_reached"
    p["fetched_at"] = now()
    p["status"] = "ok"
    return p


def collect_google(cached):
    """Quotas from a running Antigravity; otherwise the last known values."""
    if not agy_installed() and not cached:
        return None
    error = "agy not running"
    for endpoint in agy_endpoints():
        try:
            summary = ls_call(endpoint, "RetrieveUserQuotaSummary")
        except (OSError, ValueError):
            continue
        try:
            status = ls_call(endpoint, "GetUserStatus")
        except (OSError, ValueError):
            status = None
        try:
            p = google_from_quota(summary, status)
        except (RuntimeError, TypeError, ValueError) as exc:
            error = short_error(exc)
            break
        if not p["plan"] and cached:
            p["plan"] = cached.get("plan")
        return p
    if not cached or not cached.get("fetched_at"):
        p = provider("google", "Google")
        p["error"] = "start agy once to load quotas"
        return p
    return drop_passed_resets(mark_fallback(dict(cached), error))


# ---------------------------------------------------------------- commands


def five_hour_window(windows: list):
    for w in windows or []:
        if w.get("key") == "5h":
            return w
    return None


def window_running(w, t=None) -> bool:
    """True when the window has started and has a fixed reset time."""
    if not w:
        return False
    if isinstance(w.get("running"), bool):
        return w["running"]
    t = now() if t is None else t
    resets = w.get("resets_at")
    if not resets or resets <= t:
        return False
    minutes = w.get("window_minutes")
    if (w.get("used_percent") or 0) > 0 or not minutes:
        return True
    return resets - t < minutes * 60 - IDLE_SLACK_SECONDS


def mark_running(p: dict, cached) -> None:
    """Set windows[].running. A window that looks idle but kept the reset time
    of an earlier fetch has started (a fresh window at 0 percent looks idle
    for its first minute). Non-Codex providers use resets_at=None when idle,
    so any newly-set future resets_at means the window just started."""
    t = now()
    earlier = {}
    if cached and (cached.get("fetched_at") or 0) < (p.get("fetched_at") or 0) - 10:
        earlier = {w.get("key"): w.get("resets_at") for w in cached.get("windows") or []}
    for w in p.get("windows") or []:
        w.pop("running", None)
        running = window_running(w, t)
        resets = w.get("resets_at")
        if not running and resets and resets > t:
            if p.get("id") != "codex":
                running = True
            else:
                prev = earlier.get(w.get("key"))
                if prev and abs(prev - resets) <= 2:
                    running = True
        w["running"] = running


def five_hour_running(windows: list) -> bool:
    return window_running(five_hour_window(windows))


def five_hour_started(read) -> bool:
    """Poll after a handshake: running, or the reset time stopped sliding."""
    prev = None
    for attempt in range(5):
        w = five_hour_window(read())
        if window_running(w):
            return True
        resets = (w or {}).get("resets_at")
        if prev and resets and abs(resets - prev) <= 1:
            return True
        prev = resets
        time.sleep(2)
    return False


def google_five_hour(windows: list) -> list:
    return [w for w in windows or [] if w.get("window_minutes") == 300]


def google_idle_groups(windows: list) -> list:
    """Quota groups with a known handshake model and an idle (not running) 5h window."""
    groups = []
    for w in google_five_hour(windows):
        group = w.get("group") or w.get("label")
        running = window_running(w)
        if group in GOOGLE_HANDSHAKE_MODELS and not running and group not in groups:
            groups.append(group)
    return groups


def google_handshake_state(p: dict) -> dict:
    if not p.get("windows"):
        return {"available": False, "reason": "no usage data"}
    if not google_five_hour(p["windows"]):
        return {"available": False, "reason": "no 5h window on this plan"}
    if not agy_installed():
        return {"available": False, "reason": "agy not installed"}
    if not google_idle_groups(p["windows"]):
        return {"available": False, "reason": "5h window is running"}
    return {"available": True, "reason": None}


def handshake_state(p: dict) -> dict:
    if p["id"] == "google":
        return google_handshake_state(p)
    if not p.get("windows"):
        return {"available": False, "reason": "no usage data"}
    if five_hour_running(p["windows"]):
        return {"available": False, "reason": "5h window is running"}
    return {"available": True, "reason": None}


def collect() -> dict:
    cache = load_cache()
    providers = [collect_claude(cache.get("claude")), collect_codex(cache.get("codex"))]
    google = collect_google(cache.get("google"))
    if google:
        providers.append(google)
    for p in providers:
        mark_running(p, cache.get(p["id"]))
        p["handshake"] = handshake_state(p) if p["id"] in HANDSHAKE_PROVIDERS else None
        p["notice"] = claude_notice() if p["id"] == "claude" else None
    state = {"version": 1, "generated_at": now(), "providers": providers}
    save_state(state)
    return state


def run_quiet(argv: list, env=None, cwd=None) -> None:
    """Run a CLI in a throwaway (or the given) directory; raise with a short reason on failure."""
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="handshake-", dir=CACHE_DIR) as scratch:
        try:
            proc = subprocess.run(argv, cwd=cwd or scratch, env=env, stdin=subprocess.DEVNULL,
                                  capture_output=True, text=True, timeout=HANDSHAKE_TIMEOUT)
        except subprocess.TimeoutExpired:
            raise RuntimeError("request timed out")
    if proc.returncode != 0:
        lines = [ln.strip() for ln in (proc.stderr or proc.stdout or "").splitlines() if ln.strip()]
        err_line = next((ln for ln in lines if ln.lower().startswith("error:")), None)
        detail = err_line or (lines[-1] if lines else "no output")
        raise RuntimeError(f"exit {proc.returncode}: {detail[:90]}")


def find_binary(name: str) -> str:
    found = shutil.which(name)
    if found:
        return found
    fallback = HOME / ".local" / "bin" / name
    if fallback.exists():
        return str(fallback)
    raise RuntimeError(f"{name} binary not found")


def google_read() -> tuple:
    """(windows, live): live is true when a running agy answered."""
    p = collect_google(load_cache().get("google")) or {}
    return p.get("windows") or [], p.get("status") == "ok"


def agy_available_models() -> list:
    """Return available agy model IDs, or [] if the query fails."""
    try:
        proc = subprocess.run(
            [agy_binary(), "models"],
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=15,
        )
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        return []
    if proc.returncode != 0:
        return []
    models = []
    for line in (proc.stdout or "").splitlines():
        parts = line.strip().split()
        if parts and "-" in parts[0]:
            models.append(parts[0])
    return models


def resolve_google_handshake_model(group: str, available: list) -> str:
    """Pick a valid cheap agy model for the quota group."""
    preferred = GOOGLE_HANDSHAKE_MODELS.get(group)
    if not available or preferred in available:
        return preferred
    if group == "Gemini":
        candidates = [m for m in available if m.startswith("gemini-") and "orchestrator" not in m]
    else:
        candidates = [m for m in available if m.startswith(("claude-", "gpt-"))]
    low = [m for m in candidates if m.endswith("-low")]
    return (low or candidates or [preferred])[0]


def handshake_google() -> dict:
    """One minimal request per quota group whose 5h window is idle."""
    try:
        agy_bin = agy_binary()
    except RuntimeError:
        return {"ok": False, "message": "agy not installed"}
    windows, live = google_read()
    idle = google_idle_groups(windows)
    if not idle:
        running = google_five_hour(windows)
        return {"ok": False, "message": "5h window is already running" if running else "no 5h window on this plan"}

    available_models = agy_available_models()
    # A fixed directory: agy remembers the working directory as a project.
    GOOGLE_HANDSHAKE_DIR.mkdir(parents=True, exist_ok=True)
    for group in idle:
        model = resolve_google_handshake_model(group, available_models)
        run_quiet([agy_bin, "-p", f"{HANDSHAKE_INSTRUCTIONS} {HANDSHAKE_INPUT}",
                   "--model", model, "--disable-slash-commands",
                   "--print-timeout", f"{HANDSHAKE_TIMEOUT}s"],
                  cwd=GOOGLE_HANDSHAKE_DIR)
    if not live:
        return {"ok": True, "message": "request sent, open agy to see the window"}
    idle_set = set(idle)
    for attempt in range(4):
        t = now()
        resets = [w["resets_at"] for w in google_five_hour(google_read()[0])
                  if (w.get("group") or w.get("label")) in idle_set
                  and w.get("resets_at") and w["resets_at"] > t]
        if resets:
            return {"ok": True, "message": f"5h window started, resets at {datetime.fromtimestamp(min(resets)).strftime('%H:%M')}"}
        time.sleep(2)
    return {"ok": True, "message": "request sent, window not visible yet"}


def handshake(pid: str) -> dict:
    """Start the 5h window with a minimal request, then confirm it is running."""
    try:
        if pid == "google":
            return handshake_google()
        if pid == "claude":
            # Re-read the file each time: the CLI request refreshes an expired token.
            read = lambda: fetch_claude_windows(claude_credentials())
            argv = [find_binary("claude"), "-p", HANDSHAKE_INPUT,
                    "--model", CLAUDE_HANDSHAKE_MODEL, "--system-prompt", HANDSHAKE_INSTRUCTIONS,
                    "--tools", "", "--strict-mcp-config", "--setting-sources", "project",
                    "--no-session-persistence"]
            env = None
        elif pid == "codex":
            read = lambda: fetch_codex()["windows"]
            argv = [codex_binary(), "exec", "--skip-git-repo-check", "--ephemeral",
                    "--ignore-user-config", "--ignore-rules", "-s", "read-only",
                    "-m", CODEX_HANDSHAKE_MODEL, "-c", f'model_reasoning_effort="{CODEX_HANDSHAKE_EFFORT}"',
                    f"{HANDSHAKE_INSTRUCTIONS} {HANDSHAKE_INPUT}"]
            env = dict(os.environ, CODEX_HOME=str(CODEX_HOME))
        else:
            return {"ok": False, "message": f"unknown provider: {pid}"}

        # Fresh check first: a running window needs no request and no tokens.
        # With an expired Claude token only the cached state can tell.
        try:
            windows = read()
        except TokenExpired:
            windows = (load_cache().get(pid) or {}).get("windows") or []
        if five_hour_running(windows):
            return {"ok": False, "message": "5h window is already running"}
        run_quiet(argv, env)
        try:
            started = five_hour_started(read)
        except TokenExpired:
            return {"ok": True, "message": "request sent, token still expired"}
        if started:
            w = five_hour_window(read()) or {}
            if w.get("resets_at"):
                when = datetime.fromtimestamp(w["resets_at"]).strftime("%H:%M")
                return {"ok": True, "message": f"5h window started, resets at {when}"}
            return {"ok": True, "message": "5h window started"}
        return {"ok": True, "message": "request sent, window not visible yet"}
    except urllib.error.HTTPError as exc:
        return {"ok": False, "message": f"HTTP {exc.code}"}
    except (OSError, ValueError, KeyError, RuntimeError) as exc:
        return {"ok": False, "message": short_error(exc)}


def codex_reset(credit_id) -> dict:
    params = {"idempotencyKey": str(uuid.uuid4())}
    if credit_id:
        params["creditId"] = credit_id
    rpc = None
    try:
        rpc = CodexRpc()
        result = rpc.request("account/rateLimitResetCredit/consume", params)
        outcome = result.get("outcome") or "error"
        messages = {
            "reset": "Codex limits reset",
            "nothingToReset": "nothing to reset right now",
            "noCredit": "no reset credits available",
            "alreadyRedeemed": "already redeemed",
        }
        return {"ok": outcome == "reset", "outcome": outcome, "message": messages.get(outcome, str(outcome))}
    except (OSError, ValueError, RuntimeError) as exc:
        return {"ok": False, "outcome": "error", "message": short_error(exc)}
    finally:
        if rpc:
            rpc.close()


def human_delta(seconds: int) -> str:
    if seconds <= 0:
        return "now"
    days, rem = divmod(seconds, 86400)
    hours, rem = divmod(rem, 3600)
    minutes = rem // 60
    if days:
        return f"{days}d {hours}h"
    if hours:
        return f"{hours}h {minutes}m"
    return f"{minutes}m"


def show(state: dict) -> str:
    t = now()
    lines = []
    for p in state["providers"]:
        head = f"{p['name']} ({p.get('plan') or '?'})"
        if p["status"] != "ok":
            age = f", data {human_delta(t - p['fetched_at'])} old" if p.get("fetched_at") else ""
            head += f"  [{p['status']}{age}: {p.get('error')}]"
        elif p.get("error"):
            head += f"  [fallback: {p['error']}]"
        if p.get("limit_reached"):
            head += f"  LIMIT REACHED ({p['limit_reached']})"
        hs = p.get("handshake") or {}
        head += "  [handshake ready]" if hs.get("available") else ""
        lines.append(head)
        if p.get("notice"):
            lines.append(f"  ! {p['notice']}")
        for w in p["windows"]:
            pct = w.get("used_percent")
            pct_s = "?" if pct is None else f"{pct:.0f}%"
            resets = w.get("resets_at")
            if not window_running(w, t):
                lines.append(f"  {w['label']:<10} {pct_s:>5}  not started")
                continue
            when = human_delta(resets - t) + datetime.fromtimestamp(resets).strftime(" (%a %H:%M)")
            lines.append(f"  {w['label']:<10} {pct_s:>5}  resets in {when}")
        resets = p.get("resets")
        if resets is not None:
            line = f"  reset credits: {resets['available']}"
            if resets["credits"] and resets["credits"][0].get("expires_at"):
                exp = resets["credits"][0]["expires_at"]
                line += f", next expires in {human_delta(exp - t)}" + datetime.fromtimestamp(exp).strftime(" (%a %H:%M)")
            lines.append(line)
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("collect", help="print state JSON and cache it")
    sub.add_parser("show", help="print a human-readable summary")
    reset = sub.add_parser("codex-reset", help="redeem one Codex reset credit (irreversible)")
    reset.add_argument("--credit-id", default=None)
    hs = sub.add_parser("handshake", help="start an idle 5h window with a minimal request")
    hs.add_argument("provider", choices=["claude", "codex", "google"])
    args = parser.parse_args()

    if args.cmd == "collect":
        print(json.dumps(collect()))
    elif args.cmd == "show":
        print(show(collect()))
    elif args.cmd == "codex-reset":
        print(json.dumps(codex_reset(args.credit_id)))
    elif args.cmd == "handshake":
        print(json.dumps(handshake(args.provider)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
