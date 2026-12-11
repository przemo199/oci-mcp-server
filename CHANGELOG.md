# Changelog

All notable changes to `oci-mcp-server` will be documented in this file.

## [0.1.0] - 2026-12-11

### Added
- Runtime-agnostic TypeScript MCP server for Oracle Cloud Infrastructure (OCI), verified on **Node.js (>= 20)**, **Bun**, and **Deno**.
- **31 OCI tools organized across 8 selectable toolsets** (`OCI_MCP_TOOLSETS` / `--toolsets`):
  - `core`: `oci_whoami`, `oci_list_compartments`, `oci_list_regions`, `oci_search_resources`
  - `compute`: `oci_list_instances`, `oci_get_instance_details`, `oci_check_a1_capacity`, `oci_list_images`, `oci_get_console_history`, `oci_instance_action`
  - `network`: `oci_list_network` (VCNs, subnets, NSGs, Security Lists, Route Tables, Internet & NAT Gateways), `oci_list_public_ips`, `oci_list_load_balancers`, `oci_list_dns_zones`
  - `storage`: `oci_list_volumes`, `oci_list_volume_backups`, `oci_list_object_storage`, `oci_create_volume_backup`, `oci_create_par`
  - `security`: `oci_list_vault_secrets` (metadata only), `oci_list_iam_policies`, `oci_list_dynamic_groups`
  - `monitoring`: `oci_get_instance_metrics`, `oci_list_alarms`
  - `cost`: `oci_check_limits`, `oci_get_usage_cost`, `oci_always_free_audit`
  - `cloud`: `oci_list_autonomous_databases`, `oci_autonomous_database_action`, `oci_list_oke_clusters`, `oci_list_container_repos`
- **3 native MCP prompts**: `audit-always-free`, `diagnose-connectivity`, `find-a1-capacity`.
- **3 native MCP resources**: `oci://context`, `oci://compartments`, `oci://instances`.
- Built-in MCP server `instructions` advertised during `initialize` (customizable via `createOciMcpServer({ instructions })`).
- Pagination support (`limit` / `page` / `start`) across list & search tools.
- Optional **Streamable HTTP transport** (`--transport http`, loopback-bound by default, constant-time Bearer token auth via `OCI_MCP_HTTP_AUTH_TOKEN`, `/healthz` endpoint).
- Multi-mode OCI authentication: explicit `InstancePrincipal`, environment API keys, optional in-memory SOPS dotenv (`OCI_SOPS_ENV_FILE`), `~/.oci/config`, and IMDS auto-fallback.
- Exported programmatic API (`createOciMcpServer`, `startStdioServer`, `startHttpServer`, `registerOciTools`, `registerOciPrompts`, `registerOciResources`, `createOciRuntimeContext`, `DEFAULT_SERVER_INSTRUCTIONS`, `ALL_TOOLSETS`, `resolveEnabledToolsets`).
