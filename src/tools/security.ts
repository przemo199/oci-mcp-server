import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as identity from "oci-identity";
import * as vault from "oci-vault";
import { z } from "zod";
import { configureClientRegion, resolveCompartmentId } from "../auth.js";
import {
  errResult,
  okJson,
  paginationSchema,
  resolveTenancyId,
  withClients,
  type ContextAccessor,
} from "../clients.js";

export function registerSecurityTools(
  server: McpServer,
  getContext: ContextAccessor,
): void {
  // 1. List Vault Secrets Metadata (NEVER returns secret plaintext!)
  server.registerTool(
    "oci_list_vault_secrets",
    {
      title: "List OCI Vault Secrets (Metadata Only)",
      description:
        "List OCI Vault secret names, OCIDs, and states in the compartment. Never retrieves or exposes plaintext secret values.",
      inputSchema: {
        compartmentId: z.string().optional(),
        vaultId: z.string().optional().describe("Optional Vault OCID filter"),
        region: z.string().optional(),
        ...paginationSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, vaultId, region, limit, page }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        return await withClients(
          [
            configureClientRegion(
              new vault.VaultsClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (vaultsClient) => {
            const secretsRes = await vaultsClient.listSecrets({
              compartmentId: targetCompartment,
              vaultId,
              limit: limit ?? 100,
              page,
            });

            return okJson({
              compartmentId: targetCompartment,
              note: "Metadata only — plaintext secret bundles are never returned by this MCP server.",
              count: secretsRes.items.length,
              nextPage: secretsRes.opcNextPage ?? null,
              secrets: secretsRes.items.map((s) => ({
                id: s.id,
                secretName: s.secretName,
                vaultId: s.vaultId,
                lifecycleState: s.lifecycleState,
                timeCreated: s.timeCreated,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 2. List IAM Policies
  server.registerTool(
    "oci_list_iam_policies",
    {
      title: "List OCI IAM Policies",
      description:
        "List IAM policies and their statements in a compartment (or tenancy root). Useful for auditing least-privilege access and debugging 404 NotAuthorizedOrNotFound errors.",
      inputSchema: {
        compartmentId: z
          .string()
          .optional()
          .describe("Compartment OCID (defaults to default compartment; pass tenancy OCID for root policies)"),
        region: z.string().optional(),
        ...paginationSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, region, limit, page }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        return await withClients(
          [
            configureClientRegion(
              new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (idClient) => {
            const res = await idClient.listPolicies({
              compartmentId: targetCompartment,
              limit: limit ?? 100,
              page,
            });
            return okJson({
              compartmentId: targetCompartment,
              count: res.items.length,
              nextPage: res.opcNextPage ?? null,
              policies: res.items.map((p) => ({
                id: p.id,
                name: p.name,
                description: p.description,
                statements: p.statements,
                lifecycleState: p.lifecycleState,
                timeCreated: p.timeCreated,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 3. List Dynamic Groups (for Instance Principal inspection)
  server.registerTool(
    "oci_list_dynamic_groups",
    {
      title: "List OCI Dynamic Groups",
      description:
        "List IAM Dynamic Groups and their matching rules in the tenancy. Useful for debugging Instance Principal authorization.",
      inputSchema: {
        tenancyId: z.string().optional().describe("Tenancy OCID (defaults to authenticated tenancy)"),
        region: z.string().optional(),
        ...paginationSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ tenancyId, region, limit, page }) => {
      try {
        const ctx = await getContext();
        const resolvedTenancy = tenancyId?.trim() || resolveTenancyId(ctx);
        return await withClients(
          [
            configureClientRegion(
              new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (idClient) => {
            const res = await idClient.listDynamicGroups({
              compartmentId: resolvedTenancy,
              limit: limit ?? 100,
              page,
            });
            return okJson({
              tenancyId: resolvedTenancy,
              count: res.items.length,
              nextPage: res.opcNextPage ?? null,
              dynamicGroups: res.items.map((dg) => ({
                id: dg.id,
                name: dg.name,
                description: dg.description,
                matchingRule: dg.matchingRule,
                lifecycleState: dg.lifecycleState,
                timeCreated: dg.timeCreated,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );
}
