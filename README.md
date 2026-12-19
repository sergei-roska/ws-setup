# ws-setup

Web development environment setup for Ubuntu — single entry point, modular architecture.

## Quick Start

```bash
# Interactive (prompts for confirmation)
./install.sh

# Non-interactive
./install.sh --yes

# Selected modules only
./install.sh --only prereqs,docker,lando

# Skip specific modules
./install.sh --skip drivers,brew

# List all available modules
./install.sh --list
```

### Unattended Setup with `secret-tool`

You can pre-store credentials in the desktop keyring (`libsecret-tools`) so
`./install.sh --yes` runs without prompting. Copy the template script (the
filled-in `secrets-store.sh` is gitignored), replace `"***"` with your values,
run it, and remove the local copy:

```bash
sudo apt install -y libsecret-tools
cp secrets-store.example.sh secrets-store.sh
chmod 600 secrets-store.sh
$EDITOR secrets-store.sh
./secrets-store.sh
rm -f secrets-store.sh

./install.sh --yes

# Optional: remove the sudo password from the keyring when done
secret-tool clear credential SUDO_PASSWORD
```

Or store individual entries directly:

```bash
secret-tool store --label="SUDO_PASSWORD"      credential SUDO_PASSWORD
secret-tool store --label="GIT_NAME"           credential GIT_NAME
secret-tool store --label="GIT_EMAIL"          credential GIT_EMAIL
# Optional: separate work Git identity (leave unset to skip)
secret-tool store --label="GIT_WORK_NAME"      credential GIT_WORK_NAME
secret-tool store --label="GIT_WORK_EMAIL"     credential GIT_WORK_EMAIL
secret-tool store --label="GIT_WORK_DIR"       credential GIT_WORK_DIR
# Optional: SSH key passphrase (skip to generate keys without passphrase)
secret-tool store --label="SSH_PASSPHRASE"     credential SSH_PASSPHRASE
```

Lookup priority is: environment variable → `secret-tool lookup credential <KEY>`
→ `~/.config/workspace-scripts/user.conf` → interactive prompt. Values from
`secret-tool` are never written to `user.conf`, and `SUDO_PASSWORD` /
`SSH_PASSPHRASE` are never exported or logged. If `secret-tool` or D-Bus is
unavailable, the installer falls back to the normal flow.

## Project Structure

```text
ws-setup/
├── install.sh              # Single entry point
├── config/                 # All package lists, versions, app IDs
│   ├── ai-limits.conf      # AI Limits widget settings
│   ├── packages.conf       # APT base packages
│   ├── apps-flatpak.conf   # Flatpak apps by group
│   ├── apps-snap.conf      # Snap apps by group
│   ├── apps-ppa.conf       # PPA packages + repo mapping
│   ├── composer.conf       # Global Composer packages
│   ├── node.conf           # NVM version, global npm packages
│   ├── php.conf            # PHP version and extensions
│   └── ssh-hosts.conf      # SSH key definitions
├── gnome-extensions/       # GNOME Shell extensions
│   └── ai-limits@local/    # AI Limits top-bar & calendar widget
├── lib/                    # Shared libraries (sourced by install.sh)
│   ├── log.sh              # Logging, die
│   ├── os.sh               # OS checks, apt helpers, version tracking
│   ├── prompt.sh           # Interactive prompts, user config persistence
│   ├── flatpak.sh          # Flatpak remote/GPG helpers
│   ├── backup.sh           # File backup and rollback
│   └── sudo.sh             # Sudo keepalive management
├── modules/                # Installation modules (mod::name functions)
│   ├── prereqs.sh
│   ├── drivers.sh
│   ├── snap.sh
│   ├── flatpak.sh
│   ├── flatpak-apps.sh
│   ├── git-ssh.sh
│   ├── docker.sh
│   ├── lando.sh
│   ├── ddev.sh
│   ├── php.sh
│   ├── composer.sh
│   ├── phpcs.sh
│   ├── node.sh
│   ├── brew.sh
│   ├── terminus.sh
│   ├── shell.sh
│   ├── apps-apt.sh
│   ├── ai-limits.sh
│   └── summary.sh
└── README.md
```

## Architecture

### Module Contract

Each module defines a single function `mod::<name>` — no top-level executable code, no library sourcing. All libraries are loaded once by `install.sh`.

```bash
# modules/docker.sh
mod::docker() {
    begin_section "Docker"
    if cmd_exists docker; then log_skip "Docker"; return 0; fi
    # ... installation logic ...
    end_section "Docker"
}
```

### Module Registry

Execution order and dependencies are declared in `install.sh`:

```bash
register_module  prereqs      ""
register_module  docker       "prereqs"
register_module  lando        "docker"
register_module  composer     "php"
register_module  terminus     "php composer"
```

If you `--skip` a dependency (or leave it out of `--only`), the orchestrator logs a warning and continues: it assumes the dependency is already installed. Modules always run in registry order, whatever order `--only` lists them in. A failing command inside a module stops the run and reports the module and the command. The exceptions are per-item installs (global Composer packages, snap, Flatpak and PPA apps): a failed item is logged and listed in a warning, and the run continues.

### Config Files

All package lists, versions, and app IDs live in `config/*.conf`. To change PHP version:

```bash
# config/php.conf
PHP_VERSION="8.5"
```

To add a global npm package:

```bash
# config/node.conf
NPM_GLOBAL_PACKAGES=(
  yarn
  pnpm
  my-new-tool   # just add here
)
```

### Git Configuration (Personal vs. Work)

The `git-ssh` module supports a hybrid Git configuration where your laptop is
personal by default and only your work directory switches to your work identity:

1. **Global Identity (Personal):** Stored in `~/.gitconfig` using `GIT_NAME` and
   `GIT_EMAIL` (required). Applies everywhere outside `GIT_WORK_DIR`.
2. **Contextual Identity (Work, optional):** When `GIT_WORK_EMAIL` is provided,
   the module also requires `GIT_WORK_DIR` (absolute path or `~/...`), writes
   `~/.gitconfig-work` (`GIT_WORK_NAME` defaults to `GIT_NAME` if omitted), and
   adds an `includeIf` rule to `~/.gitconfig`:

```ini
[includeIf "gitdir:/home/user/Projects/**"]
    path = /home/user/.gitconfig-work
```

Values are resolved in order: environment variable → `secret-tool lookup
credential <KEY>` → `~/.config/workspace-scripts/user.conf` → interactive
prompt.

Example (non-interactive):

```bash
GIT_NAME="Personal Name" \
GIT_EMAIL="me@personal.com" \
GIT_WORK_EMAIL="me@company.com" \
GIT_WORK_DIR="~/Projects" \
./install.sh --only git-ssh --yes
```

Verify which identity Git picks inside a repository:

```bash
git config --show-origin user.email
```

## CLI Reference

```text
OPTIONS:
  --yes                    Non-interactive mode
  --only MOD1,MOD2         Execute only specified modules
  --skip MOD1,MOD2         Skip specified modules
  --list                   List available modules and exit
  --log-file PATH          Override default log file path
  --verbose                Enable verbose output
  --reset-config           Reset saved user configuration
  --help                   Show help

ENVIRONMENT VARIABLES:
  GIT_NAME                 Personal (global) Git user name
  GIT_EMAIL                Personal (global) Git user email
  GIT_WORK_NAME            Work Git user name (optional; defaults to GIT_NAME)
  GIT_WORK_EMAIL           Work Git user email (optional; enables includeIf)
  GIT_WORK_DIR             Directory for work Git repos (required with GIT_WORK_EMAIL)
  SSH_PASSPHRASE           SSH key passphrase (empty = no passphrase)
  APP_GROUPS               essential,dev,optional (default: essential)
  SNAP_APPS                essential | all | none | app1,app2
  APT_PPA_PACKAGES         essential | all | none | pkg1,pkg2
```

## AI Limits Top-Bar Widget

Module `ai-limits` installs a GNOME Shell extension (`ai-limits@local`) that
adds a top-bar tray indicator with a popover and an under-calendar panel card
showing Claude, Codex and Google (Antigravity) usage: 5h and weekly windows
with pace bars (showing what is left and elapsed time), Codex reset credits with
a "Use reset" button, and a "Handshake" button for Claude, Codex and Google that
starts an idle 5h window with a minimal request. Google quotas are read from
the local server of an `agy` you run yourself (no extra processes, no tokens);
while agy is closed the widget keeps the last known values. The Google
handshake needs a plan with 5h windows (the free tier has only weekly ones, so
the button stays disabled) and runs `agy -p` once per idle quota group with its
cheapest model; agy loads all configured MCP servers on every run, so this is
the one heavy action, and it only happens when you press the button.

- Sources: `gnome-extensions/ai-limits@local/` (extension loader, `ui.js`,
  stylesheet, and the Python collector `ai_limits.py`). Settings:
  `config/ai-limits.conf`.
- Dependency installed when missing: `python3`. The module does not install
  any AI CLIs; Claude Code CLI, Codex CLI, and Antigravity CLI (`agy`) are
  optional and must already be installed if you want their widget features.
  A GNOME desktop is required; without `gnome-shell` the module is skipped.
- The module copies the files to `~/.local/share/gnome-shell/extensions/`,
  links `~/.local/bin/ai-limits` (`ai-limits show` prints the same data in a
  terminal), and enables the extension (it also turns off the global
  `disable-user-extensions` switch).
- Sign in once (for whichever CLIs you use): `claude auth login`, `codex login`,
  and start `agy` once.
- On a fresh machine the widget just waits: each account shows what to do
  ("not signed in, run: ...") and fills in on the next poll (every 3 minutes)
  after you sign in; offline it keeps the last data marked as stale.
- First install: log out and back in. Later runs update the files in place
  and the widget reloads `ui.js` and the stylesheet without a re-login
  (changes to the small loader `extension.js` still need one).

```bash
./install.sh --only ai-limits
```

## Adding a New Module

1. Create `modules/my-module.sh` with a `mod::my-module()` function.
2. Register it in `install.sh`: `register_module my-module "prereqs"`.
3. If it needs config, create `config/my-module.conf` and `source "$WS_ROOT/config/my-module.conf"` inside the function.
