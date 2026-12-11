import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as core from "oci-core";
import * as database from "oci-database";
import * as identity from "oci-identity";
import * as kms from "oci-keymanagement";
import * as limits from "oci-limits";
import * as loadbalancer from "oci-loadbalancer";
import * as objectstorage from "oci-objectstorage";
import * as usageapi from "oci-usageapi";
import { z } from "zod";
import { configureClientRegion, resolveCompartmentId } from "../auth.js";
import {
  errResult,
  mapWithConcurrency,
  okJson,
  resolveTenancyId,
  withClients,
  type ContextAccessor,
} from "../clients.js";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function toUtcDayStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0));
}

function parseStrictIsoDate(raw: string, label: string): Date {
  const trimmed = raw.trim();
  if (!ISO_DATE_RE.test(trimmed)) {
    throw new Error(`Invalid ${label} "${raw}": expected strict YYYY-MM-DD format.`);
  }
  const parsed = new Date(`${trimmed}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== trimmed) {
    throw new Error(`Invalid calendar date for ${label}: "${raw}".`);
  }
  return parsed;
}

export interface AlwaysFreeAuditInput {
  a1Ocpus: number;
  a1MemoryGb: number;
  e2MicroCount: number;
  nonFreeShapes: ReadonlyArray<{ name?: string; shape?: string; state?: string }>;
  totalStorageGb: number;
  highVpuVolumes: ReadonlyArray<{ displayName?: string; vpusPerGB?: number }>;
  totalVolumeBackups: number;
  unassignedReservedIps: ReadonlyArray<{ ipAddress?: string }>;
  customImageCount: number;
  customImagesBillableGb: number;
  objectStorageTotalGb: number | null;
  paidVaultNames: readonly string[];
  activeLbCount: number;
  paidLbCount: number;
  paidAdbNames: readonly string[];
}

export interface AlwaysFreeAuditEvaluation {
  withinAlwaysFree: boolean;
  findings: string[];
  warnings: string[];
}

export function evaluateAlwaysFreeAudit(input: AlwaysFreeAuditInput): AlwaysFreeAuditEvaluation {
  const findings: string[] = [];
  const warnings: string[] = [];

  if (input.a1Ocpus > 4 || input.a1MemoryGb > 24) {
    findings.push(
      `Ampere A1.Flex exceeds Always Free (4 OCPU / 24 GB): ${input.a1Ocpus} OCPU / ${input.a1MemoryGb} GB.`,
    );
  }
  if (input.e2MicroCount > 2) {
    findings.push(`VM.Standard.E2.1.Micro count exceeds Always Free (2): ${input.e2MicroCount}.`);
  }
  if (input.nonFreeShapes.length > 0) {
    findings.push(
      `Non-Always-Free compute shapes detected: ${input.nonFreeShapes.map((s) => `${s.name} (${s.shape})`).join(", ")}.`,
    );
  }
  if (input.totalStorageGb > 200) {
    findings.push(
      `Combined boot + block storage (${input.totalStorageGb} GB) exceeds 200 GB Always Free allowance.`,
    );
  }
  if (input.highVpuVolumes.length > 0) {
    findings.push(
      `Volumes with >10 VPUs/GB (billed performance tier): ${input.highVpuVolumes.map((v) => `${v.displayName} (${v.vpusPerGB} VPUs/GB)`).join(", ")}.`,
    );
  }
  if (input.totalVolumeBackups > 5) {
    findings.push(
      `Volume backup count (${input.totalVolumeBackups}) exceeds Always Free allowance (5 backups).`,
    );
  }
  if (input.unassignedReservedIps.length > 0) {
    warnings.push(
      `${input.unassignedReservedIps.length} unassigned Reserved Public IP(s) detected: ${input.unassignedReservedIps.map((ip) => ip.ipAddress).join(", ")}.`,
    );
  }
  if (input.customImageCount > 0) {
    findings.push(
      `${input.customImageCount} custom image(s) present (~${input.customImagesBillableGb} billable GB; custom images are not Always Free).`,
    );
  }
  if (input.objectStorageTotalGb !== null && input.objectStorageTotalGb > 20) {
    findings.push(
      `Object Storage usage (~${input.objectStorageTotalGb} GB) exceeds 20 GB Always Free limit.`,
    );
  }
  if (input.paidVaultNames.length > 0) {
    findings.push(`Paid Virtual Private Vault(s) detected: ${input.paidVaultNames.join(", ")}.`);
  }
  if (input.activeLbCount > 1 || input.paidLbCount > 0) {
    findings.push(
      `Load Balancer configuration may exceed Always Free (1 Flexible LB capped at 10 Mbps): ${input.activeLbCount} active LB(s).`,
    );
  }
  if (input.paidAdbNames.length > 0) {
    findings.push(`Paid Autonomous Database(s) detected: ${input.paidAdbNames.join(", ")}.`);
  }

  return {
    withinAlwaysFree: findings.length === 0,
    findings,
    warnings,
  };
}

export function registerCostTools(
  server: McpServer,
  getContext: ContextAccessor,
): void {
  // 1. Check Service Limits (Ampere A1, Block Storage, Object Storage, etc.)
  server.registerTool(
    "oci_check_limits",
    {
      title: "Check OCI Service Limits",
      description:
        "Inspect OCI tenancy limits for compute (Ampere A1), block-storage, object-storage, or another OCI service.",
      inputSchema: {
        serviceName: z
          .string()
          .default("compute")
          .describe("OCI service name (e.g. compute, block-storage, object-storage, vcn)"),
        nameFilter: z
          .string()
          .optional()
          .describe("Optional substring filter on limit name (defaults to 'standard-a1' for compute)"),
        region: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ serviceName, nameFilter, region }) => {
      try {
        const ctx = await getContext();
        const tenancyId = resolveTenancyId(ctx);
        return await withClients(
          [
            configureClientRegion(
              new limits.LimitsClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (limitsClient) => {
            const res = await limitsClient.listLimitValues({
              compartmentId: tenancyId,
              serviceName,
            });

            const effectiveFilter =
              nameFilter?.trim() || (serviceName === "compute" ? "standard-a1" : undefined);
            const relevant = effectiveFilter
              ? res.items.filter((i) =>
                  (i.name ?? "").toLowerCase().includes(effectiveFilter.toLowerCase()),
                )
              : res.items.slice(0, 50);

            return okJson({
              tenancyId,
              serviceName,
              filter: effectiveFilter ?? null,
              count: relevant.length,
              limits: relevant.map((i) => ({
                name: i.name,
                scopeType: i.scopeType,
                availabilityDomain: i.availabilityDomain ?? null,
                value: i.value,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 2. Usage & Cost Summary (oci-usageapi — auto-targets home region when region omitted)
  server.registerTool(
    "oci_get_usage_cost",
    {
      title: "Get OCI Usage & Cost Summary",
      description:
        "Query OCI Usage API for month-to-date (or custom date range) spending grouped by service, compartment, region, or SKU. Auto-resolves the tenancy home region when `region` is omitted.",
      inputSchema: {
        startDate: z
          .string()
          .optional()
          .describe("UTC start date in YYYY-MM-DD format (defaults to first day of current UTC month)"),
        endDate: z
          .string()
          .optional()
          .describe("UTC end date (exclusive) in YYYY-MM-DD format (defaults to tomorrow UTC)"),
        groupBy: z
          .enum(["service", "compartmentName", "region", "skuName"])
          .default("service")
          .describe("Dimension to group cost totals by"),
        granularity: z
          .enum(["DAILY", "MONTHLY"])
          .default("MONTHLY")
          .describe("Aggregation granularity (DAILY also returns per-day series)"),
        region: z.string().optional().describe("Override OCI region (auto-resolves home region if omitted)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ startDate, endDate, groupBy, granularity, region }) => {
      try {
        const ctx = await getContext();
        const tenantId = resolveTenancyId(ctx);
        const now = new Date();
        const timeUsageStarted = startDate
          ? parseStrictIsoDate(startDate, "startDate")
          : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
        const timeUsageEnded = endDate
          ? parseStrictIsoDate(endDate, "endDate")
          : new Date(toUtcDayStart(now).getTime() + 24 * 60 * 60 * 1000);

        if (timeUsageStarted >= timeUsageEnded) {
          throw new Error(
            `startDate (${timeUsageStarted.toISOString().slice(0, 10)}) must be earlier than endDate (${timeUsageEnded.toISOString().slice(0, 10)}).`,
          );
        }

        // OCI Usage API serves from the tenancy's home region
        let targetRegion = region?.trim();
        if (!targetRegion) {
          targetRegion = await withClients(
            [
              configureClientRegion(
                new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }),
                ctx,
              ),
            ] as const,
            async (idClient) => {
              try {
                const subs = await idClient.listRegionSubscriptions({ tenancyId: tenantId });
                return subs.items.find((r) => r.isHomeRegion)?.regionName || ctx.regionId;
              } catch {
                return ctx.regionId;
              }
            },
          );
        }

        return await withClients(
          [
            configureClientRegion(
              new usageapi.UsageapiClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              targetRegion,
            ),
          ] as const,
          async (usageClient) => {
            const res = await usageClient.requestSummarizedUsages({
              requestSummarizedUsagesDetails: {
                tenantId,
                timeUsageStarted,
                timeUsageEnded,
                granularity:
                  granularity === "DAILY"
                    ? usageapi.models.RequestSummarizedUsagesDetails.Granularity.Daily
                    : usageapi.models.RequestSummarizedUsagesDetails.Granularity.Monthly,
                queryType: usageapi.models.RequestSummarizedUsagesDetails.QueryType.Cost,
                isAggregateByTime: granularity === "MONTHLY",
                groupBy: [groupBy],
              },
            });

            const items = res.usageAggregation.items ?? [];
            const grouped = new Map<string, { amount: number; currency: string | null }>();
            const dailySeries: Array<Record<string, unknown>> = [];
            let totalAmount = 0;
            let currency: string | null = null;

            for (const item of items) {
              const amount = item.computedAmount ?? 0;
              totalAmount += amount;
              if (!currency && item.currency) currency = item.currency;
              const key =
                (groupBy === "service"
                  ? item.service
                  : groupBy === "compartmentName"
                    ? item.compartmentName
                    : groupBy === "region"
                      ? item.region
                      : item.skuName) || "Other";
              const prev = grouped.get(key) ?? { amount: 0, currency: item.currency ?? null };
              prev.amount += amount;
              if (!prev.currency && item.currency) prev.currency = item.currency;
              grouped.set(key, prev);

              if (granularity === "DAILY" && amount !== 0) {
                dailySeries.push({
                  date: item.timeUsageStarted
                    ? new Date(item.timeUsageStarted).toISOString().slice(0, 10)
                    : null,
                  [groupBy]: key,
                  amount: Number(amount.toFixed(4)),
                  currency: item.currency ?? currency,
                });
              }
            }

            const breakdown = [...grouped.entries()]
              .map(([name, info]) => ({
                [groupBy]: name,
                amount: Number(info.amount.toFixed(4)),
                currency: info.currency ?? currency,
              }))
              .sort((a, b) => b.amount - a.amount);

            return okJson({
              tenantId,
              region: targetRegion ?? null,
              startDate: timeUsageStarted.toISOString(),
              endDate: timeUsageEnded.toISOString(),
              granularity,
              groupBy,
              currency,
              totalComputedAmount: Number(totalAmount.toFixed(4)),
              breakdown,
              ...(granularity === "DAILY" ? { dailySeries } : {}),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 3. One-Call Always Free Compliance Audit
  server.registerTool(
    "oci_always_free_audit",
    {
      title: "Audit OCI Always Free Compliance",
      description:
        "Audit active compute shapes (A1.Flex <= 4 OCPU / 24 GB, E2.1.Micro <= 2), boot+block storage (<= 200 GB & <= 10 VPUs/GB), volume backups (<= 5), custom images, Object Storage size (<= 20 GB), Reserved Public IPs, Vault types (DEFAULT vs VIRTUAL_PRIVATE), Load Balancers, and Autonomous Databases against OCI Always Free limits.",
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
              new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
            configureClientRegion(
              new core.BlockstorageClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
            configureClientRegion(
              new core.VirtualNetworkClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
            configureClientRegion(
              new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
            configureClientRegion(
              new objectstorage.ObjectStorageClient({
                authenticationDetailsProvider: ctx.provider,
              }),
              ctx,
              region,
            ),
            configureClientRegion(
              new kms.KmsVaultClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
            configureClientRegion(
              new loadbalancer.LoadBalancerClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
            configureClientRegion(
              new database.DatabaseClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (
            computeClient,
            bsClient,
            vnetClient,
            idClient,
            osClient,
            kmsClient,
            lbClient,
            dbClient,
          ) => {
            const warnings: string[] = [];

            const collectCustomImages = async (): Promise<core.models.Image[]> => {
              const found: core.models.Image[] = [];
              let nextPage: string | undefined;
              for (let pageIdx = 0; pageIdx < 5; pageIdx++) {
                const res = await computeClient.listImages({
                  compartmentId: targetCompartment,
                  sortBy: core.requests.ListImagesRequest.SortBy.Timecreated,
                  sortOrder: core.requests.ListImagesRequest.SortOrder.Desc,
                  limit: 100,
                  page: nextPage,
                });
                found.push(
                  ...res.items.filter(
                    (img) =>
                      img.compartmentId === targetCompartment && img.lifecycleState !== "DELETED",
                  ),
                );
                if (!res.opcNextPage) break;
                nextPage = res.opcNextPage;
              }
              return found;
            };

            const [
              instancesRes,
              blockVolsRes,
              blockBackupsRes,
              bootBackupsRes,
              reservedIpsRes,
              adsRes,
              customImages,
              vaultsRes,
              lbsRes,
              adbsRes,
            ] = await Promise.all([
              computeClient.listInstances({ compartmentId: targetCompartment, limit: 100 }),
              bsClient.listVolumes({ compartmentId: targetCompartment, limit: 100 }),
              bsClient
                .listVolumeBackups({ compartmentId: targetCompartment, limit: 100 })
                .catch((err) => {
                  warnings.push(
                    `Block volume backup check skipped: ${err instanceof Error ? err.message : String(err)}`,
                  );
                  return { items: [] as core.models.VolumeBackup[] };
                }),
              bsClient
                .listBootVolumeBackups({ compartmentId: targetCompartment, limit: 100 })
                .catch((err) => {
                  warnings.push(
                    `Boot volume backup check skipped: ${err instanceof Error ? err.message : String(err)}`,
                  );
                  return { items: [] as core.models.BootVolumeBackup[] };
                }),
              vnetClient
                .listPublicIps({
                  compartmentId: targetCompartment,
                  scope: core.requests.ListPublicIpsRequest.Scope.Region,
                })
                .catch((err) => {
                  warnings.push(
                    `Reserved Public IP check skipped: ${err instanceof Error ? err.message : String(err)}`,
                  );
                  return { items: [] as core.models.PublicIp[] };
                }),
              idClient.listAvailabilityDomains({ compartmentId: tenancyId }),
              collectCustomImages().catch((err) => {
                warnings.push(
                  `Custom image check skipped: ${err instanceof Error ? err.message : String(err)}`,
                );
                return [] as core.models.Image[];
              }),
              kmsClient.listVaults({ compartmentId: targetCompartment }).catch((err) => {
                warnings.push(`Vault check skipped: ${err instanceof Error ? err.message : String(err)}`);
                return { items: [] as kms.models.VaultSummary[] };
              }),
              lbClient.listLoadBalancers({ compartmentId: targetCompartment }).catch((err) => {
                warnings.push(`Load Balancer check skipped: ${err instanceof Error ? err.message : String(err)}`);
                return { items: [] as loadbalancer.models.LoadBalancer[] };
              }),
              dbClient.listAutonomousDatabases({ compartmentId: targetCompartment }).catch((err) => {
                warnings.push(`Autonomous DB check skipped: ${err instanceof Error ? err.message : String(err)}`);
                return { items: [] as database.models.AutonomousDatabaseSummary[] };
              }),
            ]);

            // Compute audit
            const activeInstances = instancesRes.items.filter(
              (i) => i.lifecycleState !== "TERMINATED" && i.lifecycleState !== "TERMINATING",
            );
            let a1Ocpus = 0;
            let a1MemoryGb = 0;
            let e2MicroCount = 0;
            const nonFreeShapes: Array<{ name?: string; shape?: string; state?: string }> = [];

            for (const inst of activeInstances) {
              if (inst.shape === "VM.Standard.A1.Flex") {
                a1Ocpus += inst.shapeConfig?.ocpus ?? 0;
                a1MemoryGb += inst.shapeConfig?.memoryInGBs ?? 0;
              } else if (inst.shape === "VM.Standard.E2.1.Micro") {
                e2MicroCount += 1;
              } else {
                nonFreeShapes.push({
                  name: inst.displayName,
                  shape: inst.shape,
                  state: inst.lifecycleState,
                });
              }
            }

            // Boot + Block storage audit
            const bootVols = (
              await Promise.all(
                adsRes.items.map((ad) =>
                  bsClient
                    .listBootVolumes({
                      compartmentId: targetCompartment,
                      availabilityDomain: ad.name!,
                    })
                    .then((r) => r.items)
                    .catch(() => []),
                ),
              )
            )
              .flat()
              .filter((v) => v.lifecycleState !== "TERMINATED");
            const activeBlocks = blockVolsRes.items.filter((v) => v.lifecycleState !== "TERMINATED");
            const totalStorageGb =
              bootVols.reduce((sum, v) => sum + (v.sizeInGBs ?? 0), 0) +
              activeBlocks.reduce((sum, v) => sum + (v.sizeInGBs ?? 0), 0);
            const highVpuVols = [...bootVols, ...activeBlocks].filter((v) => (v.vpusPerGB ?? 10) > 10);

            // Volume backups audit (Always Free includes 5 volume backups)
            const activeBlockBackups = blockBackupsRes.items.filter(
              (b) => b.lifecycleState !== "TERMINATED" && b.lifecycleState !== "TERMINATING",
            );
            const activeBootBackups = bootBackupsRes.items.filter(
              (b) => b.lifecycleState !== "TERMINATED" && b.lifecycleState !== "TERMINATING",
            );
            const totalVolumeBackups = activeBlockBackups.length + activeBootBackups.length;

            // Reserved Public IPs audit
            const activeReservedIps = reservedIpsRes.items.filter(
              (ip) => ip.lifetime === "RESERVED" && ip.lifecycleState !== "TERMINATED",
            );
            const unassignedReservedIps = activeReservedIps.filter((ip) => !ip.assignedEntityId);

            // Custom images audit
            const customImagesBillableGb = customImages.reduce(
              (sum, img) => sum + (img.billableSizeInGBs ?? 0),
              0,
            );

            // Object storage audit (approximate size across compartment buckets)
            let objectStorageTotalGb: number | null = null;
            let bucketCount = 0;
            try {
              const namespace =
                ctx.namespace ||
                (await osClient.getNamespace({ compartmentId: tenancyId })).value;
              const buckets = await osClient.listBuckets({
                namespaceName: namespace,
                compartmentId: targetCompartment,
              });
              bucketCount = buckets.items.length;
              const sizes = await mapWithConcurrency(buckets.items, 6, async (b) => {
                const detail = await osClient.getBucket({
                  namespaceName: namespace,
                  bucketName: b.name,
                  fields: [objectstorage.requests.GetBucketRequest.Fields.ApproximateSize],
                });
                return detail.bucket.approximateSize ?? 0;
              });
              const totalBytes = sizes.reduce((acc, s) => acc + s, 0);
              objectStorageTotalGb = Number((totalBytes / 1024 ** 3).toFixed(3));
            } catch (err) {
              warnings.push(`Object Storage size check skipped: ${err instanceof Error ? err.message : String(err)}`);
            }

            // Vault audit
            const activeVaults = vaultsRes.items.filter(
              (v) => v.lifecycleState !== "DELETED" && v.lifecycleState !== "PENDING_DELETION",
            );
            const paidVaults = activeVaults.filter((v) => v.vaultType !== "DEFAULT");

            // Load Balancer audit
            const activeLbs = lbsRes.items.filter(
              (lb) =>
                lb.lifecycleState !== loadbalancer.models.LoadBalancer.LifecycleState.Deleted &&
                lb.lifecycleState !== loadbalancer.models.LoadBalancer.LifecycleState.Deleting,
            );
            const paidLbs = activeLbs.filter(
              (lb) =>
                lb.shapeName !== "flexible" ||
                (lb.shapeDetails?.maximumBandwidthInMbps ?? 10) > 10,
            );

            // Autonomous Database audit
            const activeAdbs = adbsRes.items.filter((db) => db.lifecycleState !== "TERMINATED");
            const paidAdbs = activeAdbs.filter((db) => !db.isFreeTier);

            const auditEval = evaluateAlwaysFreeAudit({
              a1Ocpus,
              a1MemoryGb,
              e2MicroCount,
              nonFreeShapes,
              totalStorageGb,
              highVpuVolumes: highVpuVols,
              totalVolumeBackups,
              unassignedReservedIps,
              customImageCount: customImages.length,
              customImagesBillableGb,
              objectStorageTotalGb,
              paidVaultNames: paidVaults.map((v) => v.displayName),
              activeLbCount: activeLbs.length,
              paidLbCount: paidLbs.length,
              paidAdbNames: paidAdbs.map((d) => d.displayName ?? d.dbName ?? d.id),
            });
            warnings.push(...auditEval.warnings);

            return okJson({
              compartmentId: targetCompartment,
              region: region?.trim() || ctx.regionId || null,
              withinAlwaysFree: auditEval.withinAlwaysFree,
              findings: auditEval.findings,
              warnings,
              summary: {
                compute: {
                  activeInstances: activeInstances.length,
                  a1FlexOcpus: a1Ocpus,
                  a1FlexOcpusLimit: 4,
                  a1FlexMemoryGb: a1MemoryGb,
                  a1FlexMemoryGbLimit: 24,
                  e2MicroCount,
                  e2MicroLimit: 2,
                  nonFreeShapes,
                },
                blockStorage: {
                  bootVolumes: bootVols.length,
                  blockVolumes: activeBlocks.length,
                  totalActiveGb: totalStorageGb,
                  alwaysFreeLimitGb: 200,
                },
                volumeBackups: {
                  blockBackups: activeBlockBackups.length,
                  bootBackups: activeBootBackups.length,
                  totalBackups: totalVolumeBackups,
                  alwaysFreeLimit: 5,
                },
                reservedPublicIps: {
                  total: activeReservedIps.length,
                  unassigned: unassignedReservedIps.length,
                },
                customImages: {
                  count: customImages.length,
                  billableGb: customImagesBillableGb,
                },
                objectStorage: {
                  buckets: bucketCount,
                  approximateTotalGb: objectStorageTotalGb,
                  alwaysFreeLimitGb: 20,
                },
                vaults: {
                  activeCount: activeVaults.length,
                  virtualPrivateCount: paidVaults.length,
                },
                loadBalancers: {
                  activeCount: activeLbs.length,
                },
                autonomousDatabases: {
                  activeCount: activeAdbs.length,
                  freeTierCount: activeAdbs.filter((d) => d.isFreeTier).length,
                  paidCount: paidAdbs.length,
                },
              },
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );
}
