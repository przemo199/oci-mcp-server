# oci-mcp-server

Runtime-agnostic **Model Context Protocol (MCP)** server for **Oracle Cloud Infrastructure (OCI)** — built with TypeScript and official `oci-*` SDKs. Runs natively on **Node.js (>= 20)**, **Bun**, and **Deno**.

Designed for AI coding agents (**T3 Code**, **Claude Desktop**, **Claude Code**, **Cursor**, **VS Code**, etc.) to safely inspect OCI compute, networking, storage, IAM, monitoring, Always Free compliance, billing, Autonomous Database, OKE, and OCIR — **read-only by default**, with strictly guarded non-destructive opt-in actions, **selectable toolsets**, **MCP prompts**, **MCP resources**, and **stdio + Streamable HTTP** transports.

## Quickstart

### Run with Node.js (`npx`)
```bash
npx -y oci-mcp-server
```

### Run with Bun (`bunx`)
```bash
bunx oci-mcp-server
```

### Run with Deno
```bash
deno run --allow-env --allow-read --allow-net --allow-sys=homedir,osRelease npm:oci-mcp-server
```
*(Add `--allow-run=sops` only if using `OCI_SOPS_ENV_FILE`.)*

### CLI Options
```bash
oci-mcp-server --help
oci-mcp-server --version

# Load only specific toolsets to keep LLM context lean
oci-mcp-server --toolsets core,compute,network,storage,cost

# Run over Streamable HTTP (strictly bound to 127.0.0.1:3888 by default)
OCI_MCP_HTTP_AUTH_TOKEN="your-secret-token" oci-mcp-server --transport http --port 3888
```

---

## MCP Client Configuration

### Generic JSON (`mcp.json` / Claude Desktop / Cursor / VS Code)
```json
{
  "mcpServers": {
    "oci": {
      "command": "npx",
      "args": ["-y", "oci-mcp-server"],
      "env": {
        "OCI_CONFIG_PROFILE": "DEFAULT",
        "OCI_MCP_ALLOW_MUTATIONS": "false",
        "OCI_MCP_TOOLSETS": "all"
      }
    }
  }
}
```

### With Bun (`bunx`) and Narrow Toolsets
```json
{
  "mcpServers": {
    "oci": {
      "command": "bunx",
      "args": ["oci-mcp-server", "--toolsets", "core,compute,network,storage,cost"]
    }
  }
}
```

### Inside an OCI Compute Instance (Instance Principal)
```json
{
  "mcpServers": {
    "oci": {
      "command": "npx",
      "args": ["-y", "oci-mcp-server"],
      "env": {
        "OCI_AUTH_MODE": "InstancePrincipal"
      }
    }
  }
}
```

---

## Authentication

`oci-mcp-server` auto-detects OCI credentials in the following order:

1. **Explicit Instance Principal** (`OCI_AUTH_MODE=InstancePrincipal`) — uses OCI Instance Principal + IMDS metadata (`http://169.254.169.254/opc/v2/instance/`).
2. **Environment API Key** — set:
   - `OCI_TENANCY_OCID`
   - `OCI_USER_OCID`
   - `OCI_FINGERPRINT`
   - `OCI_REGION`
   - `OCI_PRIVATE_KEY_PATH` (supports `~/...`) or `OCI_PRIVATE_KEY` (PEM or base64-encoded PEM)
   - Optional: `OCI_PRIVATE_KEY_PASS_PHRASE`, `OCI_COMPARTMENT_OCID`, `OCI_NAMESPACE`
   - Optional in-memory **SOPS** dotenv decryption: set `OCI_SOPS_ENV_FILE=/path/to/oci.enc.env` (or place `./config/oci.enc.env` in the working directory with `sops` on `PATH`; set `OCI_SKIP_SOPS=true` to disable).
3. **OCI Config File** — `~/.oci/config` (override with `OCI_CONFIG_FILE` and `OCI_CONFIG_PROFILE`, default profile `DEFAULT`).
4. **Auto-detected Instance Principal** — falls back automatically when running inside an OCI VM with reachable IMDS.

---

## Selectable Toolsets & Tools (31 Tools across 8 Toolsets)

Filter loaded toolsets with `OCI_MCP_TOOLSETS` or `--toolsets` (default: `all`). List tools support pagination (`limit` + `page` / `start`).

### `core` (4)
| Tool | Mode | Description |
| :--- | :--- | :--- |
| `oci_whoami` | Read-only | Show active auth mode, region, tenancy/default compartment OCID, enabled toolsets, and mutation mode |
| `oci_list_compartments` | Read-only | Discover active compartments across the tenancy or parent compartment (paginated) |
| `oci_list_regions` | Read-only | List subscribed tenancy regions (highlighting home region) and Availability Domains |
| `oci_search_resources` | Read-only | Run OCI Structured Search across all compartments and services in the region (paginated) |

### `compute` (6)
| Tool | Mode | Description |
| :--- | :--- | :--- |
| `oci_list_instances` | Read-only | List compute instances with shape, OCPUs/RAM, state, AD, and attached VNIC public/private IPs (paginated) |
| `oci_get_instance_details` | Read-only | Inspect shape config, VNICs, attached block volumes, and redacted metadata |
| `oci_check_a1_capacity` | Read-only | Query OCI Compute Capacity Reports across all ADs (defaults to `VM.Standard.A1.Flex`) |
| `oci_list_images` | Read-only | List custom (or platform) compute images and billable GB (paginated) |
| `oci_get_console_history` | Read / Guarded | Read serial console boot log tail (read-only by default; `capture=true` + `confirm=true` + `OCI_MCP_ALLOW_MUTATIONS=true` for a fresh capture) |
| `oci_instance_action` | Guarded | Run `START`, `SOFTSTOP`, `SOFTRESET`, or `RESET` (`OCI_MCP_ALLOW_MUTATIONS=true` + `confirm: true`) |

### `network` (4)
| Tool | Mode | Description |
| :--- | :--- | :--- |
| `oci_list_network` | Read-only | Inspect VCNs, subnets, NSG rules, **Security Lists**, **Route Tables**, **Internet Gateways**, and **NAT Gateways** |
| `oci_list_public_ips` | Read-only | List Reserved (regional) and Ephemeral (AD-scoped) Public IPs and assignment state |
| `oci_list_load_balancers` | Read-only | List Flexible/Classic Load Balancers (L7) and Network Load Balancers (L4) |
| `oci_list_dns_zones` | Read-only | List OCI DNS zones or fetch zone records with optional domain/rtype filters (paginated) |

### `storage` (5)
| Tool | Mode | Description |
| :--- | :--- | :--- |
| `oci_list_volumes` | Read-only | List boot & block volumes with VPUs/GB and 200 GB Always Free budget calculation |
| `oci_list_volume_backups` | Read-only | List block and boot volume backups and unique backup sizes (paginated) |
| `oci_list_object_storage` | Read-only | List Object Storage buckets or objects with prefix & cursor pagination |
| `oci_create_volume_backup` | Guarded | Create an additive on-demand block or boot volume backup (`OCI_MCP_ALLOW_MUTATIONS=true` + `confirm: true`) |
| `oci_create_par` | Guarded | Create a strictly **read-only** Pre-Authenticated Request URL capped at <= 24h (`OCI_MCP_ALLOW_MUTATIONS=true` + `confirm: true`) |

### `security` (3)
| Tool | Mode | Description |
| :--- | :--- | :--- |
| `oci_list_vault_secrets` | Read-only | List Vault secret metadata only (**never** returns plaintext secrets) |
| `oci_list_iam_policies` | Read-only | List IAM policies and statements in a compartment or tenancy root |
| `oci_list_dynamic_groups` | Read-only | List tenancy Dynamic Groups and matching rules (for Instance Principal debugging) |

### `monitoring` (2)
| Tool | Mode | Description |
| :--- | :--- | :--- |
| `oci_get_instance_metrics` | Read-only | Summarize CPU, memory, network, and disk I/O metrics from `oci_computeagent` without SSH |
| `oci_list_alarms` | Read-only | List Monitoring alarms and their current firing/OK status |

### `cost` (3)
| Tool | Mode | Description |
| :--- | :--- | :--- |
| `oci_check_limits` | Read-only | Check tenancy limits for `compute` (Ampere A1), `block-storage`, `object-storage`, or other services |
| `oci_get_usage_cost` | Read-only | Query month-to-date or date-range spend via OCI Usage API grouped by service, compartment, region, or SKU |
| `oci_always_free_audit` | Read-only | One-call compliance audit across A1.Flex, E2.1.Micro, 200 GB storage & VPUs, volume backups (<= 5), Reserved IPs, custom images, 20 GB Object Storage, Vault types, LBs, and ADBs |

### `cloud` (4)
| Tool | Mode | Description |
| :--- | :--- | :--- |
| `oci_list_autonomous_databases` | Read-only | List Autonomous Databases (including Always Free flag, workload, compute/storage) |
| `oci_autonomous_database_action` | Guarded | Non-destructive `START` or `STOP` on an Autonomous Database (`OCI_MCP_ALLOW_MUTATIONS=true` + `confirm: true`) |
| `oci_list_oke_clusters` | Read-only | List OKE Kubernetes clusters and attached node pools |
| `oci_list_container_repos` | Read-only | List OCI Container Registry (OCIR) repositories, image counts, visibility, and size |

---

## Native MCP Prompts & Resources

### Prompts (3)
- `audit-always-free` — Runs a structured Always Free compliance + usage spend + cross-compartment search audit.
- `diagnose-connectivity` — Walks instance details, NSGs, Security Lists, Route Tables, Public IPs, and serial console logs.
- `find-a1-capacity` — Checks tenancy `standard-a1` limits and Availability Domain capacity reports.

### Resources (3)
- `oci://context` — Active OCI auth mode, region, compartment, enabled toolsets, and safety settings (`application/json`).
- `oci://compartments` — Active accessible compartments in the tenancy (`application/json`).
- `oci://instances` — Live summary of instances in the default compartment (`application/json`).

---

## Security Model

- **Built-in agent instructions:** Advertises toolset-aware MCP `instructions` during `initialize` listing every active toolset's capabilities, resources, prompts, recommended workflows, and safety boundaries (via `buildServerInstructions()` / `DEFAULT_SERVER_INSTRUCTIONS`, overridable via `createOciMcpServer({ instructions })`).
- **Read-only by default:** `OCI_MCP_ALLOW_MUTATIONS` defaults to `false`.
- **No destructive deletion:** `TERMINATE` / `DELETE` actions are permanently omitted across compute, storage, and databases.
- **No plaintext Vault secret reads:** `oci-secrets` is never installed as a dependency.
- **Read-only PAR cap:** `oci_create_par` only issues `ObjectRead`/`AnyObjectRead` PARs with a strict 24-hour maximum TTL.
- **Hardened HTTP mode:** `--transport http` binds strictly to `127.0.0.1` by default, validates `Host` and `Origin` headers against DNS rebinding (`OCI_MCP_HTTP_ALLOWED_ORIGINS` for custom browser origins), supports constant-time Bearer token auth (`OCI_MCP_HTTP_AUTH_TOKEN`), and refuses non-loopback binding without authentication unless `--allow-insecure-http` is explicitly passed.

See [SECURITY.md](./SECURITY.md) for details.

---

## Programmatic Library Usage

```ts
import {
  createOciMcpServer,
  createOciRuntimeContext,
  startHttpServer,
  startStdioServer,
} from "oci-mcp-server";

// Start over stdio with selected toolsets
await startStdioServer({ toolsets: ["core", "compute", "cost"] });

// Or start over Streamable HTTP (loopback + bearer token)
const httpServer = await startHttpServer({
  host: "127.0.0.1",
  port: 3888,
  authToken: process.env.OCI_MCP_HTTP_AUTH_TOKEN,
});

// Or reuse the runtime-agnostic OCI auth context directly
const ctx = await createOciRuntimeContext();
console.log(ctx.authMode, ctx.regionId);
```

---

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

Verify across runtimes:
```bash
npm test
bun test
deno run --node-modules-dir=manual --allow-read --allow-env --allow-net --allow-sys=homedir,osRelease --allow-run test/deno-smoke.ts
```

## License

[MIT](./LICENSE)
