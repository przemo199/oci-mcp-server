import process from "node:process";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  createOciRuntimeContext,
  type OciAuthOptions,
  type OciRuntimeContext,
} from "./auth.js";
import {
  assertMutationAllowed,
  MAX_PAR_TTL_MINUTES,
  SAFE_ADB_ACTIONS,
  SAFE_INSTANCE_ACTIONS,
  type ContextAccessor,
  type SafeAdbAction,
  type SafeInstanceAction,
} from "./clients.js";
import { registerCloudTools } from "./tools/cloud.js";
import { registerComputeTools } from "./tools/compute.js";
import { registerCoreTools } from "./tools/core.js";
import { registerCostTools } from "./tools/cost.js";
import { registerMonitoringTools } from "./tools/monitoring.js";
import { registerNetworkTools } from "./tools/network.js";
import { registerSecurityTools } from "./tools/security.js";
import { registerStorageTools } from "./tools/storage.js";
import { resolveEnabledToolsets, type OciToolset } from "./toolsets.js";

export {
  assertMutationAllowed,
  MAX_PAR_TTL_MINUTES,
  SAFE_ADB_ACTIONS,
  SAFE_INSTANCE_ACTIONS,
  type SafeAdbAction,
  type SafeInstanceAction,
};

export interface RegisterOciToolsOptions {
  /** Override environment variables used to resolve OCI authentication (defaults to process.env). */
  env?: Record<string, string | undefined>;
  /** Optional auth options (for example, explicit SOPS dotenv file path). */
  authOptions?: OciAuthOptions;
  /** Optional custom context provider (useful for programmatic use and tests). */
  getContext?: ContextAccessor;
  /** Select specific toolsets (defaults to `OCI_MCP_TOOLSETS` env var or `"all"`). */
  toolsets?: string | readonly OciToolset[];
}

export function createMemoizedContextAccessor(
  options: Pick<RegisterOciToolsOptions, "env" | "authOptions" | "getContext"> = {},
): ContextAccessor {
  let cachedContextPromise: Promise<OciRuntimeContext> | null = null;
  return (): Promise<OciRuntimeContext> => {
    if (options.getContext) {
      return options.getContext();
    }
    if (!cachedContextPromise) {
      cachedContextPromise = createOciRuntimeContext(options.env, options.authOptions).catch(
        (err) => {
          cachedContextPromise = null;
          throw err;
        },
      );
    }
    return cachedContextPromise;
  };
}

export function registerOciTools(
  server: McpServer,
  options: RegisterOciToolsOptions = {},
): ReadonlySet<OciToolset> {
  const env = options.env ?? process.env;
  const enabledToolsets = resolveEnabledToolsets(options.toolsets ?? env.OCI_MCP_TOOLSETS);
  const getContext = createMemoizedContextAccessor(options);

  if (enabledToolsets.has("core")) {
    registerCoreTools(server, getContext, enabledToolsets);
  }
  if (enabledToolsets.has("compute")) {
    registerComputeTools(server, getContext);
  }
  if (enabledToolsets.has("network")) {
    registerNetworkTools(server, getContext);
  }
  if (enabledToolsets.has("storage")) {
    registerStorageTools(server, getContext);
  }
  if (enabledToolsets.has("security")) {
    registerSecurityTools(server, getContext);
  }
  if (enabledToolsets.has("monitoring")) {
    registerMonitoringTools(server, getContext);
  }
  if (enabledToolsets.has("cost")) {
    registerCostTools(server, getContext);
  }
  if (enabledToolsets.has("cloud")) {
    registerCloudTools(server, getContext);
  }

  return enabledToolsets;
}
