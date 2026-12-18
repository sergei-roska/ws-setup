#!/usr/bin/env bash
# Module: docker — Docker CE installation.

mod::docker() {
  begin_section "Docker Installation"

  if cmd_exists docker; then
    log_skip "Docker"; end_section "Docker Installation"; return 0
  fi

  # GPG key (ASCII-armored in /etc/apt/keyrings, per official Docker docs).
  log "Adding Docker GPG key..."
  sudo install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo tee /etc/apt/keyrings/docker.asc >/dev/null
  sudo chmod a+r /etc/apt/keyrings/docker.asc

  # Repository (DEB822 .sources format).
  local codename
  # shellcheck source=/dev/null
  codename="$(. /etc/os-release && printf '%s' "${UBUNTU_CODENAME:-$VERSION_CODENAME}")"
  [[ -n "$codename" ]] || die "Could not determine Ubuntu codename from /etc/os-release"

  log "Adding Docker repository..."
  sudo rm -f /etc/apt/sources.list.d/docker.list
  sudo tee /etc/apt/sources.list.d/docker.sources >/dev/null <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: ${codename}
Components: stable
Signed-By: /etc/apt/keyrings/docker.asc
EOF

  sudo apt-get update -y
  sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

  sudo usermod -aG docker "$USER"

  log_success "Docker installed (restart session for group membership)"
  end_section "Docker Installation"
}
