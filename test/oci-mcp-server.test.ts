import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import { before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type * as OciMcpModule from "../dist/index.js";

interface SourceFileEntry {
  name: string;
  content: string;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number;
  result?: {
    serverInfo?: { name?: string; version?: string };
    instructions?: string;
    tools?: Array<{ name: string }>;
    prompts?: Array<{ name: string }>;
    resources?: Array<{ uri: string }>;
    messages?: Array<{ content?: { text?: string } }>;
  };
}

interface StdioResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface PackageManifest {
  name?: string;
  private?: boolean;
  license?: string;
  main?: string;
  types?: string;
  publishConfig?: { access?: string };
  dependencies?: Record<string, string>;
  bin?: Record<string, string>;
}

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(TEST_DIR, "..");
const SRC_DIR = path.join(PKG_ROOT, "src");
const DIST_INDEX = path.join(PKG_ROOT, "dist", "index.js");
const DIST_CLI = path.join(PKG_ROOT, "dist", "cli.js");

function collectTsFiles(dir: string): SourceFileEntry[] {
  const results: SourceFileEntry[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      results.push({
        name: path.relative(SRC_DIR, full),
        content: fs.readFileSync(full, "utf8"),
      });
    }
  }
  return results;
}

function findTscBin(): string | null {
  const candidate = path.join(
    PKG_ROOT,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "tsc.cmd" : "tsc",
  );
  return fs.existsSync(candidate) ? candidate : null;
}

function ensureBuilt(): void {
  if (fs.existsSync(DIST_INDEX) && fs.existsSync(DIST_CLI)) return;
  const tscBin = findTscBin();
  assert.ok(tscBin, "tsc binary not found; run `npm install && npm run build` first");
  const res = spawnSync(tscBin, ["-p", path.join(PKG_ROOT, "tsconfig.json")], {
    cwd: PKG_ROOT,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  assert.equal(res.status, 0, `tsc build failed:\n${res.stdout}\n${res.stderr}`);
}

function runStdioSession(
  command: string,
  args: readonly string[],
  requests: readonly Record<string, unknown>[],
  envOverrides: Record<string, string> = {},
): Promise<StdioResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: PKG_ROOT,
      env: { ...process.env, ...envOverrides },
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
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });

    const lines = `${requests.map((r) => JSON.stringify(r)).join("\n")}\n`;
    child.stdin.write(lines);
    child.stdin.end();
  });
}

describe("oci-mcp-server (runtime-agnostic)", () => {
  let mod: typeof OciMcpModule;

  before(async () => {
    ensureBuilt();
    mod = (await import(new URL("../dist/index.js", import.meta.url).href)) as typeof OciMcpModule;
  });

  test("all source files have zero Bun/Deno globals and zero parent-repo imports", () => {
    const srcFiles = collectTsFiles(SRC_DIR);
    assert.ok(srcFiles.length >= 14, `expected modular src tree, got ${srcFiles.length} files`);

    for (const file of srcFiles) {
      assert.doesNotMatch(file.content, /\bBun\.[A-Za-z_]/, `${file.name} must not call Bun.* globals`);
      assert.doesNotMatch(file.content, /\bDeno\.[A-Za-z_]/, `${file.name} must not call Deno.* globals`);
      assert.doesNotMatch(file.content, /import\.meta\.dir\b/, `${file.name} must not use Bun-only import.meta.dir`);
      assert.doesNotMatch(
        file.content,
        /from\s+["']\.\.\/\.\./,
        `${file.name} must not import outside package root`,
      );
      assert.doesNotMatch(file.content, /^#!\/usr\/bin\/env bun/m, `${file.name} must not use a Bun-only shebang`);
    }

    const cliContent = fs.readFileSync(path.join(SRC_DIR, "cli.ts"), "utf8");
    assert.match(cliContent, /^#!\/usr\/bin\/env node\r?\n/, "cli.ts must start with #!/usr/bin/env node");
    assert.match(cliContent, /await main\(\);/, "cli.ts should invoke main() with top-level await");
  });

  test("package.json omits oci-secrets and declares public npm metadata", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"),
    ) as PackageManifest;
    assert.equal(pkg.name, "oci-mcp-server");
    assert.equal(pkg.private, undefined);
    assert.equal(pkg.license, "MIT");
    assert.equal(pkg.publishConfig?.access, "public");
    assert.equal(pkg.dependencies?.["oci-secrets"], undefined, "oci-secrets must never be a dependency");
    assert.equal(pkg.main, "./dist/index.js");
    assert.equal(pkg.types, "./dist/index.d.ts");
    assert.equal(pkg.bin?.["oci-mcp-server"], "dist/cli.js");
  });

  test("safety invariants: TERMINATE disallowed, PAR TTL capped, mutations require opt-in + confirm", () => {
    assert.equal((mod.SAFE_INSTANCE_ACTIONS as readonly string[]).includes("TERMINATE"), false);
    assert.deepEqual([...mod.SAFE_ADB_ACTIONS], ["START", "STOP"]);
    assert.equal(mod.MAX_PAR_TTL_MINUTES, 1440);
    assert.throws(() => mod.assertMutationAllowed(false, true, "SOFTRESET"), /read-only mode/);
    assert.throws(() => mod.assertMutationAllowed(true, false, "SOFTRESET"), /confirm=true/);
    assert.doesNotThrow(() => mod.assertMutationAllowed(true, true, "SOFTRESET"));
  });

  test("toolset selection parses valid lists, defaults to all, and rejects unknown names", () => {
    assert.equal(mod.resolveEnabledToolsets().size, mod.ALL_TOOLSETS.length);
    assert.equal(mod.resolveEnabledToolsets("all").size, mod.ALL_TOOLSETS.length);
    const subset = mod.resolveEnabledToolsets("core, compute, cost");
    assert.deepEqual([...subset], ["core", "compute", "cost"]);
    assert.throws(() => mod.resolveEnabledToolsets("core,invalid_set"), /Unknown OCI MCP toolset/);
  });

  test("auth validation rejects invalid OCI_AUTH_MODE, missing explicit mode inputs, and missing explicit SOPS file", async () => {
    await assert.rejects(
      () => mod.createOciRuntimeContext({ OCI_AUTH_MODE: "InstancePrincipl" }),
      /Invalid OCI_AUTH_MODE/,
    );
    await assert.rejects(
      () => mod.createOciRuntimeContext({ OCI_AUTH_MODE: "EnvApiKey" }),
      /OCI_AUTH_MODE=EnvApiKey requires/,
    );
    await assert.rejects(
      () =>
        mod.createOciRuntimeContext({
          OCI_AUTH_MODE: "ConfigFile",
          OCI_CONFIG_FILE: path.join(PKG_ROOT, "does-not-exist-oci-config"),
        }),
      /OCI_AUTH_MODE=ConfigFile requested/,
    );
    await assert.rejects(
      () =>
        mod.createOciRuntimeContext({
          OCI_SOPS_ENV_FILE: path.join(PKG_ROOT, "does-not-exist.enc.env"),
        }),
      /Configured OCI_SOPS_ENV_FILE not found/,
    );
  });

  test("mapWithConcurrency preserves order and caps concurrent workers", async () => {
    let active = 0;
    let peak = 0;
    const out = await mod.mapWithConcurrency([1, 2, 3, 4, 5, 6, 7], 2, async (n) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      return n * 10;
    });
    assert.deepEqual(out, [10, 20, 30, 40, 50, 60, 70]);
    assert.ok(peak <= 2, `expected peak concurrency <= 2, got ${peak}`);
  });

  test("parseDotEnv parses values and strips comments and SOPS metadata keys", () => {
    const parsed = mod.parseDotEnv(`
      # comment
      OCI_REGION="eu-frankfurt-1"
      OCI_NAMESPACE='ns123'
      sops_version=3.13.3
      sops_mac=ENC[AES256_GCM,data:abc]
    `);
    assert.deepEqual(parsed, {
      OCI_REGION: "eu-frankfurt-1",
      OCI_NAMESPACE: "ns123",
    });
  });

  test("CLI supports --version, --help, --flag=value syntax, and rejects invalid flags with exit code 1", () => {
    const ver = spawnSync(process.execPath, [DIST_CLI, "--version"], { encoding: "utf8" });
    assert.equal(ver.status, 0, ver.stderr);
    assert.equal(ver.stdout.trim(), mod.readPackageVersion());

    const help = spawnSync(process.execPath, [DIST_CLI, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /oci-mcp-server/);
    assert.match(help.stdout, /--toolsets/);
    assert.match(help.stdout, /--transport/);
    assert.match(help.stdout, /OCI_MCP_ALLOW_MUTATIONS/);

    for (const [args, expectedErr] of [
      [["--unknown-flag"], /Unknown option/],
      [["--transport", "websocket"], /Invalid --transport/],
      [["--port", "99999"], /Invalid --port/],
      [["--port", "abc"], /Invalid --port/],
      [["--toolsets"], /Missing value for --toolsets/],
    ] as const) {
      const bad = spawnSync(process.execPath, [DIST_CLI, ...args], { encoding: "utf8" });
      assert.equal(bad.status, 1, `expected exit 1 for ${args.join(" ")}`);
      assert.equal(bad.stdout.trim(), "", `expected clean stdout for ${args.join(" ")}`);
      assert.match(bad.stderr, expectedErr);
    }
  });

  test("compiled dist/cli.js serves initialize + instructions + all 31 tools + 3 prompts + 3 resources", async () => {
    const { code, stdout, stderr } = await runStdioSession(process.execPath, [DIST_CLI], [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "runtime-agnostic-test", version: "1.0.0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "prompts/list", params: {} },
      { jsonrpc: "2.0", id: 4, method: "resources/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "prompts/get",
        params: { name: "audit-always-free", arguments: {} },
      },
    ]);

    assert.equal(code, 0, `unexpected exit ${code}; stderr: ${stderr}`);
    assert.equal(stderr.trim(), "", `expected clean stderr, got: ${stderr}`);

    const messages = stdout
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("{"))
      .map((line) => JSON.parse(line) as JsonRpcMessage);

    const initResp = messages.find((m) => m.id === 1);
    assert.equal(initResp?.result?.serverInfo?.name, "oci-mcp-server");
    assert.equal(initResp?.result?.instructions, mod.DEFAULT_SERVER_INSTRUCTIONS);
    for (const toolset of mod.ALL_TOOLSETS) {
      assert.match(
        initResp?.result?.instructions ?? "",
        new RegExp(`- \`${toolset}\`:`),
        `DEFAULT_SERVER_INSTRUCTIONS must describe toolset "${toolset}"`,
      );
    }
    assert.match(initResp?.result?.instructions ?? "", /`audit-always-free`/);
    assert.match(initResp?.result?.instructions ?? "", /`oci:\/\/instances`/);

    const toolNames = (messages.find((m) => m.id === 2)?.result?.tools ?? []).map((t) => t.name);
    assert.equal(toolNames.length, 31, `expected 31 tools, got ${toolNames.length}: ${toolNames.join(", ")}`);
    for (const expected of [
      "oci_whoami",
      "oci_list_compartments",
      "oci_list_regions",
      "oci_search_resources",
      "oci_list_instances",
      "oci_get_instance_details",
      "oci_check_a1_capacity",
      "oci_list_images",
      "oci_get_console_history",
      "oci_instance_action",
      "oci_list_network",
      "oci_list_public_ips",
      "oci_list_load_balancers",
      "oci_list_dns_zones",
      "oci_list_volumes",
      "oci_list_volume_backups",
      "oci_list_object_storage",
      "oci_create_volume_backup",
      "oci_create_par",
      "oci_list_vault_secrets",
      "oci_list_iam_policies",
      "oci_list_dynamic_groups",
      "oci_get_instance_metrics",
      "oci_list_alarms",
      "oci_check_limits",
      "oci_get_usage_cost",
      "oci_always_free_audit",
      "oci_list_autonomous_databases",
      "oci_autonomous_database_action",
      "oci_list_oke_clusters",
      "oci_list_container_repos",
    ]) {
      assert.ok(toolNames.includes(expected), `missing tool: ${expected}`);
    }

    const promptNames = (messages.find((m) => m.id === 3)?.result?.prompts ?? []).map((p) => p.name);
    assert.deepEqual(promptNames.sort(), [
      "audit-always-free",
      "diagnose-connectivity",
      "find-a1-capacity",
    ]);

    const resourceUris = (messages.find((m) => m.id === 4)?.result?.resources ?? []).map((r) => r.uri);
    assert.deepEqual(resourceUris.sort(), [
      "oci://compartments",
      "oci://context",
      "oci://instances",
    ]);

    const promptGetResp = messages.find((m) => m.id === 5);
    assert.match(promptGetResp?.result?.messages?.[0]?.content?.text ?? "", /oci_always_free_audit/);
  });

  test("--toolsets filters registered tools, prompts, and resources cleanly (supports --toolsets=list)", async () => {
    const { code, stdout, stderr } = await runStdioSession(
      process.execPath,
      [DIST_CLI, "--toolsets=core,cost"],
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "toolset-test", version: "1.0.0" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 3, method: "prompts/list", params: {} },
        { jsonrpc: "2.0", id: 4, method: "resources/list", params: {} },
      ],
    );

    assert.equal(code, 0, stderr);
    const messages = stdout
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("{"))
      .map((line) => JSON.parse(line) as JsonRpcMessage);
    const initResp = messages.find((m) => m.id === 1);
    const instructions = initResp?.result?.instructions ?? "";
    assert.match(instructions, /active toolsets: core, cost/);
    assert.match(instructions, /- `core`:/);
    assert.match(instructions, /- `cost`:/);
    assert.doesNotMatch(instructions, /- `cloud`:/);
    assert.doesNotMatch(instructions, /- `monitoring`:/);
    assert.match(instructions, /strictly read-only/);

    const toolNames = (messages.find((m) => m.id === 2)?.result?.tools ?? []).map((t) => t.name);
    assert.deepEqual(toolNames.sort(), [
      "oci_always_free_audit",
      "oci_check_limits",
      "oci_get_usage_cost",
      "oci_list_compartments",
      "oci_list_regions",
      "oci_search_resources",
      "oci_whoami",
    ]);

    const promptNames = (messages.find((m) => m.id === 3)?.result?.prompts ?? []).map((p) => p.name);
    assert.deepEqual(promptNames, ["audit-always-free"]);

    const resourceUris = (messages.find((m) => m.id === 4)?.result?.resources ?? []).map((r) => r.uri);
    assert.deepEqual(resourceUris.sort(), ["oci://compartments", "oci://context"]);
  });

  test("Streamable HTTP transport enforces DNS-rebinding, Origin/Host, auth guards, and zero signal leaks", async () => {
    await assert.rejects(
      () => mod.startHttpServer({ host: "0.0.0.0", port: 0 }),
      /Refusing to bind non-loopback host/,
    );

    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");

    // 1. Unauthenticated loopback server: blocks foreign Origin & spoofed Host headers, allows loopback Origin & allowedOrigins
    const openLoopback = await mod.startHttpServer({
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: ["https://allowed.example.com"],
      toolsets: "core",
    });
    try {
      const notFoundRes = await fetch(`http://127.0.0.1:${openLoopback.port}/unknown-route`);
      assert.equal(notFoundRes.status, 404);

      const evilOriginRes = await fetch(openLoopback.endpointUrl, {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      assert.equal(evilOriginRes.status, 403);

      for (const allowedOrigin of ["http://localhost:3000", "https://allowed.example.com"]) {
        const okOriginRes = await fetch(openLoopback.endpointUrl, {
          method: "POST",
          headers: {
            origin: allowedOrigin,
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
              clientInfo: { name: "origin-test", version: "1.0.0" },
            },
          }),
        });
        assert.equal(okOriginRes.status, 200, `expected 200 for origin ${allowedOrigin}`);
      }

      // Spoofed Host header (DNS rebinding check) via raw node:http request
      const spoofedHostStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: openLoopback.port,
            path: "/mcp",
            method: "POST",
            headers: {
              host: "rebind.evil.example:3888",
              "content-type": "application/json",
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end("{}");
      });
      assert.equal(spoofedHostStatus, 403);
    } finally {
      await openLoopback.close();
    }

    // 2. Bearer-authenticated server with mock context & end-to-end HTTP tools/call
    const token = "test-bearer-secret-token";
    const running = await mod.startHttpServer({
      host: "127.0.0.1",
      port: 0,
      authToken: token,
      toolsets: "core",
      getContext: async () => ({
        provider: {} as never,
        authMode: "EnvApiKey",
        regionId: "eu-frankfurt-1",
        tenancyId: "ocid1.tenancy.oc1..http",
        defaultCompartmentId: "ocid1.compartment.oc1..http",
        allowMutations: false,
      }),
    });

    try {
      const healthRes = await fetch(running.healthUrl);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as { status?: string };
      assert.equal(healthBody.status, "ok");

      for (const badAuthHeader of [undefined, "Bearer short", "Bearer test-bearer-secret-tokeX"]) {
        const unauthRes = await fetch(running.endpointUrl, {
          method: "POST",
          headers: {
            ...(badAuthHeader ? { authorization: badAuthHeader } : {}),
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        });
        assert.equal(unauthRes.status, 401);
        assert.match(unauthRes.headers.get("www-authenticate") ?? "", /^Bearer /);
      }

      const badJsonRes = await fetch(running.endpointUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: "{not-valid-json",
      });
      assert.equal(badJsonRes.status, 400);

      const authRes = await fetch(running.endpointUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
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
            clientInfo: { name: "http-test", version: "1.0.0" },
          },
        }),
      });
      assert.equal(authRes.status, 200);
      const text = await authRes.text();
      assert.match(text, /"oci-mcp-server"/);
      assert.match(text, /"instructions"/);

      const toolCallRes = await fetch(running.endpointUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "oci_whoami", arguments: {} },
        }),
      });
      assert.equal(toolCallRes.status, 200);
      const toolCallText = await toolCallRes.text();
      assert.match(toolCallText, /ocid1\.compartment\.oc1\.\.http/);
    } finally {
      await running.close();
    }

    assert.equal(process.listenerCount("SIGINT"), sigintBefore, "startHttpServer must not leak SIGINT listeners");
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore, "startHttpServer must not leak SIGTERM listeners");
  });

  test("allowlist-first .gitignore blocks unrelated/secret files and allows tracked package files", () => {
    if (!fs.existsSync(path.join(PKG_ROOT, ".git"))) {
      return;
    }

    const isIgnored = (relPath: string): boolean => {
      const res = spawnSync("git", ["check-ignore", "--no-index", "-q", relPath], {
        cwd: PKG_ROOT,
      });
      return res.status === 0;
    };

    for (const p of [
      "notes.txt",
      ".env",
      ".env.local",
      ".idea/workspace.xml",
      "oci_api_key.pem",
      "src/leaked.key",
      "src/.env",
      "dist/cli.js",
      ".test-dist/oci-mcp-server.test.js",
      "node_modules/foo/index.js",
      "oci-mcp-server-0.1.0.tgz",
    ]) {
      assert.equal(isIgnored(p), true, `expected "${p}" to be ignored`);
    }

    for (const p of [
      ".gitignore",
      ".gitattributes",
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      "tsconfig.test.json",
      "README.md",
      "AGENTS.md",
      "LICENSE",
      "SECURITY.md",
      "CHANGELOG.md",
      "src/index.ts",
      "src/cli.ts",
      "src/tools/core.ts",
      "test/oci-mcp-server.test.ts",
      "test/deno-smoke.ts",
      ".github/dependabot.yml",
      ".github/workflows/ci.yml",
      ".github/workflows/publish.yml",
    ]) {
      assert.equal(isIgnored(p), false, `expected "${p}" NOT to be ignored`);
    }
  });
});
