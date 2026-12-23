# Security & Offline TLS Provisioning Guide

## 1. Zero-Internet Local HTTPS / TLS Setup

Browser Service Workers, IndexedDB persistence, WebCrypto (`SHA-256`), `Secure` cookies, and Camera QR scanning (`navigator.mediaDevices.getUserMedia`) require a secure HTTPS origin on LAN hostnames (e.g., `https://park-b1.local`).

1. Provision the facility internal Root CA and server leaf certificate (valid for `park-b1.local`, `localhost`, and the basement server's static LAN IP):
   - Windows: `./infra/tls/provision-local-ca.ps1 -Hostname park-b1.local -LanIp 192.168.50.10`
   - Linux: `./infra/tls/provision-local-ca.sh park-b1.local 192.168.50.10`
2. Keep `facility-root-ca.key` offline/root-only.
3. Mount `server.crt` and `server.key` into Caddy (`infra/caddy/Caddyfile`).
4. Install **only** `facility-root-ca.crt` into the Trusted Root Certificate store of authorized tablets, scanners, and cashier PCs (via MDM or manual trust import).

## 2. Untrusted LAN Defense-in-Depth

- **Device Registration (`Device` table):** Every API call requires `x-device-code` and `x-device-secret` verified against SHA-256 hashes in PostgreSQL (`ACTIVE` devices only). Revoking a lost device immediately revokes all its `UserSession` records.
- **Argon2id & Refresh Token Rotation:** User passwords use Argon2id (`memoryCost: 65536`, `timeCost: 3`). Refresh tokens rotate on every `/api/v1/auth/refresh` call; presenting a rotated token revokes the entire `tokenFamily` and logs a `CRITICAL` audit event.
- **RBAC Enforcement:** Every Express endpoint and Socket.IO handshake verifies both device authorization and role permissions (`SUPER_ADMIN`, `PARKING_MANAGER`, `PARKING_OPERATOR`, `CASHIER`, `SECURITY_STAFF`, `AUDITOR`).
- **PII Encryption at Rest:** Owner phone numbers and emails are encrypted using `AES-256-GCM` (`ENCRYPTION_MASTER_KEY`) with keyed `HMAC-SHA256` blind indexes (`BLIND_INDEX_KEY`) for exact search without plaintext exposure.
- **File Security:** Uploads enforce extension + MIME whitelists, `file-type` magic-byte verification, SHA-256 checksum validation, configurable size caps, and authenticated/Range-capable streaming (never raw public buckets).
