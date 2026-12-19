#!/usr/bin/env bash
# Store installer credentials in the desktop keyring via secret-tool.
#
# Usage:
#   cp secrets-store.example.sh secrets-store.sh
#   chmod 600 secrets-store.sh
#   # Replace "***" below with your real values (leave unused ones as "***" or "")
#   ./secrets-store.sh
#   rm -f secrets-store.sh

set -Eeuo pipefail

# === Fill in your values ======================================================
# Required for unattended ./install.sh --yes on a clean machine:
SUDO_PASSWORD="***"
GIT_NAME="***"
GIT_EMAIL="***"

# Optional: separate work Git identity (leave as "***" or "" to skip):
GIT_WORK_NAME="***"
GIT_WORK_EMAIL="***"
GIT_WORK_DIR="***"

# Optional: SSH key passphrase, min 5 chars (leave as "***" or "" for no passphrase):
SSH_PASSPHRASE="***"
# ==============================================================================

if ! command -v secret-tool &>/dev/null; then
  echo "Error: secret-tool not found. Install it with: sudo apt install libsecret-tools" >&2
  exit 1
fi

if [[ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ]]; then
  echo "Error: DBUS_SESSION_BUS_ADDRESS is not set (run from a desktop session)." >&2
  exit 1
fi

store_secret() {
  local key="$1" value="$2"

  if [[ -z "$value" || "$value" == "***" ]]; then
    echo "Skipped: $key"
    return 0
  fi

  printf '%s' "$value" | secret-tool store --label="$key" credential "$key"
  echo "Stored:  $key"
}

if [[ -n "$SSH_PASSPHRASE" && "$SSH_PASSPHRASE" != "***" && ${#SSH_PASSPHRASE} -lt 5 ]]; then
  echo "Error: SSH_PASSPHRASE must be empty or at least 5 characters (ssh-keygen minimum)." >&2
  exit 1
fi

store_secret "SUDO_PASSWORD"  "$SUDO_PASSWORD"
store_secret "GIT_NAME"       "$GIT_NAME"
store_secret "GIT_EMAIL"      "$GIT_EMAIL"
store_secret "GIT_WORK_NAME"  "$GIT_WORK_NAME"
store_secret "GIT_WORK_EMAIL" "$GIT_WORK_EMAIL"
store_secret "GIT_WORK_DIR"   "$GIT_WORK_DIR"
store_secret "SSH_PASSPHRASE" "$SSH_PASSPHRASE"

echo ""
echo "Done. Remove this local file when finished so plaintext secrets are not left on disk:"
echo "  rm -f \"$0\""
