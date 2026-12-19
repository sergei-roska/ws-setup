#!/usr/bin/env bash
# Module: git-ssh - Git configuration and SSH key generation.

mod::git-ssh() {
  begin_section "Git and SSH Setup"

  source "$WS_ROOT/config/ssh-hosts.conf"

  # --- Git config (work / global) -------------------------------------------
  local email_re='^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
  local git_name git_email
  git_name=$(prompt_and_save "GIT_NAME" "Enter your work (global) Git name") || die "GIT_NAME is required"
  git_email=$(prompt_and_save "GIT_EMAIL" "Enter your work (global) Git email") || die "GIT_EMAIL is required"

  if ! [[ "$git_email" =~ $email_re ]]; then
    die "Invalid email format: $git_email"
  fi

  git config --global user.name "$git_name" || die "Failed to set git user.name"
  git config --global user.email "$git_email" || die "Failed to set git user.email"
  # Only set defaults if not already configured (preserve existing preferences).
  git config --global init.defaultBranch >/dev/null 2>&1 || git config --global init.defaultBranch main
  git config --global pull.rebase >/dev/null 2>&1       || git config --global pull.rebase false
  git config --global core.autocrlf >/dev/null 2>&1      || git config --global core.autocrlf input
  log "Git global (work) configured for $git_name <$git_email>"

  # --- Git config (personal / conditional via includeIf) --------------------
  local personal_email personal_name personal_dir personal_cfg="$HOME/.gitconfig-personal"
  personal_email=$(prompt_and_save "GIT_PERSONAL_EMAIL" "Enter your personal Git email (Enter to skip)" "") || personal_email=""

  if [[ -n "$personal_email" ]]; then
    if ! [[ "$personal_email" =~ $email_re ]]; then
      die "Invalid personal email format: $personal_email"
    fi

    personal_name=$(prompt_and_save "GIT_PERSONAL_NAME" "Enter your personal Git name (Enter to reuse work name)" "") || personal_name=""
    personal_name="${personal_name:-$git_name}"

    personal_dir=$(prompt_and_save "GIT_PERSONAL_DIR" "Enter directory for personal Git repos (e.g. ~/Projects/Personal)" "") || personal_dir=""
    [[ -n "$personal_dir" ]] || die "GIT_PERSONAL_DIR is required when GIT_PERSONAL_EMAIL is set"

    # Expand leading ~ and normalize trailing slashes so includeIf matches subdirectories.
    if [[ "$personal_dir" == "~" ]]; then
      personal_dir="$HOME"
    elif [[ "$personal_dir" == "~/"* ]]; then
      personal_dir="$HOME/${personal_dir#"~/"}"
    fi
    while [[ "$personal_dir" != "/" && "$personal_dir" == */ ]]; do
      personal_dir="${personal_dir%/}"
    done
    [[ "$personal_dir" == /* ]] || die "GIT_PERSONAL_DIR must be an absolute path or start with ~/: $personal_dir"

    backup_file "$personal_cfg"
    git config --file "$personal_cfg" user.name "$personal_name" || die "Failed to set personal git user.name"
    git config --file "$personal_cfg" user.email "$personal_email" || die "Failed to set personal git user.email"
    git config --global "includeIf.gitdir:${personal_dir}/**.path" "$personal_cfg" \
      || die "Failed to add includeIf directive to ~/.gitconfig"
    log "Git personal identity configured for $personal_name <$personal_email> in ${personal_dir}/**"
  else
    log "Personal Git identity not set, skipping ~/.gitconfig-personal"
  fi

  # --- SSH passphrase -------------------------------------------------------
  # Validated before any key is generated: ssh-keygen rejects passphrases
  # shorter than 5 characters, and that would fail after earlier keys exist.
  local ssh_passphrase="" min_passphrase=5
  if [[ -n "${SSH_PASSPHRASE:-}" ]]; then
    ssh_passphrase="$SSH_PASSPHRASE"
    if (( ${#ssh_passphrase} < min_passphrase )); then
      die "SSH_PASSPHRASE must be empty or at least $min_passphrase characters (ssh-keygen minimum)"
    fi
    log "Using SSH passphrase from environment variable"
  elif ssh_passphrase=$(lookup_secret "SSH_PASSPHRASE"); then
    if (( ${#ssh_passphrase} < min_passphrase )); then
      die "SSH_PASSPHRASE from secret-tool must be at least $min_passphrase characters (ssh-keygen minimum)"
    fi
    log "Using SSH passphrase from secret-tool"
  elif [[ "${NON_INTERACTIVE:-false}" == "true" ]]; then
    log_warning "Non-interactive mode: SSH keys will be generated without passphrase"
  else
    while true; do
      read -rs -p "Enter passphrase for SSH keys (Enter for none, min $min_passphrase characters): " ssh_passphrase || ssh_passphrase=""
      echo
      if [[ -z "$ssh_passphrase" ]] || (( ${#ssh_passphrase} >= min_passphrase )); then
        break
      fi
      log_warning "Passphrase is too short (minimum $min_passphrase characters); please try again"
    done
  fi

  if [[ -z "$ssh_passphrase" ]]; then
    log_warning "SSH keys will be generated without passphrase"
    if [[ "${NON_INTERACTIVE:-false}" != "true" ]]; then
      confirm_yes "Continue without passphrase?" || { log "SSH setup cancelled"; return 1; }
    fi
  fi

  # --- Generate keys --------------------------------------------------------
  mkdir -p "$HOME/.ssh"
  chmod 700 "$HOME/.ssh"

  for service in "${!SSH_KEYS[@]}"; do
    local key_type="${SSH_KEYS[$service]}"
    local key_file="$HOME/.ssh/id_${service}_${key_type}"

    if [[ -f "$key_file" ]]; then
      log "SSH key for $service already exists, skipping"
      continue
    fi

    log "Generating SSH key for $service..."
    case "$key_type" in
      ed25519)
        ssh-keygen -t ed25519 -C "$git_email" -f "$key_file" -N "$ssh_passphrase" \
          || die "ssh-keygen failed for $service"
        ;;
      rsa)
        if [[ "$service" == "pantheon" ]]; then
          ssh-keygen -t rsa -b 4096 -m PEM -C "$git_email" -f "$key_file" -N "$ssh_passphrase" \
            || die "ssh-keygen failed for $service"
        else
          ssh-keygen -t rsa -b 4096 -C "$git_email" -f "$key_file" -N "$ssh_passphrase" \
            || die "ssh-keygen failed for $service"
        fi
        ;;
    esac
    log_success "SSH key generated for $service"
  done

  # --- SSH config -----------------------------------------------------------
  # Keys are not loaded into an agent here (that would ask for the passphrase
  # during the install and leave a stray agent behind). AddKeysToAgent loads
  # each key into the desktop agent on first use instead.
  if [[ ! -f "$HOME/.ssh/config" ]]; then
    log "Creating SSH config..."

    cat > "$HOME/.ssh/config" <<EOF
# GitHub
Host github.com
  HostName github.com
  User git
  IdentityFile ~/.ssh/id_github_ed25519
  IdentitiesOnly yes
  AddKeysToAgent yes

# Bitbucket
Host bitbucket.org
  HostName bitbucket.org
  User git
  IdentityFile ~/.ssh/id_bitbucket_rsa
  IdentitiesOnly yes
  AddKeysToAgent yes
EOF

    chmod 600 "$HOME/.ssh/config"
    log_success "SSH config created"
  else
    log "SSH config already exists, leaving existing entries untouched"
  fi

  # Pantheon: one wildcard block serves every site. The key belongs to the
  # account, and each site's host (codeserver/appserver.<site-uuid>.drush.in)
  # and user come from the URL Pantheon or Terminus prints, so no per-site ID
  # is needed here. Appended to an existing config too, unless already present.
  if grep -qiE '^[[:space:]]*Host[[:space:]]+.*\*\.drush\.in' "$HOME/.ssh/config"; then
    log "Pantheon SSH block already present, skipping"
  else
    cat >> "$HOME/.ssh/config" <<EOF

# Pantheon (all sites: git, terminus drush/wp, sftp)
Host *.drush.in
  Port 2222
  IdentityFile ~/.ssh/id_pantheon_rsa
  IdentitiesOnly yes
  AddKeysToAgent yes
  ServerAliveInterval 60
EOF
    chmod 600 "$HOME/.ssh/config"
    log_success "Pantheon SSH block added to ~/.ssh/config"
  fi

  # --- Display public keys --------------------------------------------------
  log "Your SSH public keys:"
  for service in "${!SSH_KEYS[@]}"; do
    local pub="$HOME/.ssh/id_${service}_${SSH_KEYS[$service]}.pub"
    if [[ -f "$pub" ]]; then
      echo "=== $service ==="
      cat "$pub"
      echo
    fi
  done

  log_success "Git and SSH setup completed"
  end_section "Git and SSH Setup"
}
