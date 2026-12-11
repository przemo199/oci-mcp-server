# oci-mcp-server

Runtime-agnostic **Model Context Protocol (MCP)** server for **Oracle Cloud Infrastructure (OCI)** — built with TypeScript and official `oci-*` SDKs. Runs natively on **Node.js (>= 20)**, **Bun**, and **Deno**.

Designed for AI coding agents (**T3 Code**, **Claude Desktop**, **Claude Code**, **Cursor**, **VS Code**, etc.) to safely inspect OCI compute, networking, block storage, Object Storage, Vault metadata, and Ampere A1 capacity — **read-only by default**, with strictly guarded non-destructive power actions.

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
        "OCI_MCP_ALLOW_MUTATIONS": "false"
      }
    }
  }
}
```

### With Bun (`bunx`)
```json
{
  "mcpServers": {
    "oci": {
      "command": "bunx",
      "args": ["oci-mcp-server"]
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

## Available Tools (10)

| Tool | Mode | Description |
| :--- | :--- | :--- |
| `oci_whoami` | Read-only | Show active auth mode, region, tenancy/default compartment OCID, namespace, and mutation status |
| `oci_list_instances` | Read-only | List compute instances with shape, OCPUs/RAM, lifecycle state, AD, and attached VNIC public/private IPs |
| `oci_get_instance_details` | Read-only | Inspect a single instance's shape config, VNICs, volume attachments, and redacted metadata |
| `oci_check_a1_capacity` | Read-only | Query OCI Compute Capacity Reports across all Availability Domains (defaults to `VM.Standard.A1.Flex`) |
| `oci_list_network` | Read-only | Inspect VCNs, subnets, and Network Security Group (NSG) firewall rules |
| `oci_list_volumes` | Read-only | List boot and block volumes and compute total GB against the 200 GB Always Free allowance |
| `oci_list_object_storage` | Read-only | List Object Storage buckets or objects inside a specific bucket with optional prefix filter |
| `oci_list_vault_secrets` | Read-only | List Vault secret names, OCIDs, and states (**metadata only** — never returns plaintext secrets) |
| `oci_check_limits` | Read-only | Check tenancy limits for `compute` (Ampere A1), `block-storage`, or `object-storage` |
| `oci_instance_action` | Guarded | Run `START`, `SOFTSTOP`, `SOFTRESET`, or `RESET` (requires `OCI_MCP_ALLOW_MUTATIONS=true` **and** `confirm: true`) |

---

## Security Model

- **Read-only by default:** `OCI_MCP_ALLOW_MUTATIONS` defaults to `false`.
- **No instance termination:** `TERMINATE` is intentionally disallowed; use your IaC tool (Pulumi/Terraform) or OCI Console for lifecycle deletion.
- **No plaintext Vault secret reads:** `oci-secrets` is never installed as a dependency.
- **Metadata redaction:** `ssh_authorized_keys` and `user_data` are redacted in `oci_get_instance_details`.

See [SECURITY.md](./SECURITY.md) for details.

---

## Programmatic Library Usage

You can also embed the server or reuse the runtime-agnostic OCI auth helpers in Node.js, Bun, or Deno:

```ts
import {
  createOciMcpServer,
  createOciRuntimeContext,
  startStdioServer,
} from "oci-mcp-server";

// Start over stdio with custom options
await startStdioServer({ name: "my-oci-agent" });

// Or reuse the OCI runtime auth context directly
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
node --test test/oci-mcp-server.test.mjs
bun test
deno run --node-modules-dir=manual --allow-read --allow-env --allow-net --allow-sys=homedir,osRelease dist/cli.js --version
```

## License

[MIT](./LICENSE)
