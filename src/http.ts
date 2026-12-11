import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import process from "node:process";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export interface HttpServerOptions {
  /** Host/interface to bind (defaults to 127.0.0.1 — strictly loopback). */
  host?: string;
  /** Port to listen on (defaults to 3888; pass 0 for ephemeral port). */
  port?: number;
  /** HTTP path for MCP Streamable HTTP endpoint (defaults to "/mcp"). */
  path?: string;
  /** Optional static Bearer token checked via constant-time comparison (defaults to OCI_MCP_HTTP_AUTH_TOKEN). */
  authToken?: string;
  /** Optional list of allowed browser Origin headers (defaults to OCI_MCP_HTTP_ALLOWED_ORIGINS). */
  allowedOrigins?: readonly string[];
  /** Explicitly permit binding a non-loopback host without authToken (default false). */
  allowInsecureRemote?: boolean;
  /** Server version string returned on GET /healthz. */
  version: string;
  /** Factory that creates a fresh McpServer per stateless Streamable HTTP request. */
  createServer: () => McpServer;
}

export interface RunningHttpServer {
  server: http.Server;
  host: string;
  port: number;
  endpointUrl: string;
  healthUrl: string;
  close: () => Promise<void>;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB

function isJsonContentType(header: string | undefined): boolean {
  if (!header) return false;
  return /^application\/json(?:\s*;|$)/i.test(header.trim());
}

/**
 * Polyfills `req.rawHeaders` as a flat string[] when running on older runtimes
 * (such as Deno 2.2's `node:http` compatibility layer) where `IncomingMessage.rawHeaders`
 * is missing or non-Array, which `@hono/node-server` inside the MCP SDK expects.
 */
function ensureRawHeaders(req: IncomingMessage): void {
  if (Array.isArray(req.rawHeaders)) return;
  const rawHeaders: string[] = [];
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) rawHeaders.push(key, item);
    } else if (typeof value === "string") {
      rawHeaders.push(key, value);
    }
  }
  Object.defineProperty(req, "rawHeaders", {
    value: rawHeaders,
    configurable: true,
    writable: true,
  });
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<
  | { ok: true; value: unknown }
  | { ok: false; statusCode: number; code: number; message: string }
> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (
      result:
        | { ok: true; value: unknown }
        | { ok: false; statusCode: number; code: number; message: string },
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on("data", (chunk: Buffer | Uint8Array | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.resume();
        finish({
          ok: false,
          statusCode: 413,
          code: -32000,
          message: `Payload Too Large: Request body exceeds ${maxBytes} bytes`,
        });
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        finish({ ok: true, value: JSON.parse(raw) });
      } catch {
        finish({
          ok: false,
          statusCode: 400,
          code: -32700,
          message: "Parse error: Invalid JSON",
        });
      }
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function parseHostname(hostHeader: string): string | null {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isOriginAllowed(origin: string, allowedOrigins: ReadonlySet<string>): boolean {
  if (allowedOrigins.has(origin)) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function isAuthorized(req: IncomingMessage, expectedToken: string): boolean {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Starts a stateless MCP Streamable HTTP server over built-in `node:http`
 * (works on Node.js >= 20, Bun, and Deno with zero extra HTTP framework dependencies).
 * Implements DNS-rebinding protection (Host & Origin header validation) per MCP spec.
 */
export async function startStreamableHttpServer(
  options: HttpServerOptions,
): Promise<RunningHttpServer> {
  const host = options.host?.trim() || "127.0.0.1";
  const port = options.port ?? 3888;
  const mcpPath = options.path?.trim() || "/mcp";
  const authToken = options.authToken?.trim() || process.env.OCI_MCP_HTTP_AUTH_TOKEN?.trim() || "";
  const loopbackBound = isLoopbackHost(host);

  const envOrigins = (process.env.OCI_MCP_HTTP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  const allowedOrigins = new Set([...(options.allowedOrigins ?? []), ...envOrigins]);

  if (!loopbackBound && !authToken && !options.allowInsecureRemote) {
    throw new Error(
      `Refusing to bind non-loopback host "${host}" without OCI_MCP_HTTP_AUTH_TOKEN. Set OCI_MCP_HTTP_AUTH_TOKEN (recommended), bind 127.0.0.1, or pass --allow-insecure-http.`,
    );
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      const rawHost = req.headers.host;
      if (rawHost) {
        const parsedHost = parseHostname(rawHost);
        if (!parsedHost) {
          sendJson(res, 400, { error: "Invalid Host header" });
          return;
        }
        if (loopbackBound && !isLoopbackHost(parsedHost)) {
          sendJson(res, 403, { error: "Forbidden Host header (DNS rebinding protection)" });
          return;
        }
      }

      let reqUrl: URL;
      try {
        reqUrl = new URL(req.url ?? "/", `http://${rawHost ?? `${host}:${port}`}`);
      } catch {
        sendJson(res, 400, { error: "Malformed request URL" });
        return;
      }

      if (req.method === "GET" && reqUrl.pathname === "/healthz") {
        sendJson(res, 200, {
          status: "ok",
          server: "oci-mcp-server",
          version: options.version,
          transport: "streamable-http",
        });
        return;
      }

      if (reqUrl.pathname !== mcpPath) {
        sendJson(res, 404, { error: "Not Found", mcpEndpoint: mcpPath, healthEndpoint: "/healthz" });
        return;
      }

      const authorized = authToken ? isAuthorized(req, authToken) : false;
      if (authToken && !authorized) {
        res.setHeader("www-authenticate", 'Bearer realm="oci-mcp-server"');
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      const origin = req.headers.origin;
      if (origin && !authorized && !isOriginAllowed(origin, allowedOrigins)) {
        sendJson(res, 403, {
          error: "Forbidden Origin header (configure OCI_MCP_HTTP_ALLOWED_ORIGINS or Bearer auth)",
        });
        return;
      }

      let parsedBody: unknown;
      if (req.method === "POST" && isJsonContentType(req.headers["content-type"])) {
        const bodyResult = await readJsonBody(req, MAX_REQUEST_BODY_BYTES);
        if (!bodyResult.ok) {
          sendJson(res, bodyResult.statusCode, {
            jsonrpc: "2.0",
            error: { code: bodyResult.code, message: bodyResult.message },
            id: null,
          });
          return;
        }
        parsedBody = bodyResult.value;
      }

      const mcpServer = options.createServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });

      res.once("close", () => {
        void transport.close().catch(() => {});
        void mcpServer.close().catch(() => {});
      });

      ensureRawHeaders(req);
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "Internal server error",
          },
          id: null,
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const baseUrl = `http://${formattedHost}:${boundPort}`;

  return {
    server: httpServer,
    host,
    port: boundPort,
    endpointUrl: `${baseUrl}${mcpPath}`,
    healthUrl: `${baseUrl}/healthz`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
