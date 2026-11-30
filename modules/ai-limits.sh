#!/usr/bin/env bash
# Module: ai-limits - GNOME desktop widget with Claude and Codex usage limits.
#
# Installs the dependencies (Claude Code CLI, Codex CLI, Antigravity CLI agy,
# python3), copies the
# extension into ~/.local/share/gnome-shell/extensions, links the collector as
# ~/.local/bin/ai-limits and enables the extension. Re-running it updates the
# files in place; the running extension reloads ui.js and stylesheet.css live.

mod::ai-limits() {
  begin_section "AI Limits Widget"
  source "$WS_ROOT/config/ai-limits.conf"

  local dst="$HOME/.local/share/gnome-shell/extensions/$AI_LIMITS_UUID"

  # Usage: _ai_limits_install_cli NAME INSTALL_URL SHELL
  _ai_limits_install_cli() {
    local name="$1" url="$2" shell="$3"
    if cmd_exists "$name"; then
      log_skip "$name CLI"
      return 0
    fi
    log "Installing $name CLI from $url..."
    curl -fsSL "$url" | "$shell"
    cmd_exists "$name" || die "$name CLI not found in PATH after install"
    log_success "$name CLI installed"
  }

  _ai_limits_check_shell_version() {
    local major supported
    major="$(gnome-shell --version | grep -oE '[0-9]+' | head -n1)"
    for supported in "${AI_LIMITS_SHELL_VERSIONS[@]}"; do
      [[ "$major" == "$supported" ]] && return 0
    done
    log_warning "GNOME Shell $major is not in the extension's supported versions (${AI_LIMITS_SHELL_VERSIONS[*]}): it will show as out of date"
  }

  _ai_limits_copy_files() {
    local file mode
    [[ -f "$AI_LIMITS_SRC_DIR/metadata.json" ]] || die "Extension sources not found: $AI_LIMITS_SRC_DIR"

    log "Copying extension files to $dst..."
    mkdir -p "$dst"
    for file in "$AI_LIMITS_SRC_DIR"/*; do
      [[ -f "$file" ]] || continue
      mode=0644
      [[ "$file" == *.py ]] && mode=0755
      install -m "$mode" "$file" "$dst/"
    done

    mkdir -p "$HOME/.local/bin"
    ln -sfn "$dst/ai_limits.py" "$HOME/.local/bin/ai-limits"
    log "Collector CLI linked: ~/.local/bin/ai-limits (try: ai-limits show)"
  }

  _ai_limits_enable() {
    if ! cmd_exists gsettings || [[ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ]]; then
      log_warning "No GNOME session bus: run 'gnome-extensions enable $AI_LIMITS_UUID' from the desktop session"
      return 0
    fi

    # A user extension does not load while this global switch is on.
    if [[ "$(gsettings get org.gnome.shell disable-user-extensions)" == "true" ]]; then
      log "Allowing user extensions (org.gnome.shell disable-user-extensions=false)"
      gsettings set org.gnome.shell disable-user-extensions false
    fi

    # Add the UUID to enabled-extensions and drop it from disabled-extensions.
    local key current updated
    for key in enabled-extensions disabled-extensions; do
      current="$(gsettings get org.gnome.shell "$key")"
      updated="$(python3 - "$current" "$AI_LIMITS_UUID" "$key" <<'PY'
import ast, sys
raw, uuid, key = sys.argv[1], sys.argv[2], sys.argv[3]
items = ast.literal_eval(raw.removeprefix("@as ").strip())
if key == "enabled-extensions":
    items = items if uuid in items else items + [uuid]
else:
    items = [i for i in items if i != uuid]
print(str(items))
PY
)"
      if [[ "$updated" != "$current" ]]; then
        gsettings set org.gnome.shell "$key" "$updated"
      fi
    done
    log "Extension $AI_LIMITS_UUID enabled in GNOME settings"
  }

  _ai_limits_next_steps() {
    [[ -f "$HOME/.claude/.credentials.json" ]] \
      || log_warning "Claude is not signed in: run 'claude auth login'"
    [[ -f "$HOME/.codex/auth.json" ]] \
      || log_warning "Codex is not signed in: run 'codex login'"
    log "Google quotas show while agy runs (sign in on its first start); otherwise the last known values"

    if gnome-extensions info "$AI_LIMITS_UUID" 2>/dev/null | grep -qE 'State: (ACTIVE|ENABLED)'; then
      log "Widget is running: ui.js and stylesheet.css reload live, an extension.js change needs a re-login"
    else
      log "Log out and back in to load the widget (GNOME on Wayland loads new extensions at login)."
      log "Without logging out: Alt+F2, type lg, Evaluator tab, run:"
      log "  Main.extensionManager.loadExtension(Main.extensionManager.createExtensionObject('$AI_LIMITS_UUID', Gio.File.new_for_path('$dst'), 2))"
    fi
  }

  if ! cmd_exists gnome-shell; then
    log_warning "GNOME Shell not found: the AI Limits widget needs a GNOME desktop, skipping"
    end_section "AI Limits Widget"
    return 0
  fi

  # The CLI installers put their binaries here.
  export PATH="$HOME/.local/bin:$HOME/.gemini/bin:$PATH"

  install_apt_package python3
  _ai_limits_install_cli claude "$CLAUDE_INSTALL_URL" bash
  _ai_limits_install_cli codex "$CODEX_INSTALL_URL" sh
  _ai_limits_install_cli agy "$AGY_INSTALL_URL" bash

  _ai_limits_check_shell_version
  _ai_limits_copy_files
  _ai_limits_enable
  _ai_limits_next_steps

  log_success "AI Limits widget installed"
  end_section "AI Limits Widget"
}
