#!/bin/sh
set -eu
umask 077
test "$(id -u)" = 0
test ! -S /var/run/docker.sock
test ! -e /etc/vault/.env.production
test ! -e /opt/vault
test ! -e /etc/neptune/clients/saturn.control.token
path=/tmp/saturn-qualification-bin
mkdir -m 0700 "$path"
cat >"$path/apt-get" <<'SH'
#!/bin/sh
set -eu
case "$*" in
 'update'|'install -y ca-certificates curl openssl openssh-client python3 unzip') ;;
 *) exit 75 ;;
esac
for command in openssl ssh-keygen python3 unzip; do command -v "$command" >/dev/null; done
SH
cat >"$path/curl" <<'SH'
#!/bin/sh
set -eu
url=
output=
while [ "$#" -gt 0 ]; do
 case "$1" in
  https://fixture.invalid/*) url=$1 ;;
  -o) shift; output=$1 ;;
 esac
 shift
done
case "$url" in
 https://fixture.invalid/release-manifest.json|https://fixture.invalid/saturn-release.json|https://fixture.invalid/saturn-release.json.sig.json|https://fixture.invalid/saturn-0.2.21.zip) ;;
 *) exit 75 ;;
esac
test -n "$output"
file="/fixture/bundle/${url##*/}"
if [ "$url" = https://fixture.invalid/saturn-0.2.21.zip ] && [ "${ALTER_FIXTURE_BUNDLE:-}" = 1 ]; then
 cp "$file" "$output"
 printf 'test-corruption' >>"$output"
else
 cp "$file" "$output"
fi
SH
chmod 0700 "$path/apt-get" "$path/curl"
export PATH="$path:$PATH"
export VAULT_MANIFEST_URL=https://fixture.invalid/release-manifest.json
export VAULT_INSTALL_ROOT=/opt/vault
export VAULT_CONFIG_FILE=/etc/vault/.env.production

# Reject corrupted archive before extracting or creating the configuration.
if ALTER_FIXTURE_BUNDLE=1 sh /fixture/bundle/bootstrap.sh >/tmp/bootstrap-invalid.log 2>&1; then
  echo 'Tampered fixture unexpectedly accepted' >&2
  exit 1
fi
grep -F 'bundle digest mismatch' /tmp/bootstrap-invalid.log >/dev/null
test ! -e "$VAULT_INSTALL_ROOT"
test ! -e "$VAULT_CONFIG_FILE"

# Candidate prepare/refresh uses the real bootstrap and prepared-host installer.
sh /fixture/bundle/bootstrap.sh >/tmp/bootstrap-prepare.log 2>&1 || { tail -25 /tmp/bootstrap-prepare.log >&2; exit 1; }
test -x /usr/local/sbin/vaultctl
test -n "${EXPECTED_INSTALLER_SHA256:-}"
printf '%s  %s\n' "$EXPECTED_INSTALLER_SHA256" "$VAULT_INSTALL_ROOT/infra/production/install.sh" | sha256sum -c - >/dev/null
test "$(stat -c '%u:%a' "$VAULT_CONFIG_FILE")" = 0:600
cfg="$VAULT_INSTALL_ROOT/infra/production/dotenv-config.py"
test "$(python3 "$cfg" "$VAULT_CONFIG_FILE" get VAULT_RELEASE_VERSION)" = 0.2.21
test "$(cat "$VAULT_INSTALL_ROOT/.release/servitor.version")" = 0.6.31
cmp -s /fixture/bundle/saturn-ed25519.pem /etc/vault/release-public-key.pem
cmp -s /fixture/bundle/saturn.pem /etc/exocortex/release-trust/saturn.pem
worker="$VAULT_INSTALL_ROOT/helpers/servitor-backup"
for file in servitor-0.6.31-linux-amd64.tar.gz servitor-release-linux-amd64.json servitor-release-linux-amd64.json.sig.json; do test -s "$worker/$file"; done
test ! -e "$VAULT_INSTALL_ROOT/helpers/neptune"
EXOCORTEX_RELEASE_TRUST_DIR="$VAULT_INSTALL_ROOT/updater/release-trust" \
  "$VAULT_INSTALL_ROOT/updater/updater-linux-amd64" verify-release "$worker" --platform linux-amd64 > /tmp/worker-verification.json
python3 -c 'import json; p=json.load(open("/tmp/worker-verification.json")); assert p["product"]=="servitor" and p["version"]=="0.6.31"'

# Only read back booleans and the version, without exporting generated tokens or keys.
cp /etc/neptune/clients/saturn.control.token /tmp/control.before
cp /etc/neptune/clients/saturn.export.token /tmp/export.before
cp /etc/vault/secrets/storage_private_key /tmp/storage.before
python3 "$cfg" "$VAULT_CONFIG_FILE" set PUBLIC_ORIGIN https://saturn-fixture.invalid
sh /fixture/bundle/bootstrap.sh --refresh >/tmp/bootstrap-refresh.log 2>&1 || { tail -25 /tmp/bootstrap-refresh.log >&2; exit 1; }
test "$(python3 "$cfg" "$VAULT_CONFIG_FILE" get PUBLIC_ORIGIN)" = https://saturn-fixture.invalid
cmp -s /tmp/control.before /etc/neptune/clients/saturn.control.token
cmp -s /tmp/export.before /etc/neptune/clients/saturn.export.token
cmp -s /tmp/storage.before /etc/vault/secrets/storage_private_key
grep -F 'Previous prepared bundle preserved' /tmp/bootstrap-refresh.log >/dev/null
printf '%s\n' '{"status":"PASS_OWNED_BOOTSTRAP_PREPARE_REFRESH","sourceInstallerMatches":true,"saturn":"0.2.21","servitor":"0.6.31","tamperedArchiveRefused":true,"ed25519AndRsaAccepted":true,"workerSignatureAccepted":true,"refreshedPreparedHost":true,"operatorOriginPreserved":true,"controlAndExportTokenBytesPreserved":true,"storageKeyBytesPreserved":true,"network":"none","fixtureSigningKeys":true,"productionDeployed":false}'
