# Security Policy

## Safety Design Invariants

`oci-mcp-server` is designed so AI coding agents can safely inspect Oracle Cloud Infrastructure (OCI) environments without risking destructive changes or secret leakage:

1. **Read-only by default:** All mutating actions are blocked unless `OCI_MCP_ALLOW_MUTATIONS=true` is explicitly set in the process environment.
2. **Non-destructive mutations only:** Even when mutations are enabled, `oci_instance_action` only exposes `START`, `SOFTSTOP`, `SOFTRESET`, and `RESET`, and requires `confirm: true` on every call. `TERMINATE` is intentionally disallowed.
3. **Zero plaintext Vault access:** `oci-secrets` is never installed as a dependency. `oci_list_vault_secrets` returns metadata only (secret names, OCIDs, vault IDs, lifecycle state).
4. **Metadata redaction:** `oci_get_instance_details` redacts `ssh_authorized_keys` and `user_data` values before returning instance metadata.
5. **In-memory SOPS decryption:** When `OCI_SOPS_ENV_FILE` is used, `sops --decrypt` runs via `execFileSync` (no shell) and holds decrypted variables strictly in memory without writing plaintext files to disk.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Use GitHub Security Advisories (**Security → Advisories → Report a vulnerability**) on this repository so the issue can be investigated and patched before public disclosure.
