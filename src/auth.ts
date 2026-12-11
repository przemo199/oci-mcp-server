import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import * as common from "oci-common";

export type OciAuthMode = "EnvApiKey" | "ConfigFile" | "InstancePrincipal";

export interface OciRuntimeContext {
  provider: common.AuthenticationDetailsProvider;
  authMode: OciAuthMode;
  regionId?: string;
  tenancyId?: string;
  defaultCompartmentId?: string;
  namespace?: string;
  allowMutations: boolean;
}

export interface OciAuthOptions {
  /**
   * Optional path to a SOPS-encrypted dotenv file decrypted strictly in memory via `sops -d`.
   * Defaults to `OCI_SOPS_ENV_FILE` (or `./config/oci.enc.env` if present).
   */
  sopsEnvFile?: string;
}

interface OciInstanceMetadata {
  compartmentId?: string;
  region?: string;
  canonicalRegionName?: string;
  metadata?: Record<string, string>;
}

const IMDS_URL = "http://169.254.169.254/opc/v2/instance/";
const VALID_AUTH_MODES = new Set(["", "auto", "envapikey", "configfile", "instanceprincipal"]);

function normalizePem(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("BEGIN") && trimmed.includes("PRIVATE KEY")) {
    return trimmed.replace(/\\n/g, "\n");
  }
  const decoded = Buffer.from(trimmed, "base64").toString("utf8").trim();
  if (decoded.includes("BEGIN") && decoded.includes("PRIVATE KEY")) {
    return decoded;
  }
  return trimmed;
}

function parseBoolEnv(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function expandHomePath(filePath: string): string {
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

function safeFileExists(filePath: string): boolean {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

/**
 * Parses dotenv KEY=VALUE content (ignoring comments and SOPS metadata keys).
 */
export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!key || key.startsWith("sops_")) continue;

    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/**
 * Optionally decrypts a SOPS-encrypted dotenv file purely in memory via `sops --decrypt`.
 * Uses `node:child_process` (`execFileSync`) so it works identically on Node.js, Bun, and Deno.
 * Fails loudly when an explicit SOPS path is configured (`options.sopsEnvFile` or `OCI_SOPS_ENV_FILE`),
 * while implicit `./config/oci.enc.env` auto-discovery degrades gracefully.
 */
function tryMergeSopsDotEnv(
  rawEnv: Record<string, string | undefined>,
  explicitPath?: string,
): Record<string, string | undefined> {
  if (
    rawEnv.OCI_TENANCY_OCID?.trim() ||
    parseBoolEnv(rawEnv.OCI_SKIP_SOPS) ||
    parseBoolEnv(rawEnv.CLOUDTOP_SKIP_SOPS)
  ) {
    return rawEnv;
  }

  const configuredPath = explicitPath?.trim() || rawEnv.OCI_SOPS_ENV_FILE?.trim();
  const isExplicit = Boolean(configuredPath);
  const candidatePath = configuredPath || path.resolve(process.cwd(), "config", "oci.enc.env");

  const resolvedPath = expandHomePath(candidatePath);
  if (!safeFileExists(resolvedPath)) {
    if (isExplicit) {
      throw new Error(
        `Configured OCI_SOPS_ENV_FILE not found at "${resolvedPath}". Check the path or unset OCI_SOPS_ENV_FILE.`,
      );
    }
    return rawEnv;
  }

  try {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawEnv)) {
      if (v !== undefined) {
        cleanEnv[k] = v;
      }
    }

    const plaintext = execFileSync(
      "sops",
      ["--decrypt", "--input-type", "dotenv", "--output-type", "dotenv", resolvedPath],
      {
        encoding: "utf8",
        env: cleanEnv,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      },
    );

    const decrypted = parseDotEnv(plaintext);
    const merged: Record<string, string | undefined> = { ...decrypted };
    for (const [k, v] of Object.entries(rawEnv)) {
      if (v !== undefined && v !== "") {
        merged[k] = v;
      }
    }
    return merged;
  } catch (err) {
    if (isExplicit) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to decrypt OCI_SOPS_ENV_FILE ("${resolvedPath}") via sops: ${detail}`);
    }
    // Fall through to ~/.oci/config or InstancePrincipal if `sops` or age key is unavailable
    return rawEnv;
  }
}

/**
 * Fetches non-secret OCI Instance Metadata when running inside an OCI VM.
 * Fails fast (800ms) on laptops/desktops so local startup stays instantaneous.
 */
async function tryReadOciImds(): Promise<OciInstanceMetadata | null> {
  try {
    const res = await fetch(IMDS_URL, {
      headers: { Authorization: "Bearer Oracle" },
      signal: AbortSignal.timeout(800),
    });
    if (!res.ok) return null;
    return (await res.json()) as OciInstanceMetadata;
  } catch {
    return null;
  }
}

function resolveImdsMetadata(
  env: Record<string, string | undefined>,
  imds: OciInstanceMetadata | null,
) {
  return {
    regionId:
      env.OCI_REGION?.trim() ||
      imds?.canonicalRegionName ||
      imds?.metadata?.oci_region ||
      imds?.metadata?.cloudtop_region,
    defaultCompartmentId:
      env.OCI_COMPARTMENT_OCID?.trim() ||
      imds?.compartmentId ||
      imds?.metadata?.oci_compartment_id ||
      imds?.metadata?.cloudtop_compartment_id,
    namespace:
      env.OCI_NAMESPACE?.trim() ||
      imds?.metadata?.oci_namespace ||
      imds?.metadata?.cloudtop_namespace,
  };
}

async function buildInstancePrincipalContext(
  env: Record<string, string | undefined>,
  imds: OciInstanceMetadata | null,
): Promise<OciRuntimeContext> {
  const allowMutations = parseBoolEnv(env.OCI_MCP_ALLOW_MUTATIONS);
  const builder = new common.InstancePrincipalsAuthenticationDetailsProviderBuilder();
  const provider = await builder.build();
  const resolved = resolveImdsMetadata(env, imds);
  const tenancyId = env.OCI_TENANCY_OCID?.trim() || builder.tenancyId?.trim() || undefined;
  return {
    provider,
    authMode: "InstancePrincipal",
    regionId: resolved.regionId || provider.getRegion()?.regionId,
    tenancyId,
    defaultCompartmentId: resolved.defaultCompartmentId || tenancyId,
    namespace: resolved.namespace,
    allowMutations,
  };
}

function tryBuildEnvApiKeyContext(
  env: Record<string, string | undefined>,
  required: boolean,
): OciRuntimeContext | null {
  const tenancy = env.OCI_TENANCY_OCID?.trim();
  const user = env.OCI_USER_OCID?.trim();
  const fingerprint = env.OCI_FINGERPRINT?.trim();
  const regionId = env.OCI_REGION?.trim();
  const keyPath = env.OCI_PRIVATE_KEY_PATH?.trim();
  const inlineKey = env.OCI_PRIVATE_KEY?.trim();

  if (!tenancy || !user || !fingerprint || !regionId || (!inlineKey && !keyPath)) {
    if (required) {
      throw new Error(
        "OCI_AUTH_MODE=EnvApiKey requires OCI_TENANCY_OCID, OCI_USER_OCID, OCI_FINGERPRINT, OCI_REGION, and OCI_PRIVATE_KEY_PATH (or OCI_PRIVATE_KEY).",
      );
    }
    return null;
  }

  const privateKeyPem = inlineKey
    ? normalizePem(inlineKey)
    : fs.readFileSync(expandHomePath(keyPath!), "utf8");
  const region = common.Region.fromRegionId(regionId);
  const provider = new common.SimpleAuthenticationDetailsProvider(
    tenancy,
    user,
    fingerprint,
    privateKeyPem,
    env.OCI_PRIVATE_KEY_PASS_PHRASE?.trim() || null,
    region,
  );
  return {
    provider,
    authMode: "EnvApiKey",
    regionId,
    tenancyId: tenancy,
    defaultCompartmentId: env.OCI_COMPARTMENT_OCID?.trim() || tenancy,
    namespace: env.OCI_NAMESPACE?.trim() || undefined,
    allowMutations: parseBoolEnv(env.OCI_MCP_ALLOW_MUTATIONS),
  };
}

function tryBuildConfigFileContext(
  env: Record<string, string | undefined>,
  required: boolean,
): OciRuntimeContext | null {
  const configFilePath = env.OCI_CONFIG_FILE?.trim()
    ? expandHomePath(env.OCI_CONFIG_FILE.trim())
    : path.join(os.homedir(), ".oci", "config");
  const configProfile = env.OCI_CONFIG_PROFILE?.trim() || "DEFAULT";
  if (!safeFileExists(configFilePath)) {
    if (required) {
      throw new Error(
        `OCI_AUTH_MODE=ConfigFile requested, but OCI config file was not found at "${configFilePath}".`,
      );
    }
    return null;
  }

  const provider = new common.ConfigFileAuthenticationDetailsProvider(
    configFilePath,
    configProfile,
  );
  const tenancy = env.OCI_TENANCY_OCID?.trim() || provider.getTenantId();
  const resolvedRegion = env.OCI_REGION?.trim() || provider.getRegion()?.regionId;
  return {
    provider,
    authMode: "ConfigFile",
    regionId: resolvedRegion,
    tenancyId: tenancy,
    defaultCompartmentId: env.OCI_COMPARTMENT_OCID?.trim() || tenancy,
    namespace: env.OCI_NAMESPACE?.trim() || undefined,
    allowMutations: parseBoolEnv(env.OCI_MCP_ALLOW_MUTATIONS),
  };
}

export async function createOciRuntimeContext(
  rawEnv: Record<string, string | undefined> = process.env,
  options: OciAuthOptions = {},
): Promise<OciRuntimeContext> {
  const requestedMode = (rawEnv.OCI_AUTH_MODE ?? "").trim().toLowerCase();
  if (!VALID_AUTH_MODES.has(requestedMode)) {
    throw new Error(
      `Invalid OCI_AUTH_MODE "${rawEnv.OCI_AUTH_MODE}". Valid values: EnvApiKey, ConfigFile, InstancePrincipal, or auto.`,
    );
  }

  // 1. Explicit mode selection
  if (requestedMode === "instanceprincipal") {
    const imds = await tryReadOciImds();
    return buildInstancePrincipalContext(rawEnv, imds);
  }

  if (requestedMode === "configfile") {
    return tryBuildConfigFileContext(rawEnv, true)!;
  }

  // Merge optional in-memory SOPS dotenv when configured/present locally
  const env = tryMergeSopsDotEnv(rawEnv, options.sopsEnvFile);

  if (requestedMode === "envapikey") {
    return tryBuildEnvApiKeyContext(env, true)!;
  }

  // 2. Auto-detect: Environment-based API Key
  const envCtx = tryBuildEnvApiKeyContext(env, false);
  if (envCtx) return envCtx;

  // 3. Auto-detect: Standard ~/.oci/config file
  const cfgCtx = tryBuildConfigFileContext(env, false);
  if (cfgCtx) return cfgCtx;

  // 4. Auto-detect: InstancePrincipal when running inside an OCI VM
  const imds = await tryReadOciImds();
  if (imds) {
    return buildInstancePrincipalContext(env, imds);
  }

  throw new Error(
    "Unable to initialize OCI authentication. Set OCI_TENANCY_OCID/OCI_USER_OCID/OCI_FINGERPRINT/OCI_REGION/OCI_PRIVATE_KEY_PATH (or OCI_PRIVATE_KEY), create ~/.oci/config, or run on an OCI instance with Instance Principal.",
  );
}

export function configureClientRegion<T extends { regionId: string }>(
  client: T,
  ctx: OciRuntimeContext,
  overrideRegion?: string,
): T {
  const targetRegion = overrideRegion?.trim() || ctx.regionId;
  if (targetRegion) {
    client.regionId = targetRegion;
  }
  return client;
}

export function resolveCompartmentId(
  ctx: OciRuntimeContext,
  inputCompartmentId?: string,
): string {
  const resolved = inputCompartmentId?.trim() || ctx.defaultCompartmentId;
  if (!resolved) {
    throw new Error(
      "compartmentId is required (pass it as an argument or set OCI_COMPARTMENT_OCID).",
    );
  }
  return resolved;
}
