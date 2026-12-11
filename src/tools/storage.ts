import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as core from "oci-core";
import * as identity from "oci-identity";
import * as objectstorage from "oci-objectstorage";
import { z } from "zod";
import { configureClientRegion, resolveCompartmentId } from "../auth.js";
import {
  assertMutationAllowed,
  errResult,
  MAX_PAR_TTL_MINUTES,
  okJson,
  paginationSchema,
  resolveTenancyId,
  withClients,
  type ContextAccessor,
} from "../clients.js";

export function registerStorageTools(
  server: McpServer,
  getContext: ContextAccessor,
): void {
  // 1. List Block & Boot Volumes (with Always Free 200 GB budget check)
  server.registerTool(
    "oci_list_volumes",
    {
      title: "List OCI Block & Boot Volumes",
      description:
        "List block volumes and boot volumes in the compartment and calculate total GB against the 200 GB Always Free allowance.",
      inputSchema: {
        compartmentId: z.string().optional(),
        region: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, region }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        const tenancyId = resolveTenancyId(ctx, targetCompartment);
        return await withClients(
          [
            configureClientRegion(
              new core.BlockstorageClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
            configureClientRegion(
              new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (bsClient, idClient) => {
            const [blockVols, ads] = await Promise.all([
              bsClient.listVolumes({ compartmentId: targetCompartment }),
              idClient.listAvailabilityDomains({ compartmentId: tenancyId }),
            ]);

            const bootVolLists = await Promise.all(
              ads.items.map((ad) =>
                bsClient
                  .listBootVolumes({
                    compartmentId: targetCompartment,
                    availabilityDomain: ad.name!,
                  })
                  .then((r) => r.items)
                  .catch(() => []),
              ),
            );
            const bootVols = bootVolLists.flat();

            const activeBlock = blockVols.items.filter((v) => v.lifecycleState !== "TERMINATED");
            const activeBoot = bootVols.filter((v) => v.lifecycleState !== "TERMINATED");

            const totalGb =
              activeBlock.reduce((sum, v) => sum + (v.sizeInGBs ?? 0), 0) +
              activeBoot.reduce((sum, v) => sum + (v.sizeInGBs ?? 0), 0);

            return okJson({
              compartmentId: targetCompartment,
              alwaysFreeLimitGb: 200,
              totalActiveGb: totalGb,
              remainingFreeGb: Math.max(0, 200 - totalGb),
              bootVolumes: activeBoot.map((v) => ({
                id: v.id,
                displayName: v.displayName,
                sizeInGBs: v.sizeInGBs,
                vpusPerGB: v.vpusPerGB ?? null,
                availabilityDomain: v.availabilityDomain,
                lifecycleState: v.lifecycleState,
              })),
              blockVolumes: activeBlock.map((v) => ({
                id: v.id,
                displayName: v.displayName,
                sizeInGBs: v.sizeInGBs,
                vpusPerGB: v.vpusPerGB ?? null,
                availabilityDomain: v.availabilityDomain,
                lifecycleState: v.lifecycleState,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 2. List Boot & Block Volume Backups
  server.registerTool(
    "oci_list_volume_backups",
    {
      title: "List OCI Volume & Boot Volume Backups",
      description:
        "List block volume backups and boot volume backups in a compartment to verify snapshot freshness and backup storage usage.",
      inputSchema: {
        compartmentId: z.string().optional(),
        volumeType: z
          .enum(["all", "block", "boot"])
          .default("all")
          .describe("Query both (all), block volume backups only (block), or boot volume backups only (boot). Specify block/boot or an ID filter when using `page`."),
        volumeId: z.string().optional().describe("Optional block volume OCID filter"),
        bootVolumeId: z.string().optional().describe("Optional boot volume OCID filter"),
        region: z.string().optional(),
        ...paginationSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, volumeType, volumeId, bootVolumeId, region, limit, page }) => {
      try {
        const queryBlock = volumeType !== "boot" && !bootVolumeId;
        const queryBoot = volumeType !== "block" && !volumeId;
        if (page && queryBlock && queryBoot) {
          throw new Error(
            'Pass volumeType="block" or volumeType="boot" (or volumeId/bootVolumeId) when using pagination cursor `page`.',
          );
        }

        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        return await withClients(
          [
            configureClientRegion(
              new core.BlockstorageClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (bsClient) => {
            const [blockBackups, bootBackups] = await Promise.all([
              queryBlock
                ? bsClient.listVolumeBackups({
                    compartmentId: targetCompartment,
                    volumeId,
                    limit: limit ?? 50,
                    page: queryBoot ? undefined : page,
                  })
                : Promise.resolve({ items: [] as core.models.VolumeBackup[], opcNextPage: undefined }),
              queryBoot
                ? bsClient.listBootVolumeBackups({
                    compartmentId: targetCompartment,
                    bootVolumeId,
                    limit: limit ?? 50,
                    page: queryBlock ? undefined : page,
                  })
                : Promise.resolve({
                    items: [] as core.models.BootVolumeBackup[],
                    opcNextPage: undefined,
                  }),
            ]);

            return okJson({
              compartmentId: targetCompartment,
              blockNextPage: blockBackups.opcNextPage ?? null,
              bootNextPage: bootBackups.opcNextPage ?? null,
              blockVolumeBackups: blockBackups.items.map((b) => ({
                id: b.id,
                displayName: b.displayName,
                volumeId: b.volumeId,
                type: b.type,
                sourceType: b.sourceType,
                sizeInGBs: b.sizeInGBs ?? null,
                uniqueSizeInGBs: b.uniqueSizeInGBs ?? null,
                lifecycleState: b.lifecycleState,
                timeCreated: b.timeCreated,
              })),
              bootVolumeBackups: bootBackups.items.map((b) => ({
                id: b.id,
                displayName: b.displayName,
                bootVolumeId: b.bootVolumeId,
                type: b.type,
                sourceType: b.sourceType,
                sizeInGBs: b.sizeInGBs ?? null,
                uniqueSizeInGBs: b.uniqueSizeInGBs ?? null,
                lifecycleState: b.lifecycleState,
                timeCreated: b.timeCreated,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 3. Object Storage Buckets & Optional Paginated Object Listing
  server.registerTool(
    "oci_list_object_storage",
    {
      title: "List OCI Object Storage Buckets & Objects",
      description:
        "List Object Storage buckets in the compartment, or list objects inside a specific bucket with prefix filter and cursor pagination.",
      inputSchema: {
        compartmentId: z.string().optional(),
        bucketName: z.string().optional().describe("Optional bucket name to list objects inside"),
        prefix: z.string().optional().describe("Optional object key prefix filter"),
        start: z.string().optional().describe("Pagination cursor (`nextStartWith`) when listing objects"),
        region: z.string().optional(),
        ...paginationSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, bucketName, prefix, start, region, limit, page }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        return await withClients(
          [
            configureClientRegion(
              new objectstorage.ObjectStorageClient({
                authenticationDetailsProvider: ctx.provider,
              }),
              ctx,
              region,
            ),
          ] as const,
          async (osClient) => {
            const namespace =
              ctx.namespace ||
              (await osClient.getNamespace({ compartmentId: ctx.tenancyId || targetCompartment }))
                .value;

            if (bucketName) {
              const objs = await osClient.listObjects({
                namespaceName: namespace,
                bucketName,
                prefix,
                start,
                fields: "name,size,timeModified",
                limit: limit ?? 100,
              });
              return okJson({
                namespace,
                bucketName,
                prefix: prefix ?? null,
                nextStartWith: objs.listObjects.nextStartWith ?? null,
                count: objs.listObjects.objects.length,
                objects: objs.listObjects.objects,
              });
            }

            const buckets = await osClient.listBuckets({
              namespaceName: namespace,
              compartmentId: targetCompartment,
              limit: limit ?? 100,
              page,
            });
            return okJson({
              namespace,
              compartmentId: targetCompartment,
              count: buckets.items.length,
              nextPage: buckets.opcNextPage ?? null,
              buckets: buckets.items.map((b) => ({
                name: b.name,
                timeCreated: b.timeCreated,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 4. Guarded Additive Action: Create On-Demand Volume / Boot Volume Backup
  server.registerTool(
    "oci_create_volume_backup",
    {
      title: "Create OCI Volume Backup (Guarded)",
      description:
        "Create a non-destructive on-demand backup of a block volume or boot volume. Blocked unless OCI_MCP_ALLOW_MUTATIONS=true and confirm=true.",
      inputSchema: {
        volumeType: z.enum(["block", "boot"]).describe("Whether target is a block volume or boot volume"),
        volumeId: z.string().min(1).describe("Block Volume or Boot Volume OCID"),
        displayName: z.string().optional().describe("Optional display name for the backup"),
        backupType: z
          .enum(["INCREMENTAL", "FULL"])
          .default("INCREMENTAL")
          .describe("Backup type (INCREMENTAL or FULL)"),
        confirm: z.boolean().describe("Must be true to create the backup"),
        region: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ volumeType, volumeId, displayName, backupType, confirm, region }) => {
      try {
        const ctx = await getContext();
        assertMutationAllowed(ctx.allowMutations, confirm, "CREATE_VOLUME_BACKUP");
        return await withClients(
          [
            configureClientRegion(
              new core.BlockstorageClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (bsClient) => {
            if (volumeType === "boot") {
              const res = await bsClient.createBootVolumeBackup({
                createBootVolumeBackupDetails: {
                  bootVolumeId: volumeId,
                  displayName,
                  type:
                    backupType === "FULL"
                      ? core.models.CreateBootVolumeBackupDetails.Type.Full
                      : core.models.CreateBootVolumeBackupDetails.Type.Incremental,
                },
              });
              return okJson({
                volumeType: "boot",
                id: res.bootVolumeBackup.id,
                displayName: res.bootVolumeBackup.displayName,
                bootVolumeId: res.bootVolumeBackup.bootVolumeId,
                type: res.bootVolumeBackup.type,
                lifecycleState: res.bootVolumeBackup.lifecycleState,
                timeCreated: res.bootVolumeBackup.timeCreated,
              });
            }

            const res = await bsClient.createVolumeBackup({
              createVolumeBackupDetails: {
                volumeId,
                displayName,
                type:
                  backupType === "FULL"
                    ? core.models.CreateVolumeBackupDetails.Type.Full
                    : core.models.CreateVolumeBackupDetails.Type.Incremental,
              },
            });
            return okJson({
              volumeType: "block",
              id: res.volumeBackup.id,
              displayName: res.volumeBackup.displayName,
              volumeId: res.volumeBackup.volumeId,
              type: res.volumeBackup.type,
              lifecycleState: res.volumeBackup.lifecycleState,
              timeCreated: res.volumeBackup.timeCreated,
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 5. Guarded Additive Action: Create Short-Lived Read-Only PAR
  server.registerTool(
    "oci_create_par",
    {
      title: "Create Read-Only Pre-Authenticated Request (Guarded)",
      description:
        "Create a short-lived, strictly read-only Object Storage Pre-Authenticated Request (PAR) URL (capped at 24 hours). Write access is intentionally disallowed. Blocked unless OCI_MCP_ALLOW_MUTATIONS=true and confirm=true.",
      inputSchema: {
        bucketName: z.string().min(1).describe("Target Object Storage bucket name"),
        objectName: z
          .string()
          .optional()
          .describe("Object name or prefix (omit with allowBucketRead=true for bucket-wide read)"),
        allowBucketRead: z
          .boolean()
          .default(false)
          .describe("Allow AnyObjectRead across the bucket/prefix when objectName is omitted or a prefix"),
        name: z.string().optional().describe("Human-readable PAR name"),
        expiresInMinutes: z
          .number()
          .int()
          .min(1)
          .max(MAX_PAR_TTL_MINUTES)
          .default(60)
          .describe("PAR expiration in minutes (1-1440, max 24h)"),
        compartmentId: z.string().optional(),
        confirm: z.boolean().describe("Must be true to create the PAR"),
        region: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({
      bucketName,
      objectName,
      allowBucketRead,
      name,
      expiresInMinutes,
      compartmentId,
      confirm,
      region,
    }) => {
      try {
        const ctx = await getContext();
        assertMutationAllowed(ctx.allowMutations, confirm, "CREATE_PAR");

        if (!objectName?.trim() && !allowBucketRead) {
          throw new Error(
            "Provide objectName for single-object read access, or set allowBucketRead=true to grant read-only access to the entire bucket.",
          );
        }

        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        const accessType = allowBucketRead
          ? objectstorage.models.CreatePreauthenticatedRequestDetails.AccessType.AnyObjectRead
          : objectstorage.models.CreatePreauthenticatedRequestDetails.AccessType.ObjectRead;
        const timeExpires = new Date(Date.now() + expiresInMinutes * 60_000);
        const parName = name?.trim() || `oci-mcp-ro-${Date.now()}`;

        return await withClients(
          [
            configureClientRegion(
              new objectstorage.ObjectStorageClient({
                authenticationDetailsProvider: ctx.provider,
              }),
              ctx,
              region,
            ),
          ] as const,
          async (osClient) => {
            const namespace =
              ctx.namespace ||
              (await osClient.getNamespace({ compartmentId: ctx.tenancyId || targetCompartment }))
                .value;

            const cleanBucket = bucketName.trim();
            const res = await osClient.createPreauthenticatedRequest({
              namespaceName: namespace,
              bucketName: cleanBucket,
              createPreauthenticatedRequestDetails: {
                name: parName,
                objectName: objectName?.trim() || undefined,
                accessType,
                ...(allowBucketRead ? { bucketListingAction: "Deny" } : {}),
                timeExpires,
              },
            });

            const effectiveRegion = region?.trim() || ctx.regionId;
            const fullUrl =
              res.preauthenticatedRequest.fullPath ||
              (effectiveRegion
                ? `https://objectstorage.${effectiveRegion}.oraclecloud.com${res.preauthenticatedRequest.accessUri}`
                : res.preauthenticatedRequest.accessUri);

            return okJson({
              id: res.preauthenticatedRequest.id,
              name: res.preauthenticatedRequest.name,
              namespace,
              bucketName: cleanBucket,
              objectName: res.preauthenticatedRequest.objectName ?? null,
              accessType: res.preauthenticatedRequest.accessType,
              timeExpires: res.preauthenticatedRequest.timeExpires,
              fullUrl,
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );
}
