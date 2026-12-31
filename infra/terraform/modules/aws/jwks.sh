#!/usr/bin/env bash
set -euo pipefail
query=$(cat)
if ! pem=$(jq -er '.public_key_pem | select(type == "string" and length > 0)' <<<"$query"); then
  echo "jwks: missing public_key_pem" >&2
  exit 1
fi
text=$(openssl rsa -pubin -noout -text <<<"$pem" 2>/dev/null) || {
  echo "jwks: public_key_pem is not an RSA public key" >&2
  exit 1
}
modulus_hex=$(openssl rsa -pubin -noout -modulus <<<"$pem" | sed 's/^Modulus=//')
exponent=$(sed -n 's/^[[:space:]]*Exponent: \([0-9]*\).*/\1/p' <<<"$text")
if [[ -z "$modulus_hex" || -z "$exponent" ]]; then
  echo "jwks: could not read the RSA modulus or exponent" >&2
  exit 1
fi
b64url() {
  python3 -c 'import base64, sys; sys.stdout.write(base64.urlsafe_b64encode(bytes.fromhex(sys.stdin.read().strip())).rstrip(b"=").decode())'
}
n=$(tr -d '\n' <<<"$modulus_hex" | b64url)
e=$(printf '%06x' "$exponent" | sed 's/^00//' | b64url)
kid=$(openssl rsa -pubin -in <(printf '%s\n' "$pem") -pubout -outform DER 2>/dev/null | openssl dgst -sha256 -binary | base64 -w0 | tr '+/' '-_' | tr -d '=')
if [[ -z "$kid" ]]; then
  echo "jwks: could not compute the key id" >&2
  exit 1
fi
jq -cn --arg n "$n" --arg e "$e" --arg kid "$kid" \
  '{jwks: ({keys: [{kty: "RSA", use: "sig", alg: "RS256", kid: $kid, n: $n, e: $e}]} | tojson)}'
