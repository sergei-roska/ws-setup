#!/usr/bin/env bash
# Module: composer — Composer installation and global packages.

mod::composer() {
  begin_section "Composer Installation"

  if ! cmd_exists composer; then
    log "Downloading Composer installer..."
    local expected actual setup_file
    expected=$(curl -fsSL https://composer.github.io/installer.sig) \
      || die "Failed to download Composer installer signature"
    [[ -n "$expected" ]] || die "Empty Composer installer signature"

    setup_file=$(mktemp) || die "Could not create temporary file for Composer installer"
    if ! curl -fsSL -o "$setup_file" https://getcomposer.org/installer; then
      rm -f "$setup_file"
      die "Failed to download Composer installer"
    fi
    actual=$(php -r "echo hash_file('sha384', \$argv[1]);" -- "$setup_file")

    if [[ "$expected" == "$actual" ]]; then
      log "Composer installer verified"
      sudo php "$setup_file" --install-dir=/usr/local/bin --filename=composer
      rm -f "$setup_file"
      log_success "Composer installed"
    else
      log_error "Composer installer verification failed"
      rm -f "$setup_file"
      return 1
    fi
  else
    log_skip "Composer"
  fi

  # Global packages from config.
  source "$WS_ROOT/config/composer.conf"
  log "Installing global Composer packages..."
  local -a failed=()
  for package in "${COMPOSER_GLOBAL_PACKAGES[@]}"; do
    if composer global show "$package" &>/dev/null; then
      log "$package already installed globally, skipping"
    else
      log "Installing global package: $package"
      if composer global require "$package" --no-interaction; then
        log_success "$package installed globally"
      else
        log_error "Failed to install $package"
        failed+=("$package")
      fi
    fi
  done

  if [[ ${#failed[@]} -gt 0 ]]; then
    log_warning "Failed Composer packages: ${failed[*]}"
  fi

  # Put the global bin dir on PATH for the rest of this run. The persistent
  # entry in ~/.bashrc is owned by the shell module.
  local bin_dir
  bin_dir=$(composer global config bin-dir --absolute --quiet 2>/dev/null) || bin_dir=""
  if [[ -n "$bin_dir" ]]; then
    case ":$PATH:" in
      *":$bin_dir:"*) ;;
      *) export PATH="$bin_dir:$PATH" ;;
    esac
  fi

  log_success "Composer and global packages installation completed"
  end_section "Composer Installation"
}
