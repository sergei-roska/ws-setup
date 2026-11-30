// AI Limits - UI and logic of the desktop widget.
//
// This module is loaded (and hot-reloaded) by extension.js. It must import
// only gi:// and resource:// modules. Data comes from the collector script
// (ai_limits.py) that lives next to this file. The widget is a single card
// placed in global.window_group, directly above the desktop-type windows
// (DING) and below every normal window.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const DEFAULT_INTERVAL_SECONDS = 180;
const COLLECTOR_TIMEOUT_SECONDS = 60;
// A handshake runs a CLI request (agy loads its MCP servers first); the collector caps it at 90 s.
const HANDSHAKE_TIMEOUT_SECONDS = 150;
const TICK_SECONDS = 30;
const CONFIRM_SECONDS = 5;
const RESULT_SECONDS = 10;
const HANDSHAKE_RECHECK_SECONDS = 20;
const MARGIN = 32;

const BAR_WIDTH = 84;
const LABEL_WIDTH = 74;
const PERCENT_WIDTH = 40;
const TIME_WIDTH = 66;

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

function fmtResetTime(resetsAt, now) {
    if (typeof resetsAt !== 'number' || resetsAt <= now)
        return '-';
    const delta = resetsAt - now;
    if (delta < 86400)
        return fmtCountdown(delta);
    const dt = GLib.DateTime.new_from_unix_local(resetsAt);
    return dt ? dt.format('%a %H:%M') : '-';
}

function fmtClock(unixSeconds) {
    const dt = GLib.DateTime.new_from_unix_local(unixSeconds);
    return dt ? dt.format('%H:%M') : '-';
}

function levelFor(percent) {
    if (percent >= 85)
        return 'high';
    if (percent >= 60)
        return 'mid';
    return 'ok';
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

function replaceFileContents(file, text, cancellable) {
    return new Promise((resolve, reject) => {
        file.replace_contents_async(new TextEncoder().encode(text), null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, cancellable, (f, res) => {
                try {
                    f.replace_contents_finish(res);
                    resolve();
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
        this._pos = null;               // desired {x, y}, null = default corner
        this._interval = DEFAULT_INTERVAL_SECONDS;
        this._collector = ['python3', GLib.build_filenamev([this._path, 'ai_limits.py'])];
        this._reset = {phase: 'idle', text: ''};
        this._timeouts = {poll: 0, tick: 0, confirm: 0, result: 0};
        this._later = new Set();        // one-shot source ids (handshake timers)
        this._hs = new Map();           // provider id -> {phase, text, ok, resultId}
        this._collectQueued = false;
        this._signals = [];
        this._tracked = new Set();      // windows watched for window-type changes
        this._windowOwner = {};
        this._drag = null;
        this._writeChain = Promise.resolve();
        this._configFile = Gio.File.new_for_path(GLib.build_filenamev(
            [GLib.get_user_config_dir(), 'ai-limits', 'config.json']));

        this._buildCard();
        this._connectSignals();
        this._restack();
        this._render();

        this._startup();
    }

    destroy() {
        this._cancellable?.cancel();

        this._endDrag(false);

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
        for (const window of this._tracked ?? [])
            window.disconnectObject(this._windowOwner);
        this._tracked?.clear();
        this._tracked = null;
        this._windowOwner = null;

        this._card?.destroy();
        this._card = null;
        this._titlebar = null;
        this._content = null;

        this._cancellable = null;
        this._running = null;
        this._state = null;
        this._failure = null;
        this._config = null;
        this._pos = null;
        this._reset = null;
        this._timeouts = null;
        this._drag = null;
        this._writeChain = null;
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

        this._card.visible = true;
        this._applyPosition();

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

        if (isNum(cfg.x) && isNum(cfg.y))
            this._pos = {x: Math.round(cfg.x), y: Math.round(cfg.y)};
    }

    _savePosition() {
        if (!this._pos || !this._writeChain)
            return;
        const {x, y} = this._pos;
        const cancellable = this._cancellable;
        const file = this._configFile;

        this._writeChain = this._writeChain.then(async () => {
            if (cancellable.is_cancelled())
                return;
            // Re-read so other keys written meanwhile are kept intact.
            const current = await this._readConfigObject(cancellable);
            if (current === null)
                return; // unreadable or invalid file: never clobber it
            current.x = x;
            current.y = y;
            GLib.mkdir_with_parents(file.get_parent().get_path(), 0o755);
            await replaceFileContents(file, `${JSON.stringify(current, null, 2)}\n`, cancellable);
        }).catch(e => {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.warn(`ai-limits: cannot save position: ${e.message}`);
        });
    }

    // -----------------------------------------------------------------------
    // Card construction

    _buildCard() {
        this._card = new St.BoxLayout({
            style_class: 'ai-limits-card',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            visible: false,
        });

        this._titlebar = new St.BoxLayout({
            style_class: 'ai-limits-titlebar',
            reactive: true,
            x_expand: true,
        });
        this._titlebar.add_child(new St.Label({
            text: 'AI LIMITS',
            style_class: 'ai-limits-title',
            x_expand: true,
        }));
        this._titlebar.add_child(new St.Label({
            text: '::::',
            style_class: 'ai-limits-title',
        }));
        this._titlebar.connect('button-press-event', (actor, event) => this._onTitlePress(event));
        this._titlebar.connect('motion-event', (actor, event) => this._onTitleMotion(event));
        this._titlebar.connect('button-release-event', () => this._onTitleRelease());
        this._card.add_child(this._titlebar);

        this._content = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._card.add_child(this._content);

        global.window_group.add_child(this._card);
    }

    _connectSignals() {
        const track = (obj, name, cb) => this._signals.push([obj, obj.connect(name, cb)]);
        track(global.display, 'restacked', () => this._restack());
        track(global.display, 'window-created', () => this._restack());
        track(global.display, 'workareas-changed', () => this._applyPosition());
        track(Main.layoutManager, 'monitors-changed', () => this._applyPosition());
    }

    // -----------------------------------------------------------------------
    // Stacking: above DESKTOP-type windows (DING), below everything else

    _restack() {
        const card = this._card;
        const group = global.window_group;
        if (!card || card.get_parent() !== group)
            return;

        let anchor = null;
        for (const child of group.get_children()) {
            if (child === card)
                continue;
            if (!(child instanceof Meta.WindowActor) || !child.meta_window)
                continue;
            this._trackWindow(child.meta_window);
            if (child.meta_window.get_window_type() === Meta.WindowType.DESKTOP)
                anchor = child;
        }
        if (!anchor)
            anchor = Main.layoutManager._backgroundGroup ?? null;
        if (!anchor || anchor.get_parent() !== group)
            return;

        if (card.get_previous_sibling() !== anchor)
            group.set_child_above_sibling(card, anchor);
    }

    _trackWindow(window) {
        // DING turns its window into a DESKTOP-type window after it is mapped,
        // which does not necessarily restack anything, so watch the type too.
        if (this._tracked.has(window))
            return;
        this._tracked.add(window);
        window.connectObject(
            'notify::window-type', () => this._restack(),
            'unmanaged', () => {
                window.disconnectObject(this._windowOwner);
                this._tracked?.delete(window);
            },
            this._windowOwner);
    }

    // -----------------------------------------------------------------------
    // Position

    _applyPosition() {
        const card = this._card;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!card || !monitor)
            return;

        const [, w] = card.get_preferred_width(-1);
        const [, h] = card.get_preferred_height(w);

        let x, y;
        if (this._pos) {
            ({x, y} = this._pos);
        } else {
            const wa = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
            x = wa.x + wa.width - w - MARGIN;
            y = wa.y + MARGIN;
        }
        x = Math.max(monitor.x, Math.min(x, monitor.x + monitor.width - w));
        y = Math.max(monitor.y, Math.min(y, monitor.y + monitor.height - h));
        card.set_position(x, y);
    }

    _onTitlePress(event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        if (this._drag)
            return Clutter.EVENT_STOP;

        const [px, py] = event.get_coords();
        const [cx, cy] = this._card.get_position();
        this._drag = {
            grab: global.stage.grab(this._titlebar),
            dx: px - cx,
            dy: py - cy,
        };
        return Clutter.EVENT_STOP;
    }

    _onTitleMotion(event) {
        if (!this._drag)
            return Clutter.EVENT_PROPAGATE;
        const [px, py] = event.get_coords();
        this._pos = {x: Math.round(px - this._drag.dx), y: Math.round(py - this._drag.dy)};
        this._applyPosition();
        return Clutter.EVENT_STOP;
    }

    _onTitleRelease() {
        if (!this._drag)
            return Clutter.EVENT_PROPAGATE;
        this._endDrag(true);
        return Clutter.EVENT_STOP;
    }

    _endDrag(save) {
        if (!this._drag)
            return;
        this._drag.grab?.dismiss();
        this._drag = null;
        if (save && this._card) {
            // Persist the clamped position that is actually shown.
            const [x, y] = this._card.get_position();
            this._pos = {x: Math.round(x), y: Math.round(y)};
            this._savePosition();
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
        if (!this._card)
            return;
        this._content.destroy_all_children();

        const now = Math.floor(GLib.get_real_time() / 1000000);
        const providers = this._state?.providers;

        if (!providers) {
            const text = this._failure
                ? `collector failed: ${this._failure}`
                : 'Loading...';
            this._content.add_child(new St.Label({
                text,
                style_class: this._failure ? 'ai-limits-error' : 'ai-limits-status',
                style: 'padding: 8px 0;',
            }));
        } else {
            for (const provider of providers)
                this._content.add_child(this._buildProvider(provider, now));
        }

        this._content.add_child(this._buildFooter());
        this._applyPosition();
    }

    _buildProvider(provider, now) {
        const section = new St.BoxLayout({
            style_class: 'ai-limits-section',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        const status = provider.status ?? 'ok';
        if (status === 'stale')
            section.opacity = 150;

        // Header: name, plan badge, [limit badge], handshake button
        const header = new St.BoxLayout({x_expand: true, style: 'spacing: 8px;'});
        header.add_child(new St.Label({
            text: provider.name ?? provider.id ?? '?',
            style_class: 'ai-limits-provider',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        if (provider.plan) {
            const plan = new St.Label({
                text: String(provider.plan),
                style_class: 'ai-limits-badge',
                y_align: Clutter.ActorAlign.CENTER,
            });
            plan.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            header.add_child(plan);
        }
        header.add_child(new St.Widget({x_expand: true}));
        if (provider.limit_reached) {
            header.add_child(new St.Label({
                text: 'LIMIT REACHED',
                style_class: 'ai-limits-badge ai-limits-badge-limit',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        if (provider.handshake)
            header.add_child(this._buildHandshakeButton(provider));
        section.add_child(header);

        if (provider.notice)
            section.add_child(this._wrapLabel(shorten(provider.notice, 200), 'ai-limits-warn'));

        const hs = this._hs.get(provider.id);
        if (hs?.phase === 'result' && hs.text)
            section.add_child(this._wrapLabel(hs.text, hs.ok ? 'ai-limits-status' : 'ai-limits-error'));

        // Status line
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

        // Window rows
        const windows = Array.isArray(provider.windows) ? provider.windows : [];
        const rows = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style: 'spacing: 5px; padding-top: 5px;',
            x_expand: true,
        });
        for (const win of windows)
            rows.add_child(this._buildWindowRow(win, now));
        section.add_child(rows);

        // The reset row is only interesting while there is a credit to spend,
        // or while a reset is running / its outcome is on display.
        const resetBusy = provider.id === 'codex' &&
            (this._reset.phase === 'running' || this._reset.phase === 'result');
        if (provider.resets && (resetBusy || (isNum(provider.resets.available) && provider.resets.available > 0)))
            section.add_child(this._buildResetRow(provider.resets, now));

        return section;
    }

    _buildHandshakeButton(provider) {
        const entry = this._hs.get(provider.id);
        const running = entry?.phase === 'running';
        const enabled = this._handshakeAvailable(provider) && !running;

        const button = new St.Button({
            label: running ? 'Starting...' : 'Handshake',
            style_class: 'ai-limits-button ai-limits-button-small',
            reactive: enabled,
            can_focus: false,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        button.set_reactive(enabled);
        if (!enabled) {
            button.add_style_pseudo_class('disabled');
            // Unavailable: dim it further than the running state.
            if (!running)
                button.opacity = 110;
        }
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

    _buildWindowRow(win, now) {
        const row = new St.BoxLayout({x_expand: true, style: 'spacing: 8px;'});

        const name = new St.Label({
            text: String(win.label ?? win.key ?? '?'),
            style_class: 'ai-limits-row-label',
            style: `width: ${LABEL_WIDTH}px;`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        row.add_child(name);

        const hasPct = isNum(win.used_percent);
        const pct = hasPct ? Math.max(0, Math.min(100, win.used_percent)) : 0;
        const level = levelFor(pct);

        const track = new St.BoxLayout({
            style_class: 'ai-limits-bar-track',
            style: `width: ${BAR_WIDTH}px;`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        // The bar and the number show what is left, like the Claude Code statusline.
        const left = 100 - pct;
        const fillWidth = hasPct ? Math.round(BAR_WIDTH * left / 100) : 0;
        if (fillWidth > 0) {
            track.add_child(new St.Widget({
                style_class: `ai-limits-bar-fill ai-limits-fill-${level}`,
                style: `width: ${fillWidth}px;`,
            }));
        }
        row.add_child(track);

        const percent = new St.Label({
            text: hasPct ? `${Math.round(left)}%` : '-',
            style_class: `ai-limits-percent ai-limits-${hasPct ? level : 'status'}`,
            style: `width: ${PERCENT_WIDTH}px; text-align: right;`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        row.add_child(percent);

        row.add_child(new St.Label({
            text: fmtResetTime(win.resets_at, now),
            style_class: 'ai-limits-reset-time',
            style: `width: ${TIME_WIDTH}px; text-align: right;`,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        return row;
    }

    _buildResetRow(resets, now) {
        const available = isNum(resets.available) ? resets.available : 0;
        const credits = Array.isArray(resets.credits) ? resets.credits : [];
        const phase = this._reset.phase;

        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style: 'padding-top: 8px; spacing: 3px;',
            x_expand: true,
        });

        const line = new St.BoxLayout({x_expand: true, style: 'spacing: 8px;'});
        line.add_child(new St.Label({
            text: `Reset credits: ${available}`,
            style_class: 'ai-limits-credits-label',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        line.add_child(new St.Widget({x_expand: true}));

        if (available > 0) {
            let text = 'Use reset';
            let styleClass = 'ai-limits-button';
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
                can_focus: false,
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
                    style_class: soon ? 'ai-limits-warn' : 'ai-limits-status',
                }));
            }
        }
        return box;
    }

    _buildFooter() {
        const footer = new St.BoxLayout({
            style_class: 'ai-limits-footer',
            x_expand: true,
            style: 'margin-top: 4px;',
        });

        const texts = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const generated = this._state?.generated_at;
        texts.add_child(new St.Label({
            text: isNum(generated) ? `updated ${fmtClock(generated)}` : 'not updated yet',
            style_class: 'ai-limits-footer-text',
        }));
        if (this._failure && this._state) {
            texts.add_child(this._wrapLabel(`collector failed: ${this._failure}`, 'ai-limits-error'));
        }
        if (this._loaderError)
            texts.add_child(this._wrapLabel(this._loaderError, 'ai-limits-error'));
        footer.add_child(texts);

        const busy = this._collecting;
        const refresh = new St.Button({
            style_class: 'ai-limits-refresh',
            child: new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: 14}),
            reactive: !busy,
            can_focus: false,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        refresh.set_reactive(!busy);
        if (busy) {
            refresh.add_style_pseudo_class('disabled');
            refresh.opacity = 120;
        }
        refresh.connect('clicked', () => this._collect());
        footer.add_child(refresh);
        return footer;
    }
}
