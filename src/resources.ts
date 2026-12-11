import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as core from "oci-core";
import * as identity from "oci-identity";
import { configureClientRegion, resolveCompartmentId } from "./auth.js";
import { resolveTenancyId, withClients, type ContextAccessor } from "./clients.js";
import type { OciToolset } from "./toolsets.js";

export function registerOciResources(
  server: McpServer,
  getContext: ContextAccessor,
  enabledToolsets: ReadonlySet<OciToolset>,
): void {
  server.registerResource(
    "oci-context",
    "oci://context",
    {
      title: "Active OCI Auth & Safety Context",
      description:
        "Active OCI authentication mode, region, tenancy/default compartment OCID, enabled toolsets, and mutation safety mode.",
      mimeType: "application/json",
    },
    async (uri) => {
      const ctx = await getContext();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                authMode: ctx.authMode,
                region: ctx.regionId ?? null,
                tenancyId: ctx.tenancyId ?? null,
                defaultCompartmentId: ctx.defaultCompartmentId ?? null,
                namespace: ctx.namespace ?? null,
                allowMutations: ctx.allowMutations,
                enabledToolsets: [...enabledToolsets],
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  if (enabledToolsets.has("core")) {
    server.registerResource(
      "oci-compartments",
      "oci://compartments",
      {
        title: "OCI Compartments",
        description: "Active OCI compartments accessible in the authenticated tenancy.",
        mimeType: "application/json",
      },
      async (uri) => {
        const ctx = await getContext();
        const tenancyId = resolveTenancyId(ctx);
        const isRoot = Boolean(ctx.tenancyId && tenancyId === ctx.tenancyId);
        const data = await withClients(
          [
            configureClientRegion(
              new identity.IdentityClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
            ),
          ] as const,
          async (idClient) => {
            const res = await idClient.listCompartments({
              compartmentId: tenancyId,
              compartmentIdInSubtree: isRoot,
              accessLevel: identity.requests.ListCompartmentsRequest.AccessLevel.Accessible,
              lifecycleState: identity.models.Compartment.LifecycleState.Active,
              limit: 100,
            });
            return {
              tenancyId,
              count: res.items.length,
              compartments: res.items.map((c) => ({
                id: c.id,
                name: c.name,
                description: c.description,
                compartmentId: c.compartmentId,
                lifecycleState: c.lifecycleState,
              })),
            };
          },
        );
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(data, null, 2),
            },
          ],
        };
      },
    );
  }

  if (enabledToolsets.has("compute")) {
    server.registerResource(
      "oci-instances",
      "oci://instances",
      {
        title: "OCI Compute Instances (Default Compartment)",
        description: "Live summary of compute instances in the active default compartment.",
        mimeType: "application/json",
      },
      async (uri) => {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx);
        const data = await withClients(
          [
            configureClientRegion(
              new core.ComputeClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
            ),
          ] as const,
          async (computeClient) => {
            const res = await computeClient.listInstances({
              compartmentId: targetCompartment,
              limit: 100,
            });
            return {
              compartmentId: targetCompartment,
              count: res.items.length,
              instances: res.items.map((i) => ({
                id: i.id,
                displayName: i.displayName,
                lifecycleState: i.lifecycleState,
                availabilityDomain: i.availabilityDomain,
                shape: i.shape,
                ocpus: i.shapeConfig?.ocpus ?? null,
                memoryInGBs: i.shapeConfig?.memoryInGBs ?? null,
              })),
            };
          },
        );
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(data, null, 2),
            },
          ],
        };
      },
    );
  }
}
