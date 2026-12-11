import fs from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  isLoopbackHost,
  startStreamableHttpServer,
  type RunningHttpServer,
} from "./http.js";
import { registerOciPrompts } from "./prompts.js";
import { registerOciResources } from "./resources.js";
import {
  createMemoizedContextAccessor,
  registerOciTools,
  type RegisterOciToolsOptions,
} from "./tools.js";
import { ALL_TOOLSETS, resolveEnabledToolsets, type OciToolset } from "./toolsets.js";

export {
  configureClientRegion,
  createOciRuntimeContext,
  parseDotEnv,
  resolveCompartmentId,
  type OciAuthMode,
  type OciAuthOptions,
  type OciRuntimeContext,
} from "./auth.js";
export { mapWithConcurrency } from "./clients.js";
export { redactInstanceMetadata } from "./tools/compute.js";
export {
  evaluateAlwaysFreeAudit,
  type AlwaysFreeAuditEvaluation,
  type AlwaysFreeAuditInput,
} from "./tools/cost.js";
export { summarizeMetricPoints } from "./tools/monitoring.js";
export {
  assertMutationAllowed,
  MAX_PAR_TTL_MINUTES,
  registerOciTools,
  SAFE_ADB_ACTIONS,
  SAFE_INSTANCE_ACTIONS,
  type RegisterOciToolsOptions,
  type SafeAdbAction,
  type SafeInstanceAction,
} from "./tools.js";
export { ALL_TOOLSETS, resolveEnabledToolsets, type OciToolset };
export { registerOciPrompts } from "./prompts.js";
export { registerOciResources } from "./resources.js";
export { isLoopbackHost, type RunningHttpServer } from "./http.js";

const TOOLSET_CAPABILITY_LINES: Record<OciToolset, string> = {
  core: "- `core`: active auth/context (`oci_whoami`), compartment discovery (`oci_list_compartments`), subscribed regions & ADs (`oci_list_regions`), and cross-compartment Structured Search (`oci_search_resources`).",
  compute:
    "- `compute`: compute instances (`oci_list_instances`, `oci_get_instance_details`), Ampere A1 / shape capacity reports (`oci_check_a1_capacity`), custom & platform images (`oci_list_images`), serial console logs (`oci_get_console_history`), and guarded power actions (`oci_instance_action`: START/SOFTSTOP/SOFTRESET/RESET).",
  network:
    "- `network`: VCNs, subnets, NSGs, Security Lists, Route Tables, Internet & NAT Gateways (`oci_list_network`), Reserved & Ephemeral Public IPs (`oci_list_public_ips`), L7/L4 Load Balancers (`oci_list_load_balancers`), and DNS zones/records (`oci_list_dns_zones`).",
  storage:
    "- `storage`: boot & block volumes with 200 GB Always Free budget (`oci_list_volumes`), volume backups (`oci_list_volume_backups`, guarded `oci_create_volume_backup`), and Object Storage buckets/objects + guarded read-only PAR URLs <= 24h (`oci_list_object_storage`, `oci_create_par`).",
  security:
    "- `security`: Vault secret metadata only — never plaintext (`oci_list_vault_secrets`), IAM policies (`oci_list_iam_policies`), and tenancy Dynamic Groups (`oci_list_dynamic_groups`).",
  monitoring:
    "- `monitoring`: `oci_computeagent` CPU/memory/network/disk I/O metric summaries without SSH (`oci_get_instance_metrics`) and Monitoring alarms (`oci_list_alarms`).",
  cost: "- `cost`: tenancy service limits (`oci_check_limits`), Usage API cost/spend breakdown (`oci_get_usage_cost`), and one-call Always Free compliance auditing (`oci_always_free_audit`).",
  cloud:
    "- `cloud`: Autonomous Databases (`oci_list_autonomous_databases`, guarded `oci_autonomous_database_action`: START/STOP), OKE Kubernetes clusters & node pools (`oci_list_oke_clusters`), and OCIR container repositories (`oci_list_container_repos`).",
};

/**
 * Builds concise MCP `initialize` instructions describing the active toolsets,
 * prompts, resources, recommended workflows, and non-negotiable safety guardrails.
 */
export function buildServerInstructions(
  enabledToolsets: ReadonlySet<OciToolset> = new Set(ALL_TOOLSETS),
): string {
  const ordered = ALL_TOOLSETS.filter((ts) => enabledToolsets.has(ts));
  const capabilityLines = ordered.map((ts) => TOOLSET_CAPABILITY_LINES[ts]);

  const activePrompts: string[] = [];
  if (enabledToolsets.has("cost")) activePrompts.push("`audit-always-free`");
  if (enabledToolsets.has("compute") && enabledToolsets.has("network")) {
    activePrompts.push("`diagnose-connectivity`");
  }
  if (enabledToolsets.has("compute") && enabledToolsets.has("cost")) {
    activePrompts.push("`find-a1-capacity`");
  }

  const activeResources: string[] = ["`oci://context`"];
  if (enabledToolsets.has("core")) activeResources.push("`oci://compartments`");
  if (enabledToolsets.has("compute")) activeResources.push("`oci://instances`");

  const workflowLines: string[] = [];
  if (enabledToolsets.has("core")) {
    workflowLines.push(
      "- Call `oci_whoami` (or read `oci://context`) first to verify active auth mode, region, default compartment OCID, enabled toolsets, and whether mutations are enabled.",
      "- Use `oci_list_compartments`, `oci_list_regions`, and `oci_search_resources` to discover resources across compartments before drilling into specific OCIDs.",
    );
  } else {
    workflowLines.push(
      "- Read `oci://context` first to verify active auth mode, region, default compartment OCID, enabled toolsets, and mutation mode.",
    );
  }
  if (enabledToolsets.has("compute")) {
    workflowLines.push(
      "- Call `oci_list_instances` before `oci_get_instance_details`, `oci_get_instance_metrics`, `oci_get_console_history`, or `oci_instance_action`.",
    );
  }
  if (enabledToolsets.has("cost")) {
    workflowLines.push(
      "- Use `oci_always_free_audit`, `oci_get_usage_cost`, and `oci_check_limits` for Always Free compliance, billing, and quota checks.",
    );
  }
  workflowLines.push(
    "- Pass optional `compartmentId`, `region`, `limit`, and `page` (or `start`) arguments when inspecting other compartments or paginating large result sets.",
  );

  const lines = [
    "Oracle Cloud Infrastructure (OCI) inspection, Always Free auditing, and guarded non-destructive operations MCP server.",
    "",
    `Capabilities (active toolsets: ${ordered.join(", ")}):`,
    ...capabilityLines,
    `- Resources: ${activeResources.join(", ")}.`,
  ];

  if (activePrompts.length > 0) {
    lines.push(`- Prompts: ${activePrompts.join(", ")}.`);
  }

  const activeMutators: string[] = [];
  if (enabledToolsets.has("compute")) {
    activeMutators.push("`oci_instance_action`", "`oci_get_console_history` (`capture=true`)");
  }
  if (enabledToolsets.has("storage")) {
    activeMutators.push("`oci_create_volume_backup`", "`oci_create_par`");
  }
  if (enabledToolsets.has("cloud")) {
    activeMutators.push("`oci_autonomous_database_action`");
  }

  const safetyLines: string[] =
    activeMutators.length > 0
      ? [
          `- Read-only by default (\`OCI_MCP_ALLOW_MUTATIONS=false\`). Always obtain explicit user confirmation before calling ${activeMutators.join(", ")}; each requires \`OCI_MCP_ALLOW_MUTATIONS=true\` and \`confirm: true\`.`,
        ]
      : ["- Active toolsets are strictly read-only (no mutating tools registered in this session)."];

  safetyLines.push(
    "- Destructive actions (instance/database/volume termination or deletion) and infrastructure provisioning are intentionally unsupported; recommend IaC (Pulumi/Terraform) or OCI Console instead.",
    "- `oci_list_vault_secrets` returns metadata only (never plaintext secrets), `oci_create_par` only issues read-only PARs capped at 24h, and `oci_get_instance_details` redacts `ssh_authorized_keys` and `user_data`.",
  );

  lines.push("", "Recommended usage:", ...workflowLines, "", "Safety rules:", ...safetyLines);

  return lines.join("\n");
}

export const DEFAULT_SERVER_INSTRUCTIONS = buildServerInstructions();

export interface CreateOciMcpServerOptions extends RegisterOciToolsOptions {
  /** Override the MCP server name advertised during initialize (defaults to "oci-mcp-server"). */
  name?: string;
  /** Override the MCP server version advertised during initialize (defaults to package.json version). */
  version?: string;
  /** Override the MCP server instructions sent to clients during initialize. */
  instructions?: string;
}

export interface StartHttpServerOptions extends CreateOciMcpServerOptions {
  /** Host/interface to bind (defaults to 127.0.0.1). */
  host?: string;
  /** Port to listen on (defaults to 3888; pass 0 for ephemeral port). */
  port?: number;
  /** HTTP endpoint path (defaults to "/mcp"). */
  path?: string;
  /** Optional static Bearer token (defaults to OCI_MCP_HTTP_AUTH_TOKEN). */
  authToken?: string;
  /** Optional list of allowed browser Origin headers (defaults to OCI_MCP_HTTP_ALLOWED_ORIGINS). */
  allowedOrigins?: readonly string[];
  /** Explicitly allow binding a non-loopback host without authToken (default false). */
  allowInsecureRemote?: boolean;
}

export function readPackageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback when bundled without an adjacent package.json
  }
  return "0.1.0";
}

export function createOciMcpServer(options: CreateOciMcpServerOptions = {}): McpServer {
  const enabledToolsets = resolveEnabledToolsets(
    options.toolsets ?? process.env.OCI_MCP_TOOLSETS,
  );
  const server = new McpServer(
    {
      name: options.name ?? "oci-mcp-server",
      version: options.version ?? readPackageVersion(),
    },
    {
      instructions: options.instructions ?? buildServerInstructions(enabledToolsets),
    },
  );

  const getContext = createMemoizedContextAccessor(options);
  registerOciTools(server, { ...options, toolsets: [...enabledToolsets], getContext });
  registerOciPrompts(server, enabledToolsets);
  registerOciResources(server, getContext, enabledToolsets);

  return server;
}

export async function startStdioServer(
  options: CreateOciMcpServerOptions = {},
): Promise<McpServer> {
  const server = createOciMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

export async function startHttpServer(
  options: StartHttpServerOptions = {},
): Promise<RunningHttpServer> {
  const version = options.version ?? readPackageVersion();
  const sharedGetContext = createMemoizedContextAccessor(options);
  return startStreamableHttpServer({
    host: options.host,
    port: options.port,
    path: options.path,
    authToken: options.authToken,
    allowedOrigins: options.allowedOrigins,
    allowInsecureRemote: options.allowInsecureRemote,
    version,
    createServer: () => createOciMcpServer({ ...options, version, getContext: sharedGetContext }),
  });
}
