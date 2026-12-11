import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { DEFAULT_SERVER_INSTRUCTIONS, readPackageVersion, startHttpServer } from "../dist/index.js";

interface JsonRpcMessage {
  id?: number;
  result?: {
    serverInfo?: { name?: string };
    instructions?: string;
    tools?: Array<{ name: string }>;
    prompts?: Array<{ name: string }>;
    resources?: Array<{ uri: string }>;
  };
}

interface StdioResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(TEST_DIR, "..");
const DIST_CLI = path.join(PKG_ROOT, "dist", "cli.js");

const DENO_CLI_ARGS = [
  "run",
  "--node-modules-dir=manual",
  "--allow-read",
  "--allow-env",
  "--allow-net",
  "--allow-sys=homedir,osRelease",
  DIST_CLI,
];

function runStdioSession(requests: readonly Record<string, unknown>[]): Promise<StdioResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, DENO_CLI_ARGS, {
      cwd: PKG_ROOT,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));

    child.stdin.write(`${requests.map((r) => JSON.stringify(r)).join("\n")}\n`);
    child.stdin.end();
  });
}

async function main(): Promise<void> {
  // 1. CLI --version check
  const ver = spawnSync(process.execPath, [...DENO_CLI_ARGS, "--version"], {
    cwd: PKG_ROOT,
    encoding: "utf8",
  });
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(ver.stdout.trim(), readPackageVersion());

  // 2. Full MCP stdio handshake (initialize + instructions + 31 tools + 3 prompts + 3 resources)
  const { code, stdout, stderr } = await runStdioSession([
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "deno-smoke", version: "1.0.0" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "prompts/list", params: {} },
    { jsonrpc: "2.0", id: 4, method: "resources/list", params: {} },
  ]);
  assert.equal(code, 0, `Deno stdio exited with ${code}: ${stderr}`);

  const messages = stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line) as JsonRpcMessage);

  const initResp = messages.find((m) => m.id === 1);
  assert.equal(initResp?.result?.serverInfo?.name, "oci-mcp-server");
  assert.equal(initResp?.result?.instructions, DEFAULT_SERVER_INSTRUCTIONS);

  const toolNames = (messages.find((m) => m.id === 2)?.result?.tools ?? []).map((t) => t.name);
  assert.equal(toolNames.length, 31, `expected 31 tools under Deno, got ${toolNames.length}`);
  assert.ok(toolNames.includes("oci_always_free_audit"));

  const promptNames = (messages.find((m) => m.id === 3)?.result?.prompts ?? []).map((p) => p.name);
  assert.equal(promptNames.length, 3);

  const resourceUris = (messages.find((m) => m.id === 4)?.result?.resources ?? []).map((r) => r.uri);
  assert.equal(resourceUris.length, 3);

  // 3. Streamable HTTP transport smoke test under Deno
  const running = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "deno-smoke-token",
    toolsets: "core",
  });
  try {
    const health = await fetch(running.healthUrl);
    assert.equal(health.status, 200);
    const res = await fetch(running.endpointUrl, {
      method: "POST",
      headers: {
        authorization: "Bearer deno-smoke-token",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "deno-http-smoke", version: "1.0.0" },
        },
      }),
    });
    const body = await res.text();
    assert.equal(res.status, 200, `expected 200 from Streamable HTTP, got ${res.status}: ${body}`);
    assert.match(body, /"oci-mcp-server"/);
  } finally {
    await running.close();
  }

  process.stdout.write(
    "Deno smoke tests passed (CLI, stdio 31 tools/3 prompts/3 resources, Streamable HTTP).\n",
  );
}

await main();
