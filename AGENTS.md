# AGENTS.md — Operating Guide for AI Agents (`oci-mcp-server`)

`oci-mcp-server` is a standalone, runtime-agnostic **Model Context Protocol (MCP)** server for **Oracle Cloud Infrastructure (OCI)** published on npm (`oci-mcp-server`) and verified across **Node.js (>= 20)**, **Bun (>= 1.3)**, and **Deno (>= 2.2)**.

## Non-Negotiable Safety & Architecture Rules

1. **Read-only by default; zero destructive or secret-exfiltrating operations.**
   - **Never** add `oci-secrets` as a dependency or return plaintext OCI Vault secret contents. `oci_list_vault_secrets` returns metadata only.
   - **Never** expose `TERMINATE`, `DELETE`, or infrastructure provisioning tools. Recommend IaC (Pulumi/Terraform) or the OCI Console instead.
   - Every mutating tool (`oci_instance_action`, `oci_autonomous_database_action`, `oci_create_volume_backup`, `oci_create_par`, and `oci_get_console_history` with `capture=true`) **must** call `assertMutationAllowed(ctx.allowMutations, confirm, action)` so it is blocked unless `OCI_MCP_ALLOW_MUTATIONS=true` AND `confirm: true`.
   - `oci_create_par` must remain strictly read-only (`ObjectRead` / `AnyObjectRead` with `bucketListingAction: "Deny"`) and capped at `MAX_PAR_TTL_MINUTES` (1440 min / 24h).
   - `oci_get_instance_details` must keep redacting `ssh_authorized_keys` and `user_data` via `redactInstanceMetadata`.
   - `oci_get_instance_metrics` must validate instance OCIDs before interpolating them into MQL queries.

2. **Strict multi-runtime compatibility (Node.js >= 20, Bun, Deno).**
   - **Zero** `Bun.*`, `Deno.*`, or `import.meta.dir` references inside `src/`. Use standard `node:*` built-ins and `import.meta.url` + `fileURLToPath` only.
   - Keep `#!/usr/bin/env node` with **LF** line endings in `src/cli.ts` (enforced by `.gitattributes`).
   - Keep `src/cli.ts` wrapped in `async function main()` invoked with top-level `await main()`, lazy-importing `./index.js` after flag parsing so `--help`/`--version`/flag errors stay fast, and owning `SIGINT`/`SIGTERM` handlers (library functions like `startHttpServer` must not leak process signal listeners).
   - Keep Streamable HTTP hardening in `src/http.ts`: loopback default (`127.0.0.1`), `Host`/`Origin` DNS-rebinding checks, constant-time Bearer token auth (`crypto.timingSafeEqual`), 4 MiB JSON body parsing, and `ensureRawHeaders(req)` compatibility for Deno 2.2.

3. **Keep MCP server instructions, toolsets, prompts, and resources in sync.**
   - Whenever you add/rename a tool, toolset, prompt, or resource, update `buildServerInstructions()` in `src/index.ts`, the corresponding registration module, `README.md`, and `test/oci-mcp-server.test.ts`.

4. **Public-repo & npm package hygiene.**
   - `.gitignore` is **allowlist-first** (`*` ignored by default). Any new tracked root file or directory must be explicitly allowlisted in `.gitignore` and tested in `test/oci-mcp-server.test.ts`.
   - Never commit `.env`, `.pem`, `.key`, real OCIDs, tokens, or `.tgz` tarballs.
   - Keep `"bin": { "oci-mcp-server": "dist/cli.js" }` (no leading `./`, avoiding `npm publish` normalization warnings) and `"publishConfig": { "access": "public" }` (let `.github/workflows/publish.yml` pass `--provenance` on OIDC tag publishes).
   - Keep all third-party GitHub Actions pinned to immutable 40-char commit SHAs with `persist-credentials: false`.

## Repository Map

- `src/index.ts` — Public library entrypoint, `DEFAULT_SERVER_INSTRUCTIONS`, `buildServerInstructions`, `createOciMcpServer`, `startStdioServer`, `startHttpServer`.
- `src/cli.ts` — CLI entrypoint (`--version`, `--help`, `--toolsets`, `--transport stdio|http`, `--host`, `--port`, `--path`, `--allow-insecure-http`).
- `src/auth.ts` — Multi-mode OCI auth (`InstancePrincipal`, `EnvApiKey` + optional in-memory SOPS dotenv, `ConfigFile`, IMDS auto-fallback) and `configureClientRegion` / `resolveCompartmentId`.
- `src/http.ts` — Hardened stateless Streamable HTTP server over `node:http` with `/healthz`, DNS-rebinding protection, and constant-time Bearer auth.
- `src/toolsets.ts` — Toolset definitions & parser (`core`, `compute`, `network`, `storage`, `security`, `monitoring`, `cost`, `cloud`).
- `src/clients.ts` — Shared concurrency limiter (`mapWithConcurrency`), pagination & formatting helpers.
- `src/tools.ts` + `src/tools/*.ts` — 31 OCI tools modularized across 8 files (`core.ts`, `compute.ts`, `network.ts`, `storage.ts`, `security.ts`, `monitoring.ts`, `cost.ts`, `cloud.ts`).
- `src/prompts.ts` — 3 toolset-aware native MCP prompts (`audit-always-free`, `diagnose-connectivity`, `find-a1-capacity`).
- `src/resources.ts` — 3 toolset-aware live MCP resources (`oci://context`, `oci://compartments`, `oci://instances`).
- `test/` — Strict TypeScript test suite (`auth.test.ts`, `oci-mcp-server.test.ts`, `tools-and-logic.test.ts`, compiled via `tsconfig.test.json` into `.test-dist/` for Node 20+) plus cross-platform `deno-smoke.ts`.
- `.github/workflows/` — 21-job cross-platform CI matrix (`ci.yml`: Linux/Windows/macOS × Node 20/22/24, Bun 1.3/latest, Deno v2.2.x/v2.x) and OIDC Trusted Publishing release workflow (`publish.yml`).

## Common Commands

```bash
npm run clean                   # Remove dist/ and .test-dist/
npm run typecheck               # Compile src/ and strict-check test/*.ts
npm run build                   # Compile TypeScript src/ -> dist/
npm test                        # Build and run all 24+ unit/protocol tests on Node.js
bun test                        # Run all unit/protocol tests directly on Bun
deno run --node-modules-dir=manual --allow-read --allow-env --allow-net --allow-sys=homedir,osRelease --allow-run test/deno-smoke.ts
npm publish --dry-run --access public # Verify packed tarball contents and zero manifest warnings
```
