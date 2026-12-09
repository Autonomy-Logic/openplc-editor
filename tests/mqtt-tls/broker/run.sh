#!/usr/bin/env bash
set -euo pipefail

readonly NAME=mqtt-tls-bench
readonly IMAGE=eclipse-mosquitto:2.0
readonly WAIT_SECONDS=20
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly HERE

usage() {
  echo "usage: [MQTT_BENCH_PLAIN_PORT=1883] [MQTT_BENCH_TLS_PORT=8883] [MQTT_BENCH_PASSWORD_PORT=1884] bash tests/mqtt-tls/broker/run.sh <pki-dir> [server-profile]" >&2
  exit 2
}

[ "$#" -ge 1 ] && [ "$#" -le 2 ] || usage
[ -d "$1" ] || { echo "run.sh: no PKI directory at $1" >&2; exit 2; }
pki="$(cd "$1" && pwd)"
profile="${2:-server-ok}"
[[ "$profile" =~ ^server-[a-z0-9-]+$ ]] || { echo "run.sh: not a server profile: $profile" >&2; exit 2; }
plain_port="${MQTT_BENCH_PLAIN_PORT:-1883}"
tls_port="${MQTT_BENCH_TLS_PORT:-8883}"
password_port="${MQTT_BENCH_PASSWORD_PORT:-1884}"
for port in "$plain_port" "$tls_port" "$password_port"; do
  [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$port" -le 65535 ] || { echo "run.sh: not a TCP port: $port" >&2; exit 2; }
done

certfile="$profile.crt"
[ "$profile" = server-intermediate ] && certfile=server-intermediate-chain.crt
for file in plant-ca.crt "$certfile" "$profile.key"; do
  [ -f "$pki/$file" ] || { echo "run.sh: $pki/$file is missing; run tests/mqtt-tls/pki/generate.mjs first" >&2; exit 2; }
done
for tool in docker mosquitto_sub; do
  command -v "$tool" >/dev/null || { echo "run.sh: $tool is not installed" >&2; exit 2; }
done

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --user "$(id -u):$(id -g)" \
  -p "$plain_port:1883" -p "$tls_port:8883" -p "$password_port:1884" \
  -v "$HERE/mosquitto.conf:/bench/mosquitto.conf:ro" \
  -v "$pki:/bench/pki:ro" \
  -v "$pki/$certfile:/bench/tls/server.crt:ro" \
  -v "$pki/$profile.key:/bench/tls/server.key:ro" \
  "$IMAGE" sh -c 'umask 077 && mosquitto_passwd -c -b /tmp/passwd plc01 Mq-pass-184 && exec mosquitto -c /bench/mosquitto.conf' \
  >/dev/null

deadline=$((SECONDS + WAIT_SECONDS))
until mosquitto_sub -h 127.0.0.1 -p "$plain_port" -t '$SYS/broker/version' -C 1 -W 1 >/dev/null 2>&1; do
  running="$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null || echo false)"
  if [ "$running" != true ] || [ "$SECONDS" -ge "$deadline" ]; then
    echo "run.sh: the broker did not answer on $plain_port within ${WAIT_SECONDS} s; last log lines:" >&2
    docker logs --tail 20 "$NAME" >&2 || true
    exit 1
  fi
  sleep 0.5
done
echo "$NAME: plain $plain_port, TLS $tls_port with $certfile, password $password_port; stop with: docker rm -f $NAME"
