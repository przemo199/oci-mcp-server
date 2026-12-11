#!/usr/bin/env node
import fs from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { ALL_TOOLSETS } from "./toolsets.js";

function readCliVersion(): string {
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

function buildHelpText(version: string): string {
  return `oci-mcp-server v${version}

Runtime-agnostic Model Context Protocol (MCP) server for Oracle Cloud Infrastructure (OCI).
Runs over stdio (default) or Streamable HTTP for MCP clients (T3 Code, Claude Desktop,
Claude Code, Cursor, VS Code, etc.).

Usage:
  oci-mcp-server [options]

Options:
  -h, --help                  Show this help message and exit
  -v, --version               Show version and exit
  --toolsets <list>           Comma-separated toolsets or "all" (overrides OCI_MCP_TOOLSETS)
                              Valid: ${ALL_TOOLSETS.join(", ")}
  --transport <stdio|http>    MCP transport mode (default: stdio)
  --host <address>            HTTP bind host when --transport http (default: 127.0.0.1)
  --port <number>             HTTP listen port when --transport http (default: 3888)
  --path <path>               HTTP MCP endpoint path (default: /mcp)
  --allow-insecure-http       Allow binding non-loopback HTTP host without OCI_MCP_HTTP_AUTH_TOKEN

Authentication (auto-detected in order):
  1. Explicit Instance Principal: OCI_AUTH_MODE=InstancePrincipal
  2. Environment API Key: OCI_TENANCY_OCID, OCI_USER_OCID, OCI_FINGERPRINT,
     OCI_REGION, and OCI_PRIVATE_KEY_PATH (or OCI_PRIVATE_KEY)
     (optional in-memory SOPS dotenv via OCI_SOPS_ENV_FILE)
  3. OCI config file: ~/.oci/config (or OCI_CONFIG_FILE / OCI_CONFIG_PROFILE)
  4. Auto-detected OCI Instance Principal (when running on an OCI instance)

Safety:
  Read-only by default. Set OCI_MCP_ALLOW_MUTATIONS=true to allow guarded
  non-destructive actions (instance START/SOFTSTOP/SOFTRESET/RESET, ADB START/STOP,
  on-demand volume backups, and <=24h read-only PAR URLs).
  Termination and plaintext Vault secret retrieval are always disabled.
`;
}

interface ParsedCliOptions {
  help: boolean;
  version: boolean;
  toolsets?: string;
  transport: "stdio" | "http";
  host?: string;
  port?: number;
  path?: string;
  allowInsecureHttp: boolean;
}

function parseCliArgs(argv: readonly string[]): ParsedCliOptions {
  const opts: ParsedCliOptions = {
    help: false,
    version: false,
    transport: "stdio",
    allowInsecureHttp: false,
  };

  const readValue = (
    flag: string,
    inlineValue: string | undefined,
    index: number,
  ): [string, number] => {
    if (inlineValue !== undefined) return [inlineValue, index];
    const next = argv[index + 1];
    if (!next || next.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return [next, index + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    const eqIdx = raw.indexOf("=");
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const inlineValue = eqIdx > 0 ? raw.slice(eqIdx + 1) : undefined;

    if (flag === "-h" || flag === "--help") {
      opts.help = true;
    } else if (flag === "-v" || flag === "--version") {
      opts.version = true;
    } else if (flag === "--allow-insecure-http") {
      opts.allowInsecureHttp = true;
    } else if (flag === "--toolsets") {
      const [val, nextIdx] = readValue(flag, inlineValue, i);
      opts.toolsets = val;
      i = nextIdx;
    } else if (flag === "--transport") {
      const [val, nextIdx] = readValue(flag, inlineValue, i);
      const normalized = val.trim().toLowerCase();
      if (normalized !== "stdio" && normalized !== "http") {
        throw new Error(`Invalid --transport "${val}". Use "stdio" or "http".`);
      }
      opts.transport = normalized;
      i = nextIdx;
    } else if (flag === "--host") {
      const [val, nextIdx] = readValue(flag, inlineValue, i);
      opts.host = val;
      i = nextIdx;
    } else if (flag === "--port") {
      const [val, nextIdx] = readValue(flag, inlineValue, i);
      const parsed = Number.parseInt(val, 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port "${val}". Expected integer 0-65535.`);
      }
      opts.port = parsed;
      i = nextIdx;
    } else if (flag === "--path") {
      const [val, nextIdx] = readValue(flag, inlineValue, i);
      opts.path = val.startsWith("/") ? val : `/${val}`;
      i = nextIdx;
    } else {
      throw new Error(`Unknown option "${raw}". Run with --help for usage.`);
    }
  }

  return opts;
}

function attachSignalShutdown(closeFn: () => Promise<void>): void {
  const shutdown = () => {
    void closeFn().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const version = readCliVersion();

  if (opts.help) {
    process.stdout.write(buildHelpText(version));
    return;
  }
  if (opts.version) {
    process.stdout.write(`${version}\n`);
    return;
  }

  // Lazy-load the server and OCI SDKs only when actually starting an MCP transport
  const { startHttpServer, startStdioServer } = await import("./index.js");

  if (opts.transport === "http") {
    const running = await startHttpServer({
      toolsets: opts.toolsets,
      host: opts.host,
      port: opts.port,
      path: opts.path,
      allowInsecureRemote: opts.allowInsecureHttp,
    });
    attachSignalShutdown(running.close);
    process.stderr.write(
      `oci-mcp-server v${version} listening on ${running.endpointUrl} (health: ${running.healthUrl})\n`,
    );
    return;
  }

  const server = await startStdioServer({ toolsets: opts.toolsets });
  attachSignalShutdown(() => server.close());
}

try {
  await main();
} catch (err: unknown) {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`oci-mcp-server fatal error: ${message}\n`);
  process.exit(1);
}
