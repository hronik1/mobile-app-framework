#!/usr/bin/env bash
set -euo pipefail
query=$(cat)
if ! pem=$(jq -er '.public_key_pem | select(type == "string" and length > 0)' <<<"$query"); then
  echo "kid-check: missing public_key_pem" >&2
  exit 1
fi
kid=$(openssl rsa -pubin -pubout -outform DER <<<"$pem" | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d '=')
if [[ -z "$kid" ]]; then
  echo "kid-check: could not compute the key id" >&2
  exit 1
fi
jq -cn --arg kid "$kid" '{kid: $kid}'
