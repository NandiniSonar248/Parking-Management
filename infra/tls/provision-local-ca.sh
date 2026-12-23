#!/usr/bin/env bash
set -euo pipefail

HOSTNAME="${1:-park-b1.local}"
LAN_IP="${2:-192.168.50.10}"
OUT_DIR="$(cd "$(dirname "$0")" && pwd)/certs"
mkdir -p "$OUT_DIR"

if [ ! -f "$OUT_DIR/facility-root-ca.key" ]; then
  openssl genrsa -out "$OUT_DIR/facility-root-ca.key" 4096
  openssl req -x509 -new -nodes -key "$OUT_DIR/facility-root-ca.key" -sha256 -days 3650 \
    -subj "/CN=Basement Parking Internal Root CA/O=SmartParking" -out "$OUT_DIR/facility-root-ca.crt"
fi

cat > "$OUT_DIR/san.ext" <<EOF
authorityKeyIdentifier=keyid,issuer
basicConstraints=CA:FALSE
keyUsage = digitalSignature, nonRepudiation, keyEncipherment, dataEncipherment
subjectAltName = @alt_names

[alt_names]
DNS.1 = ${HOSTNAME}
DNS.2 = localhost
IP.1 = ${LAN_IP}
IP.2 = 127.0.0.1
EOF

openssl genrsa -out "$OUT_DIR/server.key" 2048
openssl req -new -key "$OUT_DIR/server.key" -subj "/CN=${HOSTNAME}/O=SmartParking" -out "$OUT_DIR/server.csr"
openssl x509 -req -in "$OUT_DIR/server.csr" -CA "$OUT_DIR/facility-root-ca.crt" -CAkey "$OUT_DIR/facility-root-ca.key" \
  -CAcreateserial -out "$OUT_DIR/server.crt" -days 825 -sha256 -extfile "$OUT_DIR/san.ext"

echo "Provisioned offline TLS certs in $OUT_DIR"
echo "Install ONLY $OUT_DIR/facility-root-ca.crt onto client devices."
