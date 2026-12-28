#!/bin/bash
# TRIAL ONLY, on a Mac that may be thrown away. prepare.sh <resources folder>
#
# What the trial needs of the machine: an address of its own on loopback for made-up names, a
# certificate authority made for this run, the tunnel stand-in where the app looks for the tunnel
# program, and the start file beside the built app.
set -euo pipefail
[ "$(sysctl -n kern.hv_vmm_present 2>/dev/null || true)" = 1 ] || { echo "not a virtual machine" >&2; exit 77; }
[ -f "$HOME/.opensteer-test-guest" ] || { echo "not a Mac that may be thrown away" >&2; exit 77; }
here="$(cd "$(dirname "$0")" && pwd)"
repository="$(cd "$here/../.." && pwd)"
resources="$1"
root="${SWITCH_ROOT:?}"
domain="${SWITCH_DOMAIN:?}"
address="${SWITCH_ADDRESS:?}"
mkdir -p "$root/tls" "$root/bin"
chmod 700 "$root"
cd "$root/tls"

cat > authority.cnf <<CNF
[req]
distinguished_name = dn
prompt = no
[dn]
CN = Switch trial authority ${root##*/}
[authority]
basicConstraints = critical, CA:true
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
CNF
cat > leaf.cnf <<CNF
[req]
distinguished_name = dn
prompt = no
[dn]
CN = $domain
[leaf]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:account.$domain, DNS:portal.$domain, DNS:*.connect.$domain
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
CNF
/usr/bin/openssl req -x509 -new -nodes -newkey rsa:2048 -keyout ca.key -out ca.pem -days 2 \
  -config authority.cnf -extensions authority 2>/dev/null
/usr/bin/openssl req -new -nodes -newkey rsa:2048 -keyout leaf.key -out leaf.csr -config leaf.cnf 2>/dev/null
/usr/bin/openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out leaf.pem -days 2 \
  -extfile leaf.cnf -extensions leaf 2>/dev/null
/usr/bin/openssl verify -CAfile ca.pem leaf.pem

# A device's Runner trusts what its computer trusts, so this Mac has to trust the run's authority.
# Root may do this without a person at the screen; `authorizationdb write` is refused there.
sudo -n security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ca.pem
security verify-cert -c leaf.pem -p ssl -n "account.$domain" 2>&1 | tail -1 || true

sudo -n ifconfig lo0 alias "$address" 255.255.255.255
printf '%s account.%s portal.%s\n' "$address" "$domain" "$domain" | sudo -n tee -a /etc/hosts >/dev/null
echo "account.$domain: $(dscacheutil -q host -a name "account.$domain" | sed -n 's/^ip_address: //p' | paste -sd ' ' -)"

(cd "$here/tunnel" && CGO_ENABLED=0 go build -trimpath \
  -ldflags "-s -w -X main.edgeAddress=http://127.0.0.1:4171" -o "$root/bin/tunnel" .)
tunnel="$resources/cloudflared"
[ -f "$tunnel/release.json" ] || { echo "the Beta's tunnel program is missing" >&2; exit 1; }
chmod u+w "$tunnel" "$tunnel"/*
rm -f "$tunnel/cloudflared"
cp "$root/bin/tunnel" "$tunnel/cloudflared"
chmod 755 "$tunnel/cloudflared"
digest="$(shasum -a 256 "$tunnel/cloudflared" | cut -d ' ' -f 1)"
jq --arg digest "$digest" '.binarySha256 = $digest' "$tunnel/release.json" > "$root/release.json"
cp "$root/release.json" "$tunnel/release.json"
mkdir -p "$repository/apps/desktop/dist"
cp "$here/start.mjs" "$repository/apps/desktop/dist/switch-start.mjs"

# The engine, once, with the vendor's own installer; each computer gets a copy in its home folder.
mkdir -p "$root/engine"
HOME="$root/engine" bash -c 'curl -fsSL https://claude.ai/install.sh | bash' >/dev/null
for letter in A B C; do
  home="$root/$letter/home"
  mkdir -p "$home/.local/bin" "$home/.local/share" "$root/$letter/data" "$root/$letter/tmp"
  # The app takes a data folder only when nobody else can read it.
  chmod 700 "$root/$letter" "$root/$letter/data" "$root/$letter/tmp"
  cp -Rc "$root/engine/.local/share/claude" "$home/.local/share/"
  ln -sfn "$home/.local/share/claude/versions/$(ls "$home/.local/share/claude/versions" | tail -1)" \
    "$home/.local/bin/claude"
  for file in .bash_profile .bashrc .profile; do
    echo 'export PATH=$HOME/.local/bin:$PATH' > "$home/$file"
  done
  echo "engine on $letter: $(HOME="$home" "$home/.local/bin/claude" --version)"
done
