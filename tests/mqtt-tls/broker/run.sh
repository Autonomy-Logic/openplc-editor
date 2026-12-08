#!/usr/bin/env bash
set -euo pipefail

readonly NAME=mqtt-tls-bench
readonly IMAGE=eclipse-mosquitto:2.0
readonly WAIT_SECONDS=20
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly HERE

usage() {
  echo "usage: bash tests/mqtt-tls/broker/run.sh <pki-dir> [server-profile]" >&2
  exit 2
}

[ "$#" -ge 1 ] && [ "$#" -le 2 ] || usage
[ -d "$1" ] || { echo "run.sh: no PKI directory at $1" >&2; exit 2; }
pki="$(cd "$1" && pwd)"
profile="${2:-server-ok}"
[[ "$profile" =~ ^server-[a-z0-9-]+$ ]] || { echo "run.sh: not a server profile: $profile" >&2; exit 2; }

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
  -p 1883:1883 -p 8883:8883 -p 1884:1884 \
  -v "$HERE/mosquitto.conf:/bench/mosquitto.conf:ro" \
  -v "$pki:/bench/pki:ro" \
  -v "$pki/$certfile:/bench/tls/server.crt:ro" \
  -v "$pki/$profile.key:/bench/tls/server.key:ro" \
  "$IMAGE" sh -c 'umask 077 && mosquitto_passwd -c -b /tmp/passwd plc01 Mq-pass-184 && exec mosquitto -c /bench/mosquitto.conf' \
  >/dev/null

deadline=$((SECONDS + WAIT_SECONDS))
until mosquitto_sub -h 127.0.0.1 -p 1883 -t '$SYS/broker/version' -C 1 -W 1 >/dev/null 2>&1; do
  running="$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null || echo false)"
  if [ "$running" != true ] || [ "$SECONDS" -ge "$deadline" ]; then
    echo "run.sh: the broker did not answer on 1883 within ${WAIT_SECONDS} s; last log lines:" >&2
    docker logs --tail 20 "$NAME" >&2 || true
    exit 1
  fi
  sleep 0.5
done
echo "$NAME: plain 1883, TLS 8883 with $certfile, password 1884; stop with: docker rm -f $NAME"
