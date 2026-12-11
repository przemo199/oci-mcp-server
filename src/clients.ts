import { z } from "zod";
import { resolveCompartmentId, type OciRuntimeContext } from "./auth.js";

export type ContextAccessor = () => Promise<OciRuntimeContext>;

export interface CloseableClient {
  close(): void;
}

/**
 * Ensures every per-request OCI SDK client closes its circuit-breaker timers and HTTP handles
 * deterministically so long-lived MCP servers never leak resources.
 */
export async function withClients<TClients extends readonly CloseableClient[], TResult>(
  clients: TClients,
  fn: (...args: TClients) => Promise<TResult>,
): Promise<TResult> {
  try {
    return await fn(...clients);
  } finally {
    for (const client of clients) {
      try {
        client.close();
      } catch {
        // Ignore teardown errors
      }
    }
  }
}

/**
 * Maps items concurrently with a bounded worker pool to avoid OCI API 429 throttling spikes
 * while preserving deterministic output order.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const current = nextIndex++;
        if (current >= items.length) return;
        results[current] = await fn(items[current]!, current);
      }
    }),
  );

  return results;
}

export function okJson(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function errResult(err: unknown) {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : JSON.stringify(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `OCI MCP error: ${message}`,
      },
    ],
  };
}

export const SAFE_INSTANCE_ACTIONS = ["START", "SOFTSTOP", "SOFTRESET", "RESET"] as const;
export type SafeInstanceAction = (typeof SAFE_INSTANCE_ACTIONS)[number];

export const SAFE_ADB_ACTIONS = ["START", "STOP"] as const;
export type SafeAdbAction = (typeof SAFE_ADB_ACTIONS)[number];

export const MAX_PAR_TTL_MINUTES = 24 * 60; // 24 hours maximum for read-only PAR URLs

/**
 * Guard helper exported for unit testing mutation safety rules.
 */
export function assertMutationAllowed(
  allowMutations: boolean,
  confirm: boolean,
  action: string,
): void {
  if (!allowMutations) {
    throw new Error(
      `Action "${action}" blocked: OCI_MCP_ALLOW_MUTATIONS is false (read-only mode). Set OCI_MCP_ALLOW_MUTATIONS=true to enable safe opt-in actions.`,
    );
  }
  if (!confirm) {
    throw new Error(
      `Action "${action}" requires confirm=true to prevent accidental changes.`,
    );
  }
}

export function resolveTenancyId(ctx: OciRuntimeContext, fallbackCompartmentId?: string): string {
  const resolved = ctx.tenancyId?.trim() || fallbackCompartmentId?.trim() || ctx.defaultCompartmentId?.trim();
  if (!resolved) {
    return resolveCompartmentId(ctx);
  }
  return resolved;
}

export const paginationSchema = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("Maximum items to return per page (1-500)"),
  page: z
    .string()
    .optional()
    .describe("Pagination cursor (`opcNextPage`) returned from a previous call"),
};
