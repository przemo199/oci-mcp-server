import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as core from "oci-core";
import * as identity from "oci-identity";
import { z } from "zod";
import { configureClientRegion, resolveCompartmentId } from "../auth.js";
import {
  assertMutationAllowed,
  errResult,
  mapWithConcurrency,
  okJson,
  paginationSchema,
  resolveTenancyId,
  SAFE_INSTANCE_ACTIONS,
  withClients,
  type ContextAccessor,
} from "../clients.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function redactInstanceMetadata(
  metadata: Record<string, string> | undefined,
): Record<string, string> {
  const safeMetadata: Record<string, string> = {};
  for (const [k, v] of Object.entries(metadata ?? {})) {
    safeMetadata[k] =
      k === "ssh_authorized_keys" || k === "user_data" ? `<redacted:${v.length}chars>` : v;
  }
  return safeMetadata;
}

export function registerComputeTools(
  server: McpServer,
  getContext: ContextAccessor,
): void {
  // 1. List Compute Instances (with VNIC public/private IPs + pagination)
  server.registerTool(
    "oci_list_instances",
    {
      title: "List OCI Compute Instances",
      description:
        "List compute instances in a compartment including shape, OCPUs/RAM, lifecycle state, availability domain, and attached VNIC public/private IPs.",
      inputSchema: {
        compartmentId: z
          .string()
          .optional()
          .describe("OCI compartment OCID (defaults to OCI_COMPARTMENT_OCID)"),
        region: z.string().optional().describe("Override OCI region ID"),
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
              new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
            configureClientRegion(
              new core.VirtualNetworkClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (computeClient, vnetClient) => {
            const instancesRes = await computeClient.listInstances({
              compartmentId: targetCompartment,
              limit: limit ?? 50,
              page,
            });

            const results = await mapWithConcurrency(instancesRes.items, 6, async (inst) => {
              const vnicAtts = await computeClient.listVnicAttachments({
                compartmentId: targetCompartment,
                instanceId: inst.id,
              });
              const attached = vnicAtts.items.filter(
                (a) =>
                  a.vnicId &&
                  a.lifecycleState === core.models.VnicAttachment.LifecycleState.Attached,
              );
              const vnics = await mapWithConcurrency(attached, 4, async (a) => {
                const v = await vnetClient.getVnic({ vnicId: a.vnicId! });
                return {
                  id: v.vnic.id,
                  isPrimary: v.vnic.isPrimary,
                  publicIp: v.vnic.publicIp ?? null,
                  privateIp: v.vnic.privateIp ?? null,
                  nsgIds: v.vnic.nsgIds ?? [],
                };
              });
              return {
                id: inst.id,
                displayName: inst.displayName,
                lifecycleState: inst.lifecycleState,
                availabilityDomain: inst.availabilityDomain,
                shape: inst.shape,
                ocpus: inst.shapeConfig?.ocpus ?? null,
                memoryInGBs: inst.shapeConfig?.memoryInGBs ?? null,
                timeCreated: inst.timeCreated,
                vnics,
              };
            });

            return okJson({
              compartmentId: targetCompartment,
              count: results.length,
              nextPage: instancesRes.opcNextPage ?? null,
              instances: results,
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 2. Detailed Instance Inspection
  server.registerTool(
    "oci_get_instance_details",
    {
      title: "Get OCI Instance Details",
      description:
        "Inspect a single OCI compute instance: shape config, VNICs, attached block volumes, and non-secret metadata keys (ssh_authorized_keys and user_data are redacted).",
      inputSchema: {
        instanceId: z.string().min(1).describe("OCI Compute Instance OCID"),
        region: z.string().optional().describe("Override OCI region ID"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ instanceId, region }) => {
      try {
        const ctx = await getContext();
        return await withClients(
          [
            configureClientRegion(
              new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
            configureClientRegion(
              new core.VirtualNetworkClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (computeClient, vnetClient) => {
            const { instance } = await computeClient.getInstance({ instanceId });
            const compartmentId = instance.compartmentId;

            const [vnicAtts, volAtts] = await Promise.all([
              computeClient.listVnicAttachments({ compartmentId, instanceId }),
              computeClient.listVolumeAttachments({ compartmentId, instanceId }),
            ]);

            const vnics = await mapWithConcurrency(
              vnicAtts.items.filter((a) => a.vnicId),
              6,
              async (a) => {
                const { vnic } = await vnetClient.getVnic({ vnicId: a.vnicId! });
                return {
                  id: vnic.id,
                  displayName: vnic.displayName,
                  publicIp: vnic.publicIp ?? null,
                  privateIp: vnic.privateIp ?? null,
                  subnetId: vnic.subnetId,
                  nsgIds: vnic.nsgIds ?? [],
                };
              },
            );

            const safeMetadata = redactInstanceMetadata(instance.metadata);

            return okJson({
              id: instance.id,
              displayName: instance.displayName,
              lifecycleState: instance.lifecycleState,
              availabilityDomain: instance.availabilityDomain,
              faultDomain: instance.faultDomain,
              shape: instance.shape,
              shapeConfig: instance.shapeConfig,
              metadata: safeMetadata,
              vnics,
              volumeAttachments: volAtts.items.map((va) => ({
                id: va.id,
                displayName: va.displayName,
                volumeId: va.volumeId,
                device: va.device,
                attachmentType: va.attachmentType,
                lifecycleState: va.lifecycleState,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 3. Check Ampere A1.Flex Capacity across Availability Domains
  server.registerTool(
    "oci_check_a1_capacity",
    {
      title: "Check Ampere A1.Flex Capacity",
      description:
        "Query OCI Compute Capacity Reports across all Availability Domains in the region to see where VM.Standard.A1.Flex (or another shape) capacity is available.",
      inputSchema: {
        compartmentId: z.string().optional().describe("OCI compartment OCID"),
        shape: z.string().default("VM.Standard.A1.Flex").describe("Compute shape name"),
        ocpus: z.number().min(1).max(64).default(4).describe("Requested OCPUs"),
        memoryInGBs: z.number().min(1).max(512).default(24).describe("Requested RAM in GB"),
        region: z.string().optional().describe("Override OCI region ID"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, shape, ocpus, memoryInGBs, region }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        const tenancyId = resolveTenancyId(ctx, targetCompartment);

        return await withClients(
          [
            configureClientRegion(
              new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
            configureClientRegion(
              new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (idClient, computeClient) => {
            const ads = await idClient.listAvailabilityDomains({ compartmentId: tenancyId });
            const isFlexShape = shape.toLowerCase().includes(".flex");
            const reports = await Promise.all(
              ads.items.map(async (ad, index) => {
                try {
                  const res = await computeClient.createComputeCapacityReport({
                    createComputeCapacityReportDetails: {
                      compartmentId: targetCompartment,
                      availabilityDomain: ad.name!,
                      shapeAvailabilities: [
                        {
                          instanceShape: shape,
                          ...(isFlexShape
                            ? { instanceShapeConfig: { ocpus, memoryInGBs } }
                            : {}),
                        },
                      ],
                    },
                  });
                  return {
                    adIndex: index,
                    availabilityDomain: ad.name,
                    shapeAvailabilities: res.computeCapacityReport.shapeAvailabilities,
                  };
                } catch (err) {
                  return {
                    adIndex: index,
                    availabilityDomain: ad.name,
                    error: err instanceof Error ? err.message : String(err),
                  };
                }
              }),
            );

            return okJson({ shape, ocpus, memoryInGBs, reports });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 4. List Custom & Platform Compute Images
  server.registerTool(
    "oci_list_images",
    {
      title: "List OCI Compute Images",
      description:
        "List custom compute images in a compartment (or include platform images). Useful for auditing imported custom images and checking storage usage.",
      inputSchema: {
        compartmentId: z.string().optional().describe("OCI compartment OCID"),
        customOnly: z
          .boolean()
          .default(true)
          .describe("When true, return only user-created/imported custom images (filters out OCI platform images)"),
        operatingSystem: z.string().optional().describe("Optional OS filter (e.g. Canonical Ubuntu, Oracle Linux)"),
        shape: z.string().optional().describe("Optional compatible shape filter (e.g. VM.Standard.A1.Flex)"),
        region: z.string().optional().describe("Override OCI region ID"),
        ...paginationSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, customOnly, operatingSystem, shape, region, limit, page }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        return await withClients(
          [
            configureClientRegion(
              new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (computeClient) => {
            const targetLimit = limit ?? 100;
            const collected: core.models.Image[] = [];
            let currentPage = page;
            let nextPage: string | null = null;
            const maxPages = customOnly && !page ? 5 : 1;

            for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
              const res = await computeClient.listImages({
                compartmentId: targetCompartment,
                operatingSystem,
                shape,
                sortBy: core.requests.ListImagesRequest.SortBy.Timecreated,
                sortOrder: core.requests.ListImagesRequest.SortOrder.Desc,
                limit: targetLimit,
                page: currentPage,
              });
              const matching = customOnly
                ? res.items.filter((img) => img.compartmentId === targetCompartment)
                : res.items;
              collected.push(...matching);
              nextPage = res.opcNextPage ?? null;
              if (!nextPage || collected.length >= targetLimit) {
                break;
              }
              currentPage = nextPage;
            }

            const filtered = collected.slice(0, targetLimit);

            return okJson({
              compartmentId: targetCompartment,
              customOnly,
              count: filtered.length,
              nextPage,
              images: filtered.map((img) => ({
                id: img.id,
                displayName: img.displayName,
                compartmentId: img.compartmentId,
                operatingSystem: img.operatingSystem,
                operatingSystemVersion: img.operatingSystemVersion,
                launchMode: img.launchMode,
                sizeInMBs: img.sizeInMBs ?? null,
                billableSizeInGBs: img.billableSizeInGBs ?? null,
                lifecycleState: img.lifecycleState,
                timeCreated: img.timeCreated,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 5. Read Serial Console Boot Logs
  server.registerTool(
    "oci_get_console_history",
    {
      title: "Get OCI Instance Serial Console History",
      description:
        "Retrieve serial console boot logs for an OCI compute instance to debug kernel panics, cloud-init, or SSH startup issues. Reads the latest existing console history in read-only mode by default; pass capture=true and confirm=true (with OCI_MCP_ALLOW_MUTATIONS=true) to trigger a fresh capture.",
      inputSchema: {
        instanceId: z.string().min(1).describe("OCI Compute Instance OCID"),
        compartmentId: z.string().optional().describe("Compartment OCID (auto-resolved from instance if omitted)"),
        capture: z
          .boolean()
          .default(false)
          .describe("Trigger a fresh console history capture before reading (creates an OCI ConsoleHistory resource; requires OCI_MCP_ALLOW_MUTATIONS=true and confirm=true)"),
        confirm: z
          .boolean()
          .default(false)
          .describe("Required (confirm=true) when capture=true"),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Optional byte offset into console history (omit to return the tail of the log)"),
        maxBytes: z
          .number()
          .int()
          .min(1024)
          .max(65536)
          .default(16384)
          .describe("Maximum log bytes to return (1024-65536, defaults to 16384)"),
        region: z.string().optional().describe("Override OCI region ID"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ instanceId, compartmentId, capture, confirm, offset, maxBytes, region }) => {
      try {
        const ctx = await getContext();
        if (capture) {
          assertMutationAllowed(ctx.allowMutations, confirm, "CAPTURE_CONSOLE_HISTORY");
        }
        return await withClients(
          [
            configureClientRegion(
              new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (computeClient) => {
            const targetCompartment =
              compartmentId?.trim() ||
              (await computeClient.getInstance({ instanceId })).instance.compartmentId;

            let historyId: string | undefined;
            let timeCreated: Date | undefined;

            if (capture) {
              const cap = await computeClient.captureConsoleHistory({
                captureConsoleHistoryDetails: { instanceId },
              });
              historyId = cap.consoleHistory.id;
              timeCreated = cap.consoleHistory.timeCreated;

              let completed = false;
              for (let i = 0; i < 15; i++) {
                const status = await computeClient.getConsoleHistory({
                  instanceConsoleHistoryId: historyId,
                });
                const state = status.consoleHistory.lifecycleState;
                if (state === core.models.ConsoleHistory.LifecycleState.Succeeded) {
                  completed = true;
                  break;
                }
                if (state === core.models.ConsoleHistory.LifecycleState.Failed) {
                  throw new Error(`Console history capture ${historyId} failed.`);
                }
                await sleep(1000);
              }

              if (!completed) {
                return okJson({
                  instanceId,
                  consoleHistoryId: historyId,
                  status: "pending",
                  timeCreated: timeCreated ?? null,
                  note: "Console history capture is still in progress. Re-run with capture=false shortly to read it once completed.",
                });
              }
            } else {
              const list = await computeClient.listConsoleHistories({
                compartmentId: targetCompartment,
                instanceId,
                limit: 10,
              });
              const succeeded = list.items.find(
                (item) => item.lifecycleState === core.models.ConsoleHistory.LifecycleState.Succeeded,
              );
              if (!succeeded) {
                return okJson({
                  instanceId,
                  found: false,
                  note: "No completed console history capture found yet. Enable OCI_MCP_ALLOW_MUTATIONS=true and re-run with capture=true and confirm=true to capture serial boot output.",
                });
              }
              historyId = succeeded.id;
              timeCreated = succeeded.timeCreated;
            }

            const fetchLength = offset !== undefined ? maxBytes : Math.max(maxBytes, 65536);
            const contentRes = await computeClient.getConsoleHistoryContent({
              instanceConsoleHistoryId: historyId,
              offset,
              length: fetchLength,
            });
            const rawText = typeof contentRes.value === "string" ? contentRes.value : String(contentRes.value ?? "");
            const truncated = rawText.length > maxBytes;
            const trimmedText =
              offset !== undefined
                ? rawText.slice(0, maxBytes)
                : truncated
                  ? rawText.slice(rawText.length - maxBytes)
                  : rawText;

            return okJson({
              instanceId,
              consoleHistoryId: historyId,
              timeCreated: timeCreated ?? null,
              offset: offset ?? null,
              bytesReturned: trimmedText.length,
              truncated,
              content: trimmedText,
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 6. Guarded Safe Power Action (START / SOFTSTOP / SOFTRESET / RESET — NEVER TERMINATE)
  server.registerTool(
    "oci_instance_action",
    {
      title: "Power Action on OCI Instance (Guarded)",
      description:
        "Perform a non-destructive power action (START, SOFTSTOP, SOFTRESET, RESET) on an OCI compute instance. Blocked unless OCI_MCP_ALLOW_MUTATIONS=true and confirm=true. Termination is intentionally disallowed (use your IaC tool or OCI Console).",
      inputSchema: {
        instanceId: z.string().min(1).describe("OCI Compute Instance OCID"),
        action: z.enum(SAFE_INSTANCE_ACTIONS).describe("Power action to perform"),
        confirm: z.boolean().describe("Must be true to execute the power action"),
        region: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ instanceId, action, confirm, region }) => {
      try {
        const ctx = await getContext();
        assertMutationAllowed(ctx.allowMutations, confirm, action);

        return await withClients(
          [
            configureClientRegion(
              new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (computeClient) => {
            const res = await computeClient.instanceAction({
              instanceId,
              action,
            });

            return okJson({
              instanceId: res.instance.id,
              displayName: res.instance.displayName,
              action,
              lifecycleState: res.instance.lifecycleState,
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );
}
