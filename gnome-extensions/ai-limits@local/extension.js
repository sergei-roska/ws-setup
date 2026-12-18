// AI Limits - stable loader.
//
// All UI and logic live in ui.js and stylesheet.css. This file only loads
// them and hot-reloads them when they change on disk (Gio.FileMonitor, so no
// polling and no timers while idle). Keep it small: changes to this file
// itself need a new session.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const DEBOUNCE_MS = 500;
const UI_FILE = 'ui.js';
const CSS_FILE = 'stylesheet.css';
const BOOT_TAG = Date.now();
let _uiImportSeq = 0;
const WATCH_EVENTS = [
    Gio.FileMonitorEvent.CHANGED,
    Gio.FileMonitorEvent.CHANGES_DONE_HINT,
    Gio.FileMonitorEvent.CREATED,
    Gio.FileMonitorEvent.MOVED_IN,
    Gio.FileMonitorEvent.RENAMED,
];

export default class AiLimitsExtension extends Extension {
    enable() {
        this._cancelled = false;
        this._ui = null;            // running UI instance
        this._uiClass = null;       // class it was created from (for rollback)
        this._debounceId = 0;
        this._dirty = {ui: false, css: false};
        this._busy = false;
        this._monitor = null;
        this._monitorId = 0;
        this._errors = {ui: null, css: null};
        this._lastGoodCss = null;   // text of the last stylesheet that loaded
        this._fallbackCss = null;   // Gio.File of the loaded fallback copy, if any

        this._readText(this.dir.get_child(CSS_FILE)).then(text => {
            if (!this._cancelled && this._lastGoodCss === null)
                this._lastGoodCss = text;
        }).catch(() => {});

        this._startMonitor();
        this._busy = true;
        this._reloadUi().finally(() => {
            this._busy = false;
        });
    }

    disable() {
        this._cancelled = true;

        if (this._debounceId) {
            GLib.Source.remove(this._debounceId);
            this._debounceId = 0;
        }
        if (this._monitor) {
            if (this._monitorId)
                this._monitor.disconnect(this._monitorId);
            this._monitor.cancel();
            this._monitor = null;
            this._monitorId = 0;
        }

        this._destroyUi(this._ui);
        this._ui = null;
        this._uiClass = null;
        this._dirty = null;
        this._errors = null;
        this._lastGoodCss = null;
        this._unloadFallback();
        // The extension system unloads stylesheet.css itself on disable.
    }

    // -----------------------------------------------------------------------
    // File watching

    _startMonitor() {
        try {
            this._monitor = this.dir.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._monitorId = this._monitor.connect('changed', (m, file, other, event) => {
                if (!WATCH_EVENTS.includes(event))
                    return;
                // For renames the new name is in `other` (or `file` for MOVED_IN).
                const names = [file?.get_basename(), other?.get_basename()];
                if (names.includes(UI_FILE))
                    this._dirty.ui = true;
                if (names.includes(CSS_FILE))
                    this._dirty.css = true;
                if (this._dirty.ui || this._dirty.css)
                    this._scheduleReload();
            });
        } catch (e) {
            console.error(`ai-limits: cannot watch ${this.path}: ${e.message}`);
        }
    }

    _scheduleReload() {
        if (this._debounceId)
            GLib.Source.remove(this._debounceId);
        this._debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DEBOUNCE_MS, () => {
            this._debounceId = 0;
            this._applyChanges();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _applyChanges() {
        if (this._busy) {
            // A reload is in flight; run again when it is done.
            this._scheduleReload();
            return;
        }
        this._busy = true;
        try {
            if (this._dirty?.css) {
                this._dirty.css = false;
                await this._reloadStylesheet();
            }
            if (this._cancelled)
                return;
            if (this._dirty?.ui) {
                this._dirty.ui = false;
                await this._reloadUi();
            }
        } finally {
            this._busy = false;
        }
    }

    // -----------------------------------------------------------------------
    // Stylesheet

    _readText(file) {
        return new Promise((resolve, reject) => {
            file.load_contents_async(null, (f, res) => {
                try {
                    const [ok_, bytes] = f.load_contents_finish(res);
                    resolve(new TextDecoder().decode(bytes));
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    _unloadFallback() {
        if (!this._fallbackCss)
            return;
        const file = this._fallbackCss;
        this._fallbackCss = null;
        try {
            St.ThemeContext.get_for_stage(global.stage).get_theme().unload_stylesheet(file);
        } catch (e) {
            console.warn(`ai-limits: cannot unload fallback stylesheet: ${e.message}`);
        }
        try {
            file.delete(null);
        } catch (e) {
            // already gone
        }
    }

    async _reloadStylesheet() {
        const file = this.dir.get_child(CSS_FILE);
        const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();

        let text = null;
        try {
            text = await this._readText(file);
        } catch (e) {
            // Mid-save or removed: let the load below report it.
        }
        if (this._cancelled)
            return;

        this._unloadFallback();
        try {
            theme.unload_stylesheet(file);
            theme.load_stylesheet(file);
            if (text !== null)
                this._lastGoodCss = text;
            this._errors.css = null;
            console.log('ai-limits: stylesheet reloaded');
        } catch (e) {
            console.error(`ai-limits: stylesheet reload failed: ${e.message}`);
            this._errors.css = 'stylesheet.css: parse error (see log)';
            this._loadFallback(theme);
        }
        this._showErrors();
    }

    // Keeps the card styled while stylesheet.css is broken: the last good
    // copy is loaded from the runtime dir until the next successful reload.
    _loadFallback(theme) {
        if (this._lastGoodCss === null)
            return;
        try {
            const dir = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'ai-limits']);
            GLib.mkdir_with_parents(dir, 0o700);
            const path = GLib.build_filenamev([dir, 'last-good.css']);
            GLib.file_set_contents(path, this._lastGoodCss);
            const file = Gio.File.new_for_path(path);
            theme.load_stylesheet(file);
            this._fallbackCss = file;
        } catch (e) {
            console.error(`ai-limits: cannot load fallback stylesheet: ${e.message}`);
        }
    }

    _showErrors() {
        const text = this._errors?.ui ?? this._errors?.css ?? null;
        this._ui?.setLoaderError(text);
    }

    // -----------------------------------------------------------------------
    // UI module

    _destroyUi(ui) {
        try {
            ui?.destroy();
        } catch (e) {
            console.error(`ai-limits: error while destroying UI: ${e.message}\n${e.stack}`);
        }
    }

    _fail(what, e) {
        console.error(`ai-limits: ${what}: ${e.message}\n${e.stack ?? ''}`);
        const line = String(e.message).split('\n')[0].slice(0, 90);
        this._errors.ui = `ui.js ${what}: ${line}`;
        this._showErrors();
    }

    async _reloadUi() {
        const seq = ++_uiImportSeq;
        const uri = `${this.dir.get_child(UI_FILE).get_uri()}?v=${BOOT_TAG}-${seq}`;

        let module;
        try {
            module = await import(uri);
        } catch (e) {
            if (!this._cancelled)
                this._fail('import failed', e);
            return;
        }
        if (this._cancelled)
            return;

        const UiClass = module.AiLimitsUi;
        if (typeof UiClass !== 'function') {
            this._fail('import failed', new Error('ui.js does not export AiLimitsUi'));
            return;
        }

        let next;
        try {
            next = new UiClass({path: this.path});
        } catch (e) {
            this._fail('construct failed', e);
            return;
        }

        // Swap: the old instance goes first (they would fight over the card
        // position and the config file otherwise).
        const previous = this._ui;
        const PreviousClass = this._uiClass;
        const snapshot = previous?.snapshot?.() ?? null;
        this._destroyUi(previous);
        this._ui = null;
        this._uiClass = null;

        try {
            next.enable(snapshot);
            this._ui = next;
            this._uiClass = UiClass;
            this._errors.ui = null;
            this._showErrors();     // keeps a pending stylesheet error visible
            console.log(`ai-limits: ui.js loaded (v${seq})`);
        } catch (e) {
            this._destroyUi(next);
            console.error(`ai-limits: enable failed: ${e.message}\n${e.stack ?? ''}`);
            if (PreviousClass) {
                try {
                    const old = new PreviousClass({path: this.path});
                    old.enable(snapshot);
                    this._ui = old;
                    this._uiClass = PreviousClass;
                    this._fail('enable failed', e);
                } catch (e2) {
                    console.error(`ai-limits: rollback failed: ${e2.message}`);
                }
            }
        }
    }
}
