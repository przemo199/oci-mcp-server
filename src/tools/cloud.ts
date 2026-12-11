import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as artifacts from "oci-artifacts";
import * as containerengine from "oci-containerengine";
import * as database from "oci-database";
import { z } from "zod";
import { configureClientRegion, resolveCompartmentId } from "../auth.js";
import {
  assertMutationAllowed,
  errResult,
  mapWithConcurrency,
  okJson,
  paginationSchema,
  SAFE_ADB_ACTIONS,
  withClients,
  type ContextAccessor,
} from "../clients.js";

export function registerCloudTools(
  server: McpServer,
  getContext: ContextAccessor,
): void {
  // 1. List Autonomous Databases (including Always Free ADB status)
  server.registerTool(
    "oci_list_autonomous_databases",
    {
      title: "List OCI Autonomous Databases",
      description:
        "List Autonomous Databases in a compartment including workload type, Always Free flag, compute/storage config, and lifecycle state.",
      inputSchema: {
        compartmentId: z.string().optional(),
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
              new database.DatabaseClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (dbClient) => {
            const res = await dbClient.listAutonomousDatabases({
              compartmentId: targetCompartment,
              limit: limit ?? 50,
              page,
            });
            return okJson({
              compartmentId: targetCompartment,
              count: res.items.length,
              nextPage: res.opcNextPage ?? null,
              autonomousDatabases: res.items.map((db) => ({
                id: db.id,
                displayName: db.displayName,
                dbName: db.dbName,
                dbWorkload: db.dbWorkload,
                dbVersion: db.dbVersion,
                isFreeTier: db.isFreeTier ?? false,
                computeModel: db.computeModel ?? null,
                computeCount: db.computeCount ?? db.cpuCoreCount ?? null,
                dataStorageSizeInGBs: db.dataStorageSizeInGBs ?? null,
                dataStorageSizeInTBs: db.dataStorageSizeInTBs ?? null,
                lifecycleState: db.lifecycleState,
                timeCreated: db.timeCreated,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 2. Guarded Non-Destructive Autonomous Database Power Action (START / STOP)
  server.registerTool(
    "oci_autonomous_database_action",
    {
      title: "Start/Stop OCI Autonomous Database (Guarded)",
      description:
        "Start or stop an OCI Autonomous Database (non-destructive). Blocked unless OCI_MCP_ALLOW_MUTATIONS=true and confirm=true. Termination is intentionally disallowed.",
      inputSchema: {
        autonomousDatabaseId: z.string().min(1).describe("Autonomous Database OCID"),
        action: z.enum(SAFE_ADB_ACTIONS).describe("Power action: START or STOP"),
        confirm: z.boolean().describe("Must be true to execute the action"),
        region: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ autonomousDatabaseId, action, confirm, region }) => {
      try {
        const ctx = await getContext();
        assertMutationAllowed(ctx.allowMutations, confirm, `ADB_${action}`);
        return await withClients(
          [
            configureClientRegion(
              new database.DatabaseClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (dbClient) => {
            const res =
              action === "START"
                ? await dbClient.startAutonomousDatabase({ autonomousDatabaseId })
                : await dbClient.stopAutonomousDatabase({ autonomousDatabaseId });

            return okJson({
              autonomousDatabaseId: res.autonomousDatabase.id,
              displayName: res.autonomousDatabase.displayName,
              action,
              lifecycleState: res.autonomousDatabase.lifecycleState,
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 3. List OKE Kubernetes Clusters & Node Pools
  server.registerTool(
    "oci_list_oke_clusters",
    {
      title: "List OCI Kubernetes Engine (OKE) Clusters & Node Pools",
      description:
        "List OKE Kubernetes clusters and their attached node pools in a compartment.",
      inputSchema: {
        compartmentId: z.string().optional(),
        includeNodePools: z.boolean().default(true).describe("Also list node pools per cluster"),
        region: z.string().optional(),
        ...paginationSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, includeNodePools, region, limit, page }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        return await withClients(
          [
            configureClientRegion(
              new containerengine.ContainerEngineClient({
                authenticationDetailsProvider: ctx.provider,
              }),
              ctx,
              region,
            ),
          ] as const,
          async (ceClient) => {
            const clustersRes = await ceClient.listClusters({
              compartmentId: targetCompartment,
              limit: limit ?? 50,
              page,
            });

            const clusters = await mapWithConcurrency(clustersRes.items, 6, async (cluster) => {
              let nodePools: Array<Record<string, unknown>> = [];
              if (includeNodePools && cluster.id) {
                const npRes = await ceClient
                  .listNodePools({
                    compartmentId: targetCompartment,
                    clusterId: cluster.id,
                  })
                  .catch(() => ({ items: [] as containerengine.models.NodePoolSummary[] }));
                nodePools = npRes.items.map((np) => ({
                  id: np.id,
                  name: np.name,
                  kubernetesVersion: np.kubernetesVersion,
                  nodeShape: np.nodeShape,
                  nodeShapeConfig: np.nodeShapeConfig ?? null,
                  nodeCount: np.nodeConfigDetails?.size ?? null,
                  lifecycleState: np.lifecycleState,
                }));
              }

              return {
                id: cluster.id,
                name: cluster.name,
                type: cluster.type,
                kubernetesVersion: cluster.kubernetesVersion,
                vcnId: cluster.vcnId,
                endpoints: cluster.endpoints ?? null,
                lifecycleState: cluster.lifecycleState,
                nodePools,
              };
            });

            return okJson({
              compartmentId: targetCompartment,
              count: clusters.length,
              nextPage: clustersRes.opcNextPage ?? null,
              clusters,
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 4. List OCI Container Registry (OCIR) Repositories
  server.registerTool(
    "oci_list_container_repos",
    {
      title: "List OCI Container Registry (OCIR) Repositories",
      description:
        "List OCI Container Registry (OCIR) container repositories in a compartment, including image count, visibility, and total size.",
      inputSchema: {
        compartmentId: z.string().optional(),
        displayName: z.string().optional().describe("Optional exact repository name filter"),
        region: z.string().optional(),
        ...paginationSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, displayName, region, limit, page }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        return await withClients(
          [
            configureClientRegion(
              new artifacts.ArtifactsClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (artifactsClient) => {
            const res = await artifactsClient.listContainerRepositories({
              compartmentId: targetCompartment,
              displayName,
              limit: limit ?? 100,
              page,
            });
            const items = res.containerRepositoryCollection.items ?? [];
            return okJson({
              compartmentId: targetCompartment,
              count: items.length,
              nextPage: res.opcNextPage ?? null,
              repositories: items.map((r) => ({
                id: r.id,
                displayName: r.displayName,
                namespace: r.namespace,
                isPublic: r.isPublic,
                imageCount: r.imageCount,
                layerCount: r.layerCount,
                billableSizeInGBs: r.billableSizeInGBs,
                lifecycleState: r.lifecycleState,
                timeCreated: r.timeCreated,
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
