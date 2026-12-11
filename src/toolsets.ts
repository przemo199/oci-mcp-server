export const ALL_TOOLSETS = [
  "core",
  "compute",
  "network",
  "storage",
  "security",
  "monitoring",
  "cost",
  "cloud",
] as const;

export type OciToolset = (typeof ALL_TOOLSETS)[number];

const TOOLSET_SET = new Set<string>(ALL_TOOLSETS);

/**
 * Parses `OCI_MCP_TOOLSETS` / `--toolsets` (comma-separated list or `"all"`).
 * Defaults to all toolsets when omitted or empty.
 */
export function resolveEnabledToolsets(
  input?: string | readonly OciToolset[],
): Set<OciToolset> {
  if (Array.isArray(input)) {
    const out = new Set<OciToolset>();
    for (const item of input) {
      if (!TOOLSET_SET.has(item)) {
        throw new Error(
          `Unknown OCI MCP toolset "${String(item)}". Valid toolsets: ${ALL_TOOLSETS.join(", ")}.`,
        );
      }
      out.add(item);
    }
    return out.size > 0 ? out : new Set(ALL_TOOLSETS);
  }

  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw || raw.toLowerCase() === "all") {
    return new Set(ALL_TOOLSETS);
  }

  const out = new Set<OciToolset>();
  for (const part of raw.split(",")) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (token === "all") {
      return new Set(ALL_TOOLSETS);
    }
    if (!TOOLSET_SET.has(token)) {
      throw new Error(
        `Unknown OCI MCP toolset "${token}". Valid toolsets: ${ALL_TOOLSETS.join(", ")}, or "all".`,
      );
    }
    out.add(token as OciToolset);
  }

  return out.size > 0 ? out : new Set(ALL_TOOLSETS);
}
