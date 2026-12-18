// AI Limits - UI and logic of the top-bar tray indicator and
// under-calendar panel section.
//
// This module is loaded (and hot-reloaded) by extension.js. It must import
// only gi:// and resource:// modules. Data comes from the collector script
// (ai_limits.py) that lives next to this file.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

const DEFAULT_INTERVAL_SECONDS = 180;
const COLLECTOR_TIMEOUT_SECONDS = 60;
// A handshake runs a CLI request (agy loads its MCP servers first); the collector caps it at 90 s.
const HANDSHAKE_TIMEOUT_SECONDS = 150;
const TICK_SECONDS = 30;
const CONFIRM_SECONDS = 5;
const RESULT_SECONDS = 10;
const HANDSHAKE_RECHECK_SECONDS = 20;

const TRAY_ROLE = 'ai-limits';
const TRAY_TAGS = {
    claude: 'CL',
    codex: 'CX',
    google: 'GG',
};
const SHORT_WINDOW_NAMES = {
    'week': 'wk',
    'Gemini week': 'Gem wk',
    'Gemini 5h': 'Gem 5h',
    'Claude/GPT week': 'C/G wk',
    'Claude/GPT 5h': 'C/G 5h',
};
const TRAY_BAR_H = 14;
const TRAY_BAR_W = 26;
const PACE_BAR_H = 12;

// Levels by percent left: red up to 10, amber up to 40.
const CRIT_LEFT = 10;
const WARN_LEFT = 40;

// Handshake reasons that only pass with time; any other reason (no 5h window
// on this plan, CLI not installed, no data) hides the button.
const HANDSHAKE_WAIT_REASONS = ['5h window is running'];
const HANDSHAKE_REASON_TEXT = {
    'no 5h window on this plan': 'no 5h window',
    'agy not installed': 'agy not installed',
    'no usage data': 'no data yet',
};

// Clear but not neon colours; keep in step with stylesheet.css.
const RGB = {
    track: [0xff, 0xff, 0xff],
    ok: [0x3d, 0xd6, 0x8c],
    warn: [0xf5, 0xa6, 0x23],
    crit: [0xff, 0x5c, 0x5c],
    none: [0x6f, 0x73, 0x7a],
    time: [0x5b, 0xa8, 0xff],
};

const RESET_OUTCOMES = {
    reset: 'Reset applied',
    nothingToReset: 'Nothing to reset',
    noCredit: 'No reset credit available',
    alreadyRedeemed: 'Credit already redeemed',
    error: 'Reset failed',
};

// ---------------------------------------------------------------------------
// Formatting helpers

function fmtCountdown(seconds) {
    // seconds > 0. Under 24h: "2h 40m", otherwise "2d 3h".
    if (seconds >= 86400) {
        const days = Math.floor(seconds / 86400);
        const hours = Math.floor((seconds % 86400) / 3600);
        return `${days}d ${hours}h`;
    }
    const minutes = Math.floor(seconds / 60);
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    if (h > 0)
        return `${h}h ${m}m`;
    return `${Math.max(m, 1)}m`;
}

function fmtAge(seconds) {
    if (seconds >= 86400)
        return `${Math.floor(seconds / 86400)}d`;
    if (seconds >= 3600)
        return `${Math.floor(seconds / 3600)}h`;
    return `${Math.max(Math.floor(seconds / 60), 1)}m`;
}

function fmtClock(unixSeconds) {
    const dt = GLib.DateTime.new_from_unix_local(unixSeconds);
    return dt ? dt.format('%H:%M') : '-';
}

function levelFor(left) {
    if (left <= CRIT_LEFT)
        return 'crit';
    if (left <= WARN_LEFT)
        return 'warn';
    return 'ok';
}

// The collector marks windows[].running; older state files lack it.
function windowRunning(win, now) {
    if (typeof win.running === 'boolean')
        return win.running;
    return isNum(win.resets_at) && win.resets_at > now;
}

function windowMetrics(win, now) {
    const hasPct = isNum(win.used_percent);
    const left = hasPct ? 100 - Math.max(0, Math.min(100, win.used_percent)) : null;
    const level = hasPct ? levelFor(left) : 'none';
    const running = windowRunning(win, now);
    const seconds = isNum(win.window_minutes) ? win.window_minutes * 60 : 0;
    const remaining = running && isNum(win.resets_at) ? Math.max(win.resets_at - now, 0) : 0;
    const elapsed = running && seconds > 0 ? Math.max(0, Math.min(1, 1 - remaining / seconds)) : 0;
    const timeLeft = running && seconds > 0 ? Math.max(0, Math.min(1, remaining / seconds)) : 0;
    const rawName = String(win.label ?? win.key ?? '?');
    const shortName = SHORT_WINDOW_NAMES[rawName] ?? rawName;
    return {hasPct, left, level, running, seconds, remaining, elapsed, timeLeft, rawName, shortName};
}

function isFiveHourWindow(win) {
    return win?.window_minutes === 300 || String(win?.key ?? '').includes('5h');
}

function isWeeklyWindow(win) {
    return win?.window_minutes === 10080 || String(win?.key ?? '').includes('week');
}

function orderWindows(windows) {
    if (!Array.isArray(windows) || windows.length <= 1)
        return Array.isArray(windows) ? windows : [];
    const groups = new Map();
    for (const win of windows) {
        const g = win?.group ?? '';
        if (!groups.has(g))
            groups.set(g, []);
        groups.get(g).push(win);
    }
    const ordered = [];
    for (const list of groups.values()) {
        const sorted = [...list].sort((a, b) => {
            const ma = isNum(a?.window_minutes) ? a.window_minutes : Number.MAX_SAFE_INTEGER;
            const mb = isNum(b?.window_minutes) ? b.window_minutes : Number.MAX_SAFE_INTEGER;
            return ma - mb;
        });
        ordered.push(...sorted);
    }
    return ordered;
}

function trayFiveHourWindow(provider, windows) {
    if (!Array.isArray(windows) || windows.length === 0)
        return null;
    if (provider?.id === 'google') {
        const gemini = windows.filter(w => w?.group === 'Gemini');
        const pool = gemini.length > 0 ? gemini : windows;
        return pool.find(isFiveHourWindow) ?? pool[0] ?? null;
    }
    return windows.find(isFiveHourWindow) ?? windows[0] ?? null;
}

function providerSummary(provider, now) {
    const windows = Array.isArray(provider.windows) ? provider.windows : [];
    const fiveHour = trayFiveHourWindow(provider, windows);
    const m = fiveHour ? windowMetrics(fiveHour, now) : null;
    const hasData = Boolean(m?.hasPct);
    const minLeft = hasData ? m.left : null;
    const status = provider.status ?? 'ok';
    const isStale = status === 'stale';
    const isError = status !== 'ok' && !isStale && !hasData;
    const limitReached = Boolean(provider.limit_reached);

    let level = hasData ? levelFor(minLeft) : 'none';
    if (limitReached || isError)
        level = 'crit';

    let text = '--';
    if (limitReached && (!hasData || minLeft <= 0.5))
        text = '0%';
    else if (isError)
        text = 'ERR';
    else if (hasData)
        text = `${Math.round(minLeft)}%`;

    return {
        tag: TRAY_TAGS[provider.id] ?? String(provider.id ?? '?').slice(0, 2).toUpperCase(),
        text,
        level,
        isStale,
        isError,
        limitReached,
        hasCredit: isNum(provider.resets?.available) && provider.resets.available > 0,
        bar: m,
    };
}

// ---------------------------------------------------------------------------
// Cairo drawing (St.DrawingArea). Only methods of the context are used, so no
// extra module import is needed.

function rgba(cr, name, alpha = 1) {
    const [r, g, b] = RGB[name];
    cr.setSourceRGBA(r / 255, g / 255, b / 255, alpha);
}

function roundedRect(cr, x, y, w, h, r) {
    if (w <= 0 || h <= 0)
        return;
    const rad = Math.min(r, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
    cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
    cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
    cr.arc(x + rad, y + rad, rad, Math.PI, 1.5 * Math.PI);
    cr.closePath();
}

function drawMicroBar(cr, x, y, w, h, m) {
    const rad = h / 2;
    if (!m || !m.hasPct) {
        roundedRect(cr, x, y, w, h, rad);
        rgba(cr, 'track', 0.12);
        cr.fill();
        return;
    }

    if (!m.running) {
        // Idle window: outlined track + subtle blue dot so "ready for handshake"
        // is immediately distinct from a full running window.
        roundedRect(cr, x + 0.5, y + 0.5, w - 1, h - 1, rad);
        rgba(cr, 'time', 0.50);
        cr.setLineWidth(1);
        cr.stroke();

        cr.arc(x + rad + 0.5, y + h / 2, 1.3, 0, 2 * Math.PI);
        rgba(cr, 'time', 0.90);
        cr.fill();
        return;
    }

    roundedRect(cr, x, y, w, h, rad);
    rgba(cr, 'track', 0.16);
    cr.fill();

    const frac = Math.max(0, Math.min(1, m.left / 100));
    if (frac > 0.005) {
        const fillW = Math.max(h, w * frac);
        roundedRect(cr, x, y, fillW, h, rad);
        rgba(cr, m.level, 0.95);
        cr.fill();
    } else {
        roundedRect(cr, x + 0.5, y + 0.5, w - 1, h - 1, rad);
        rgba(cr, 'crit', 0.80);
        cr.setLineWidth(1);
        cr.stroke();
    }

    if (m.seconds > 0) {
        const tx = Math.max(x + 1, Math.min(x + w - 1, x + w * m.timeLeft));
        cr.setLineWidth(1.5);
        rgba(cr, 'track', 0.85);
        cr.moveTo(tx, y - 0.5);
        cr.lineTo(tx, y + h + 0.5);
        cr.stroke();
    }
}

function drawTrayBar(cr, width, height, bar) {
    const barH = 7;
    const y = Math.floor((height - barH) / 2);
    drawMicroBar(cr, 0, y, width, barH, bar);
}

function drawPaceBar(cr, width, height, m) {
    const qH = 5;
    const tH = 2;
    const gap = 2;
    const yQ = Math.floor((height - (qH + gap + tH)) / 2);
    const yT = yQ + qH + gap;

    // Quota track
    roundedRect(cr, 0, yQ, width, qH, qH / 2);
    rgba(cr, 'track', m.running ? 0.14 : 0.08);
    cr.fill();

    if (m.hasPct) {
        const frac = Math.max(0, Math.min(1, m.left / 100));
        if (frac > 0.005) {
            roundedRect(cr, 0, yQ, Math.max(qH, width * frac), qH, qH / 2);
            rgba(cr, m.level, m.running ? 0.95 : 0.45);
            cr.fill();
        } else if (m.running) {
            roundedRect(cr, 0.5, yQ + 0.5, width - 1, qH - 1, qH / 2);
            rgba(cr, 'crit', 0.75);
            cr.setLineWidth(1);
            cr.stroke();
        }
    }

    // Time-remaining sub-bar + pace tick on quota bar
    roundedRect(cr, 0, yT, width, tH, tH / 2);
    rgba(cr, 'track', 0.07);
    cr.fill();

    if (m.running && m.seconds > 0) {
        if (m.timeLeft > 0.005) {
            roundedRect(cr, 0, yT, Math.max(tH, width * m.timeLeft), tH, tH / 2);
            rgba(cr, 'time', 0.90);
            cr.fill();
        }
        const tx = Math.max(1, Math.min(width - 1, width * m.timeLeft));
        cr.setLineWidth(1.5);
        rgba(cr, 'track', 0.85);
        cr.moveTo(tx, yQ - 1);
        cr.lineTo(tx, yQ + qH + 1);
        cr.stroke();
    }
}

function drawingArea(width, height, paint, extraProps = {}) {
    const area = new St.DrawingArea({
        style: width ? `width: ${width}px; height: ${height}px;` : `height: ${height}px;`,
        y_align: Clutter.ActorAlign.CENTER,
        ...extraProps,
    });
    area.connect('repaint', a => {
        const cr = a.get_context();
        try {
            const [w, h] = a.get_surface_size();
            paint(cr, w, h);
        } catch (e) {
            console.warn(`ai-limits: draw failed: ${e.message}`);
        } finally {
            cr.$dispose();
        }
    });
    return area;
}

function shorten(text, max = 90) {
    const s = String(text ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

function isNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
}

// ---------------------------------------------------------------------------
// Small async wrappers (no blocking calls on the shell main loop)

function loadFileContents(file, cancellable) {
    return new Promise((resolve, reject) => {
        file.load_contents_async(cancellable, (f, res) => {
            try {
                const [ok_, contents] = f.load_contents_finish(res);
                resolve(new TextDecoder().decode(contents));
            } catch (e) {
                reject(e);
            }
        });
    });
}

// ---------------------------------------------------------------------------

export class AiLimitsUi {
    constructor({path}) {
        // Nothing but plain data here; everything is created in enable().
        this._path = path;
    }

    // Returns what a replacement instance needs to avoid a visible reset.
    snapshot() {
        return {state: this._state, failure: this._failure};
    }

    // One-line message shown in the footer (null clears it). Used by the
    // loader when a reload of this module failed.
    setLoaderError(text) {
        this._loaderError = text;
        this._render();
    }

    enable(snapshot = null) {
        this._loaderError = null;
        this._cancellable = new Gio.Cancellable();
        this._running = new Set();      // {proc, timeoutId}
        this._collecting = false;
        this._state = snapshot?.state ?? null;
        this._failure = snapshot?.failure ?? null;
        this._config = {};
        this._interval = DEFAULT_INTERVAL_SECONDS;
        this._collector = ['python3', GLib.build_filenamev([this._path, 'ai_limits.py'])];
        this._reset = {phase: 'idle', text: ''};
        this._timeouts = {poll: 0, tick: 0, confirm: 0, result: 0};
        this._later = new Set();        // one-shot source ids (handshake timers)
        this._hs = new Map();           // provider id -> {phase, text, ok, resultId}
        this._collectQueued = false;
        this._signals = [];
        this._configFile = Gio.File.new_for_path(GLib.build_filenamev(
            [GLib.get_user_config_dir(), 'ai-limits', 'config.json']));

        this._buildTray();
        this._buildCalendarSection();
        this._connectSignals();
        this._render();

        this._startup();
    }

    destroy() {
        this._cancellable?.cancel();

        for (const key of Object.keys(this._timeouts ?? {}))
            this._clearTimeout(key);
        for (const id of this._later ?? [])
            GLib.Source.remove(id);
        this._later?.clear();
        this._later = null;
        this._hs = null;

        for (const entry of this._running ?? []) {
            if (entry.timeoutId) {
                GLib.Source.remove(entry.timeoutId);
                entry.timeoutId = 0;
            }
            entry.proc.force_exit();
        }
        this._running?.clear();

        for (const [obj, id] of this._signals ?? [])
            obj.disconnect(id);
        this._signals = [];

        this._tray?.destroy();
        this._tray = null;
        this._trayBox = null;
        this._trayMenuBox = null;

        this._calSection?.get_parent()?.remove_child(this._calSection);
        this._calSection?.destroy();
        this._calSection = null;

        this._cancellable = null;
        this._running = null;
        this._state = null;
        this._failure = null;
        this._config = null;
        this._reset = null;
        this._timeouts = null;
        this._configFile = null;
        this._collector = null;
    }

    // -----------------------------------------------------------------------
    // Startup: config first, then polling

    async _startup() {
        const cancellable = this._cancellable;
        await this._loadConfig(cancellable);
        if (cancellable.is_cancelled())
            return;

        this._collect();
        this._timeouts.poll = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, this._interval, () => {
            this._collect();
            return GLib.SOURCE_CONTINUE;
        });
        this._timeouts.tick = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TICK_SECONDS, () => {
            this._render();
            return GLib.SOURCE_CONTINUE;
        });
    }

    async _readConfigObject(cancellable) {
        // Returns the parsed config object, {} when the file is missing, or
        // null when the file exists but is not a JSON object.
        let text;
        try {
            text = await loadFileContents(this._configFile, cancellable);
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                return {};
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.warn(`ai-limits: cannot read config: ${e.message}`);
            return null;
        }
        try {
            const data = JSON.parse(text);
            if (data && typeof data === 'object' && !Array.isArray(data))
                return data;
        } catch (e) {
            console.warn(`ai-limits: invalid config.json: ${e.message}`);
        }
        return null;
    }

    async _loadConfig(cancellable) {
        const cfg = await this._readConfigObject(cancellable);
        if (cancellable.is_cancelled() || !cfg)
            return;
        this._config = cfg;

        if (isNum(cfg.interval_seconds) && cfg.interval_seconds >= 5)
            this._interval = Math.floor(cfg.interval_seconds);

        if (Array.isArray(cfg.collector) && cfg.collector.length > 0 &&
            cfg.collector.every(a => typeof a === 'string'))
            this._collector = [...cfg.collector];
    }

    // -----------------------------------------------------------------------
    // Tray & calendar construction

    _buildTray() {
        if (Main.panel.statusArea[TRAY_ROLE])
            Main.panel.statusArea[TRAY_ROLE].destroy();

        this._tray = new PanelMenu.Button(0.5, 'AI Limits', false);
        this._tray.add_style_class_name('ai-limits-tray-button');

        this._trayBox = new St.BoxLayout({
            style_class: 'ai-limits-tray-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._tray.add_child(this._trayBox);

        this._trayMenuBox = new St.BoxLayout({
            style_class: 'ai-limits-pop-card',
            orientation: Clutter.Orientation.VERTICAL,
        });
        this._tray.menu.box.add_child(this._trayMenuBox);

        Main.panel.addToStatusArea(TRAY_ROLE, this._tray, 0, 'right');
    }

    _buildCalendarSection() {
        const dateMenu = Main.panel.statusArea?.dateMenu;
        const displaysBox = dateMenu?._displaysSection?.get_child()
            ?? dateMenu?._eventsItem?.get_parent()
            ?? dateMenu?._clocksItem?.get_parent();
        if (!displaysBox)
            return;

        this._calSection = new St.BoxLayout({
            style_class: 'ai-limits-cal-card',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        displaysBox.insert_child_at_index(this._calSection, 0);
    }

    _connectSignals() {
        const track = (obj, name, cb) => this._signals.push([obj, obj.connect(name, cb)]);
        if (this._tray?.menu) {
            track(this._tray.menu, 'open-state-changed', (_menu, isOpen) => {
                if (isOpen)
                    this._render();
            });
        }
        const dateMenu = Main.panel.statusArea?.dateMenu;
        if (dateMenu?.menu) {
            track(dateMenu.menu, 'open-state-changed', (_menu, isOpen) => {
                if (isOpen)
                    this._render();
            });
        }
    }

    // -----------------------------------------------------------------------
    // Timers

    _clearTimeout(key) {
        if (this._timeouts?.[key]) {
            GLib.Source.remove(this._timeouts[key]);
            this._timeouts[key] = 0;
        }
    }

    // -----------------------------------------------------------------------
    // Collector processes

    _run(args, timeoutSeconds = COLLECTOR_TIMEOUT_SECONDS) {
        // Resolves to {ok, stdout, reason}; never rejects.
        const cancellable = this._cancellable;
        const argv = [...this._collector, ...args];

        return new Promise(resolve => {
            let proc;
            try {
                proc = new Gio.Subprocess({
                    argv,
                    flags: Gio.SubprocessFlags.STDIN_PIPE |
                        Gio.SubprocessFlags.STDOUT_PIPE |
                        Gio.SubprocessFlags.STDERR_PIPE,
                });
                proc.init(cancellable);
            } catch (e) {
                resolve({ok: false, stdout: '', reason: `cannot start: ${shorten(e.message, 60)}`});
                return;
            }

            const entry = {proc, timeoutId: 0, timedOut: false};
            this._running.add(entry);
            entry.timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
                timeoutSeconds, () => {
                    entry.timeoutId = 0;
                    entry.timedOut = true;
                    proc.force_exit();
                    return GLib.SOURCE_REMOVE;
                });

            proc.communicate_utf8_async(null, cancellable, (p, res) => {
                if (entry.timeoutId) {
                    GLib.Source.remove(entry.timeoutId);
                    entry.timeoutId = 0;
                }
                this._running?.delete(entry);

                let stdout, stderr;
                try {
                    [, stdout, stderr] = p.communicate_utf8_finish(res);
                } catch (e) {
                    if (entry.timedOut)
                        resolve({ok: false, stdout: '', reason: 'timeout'});
                    else
                        resolve({ok: false, stdout: '', reason: shorten(e.message, 60)});
                    return;
                }

                if (entry.timedOut) {
                    resolve({ok: false, stdout: '', reason: 'timeout'});
                } else if (!p.get_successful()) {
                    const detail = shorten((stderr ?? '').trim().split('\n').pop(), 70);
                    const code = p.get_if_exited() ? `exit ${p.get_exit_status()}` : 'killed';
                    resolve({ok: false, stdout: '', reason: detail ? `${code}: ${detail}` : code});
                } else {
                    resolve({ok: true, stdout: stdout ?? '', reason: ''});
                }
            });
        });
    }

    async _collect(force = false) {
        if (!this._cancellable)
            return;
        if (this._collecting) {
            // A run in flight may predate the change the caller cares about.
            if (force)
                this._collectQueued = true;
            return;
        }
        const cancellable = this._cancellable;
        this._collecting = true;
        this._render();

        const result = await this._run(['collect']);
        if (cancellable.is_cancelled())
            return;
        this._collecting = false;

        if (!result.ok) {
            this._failure = result.reason;
        } else {
            try {
                const data = JSON.parse(result.stdout);
                if (!data || !Array.isArray(data.providers))
                    throw new Error('missing providers');
                this._state = data;
                this._failure = null;
            } catch (e) {
                this._failure = 'invalid JSON';
            }
        }

        // Credits may have changed: drop a stale confirmation.
        if (this._reset.phase === 'confirm' && this._creditCount() <= 0)
            this._setResetPhase('idle');
        this._render();

        if (this._collectQueued) {
            this._collectQueued = false;
            this._collect();
        }
    }

    // -----------------------------------------------------------------------
    // One-shot timers that must not outlive the instance

    _after(seconds, callback) {
        const id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._later?.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._later.add(id);
        return id;
    }

    _cancelAfter(id) {
        if (id && this._later?.delete(id))
            GLib.Source.remove(id);
    }

    // -----------------------------------------------------------------------
    // Handshake flow (one per provider, no confirmation)

    _handshakeAvailable(provider) {
        return provider?.handshake?.available === true;
    }

    _onHandshakeClicked(providerId) {
        const entry = this._hs.get(providerId);
        if (entry?.phase === 'running')
            return;
        const provider = this._state?.providers?.find(p => p?.id === providerId);
        if (!this._handshakeAvailable(provider))
            return;
        this._runHandshake(providerId);
    }

    async _runHandshake(providerId) {
        const cancellable = this._cancellable;
        const previous = this._hs.get(providerId);
        this._cancelAfter(previous?.resultId);

        console.log(`ai-limits: handshake started for ${providerId}`);
        this._hs.set(providerId, {phase: 'running', text: '', ok: true, resultId: 0});
        this._render();

        const result = await this._run(['handshake', providerId], HANDSHAKE_TIMEOUT_SECONDS);
        if (cancellable.is_cancelled())
            return;

        let ok = false;
        let text;
        if (!result.ok) {
            text = `Handshake failed: ${result.reason}`;
        } else {
            try {
                const data = JSON.parse(result.stdout);
                ok = data?.ok === true;
                const msg = data?.message ? shorten(data.message, 100) : '';
                text = msg || (ok ? 'Handshake sent' : 'Handshake failed');
            } catch (e) {
                text = 'Handshake failed: invalid JSON';
            }
        }

        if (!ok)
            console.warn(`ai-limits: handshake (${providerId}) failed: ${text}`);
        else
            console.log(`ai-limits: handshake (${providerId}) ok: ${text}`);

        const entry = {phase: 'result', text, ok, resultId: 0};
        entry.resultId = this._after(RESULT_SECONDS, () => {
            this._hs.delete(providerId);
            this._render();
        });
        this._hs.set(providerId, entry);
        this._render();

        // Pick up the new window now, and once more after the backend settles.
        this._collect(true);
        this._after(HANDSHAKE_RECHECK_SECONDS, () => this._collect(true));
    }

    // -----------------------------------------------------------------------
    // Reset flow

    _codexProvider() {
        return this._state?.providers?.find(p => p?.id === 'codex') ?? null;
    }

    _creditCount() {
        const resets = this._codexProvider()?.resets;
        return isNum(resets?.available) ? resets.available : 0;
    }

    _setResetPhase(phase, text = '') {
        this._clearTimeout('confirm');
        this._clearTimeout('result');
        this._reset.phase = phase;
        this._reset.text = text;

        if (phase === 'confirm') {
            this._timeouts.confirm = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
                CONFIRM_SECONDS, () => {
                    this._timeouts.confirm = 0;
                    this._setResetPhase('idle');
                    this._render();
                    return GLib.SOURCE_REMOVE;
                });
        } else if (phase === 'result') {
            this._timeouts.result = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
                RESULT_SECONDS, () => {
                    this._timeouts.result = 0;
                    this._setResetPhase('idle');
                    this._render();
                    return GLib.SOURCE_REMOVE;
                });
        }
    }

    _onResetClicked() {
        const phase = this._reset.phase;
        if (phase === 'idle') {
            if (this._creditCount() <= 0)
                return;
            this._setResetPhase('confirm');
            this._render();
        } else if (phase === 'confirm') {
            this._runReset();
        }
    }

    async _runReset() {
        const cancellable = this._cancellable;
        const credits = this._codexProvider()?.resets?.credits;
        const args = ['codex-reset'];
        if (Array.isArray(credits) && credits.length > 0 && credits[0]?.id)
            args.push('--credit-id', String(credits[0].id));

        this._setResetPhase('running');
        this._render();

        const result = await this._run(args);
        if (cancellable.is_cancelled())
            return;

        let text;
        if (!result.ok) {
            text = `Reset failed: ${result.reason}`;
        } else {
            try {
                const data = JSON.parse(result.stdout);
                const base = RESET_OUTCOMES[data?.outcome] ?? (data?.ok ? 'Done' : 'Reset failed');
                const msg = data?.message ? shorten(data.message, 60) : '';
                text = msg && msg !== base ? `${base}: ${msg}` : base;
            } catch (e) {
                text = 'Reset failed: invalid JSON';
            }
        }

        this._setResetPhase('result', text);
        this._render();
        this._collect();
    }

    // -----------------------------------------------------------------------
    // Rendering

    _render() {
        const now = Math.floor(GLib.get_real_time() / 1000000);
        this._renderTray(now);
        this._renderStructuredView(this._trayMenuBox, now, {compact: false});
        this._renderStructuredView(this._calSection, now, {compact: true});
    }

    _renderTray(now) {
        if (!this._trayBox)
            return;
        this._trayBox.destroy_all_children();

        const providers = this._state?.providers;
        if (!providers) {
            this._trayBox.add_child(new St.Label({
                text: this._failure ? 'AI !' : 'AI …',
                style_class: this._failure ? 'ai-limits-tray-err' : 'ai-limits-tray-tag',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            return;
        }

        for (const provider of providers)
            this._trayBox.add_child(this._buildTrayChip(provider, now));
    }

    _buildTrayChip(provider, now) {
        const summary = providerSummary(provider, now);
        const chip = new St.BoxLayout({
            style_class: 'ai-limits-tray-chip',
            y_align: Clutter.ActorAlign.CENTER,
        });
        if (summary.limitReached)
            chip.add_style_class_name('ai-limits-tray-chip-crit');
        else if (summary.level === 'warn')
            chip.add_style_class_name('ai-limits-tray-chip-warn');
        if (summary.isStale)
            chip.opacity = 165;
        if (this._collecting)
            chip.opacity = Math.min(chip.opacity ?? 255, 200);

        chip.add_child(new St.Label({
            text: summary.tag,
            style_class: 'ai-limits-tray-tag',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        chip.add_child(new St.Label({
            text: summary.text,
            style_class: `ai-limits-tray-pct ai-limits-level-${summary.level}`,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        if (summary.bar && !summary.isError) {
            chip.add_child(drawingArea(TRAY_BAR_W, TRAY_BAR_H, (cr, w, h) => {
                drawTrayBar(cr, w, h, summary.bar);
            }));
        }

        if (summary.hasCredit) {
            chip.add_child(new St.Label({
                text: '↻',
                style_class: 'ai-limits-tray-credit',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        return chip;
    }

    // Shared redesigned layout for the Tray Popover (compact: false) and the
    // Under-Calendar card (compact: true). Uses horizontal pace bars instead of
    // 270-degree dials so every window fits cleanly inside ~270px.
    _renderStructuredView(container, now, {compact}) {
        if (!container)
            return;
        container.destroy_all_children();

        container.add_child(this._buildPanelHeader(compact));

        const providers = this._state?.providers;
        if (!providers) {
            const text = this._failure
                ? `collector failed: ${this._failure}`
                : 'Loading...';
            container.add_child(new St.Label({
                text,
                style_class: this._failure ? 'ai-limits-error' : 'ai-limits-status',
                style: 'padding: 4px 0;',
            }));
        } else {
            for (const provider of providers)
                container.add_child(this._buildPanelProvider(provider, now, compact));
        }

        if (this._failure && this._state)
            container.add_child(this._wrapLabel(`collector failed: ${this._failure}`, 'ai-limits-error'));
        if (this._loaderError)
            container.add_child(this._wrapLabel(this._loaderError, 'ai-limits-error'));
    }

    _buildPanelHeader(compact) {
        const header = new St.BoxLayout({
            style_class: compact ? 'ai-limits-cal-header' : 'ai-limits-pop-header',
            x_expand: true,
        });
        header.add_child(new St.Label({
            text: compact ? 'AI Limits' : 'AI LIMITS',
            style_class: compact ? 'ai-limits-cal-title' : 'ai-limits-title',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        header.add_child(new St.Widget({x_expand: true}));

        const generated = this._state?.generated_at;
        header.add_child(new St.Label({
            text: this._collecting ? 'updating…' : (isNum(generated) ? fmtClock(generated) : '--:--'),
            style_class: 'ai-limits-footer-text',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        header.add_child(this._buildRefreshButton(compact ? 12 : 14));
        return header;
    }

    _buildPanelProvider(provider, now, compact) {
        const section = new St.BoxLayout({
            style_class: compact ? 'ai-limits-cal-section' : 'ai-limits-pop-section',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        const status = provider.status ?? 'ok';
        if (status === 'stale')
            section.opacity = 160;
        if (provider.limit_reached)
            section.add_style_class_name('ai-limits-section-reached');

        // Header: name, plan, [limit reached], [handshake button/reason]
        const header = new St.BoxLayout({x_expand: true, style: 'spacing: 5px;'});
        const title = new St.Label({
            text: provider.name ?? provider.id ?? '?',
            style_class: compact ? 'ai-limits-cal-provider' : 'ai-limits-pop-provider',
            y_align: Clutter.ActorAlign.CENTER,
        });
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        header.add_child(title);

        if (provider.plan) {
            const plan = new St.Label({
                text: String(provider.plan),
                style_class: 'ai-limits-chip',
                y_align: Clutter.ActorAlign.CENTER,
            });
            plan.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            header.add_child(plan);
        }
        header.add_child(new St.Widget({x_expand: true}));

        if (provider.limit_reached) {
            header.add_child(new St.Label({
                text: compact ? 'LIMIT' : 'LIMIT REACHED',
                style_class: 'ai-limits-chip ai-limits-chip-bad',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        if (this._handshakeShown(provider)) {
            header.add_child(this._buildHandshakeButton(provider, compact));
        } else if (!compact && provider.handshake?.reason) {
            const reason = new St.Label({
                text: HANDSHAKE_REASON_TEXT[provider.handshake.reason] ?? shorten(provider.handshake.reason, 24),
                style_class: 'ai-limits-hs-reason',
                y_align: Clutter.ActorAlign.CENTER,
            });
            reason.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            header.add_child(reason);
        }
        section.add_child(header);

        if (provider.notice)
            section.add_child(this._wrapLabel(shorten(provider.notice, 160), 'ai-limits-warn'));

        const hs = this._hs.get(provider.id);
        if (hs?.phase === 'result' && hs.text)
            section.add_child(this._wrapLabel(hs.text, hs.ok ? 'ai-limits-status' : 'ai-limits-error'));

        if (status === 'stale') {
            const age = isNum(provider.fetched_at) ? Math.max(now - provider.fetched_at, 0) : null;
            section.add_child(new St.Label({
                text: age === null ? 'stale' : `stale ${fmtAge(age)}`,
                style_class: 'ai-limits-status',
            }));
        } else if (status !== 'ok') {
            section.add_child(this._wrapLabel(
                provider.error ? shorten(provider.error, 140) : 'error',
                'ai-limits-error'));
        }

        const windows = orderWindows(provider.windows);
        if (windows.length > 0) {
            const rows = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: compact ? 'ai-limits-cal-rows' : 'ai-limits-pop-rows',
                x_expand: true,
            });
            for (const win of windows)
                rows.add_child(this._buildPaceRow(win, now, compact));
            section.add_child(rows);
        }

        const resetBusy = provider.id === 'codex' &&
            (this._reset.phase === 'running' || this._reset.phase === 'result');
        if (provider.resets && (resetBusy || (isNum(provider.resets.available) && provider.resets.available > 0)))
            section.add_child(this._buildResetRow(provider.resets, now, compact));

        return section;
    }

    _buildPaceRow(win, now, compact) {
        const m = windowMetrics(win, now);
        const row = new St.BoxLayout({
            style_class: compact ? 'ai-limits-pace-row ai-limits-pace-row-compact' : 'ai-limits-pace-row',
            x_expand: true,
        });

        const name = new St.Label({
            text: m.shortName,
            style_class: compact ? 'ai-limits-pace-name ai-limits-pace-name-compact' : 'ai-limits-pace-name',
            y_align: Clutter.ActorAlign.CENTER,
        });
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        row.add_child(name);

        row.add_child(drawingArea(0, PACE_BAR_H, (cr, w, h) => {
            drawPaceBar(cr, w, h, m);
        }, {x_expand: true}));

        row.add_child(new St.Label({
            text: m.hasPct ? `${Math.round(m.left)}%` : '-',
            style_class: `ai-limits-pace-pct ai-limits-level-${m.level}`,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        row.add_child(new St.Label({
            text: m.running ? fmtCountdown(Math.max(m.remaining, 60)) : 'idle',
            style_class: m.running ? 'ai-limits-pace-eta' : 'ai-limits-pace-eta ai-limits-eta-idle',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        return row;
    }

    // A disabled button is shown only while the handshake will become
    // possible by itself (the 5h window is running); a provider that can
    // never do one (no 5h window on its plan, CLI missing) gets no button.
    _handshakeShown(provider) {
        const hs = provider.handshake;
        if (!hs)
            return false;
        if (hs.available === true || this._hs.get(provider.id)?.phase === 'running')
            return true;
        return HANDSHAKE_WAIT_REASONS.includes(hs.reason);
    }

    _buildHandshakeButton(provider, compact = false) {
        const entry = this._hs.get(provider.id);
        const running = entry?.phase === 'running';
        const enabled = this._handshakeAvailable(provider) && !running;

        const button = new St.Button({
            label: running ? 'Starting...' : 'Handshake',
            style_class: compact ? 'ai-limits-button ai-limits-button-compact' : 'ai-limits-button',
            reactive: enabled,
            can_focus: enabled,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        button.set_reactive(enabled);
        if (!enabled)
            button.add_style_pseudo_class('disabled');
        else
            button.add_style_class_name('ai-limits-button-accent');
        button.connect('clicked', () => this._onHandshakeClicked(provider.id));
        return button;
    }

    _wrapLabel(text, styleClass) {
        const label = new St.Label({text, style_class: styleClass, x_expand: true});
        label.clutter_text.line_wrap = true;
        label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        return label;
    }

    _buildResetRow(resets, now, compact = false) {
        const available = isNum(resets.available) ? resets.available : 0;
        const credits = Array.isArray(resets.credits) ? resets.credits : [];
        const phase = this._reset.phase;

        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style: compact ? 'padding-top: 6px; spacing: 2px;' : 'padding-top: 10px; spacing: 2px;',
            x_expand: true,
        });

        const line = new St.BoxLayout({x_expand: true, style: 'spacing: 8px;'});
        line.add_child(new St.Label({
            text: `Reset credits: ${available}`,
            style_class: compact ? 'ai-limits-credits-label ai-limits-credits-label-compact' : 'ai-limits-credits-label',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        line.add_child(new St.Widget({x_expand: true}));

        if (available > 0) {
            let text = 'Use reset';
            let styleClass = compact ? 'ai-limits-button ai-limits-button-compact' : 'ai-limits-button';
            let sensitive = true;
            if (phase === 'confirm') {
                text = 'Confirm?';
                styleClass += ' ai-limits-button-confirm';
            } else if (phase === 'running') {
                text = 'Resetting...';
                sensitive = false;
            } else if (phase === 'result') {
                sensitive = false;
            }
            const button = new St.Button({
                label: text,
                style_class: styleClass,
                reactive: sensitive,
                can_focus: sensitive,
                track_hover: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            button.set_reactive(sensitive);
            if (!sensitive)
                button.add_style_pseudo_class('disabled');
            button.connect('clicked', () => this._onResetClicked());
            line.add_child(button);
        }
        box.add_child(line);

        if (phase === 'result' && this._reset.text) {
            box.add_child(this._wrapLabel(this._reset.text, 'ai-limits-status'));
        } else if (phase === 'running') {
            box.add_child(new St.Label({text: 'Resetting...', style_class: 'ai-limits-status'}));
        } else if (available > 0) {
            const expiry = credits.find(c => isNum(c?.expires_at))?.expires_at;
            if (isNum(expiry)) {
                const delta = expiry - now;
                const soon = delta < 86400;
                box.add_child(new St.Label({
                    text: delta > 0 ? `next expires in ${fmtCountdown(delta)}` : 'next credit expired',
                    style_class: soon ? 'ai-limits-warn' : 'ai-limits-credits-note',
                }));
            }
        }
        return box;
    }

    _buildRefreshButton(iconSize = 14) {
        const busy = this._collecting;
        const refresh = new St.Button({
            style_class: 'ai-limits-refresh',
            child: new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: iconSize}),
            reactive: !busy,
            can_focus: !busy,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        refresh.set_reactive(!busy);
        if (busy) {
            refresh.add_style_pseudo_class('disabled');
            refresh.opacity = 120;
        }
        refresh.connect('clicked', () => this._collect());
        return refresh;
    }
}
