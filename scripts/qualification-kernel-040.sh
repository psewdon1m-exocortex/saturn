#!/usr/bin/env bash
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "${RUNNER_OS:-}" = Linux
test "${GITHUB_REF:-}" = refs/heads/qualify/kernel-0.4.0-contract
test ! -e /usr/bin/updater
sudo test ! -e /var/lib/updater
sudo test ! -e /etc/exocortex

work=$(mktemp -d "$RUNNER_TEMP/saturn-kernel.XXXXXXXX")
evidence="$RUNNER_TEMP/saturn-kernel-evidence"
mkdir -p "$evidence" "$work/assets" "$work/secrets" "$work/data" "$work/store" "$work/runtime"
network=saturn-kernel-qualification
api=saturn-qualification-api
db=saturn-qualification-db
web=saturn-qualification-web
kernel=saturn-qualification-kernel
servitor=saturn-qualification-servitor
proxy_pid=
cleanup() {
  result=$?
  set +e
  if [ "$result" -ne 0 ]; then
    docker logs "$api" > "$evidence/saturn.log" 2>&1
    docker logs "$kernel" > "$evidence/kernel.log" 2>&1
    sudo journalctl --no-pager -u "$servitor" -u exocortex-host-recovery > "$evidence/servitor.log" 2>&1
  fi
  [ -z "$proxy_pid" ] || kill "$proxy_pid"
  sudo systemctl stop "$servitor" exocortex-host-recovery >/dev/null 2>&1
  docker rm -f "$api" "$web" "$kernel" "$db" >/dev/null 2>&1
  docker network rm "$network" >/dev/null 2>&1
}
trap cleanup EXIT

saturn_root=https://github.com/psewdon1m-exocortex/saturn/releases/download/saturn-v0.2.19
kernel_root=https://github.com/psewdon1m-exocortex/kernel/releases/download
servitor_root=https://github.com/psewdon1m-exocortex/servitor/releases/download/updater-v0.6.19
download() { curl --proto '=https' --fail --silent --show-error --location --retry 3 --max-time 90 -o "$2" "$1"; }
download "$saturn_root/saturn-release.json" "$evidence/saturn-release.json"
download "$kernel_root/kernel-v0.3.12/kernel-release.json" "$evidence/kernel-before.json"
download "$kernel_root/kernel-v0.4.0/kernel-release.json" "$evidence/kernel-after.json"
download "$servitor_root/updater-0.6.19-install.tar.gz" "$work/assets/servitor.tar.gz"
echo "ca2d994a1a4e79f8ce92f56cd580ae3e8a338b5b78c67d5f8464e066bad53512  $work/assets/servitor.tar.gz" | sha256sum -c
tar -xf "$work/assets/servitor.tar.gz" -C "$work/assets"
sudo install -m 0755 "$work/assets/updater/updater-linux-amd64" /usr/bin/updater
test "$(/usr/bin/updater version)" = 0.6.19
app=$(jq -er '.image.reference + "@" + .image.digest' "$evidence/saturn-release.json")
site=$(jq -er .web_image "$evidence/saturn-release.json")
old=$(jq -er '.image.reference + "@" + .image.digest' "$evidence/kernel-before.json")
new=$(jq -er '.image.reference + "@" + .image.digest' "$evidence/kernel-after.json")
test "$app" = ghcr.io/psewdon1m-exocortex/saturn/saturn-app@sha256:aecdb2f014bf04123607c6e061919ee0ed4df4752de64ef41c4665ea3ac74eb8
test "$site" = ghcr.io/psewdon1m-exocortex/saturn/saturn-web@sha256:eab5fc332339216f94d9812bcb104d93d983a27643821a81916fba28ce204896
test "$new" = ghcr.io/psewdon1m-exocortex/kernel@sha256:851a7060f2d6bac5118b51974f3fc1bab2f83f6d6c13ecba86f550a4dbcf3364
for image in "$app" "$site" "$old" "$new" postgres:16-alpine; do docker pull "$image"; done
for image in "$app" "$site"; do
  test "$(docker image inspect -f '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image")" = c19f43a7cfa4ddc9429098b6c10c012eb60f90fd
done

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=Saturn-Qualification-CA \
  -addext basicConstraints=critical,CA:TRUE -keyout "$work/ca.key" -out "$work/ca.crt" 2>/dev/null
openssl req -new -newkey rsa:2048 -nodes -subj /CN=qualification -keyout "$work/tls.key" -out "$work/tls.csr" 2>/dev/null
printf 'subjectAltName=IP:127.0.0.1,DNS:volt.qualification.test\nbasicConstraints=CA:FALSE\n' > "$work/tls.ext"
openssl x509 -req -in "$work/tls.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" -CAcreateserial \
  -days 1 -extfile "$work/tls.ext" -out "$work/tls.crt" 2>/dev/null
sudo install -m 0644 "$work/ca.crt" /usr/local/share/ca-certificates/saturn-qualification.crt
sudo update-ca-certificates >/dev/null
docker network create "$network" >/dev/null
bridge=$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' "$network")
python3 scripts/qualification-kernel-proxy.py "$bridge" "$work/tls.crt" "$work/tls.key" > "$evidence/http-trace.log" &
proxy_pid=$!

for item in database owner auth drop share device backup lab kernel-machine kernel-api kernel-session kernel-owner volt; do
  openssl rand -hex 32 > "$work/secrets/$item"
done
chmod 700 "$work/secrets"
chmod 600 "$work/secrets/"*
docker run -d --name "$db" --network "$network" -e POSTGRES_USER=vault -e POSTGRES_DB=vault \
  -e POSTGRES_PASSWORD_FILE=/run/postgres-password -v "$work/secrets/database:/run/postgres-password:ro" postgres:16-alpine >/dev/null
for attempt in $(seq 1 60); do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U vault >/dev/null; then break; fi
  sleep 1
done
docker exec "$db" pg_isready -h 127.0.0.1 -U vault
cat > "$work/saturn.env" <<EOF
NODE_ENV=production
PUBLIC_ORIGIN=https://127.0.0.1:9443
API_HOST=0.0.0.0
DATABASE_URL=postgres://vault@$db/vault
DATABASE_PASSWORD_FILE=/run/fixture/database
OWNER_BOOTSTRAP_TOKEN_FILE=/run/fixture/owner
AUTH_PEPPER_FILE=/run/fixture/auth
DROP_PEPPER_FILE=/run/fixture/drop
SHARE_PEPPER_FILE=/run/fixture/share
DEVICE_PEPPER_FILE=/run/fixture/device
BACKUP_PEPPER_FILE=/run/fixture/backup
LABORATORY_PEPPER_FILE=/run/fixture/lab
STORAGE_BACKEND=local
STORAGE_LOCAL_ROOT=/fixture-store
STORAGE_LOCAL_CUSTODY_FILE=/run/fixture/custody.json
STORAGE_RUNTIME_CONFIG_DIR=/runtime-store/storage-config
RECOVERY_SPOOL_DIR=/runtime-store/recovery-spool
RECOVERY_ARCHIVE_DIR=/runtime-store/recovery-archives
ARCHIVE_SPOOL_DIR=/runtime-store/archive-spool
DROP_BUFFER_DIRECTORY=/runtime-store/drop-buffer
EOF
sudo chown -R 1000:1000 "$work/secrets" "$work/data" "$work/store" "$work/runtime"
saturn_options=(--network "$network" --env-file "$work/saturn.env" -v "$work/secrets:/run/fixture:ro" -v "$work/store:/fixture-store" -v "$work/runtime:/runtime-store")
docker run --rm -v "$work/secrets:/run/fixture" -v "$work/store:/fixture-store" "$app" node --input-type=module -e '
  import { inspectLocalCustody } from "/app/api/node_modules/@saturn/storage/dist/index.js";
  import { randomUUID } from "node:crypto";
  import { writeFile } from "node:fs/promises";
  const proof = await inspectLocalCustody("/fixture-store", "qualification", randomUUID());
  await writeFile("/run/fixture/custody.json", JSON.stringify(proof), {mode: 0o600, flag: "wx"});
'
docker run --rm "${saturn_options[@]}" "$app" node --input-type=module -e '
  import { loadEnvironment } from "/app/api/node_modules/@saturn/config/dist/index.js";
  import { migrate } from "/app/api/node_modules/@saturn/database/dist/index.js";
  const applied = await migrate(loadEnvironment().databaseUrl, "/app/recovery/migrations");
  console.log(JSON.stringify({applied}));
' > "$evidence/saturn-migrations.json"
docker run -d --name "$api" -p 127.0.0.1:13000:3000 "${saturn_options[@]}" "$app" >/dev/null
docker run -d --name "$web" --network "$network" -p 127.0.0.1:18080:8080 "$site" >/dev/null
wait_health() {
  for attempt in $(seq 1 60); do
    if curl -fsS --max-time 2 "$1" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  curl -fsS --max-time 5 "$1" >/dev/null
}
wait_health https://127.0.0.1:9443/health/live
wait_health http://127.0.0.1:18080/health/live

(
  umask 077
  printf 'KERNEL_ACCESS_KEY=%s\nKERNEL_SESSION_SECRET=%s\nKERNEL_SERVICE_TOKEN=%s\nVOLT_KERNEL_TOKEN=%s\n' \
    "$(sudo cat "$work/secrets/kernel-owner")" "$(sudo cat "$work/secrets/kernel-session")" \
    "$(sudo cat "$work/secrets/kernel-api")" "$(sudo cat "$work/secrets/volt")"
  printf '%s\n' 'KERNEL_DATA_DIR=/app/data' 'UPDATER_HOST_ID=host-1234567890abcdef12345678' \
    'UPDATER_MACHINE_TOKEN_FILE=/run/fixture/kernel-machine' 'VOLT_URL=https://volt.qualification.test:9445' \
    'NODE_EXTRA_CA_CERTS=/run/qualification-ca.crt'
) > "$work/kernel.env"
kernel_options=(--network "$network" --add-host "volt.qualification.test:$bridge" --env-file "$work/kernel.env" -v "$work/secrets:/run/fixture:ro" -v "$work/data:/app/data" -v "$work/ca.crt:/run/qualification-ca.crt:ro")
docker run --rm "${kernel_options[@]}" "$old" node --input-type=module -e '
  import { createKernelApp } from "./server/app.js";
  import { readFileSync } from "node:fs";
  const e = process.env;
  const app = createKernelApp({dataDir: e.KERNEL_DATA_DIR, defaultsDir: e.KERNEL_DEFAULTS_DIR,
    accessKey:e.KERNEL_ACCESS_KEY, sessionSecret:e.KERNEL_SESSION_SECRET, apiToken:e.KERNEL_SERVICE_TOKEN,
    updaterMachineToken:readFileSync(e.UPDATER_MACHINE_TOKEN_FILE,"utf8").trim(), updaterHostID:e.UPDATER_HOST_ID,
    voltUrl:e.VOLT_URL, voltKernelToken:e.VOLT_KERNEL_TOKEN});
  const store = app.locals.kernel.store;
  const keys = ["services.saturn.sni","services.saturn.port","services.volt.sni","services.volt.port"];
  store.upsertRegisterEntries(keys.map((key,index) => ({
    key, value:"volt://a0000000-0000-4000-8000-00000000000" + (index+1) + "/1", description:"Qualification fixture",
  })), "qualification", {replace:true});
  const principals = JSON.parse(store.getSetting("machine_principals_v1"));
  if (principals.length !== 1) throw new Error("Expected one existing principal");
  principals[0].allowed_keys = [...new Set([...principals[0].allowed_keys, ...keys.slice(0,2)])];
  store.setSetting("machine_principals_v1", JSON.stringify(principals));
  app.locals.kernel.close();
'
start_kernel() {
  docker run -d --name "$kernel" -p 127.0.0.1:18180:18180 --env KERNEL_VERSION="$2" "${kernel_options[@]}" "$1" >/dev/null
  wait_health https://127.0.0.1:9444/api/health
}
kernel_resolution() {
  curl -fsS https://127.0.0.1:9444/api/v1/register/resolve \
    -H "Authorization: Bearer $(sudo cat "$work/secrets/kernel-machine")" -H 'Content-Type: application/json' \
    --data '{"keys":["services.saturn.sni","services.saturn.port"]}' | jq -eS '.values'
}
start_kernel "$old" 0.3.12
kernel_resolution > "$evidence/origin-before.json"
jq -e '.["services.saturn.sni"].value == "127.0.0.1" and .["services.saturn.port"].value == "9443"' "$evidence/origin-before.json" >/dev/null

sudo install -d -m 0700 /etc/exocortex /var/lib/updater
sudo install -m 0600 "$work/secrets/kernel-machine" /etc/exocortex/kernel-machine.token
sudo /usr/bin/updater host configure-kernel --url https://127.0.0.1:9444 --token-file /etc/exocortex/kernel-machine.token host-1234567890abcdef12345678
sudo systemd-run --unit="$servitor" --property=Type=exec /usr/bin/updater serve
op() { sudo curl -fsS --max-time 120 --unix-socket /run/exocortex-admin/updater.sock "http://localhost$1" "${@:2}"; }
for attempt in $(seq 1 30); do if sudo test -S /run/exocortex-admin/updater.sock; then break; fi; sleep 1; done
sudo test -S /run/exocortex-admin/updater.sock
owner() { curl -fsS --max-time 30 -H "Authorization: Bearer $(sudo cat "$work/secrets/owner")" "https://127.0.0.1:9443/api/v1$1" "${@:2}"; }
enrollment=$(owner /backup-services/enrollments -H 'Content-Type: application/json' \
  --data '{"name":"Qualification existing host","namespaceSlug":"updater","deploymentId":"qualification","pipelineKind":"host_service","requireEncryption":true}')
code=$(jq -er '.code' <<<"$enrollment")
payload=$(jq -nc --arg id "qualification-configure-$GITHUB_RUN_ID" --arg code "$code" '{request_id:$id,component:"updater",kind:"recovery-configure",recovery:{service:"updater",enrollment_codes:{updater:$code}}}')
op /v1/actions -H 'Content-Type: application/json' --data "$payload" | jq -e '.state == "COMPLETED"'
unset code enrollment payload
producer=$(owner /backup-services | jq -er '.[] | select(.namespaceSlug == "updater" and .deploymentId == "qualification") | .id')
credentials() {
  sudo sha256sum /etc/exocortex/kernel-machine.token /etc/exocortex/updater-host.json /etc/exocortex/recovery-tokens/updater.token | sha256sum | cut -d' ' -f1
}
before_credentials=$(credentials)
backup() {
  local phase="$1" wanted="$2" payload
  payload=$(jq -nc --arg id "qualification-$phase-$GITHUB_RUN_ID" '{request_id:$id,component:"updater",kind:"recovery-export",recovery:{service:"updater",confirmation:"CREATE UPDATER RECOVERY"}}')
  op /v1/actions -H 'Content-Type: application/json' --data "$payload" > "$evidence/job-$phase.json"
  for attempt in $(seq 1 90); do
    owner "/backup-services/$producer/runs" > "$evidence/runs-$phase.json"
    if jq -e --argjson n "$wanted" 'length == $n and all(.[]; .state == "complete" and .receipt.sizeBytes > 0 and (.receipt.sha256 | test("^[a-f0-9]{64}$")) and (.receipt.logicalPath | startswith("/backups/updater/qualification/")))' "$evidence/runs-$phase.json" >/dev/null; then
      return
    fi
    sleep 1
  done
  return 1
}
backup before 1
docker stop "$kernel" >/dev/null
docker rm "$kernel" >/dev/null
start_kernel "$new" 0.4.0
kernel_resolution > "$evidence/origin-after.json"
cmp "$evidence/origin-before.json" "$evidence/origin-after.json"
backup after 2
test "$(credentials)" = "$before_credentials"
test "$(grep -c 'POST /api/v1/backup-enrollments/redeem 201$' "$evidence/http-trace.log")" = 1
jq -n --arg saturn "$app" --arg web "$site" --arg before "$old" --arg after "$new" --arg producer "$producer" \
  '{saturnApp:$saturn,saturnWeb:$web,kernelBefore:$before,kernelAfter:$after,servitor:"0.6.19",producer:$producer,completedBackups:2,sameCredentials:true,rebinds:0,volt:"fixture for four discovery references"}' | tee "$evidence/result.json"
