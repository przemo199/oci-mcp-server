import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as identity from "oci-identity";
import * as resourcesearch from "oci-resourcesearch";
import { z } from "zod";
import { configureClientRegion } from "../auth.js";
import {
  errResult,
  okJson,
  paginationSchema,
  resolveTenancyId,
  withClients,
  type ContextAccessor,
} from "../clients.js";
import type { OciToolset } from "../toolsets.js";

export function registerCoreTools(
  server: McpServer,
  getContext: ContextAccessor,
  enabledToolsets: ReadonlySet<OciToolset>,
): void {
  // 1. Whoami / Auth & Safety Status
  server.registerTool(
    "oci_whoami",
    {
      title: "OCI Auth & Context Status",
      description:
        "Show active OCI authentication mode (EnvApiKey / ConfigFile / InstancePrincipal), region, tenancy/default compartment OCID, enabled toolsets, and whether mutating actions are enabled.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const ctx = await getContext();
        return okJson({
          authMode: ctx.authMode,
          region: ctx.regionId ?? null,
          tenancyId: ctx.tenancyId ?? null,
          defaultCompartmentId: ctx.defaultCompartmentId ?? null,
          namespace: ctx.namespace ?? null,
          allowMutations: ctx.allowMutations,
          enabledToolsets: [...enabledToolsets],
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 2. List Compartments (tenancy/subtree discovery)
  server.registerTool(
    "oci_list_compartments",
    {
      title: "List OCI Compartments",
      description:
        "Discover compartments (names, OCIDs, descriptions, parent compartment IDs, and lifecycle state) across the tenancy or a parent compartment.",
      inputSchema: {
        compartmentId: z
          .string()
          .optional()
          .describe("Parent compartment OCID (defaults to tenancy root)"),
        includeSubtree: z
          .boolean()
          .default(true)
          .describe("Include nested subcompartments (requires tenancy root compartmentId)"),
        region: z.string().optional().describe("Override OCI region ID"),
        ...paginationSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, includeSubtree, region, limit, page }) => {
      try {
        const ctx = await getContext();
        const rootId = compartmentId?.trim() || resolveTenancyId(ctx);
        const isRootTenancy = Boolean(ctx.tenancyId && rootId === ctx.tenancyId);
        return await withClients(
          [
            configureClientRegion(
              new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (idClient) => {
            const res = await idClient.listCompartments({
              compartmentId: rootId,
              compartmentIdInSubtree: isRootTenancy ? includeSubtree : false,
              accessLevel: identity.requests.ListCompartmentsRequest.AccessLevel.Accessible,
              lifecycleState: identity.models.Compartment.LifecycleState.Active,
              limit: limit ?? 100,
              page,
            });
            return okJson({
              parentCompartmentId: rootId,
              count: res.items.length,
              nextPage: res.opcNextPage ?? null,
              compartments: res.items.map((c) => ({
                id: c.id,
                name: c.name,
                description: c.description,
                compartmentId: c.compartmentId,
                lifecycleState: c.lifecycleState,
                timeCreated: c.timeCreated,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 3. List Subscribed Regions & Availability Domains
  server.registerTool(
    "oci_list_regions",
    {
      title: "List Subscribed OCI Regions & ADs",
      description:
        "List subscribed OCI regions for the tenancy (highlighting the home region) and Availability Domains in the target region.",
      inputSchema: {
        region: z.string().optional().describe("Region to list Availability Domains for"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ region }) => {
      try {
        const ctx = await getContext();
        const tenancyId = resolveTenancyId(ctx);
        return await withClients(
          [
            configureClientRegion(
              new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (idClient) => {
            const [subs, ads] = await Promise.all([
              idClient.listRegionSubscriptions({ tenancyId }),
              idClient.listAvailabilityDomains({ compartmentId: tenancyId }),
            ]);
            return okJson({
              tenancyId,
              activeRegion: region?.trim() || ctx.regionId || null,
              subscribedRegions: subs.items.map((r) => ({
                regionName: r.regionName,
                regionKey: r.regionKey,
                status: r.status,
                isHomeRegion: r.isHomeRegion,
              })),
              availabilityDomains: ads.items.map((ad, index) => ({
                index,
                id: ad.id,
                name: ad.name,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 4. Tenancy-Wide Structured Resource Search
  server.registerTool(
    "oci_search_resources",
    {
      title: "Search OCI Resources (Structured Query)",
      description:
        "Run an OCI Structured Search query across all compartments and services in the region (default lists all non-terminated resources). Great for finding forgotten or cross-compartment resources.",
      inputSchema: {
        query: z
          .string()
          .default("query all resources where lifeCycleState != 'TERMINATED'")
          .describe(
            "OCI Structured Search query (e.g. \"query instance resources where lifeCycleState = 'RUNNING'\")",
          ),
        region: z.string().optional().describe("Override OCI region ID"),
        ...paginationSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, region, limit, page }) => {
      try {
        const ctx = await getContext();
        return await withClients(
          [
            configureClientRegion(
              new resourcesearch.ResourceSearchClient({
                authenticationDetailsProvider: ctx.provider,
              }),
              ctx,
              region,
            ),
          ] as const,
          async (searchClient) => {
            const res = await searchClient.searchResources({
              searchDetails: {
                type: resourcesearch.models.StructuredSearchDetails.type,
                query,
              } as resourcesearch.models.StructuredSearchDetails,
              limit: limit ?? 100,
              page,
            });
            const items = res.resourceSummaryCollection.items ?? [];
            return okJson({
              query,
              region: region?.trim() || ctx.regionId || null,
              count: items.length,
              nextPage: res.opcNextPage ?? null,
              resources: items.map((r) => ({
                resourceType: r.resourceType,
                identifier: r.identifier,
                displayName: r.displayName ?? null,
                compartmentId: r.compartmentId,
                availabilityDomain: r.availabilityDomain ?? null,
                lifecycleState: r.lifecycleState ?? null,
                timeCreated: r.timeCreated ?? null,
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
