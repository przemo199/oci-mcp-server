# Changelog

All notable changes to `oci-mcp-server` will be documented in this file.

## [0.1.0] - 2026-12-11

### Added
- Runtime-agnostic TypeScript MCP server for Oracle Cloud Infrastructure (OCI), verified on **Node.js (>= 20)**, **Bun**, and **Deno**.
- 10 OCI MCP tools:
  - `oci_whoami`
  - `oci_list_instances`
  - `oci_get_instance_details`
  - `oci_check_a1_capacity`
  - `oci_list_network`
  - `oci_list_volumes`
  - `oci_list_object_storage`
  - `oci_list_vault_secrets` (metadata only — never returns secret plaintext)
  - `oci_check_limits`
  - `oci_instance_action` (guarded `START` / `SOFTSTOP` / `SOFTRESET` / `RESET`, disabled by default; `TERMINATE` forbidden)
- Multi-mode OCI authentication: explicit `InstancePrincipal`, environment API keys, optional in-memory SOPS dotenv (`OCI_SOPS_ENV_FILE`), `~/.oci/config`, and IMDS auto-fallback.
- Exported programmatic API (`createOciMcpServer`, `startStdioServer`, `registerOciTools`, `createOciRuntimeContext`) alongside the `oci-mcp-server` stdio CLI.
