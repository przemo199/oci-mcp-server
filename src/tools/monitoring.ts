import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as core from "oci-core";
import * as monitoring from "oci-monitoring";
import { z } from "zod";
import { configureClientRegion, resolveCompartmentId } from "../auth.js";
import {
  errResult,
  okJson,
  paginationSchema,
  withClients,
  type ContextAccessor,
} from "../clients.js";

const COMPUTE_METRICS = [
  "CpuUtilization",
  "MemoryUtilization",
  "NetworksBytesIn",
  "NetworksBytesOut",
  "DiskBytesRead",
  "DiskBytesWritten",
] as const;

type ComputeMetricName = (typeof COMPUTE_METRICS)[number];

function sanitizeOcidForMql(ocid: string): string {
  const trimmed = ocid.trim();
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new Error(`Invalid instanceId for MQL query: "${ocid}".`);
  }
  return trimmed;
}

export function summarizeMetricPoints(
  dataPoints: ReadonlyArray<{ timestamp?: Date; value?: number }>,
) {
  const values = dataPoints
    .map((p) => p.value)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (values.length === 0) {
    return { samples: 0, min: null, avg: null, max: null, latest: null };
  }
  const sum = values.reduce((acc, v) => acc + v, 0);
  const latestValid = [...dataPoints]
    .reverse()
    .find((p) => typeof p.value === "number" && Number.isFinite(p.value));
  return {
    samples: values.length,
    min: Number(Math.min(...values).toFixed(2)),
    avg: Number((sum / values.length).toFixed(2)),
    max: Number(Math.max(...values).toFixed(2)),
    latest: latestValid?.value !== undefined ? Number(latestValid.value.toFixed(2)) : null,
    latestTimestamp: latestValid?.timestamp ?? null,
  };
}

export function registerMonitoringTools(
  server: McpServer,
  getContext: ContextAccessor,
): void {
  // 1. Instance Metrics (CPU, memory, network, disk)
  server.registerTool(
    "oci_get_instance_metrics",
    {
      title: "Get OCI Instance Monitoring Metrics",
      description:
        "Fetch summarized OCI Monitoring metrics (CPU, memory, network, disk I/O) for a compute instance over a recent time window without needing SSH.",
      inputSchema: {
        instanceId: z.string().min(1).describe("OCI Compute Instance OCID"),
        compartmentId: z
          .string()
          .optional()
          .describe("Compartment OCID (auto-resolved from instance if omitted)"),
        metrics: z
          .array(z.enum(COMPUTE_METRICS))
          .min(1)
          .default(["CpuUtilization", "MemoryUtilization", "NetworksBytesIn", "NetworksBytesOut"])
          .describe("Compute metrics to query from oci_computeagent"),
        windowMinutes: z
          .number()
          .int()
          .min(5)
          .max(7 * 24 * 60)
          .default(60)
          .describe("Lookback window in minutes (5 to 10080 / 7 days, defaults to 60)"),
        interval: z
          .enum(["1m", "5m", "15m", "1h"])
          .default("5m")
          .describe("MQL aggregation interval"),
        region: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ instanceId, compartmentId, metrics, windowMinutes, interval, region }) => {
      try {
        const ctx = await getContext();
        const safeInstanceId = sanitizeOcidForMql(instanceId);
        const endTime = new Date();
        const startTime = new Date(endTime.getTime() - windowMinutes * 60_000);

        return await withClients(
          [
            configureClientRegion(
              new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
            configureClientRegion(
              new monitoring.MonitoringClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (computeClient, monClient) => {
            const targetCompartment =
              compartmentId?.trim() ||
              (await computeClient.getInstance({ instanceId: safeInstanceId })).instance
                .compartmentId;

            const metricResults: Record<string, unknown> = {};
            await Promise.all(
              metrics.map(async (metricName: ComputeMetricName) => {
                try {
                  const res = await monClient.summarizeMetricsData({
                    compartmentId: targetCompartment,
                    summarizeMetricsDataDetails: {
                      namespace: "oci_computeagent",
                      query: `${metricName}[${interval}]{resourceId = "${safeInstanceId}"}.mean()`,
                      startTime,
                      endTime,
                    },
                  });
                  const points = res.items.flatMap((series) => series.aggregatedDatapoints ?? []);
                  metricResults[metricName] = summarizeMetricPoints(points);
                } catch (err) {
                  metricResults[metricName] = {
                    error: err instanceof Error ? err.message : String(err),
                  };
                }
              }),
            );

            return okJson({
              instanceId: safeInstanceId,
              compartmentId: targetCompartment,
              windowMinutes,
              interval,
              startTime: startTime.toISOString(),
              endTime: endTime.toISOString(),
              metrics: metricResults,
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 2. List Monitoring Alarms & Firing Status
  server.registerTool(
    "oci_list_alarms",
    {
      title: "List OCI Monitoring Alarms & Status",
      description:
        "List OCI Monitoring alarms and their current firing/OK status in a compartment.",
      inputSchema: {
        compartmentId: z.string().optional(),
        displayName: z.string().optional().describe("Optional exact alarm name filter"),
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
              new monitoring.MonitoringClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (monClient) => {
            const [alarmsRes, statusesRes] = await Promise.all([
              monClient.listAlarms({
                compartmentId: targetCompartment,
                displayName,
                limit: limit ?? 100,
                page,
              }),
              monClient
                .listAlarmsStatus({
                  compartmentId: targetCompartment,
                  displayName,
                  limit: limit ?? 100,
                })
                .catch(() => ({ items: [] as monitoring.models.AlarmStatusSummary[] })),
            ]);

            const statusById = new Map(statusesRes.items.map((s) => [s.id, s.status]));

            return okJson({
              compartmentId: targetCompartment,
              count: alarmsRes.items.length,
              nextPage: alarmsRes.opcNextPage ?? null,
              alarms: alarmsRes.items.map((a) => ({
                id: a.id,
                displayName: a.displayName,
                severity: a.severity,
                isEnabled: a.isEnabled,
                namespace: a.namespace,
                query: a.query,
                lifecycleState: a.lifecycleState,
                status: statusById.get(a.id) ?? "UNKNOWN",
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
