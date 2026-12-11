# Security Policy

## Safety Design Invariants

`oci-mcp-server` is designed so AI coding agents can safely inspect Oracle Cloud Infrastructure (OCI) environments without risking destructive changes or secret leakage:

1. **Read-only by default:** All mutating actions are blocked unless `OCI_MCP_ALLOW_MUTATIONS=true` is explicitly set in the process environment.
2. **Non-destructive opt-in actions only:** Even when mutations are enabled, every mutating call requires `confirm: true` and is restricted to safe, non-destructive operations:
   - `oci_instance_action`: `START`, `SOFTSTOP`, `SOFTRESET`, `RESET` (`TERMINATE` is forbidden)
   - `oci_autonomous_database_action`: `START`, `STOP` (`TERMINATE`/`DELETE` are forbidden)
   - `oci_create_volume_backup`: purely additive block/boot volume backup
   - `oci_create_par`: strictly read-only (`ObjectRead` / `AnyObjectRead` with `bucketListingAction: "Deny"`), capped at a 24-hour maximum TTL (`1440` minutes)
   - `oci_get_console_history(capture=true)`: creating a fresh console history capture requires `OCI_MCP_ALLOW_MUTATIONS=true` and `confirm: true` (reading existing captures with `capture=false` stays read-only)
3. **Zero plaintext Vault access:** `oci-secrets` is never installed as a dependency. `oci_list_vault_secrets` returns metadata only (secret names, OCIDs, vault IDs, lifecycle state).
4. **Metadata redaction:** `oci_get_instance_details` redacts `ssh_authorized_keys` and `user_data` values before returning instance metadata.
5. **MQL input sanitization:** `oci_get_instance_metrics` validates instance OCIDs strictly before interpolating them into Monitoring Query Language expressions.
6. **Hardened Streamable HTTP mode:** `--transport http` binds strictly to `127.0.0.1` by default, enforces DNS-rebinding protection (validating `Host` and `Origin` headers per MCP spec; optional `OCI_MCP_HTTP_ALLOWED_ORIGINS`), verifies `OCI_MCP_HTTP_AUTH_TOKEN` using `crypto.timingSafeEqual`, and refuses non-loopback binds without authentication unless `--allow-insecure-http` is explicitly passed.
7. **In-memory SOPS decryption:** When `OCI_SOPS_ENV_FILE` is used, `sops --decrypt` runs via `execFileSync` (no shell) and holds decrypted variables strictly in memory without writing plaintext files to disk.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Use GitHub Security Advisories (**Security → Advisories → Report a vulnerability**) on this repository so the issue can be investigated and patched before public disclosure.
