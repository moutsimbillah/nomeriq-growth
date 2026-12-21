#!/bin/bash
# Configure the public verifier for the reviewed NOM-9 enrollment endpoint.
set -euo pipefail
target=/etc/systemd/system/growth.service.d/nom9-enrollment.conf
case "${1:-}" in
  install)
    [ ! -e "$target" ] || { echo "Existing configuration; refusing"; exit 1; }
    install -d -m 0755 /etc/systemd/system/growth.service.d
    tmp=$(mktemp /etc/systemd/system/growth.service.d/.nom9-enrollment.XXXXXX)
    trap 'rm -f "$tmp"' EXIT
    cat > "$tmp" <<'EOF'
[Service]
Environment="NOM9_ENROLLMENT_COMPANY_ID=3cc3ef73-4f7b-4a60-ad84-5e81b8b0535a"
Environment="NOM9_ENROLLMENT_PUBLIC_KEY=-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAkSL1tDIeeo13XGcKj2aoBxkcf7bgDKhbSPEcGDFY5jQ=\n-----END PUBLIC KEY-----\n"
EOF
    chmod 0644 "$tmp"
    mv -T "$tmp" "$target"
    systemctl daemon-reload
    ;;
  rollback)
    expected=$(printf '%s\n' '[Service]' 'Environment="NOM9_ENROLLMENT_COMPANY_ID=3cc3ef73-4f7b-4a60-ad84-5e81b8b0535a"' 'Environment="NOM9_ENROLLMENT_PUBLIC_KEY=-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAkSL1tDIeeo13XGcKj2aoBxkcf7bgDKhbSPEcGDFY5jQ=\n-----END PUBLIC KEY-----\n"' | sha256sum | cut -d' ' -f1)
    [ -f "$target" ] && [ "$(sha256sum "$target" | cut -d' ' -f1)" = "$expected" ] || { echo "Configuration changed; refusing"; exit 1; }
    rm -- "$target"
    systemctl daemon-reload
    ;;
  *) echo "Usage: $0 install|rollback"; exit 2 ;;
esac
