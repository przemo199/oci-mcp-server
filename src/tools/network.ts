import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as core from "oci-core";
import * as dns from "oci-dns";
import * as identity from "oci-identity";
import * as loadbalancer from "oci-loadbalancer";
import * as networkloadbalancer from "oci-networkloadbalancer";
import { z } from "zod";
import { configureClientRegion, resolveCompartmentId } from "../auth.js";
import {
  errResult,
  mapWithConcurrency,
  okJson,
  paginationSchema,
  resolveTenancyId,
  withClients,
  type ContextAccessor,
} from "../clients.js";

export function registerNetworkTools(
  server: McpServer,
  getContext: ContextAccessor,
): void {
  // 1. Complete VCN / Subnet / NSG / Security List / Route Table / Gateway Topology
  server.registerTool(
    "oci_list_network",
    {
      title: "List OCI Network Topology (VCNs, Subnets, NSGs, Security Lists, Routes)",
      description:
        "Inspect VCNs, subnets, Network Security Group rules, Security Lists, Route Tables, Internet Gateways, and NAT Gateways in a compartment.",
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
        return await withClients(
          [
            configureClientRegion(
              new core.VirtualNetworkClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (vnetClient) => {
            const [vcns, subnets, nsgs, secLists, routeTables, igws, natGws] = await Promise.all([
              vnetClient.listVcns({ compartmentId: targetCompartment }),
              vnetClient.listSubnets({ compartmentId: targetCompartment }),
              vnetClient.listNetworkSecurityGroups({ compartmentId: targetCompartment }),
              vnetClient.listSecurityLists({ compartmentId: targetCompartment }),
              vnetClient.listRouteTables({ compartmentId: targetCompartment }),
              vnetClient.listInternetGateways({ compartmentId: targetCompartment }),
              vnetClient.listNatGateways({ compartmentId: targetCompartment }),
            ]);

            const nsgDetails = await mapWithConcurrency(nsgs.items, 6, async (nsg) => {
              const rules = await vnetClient.listNetworkSecurityGroupSecurityRules({
                networkSecurityGroupId: nsg.id,
              });
              return {
                id: nsg.id,
                displayName: nsg.displayName,
                vcnId: nsg.vcnId,
                rules: rules.items.map((r) => ({
                  direction: r.direction,
                  protocol: r.protocol,
                  source: r.source,
                  destination: r.destination,
                  icmpOptions: r.icmpOptions,
                  tcpOptions: r.tcpOptions,
                  udpOptions: r.udpOptions,
                  description: r.description,
                })),
              };
            });

            return okJson({
              compartmentId: targetCompartment,
              vcns: vcns.items.map((v) => ({
                id: v.id,
                displayName: v.displayName,
                cidrBlocks: v.cidrBlocks,
                lifecycleState: v.lifecycleState,
              })),
              subnets: subnets.items.map((s) => ({
                id: s.id,
                displayName: s.displayName,
                vcnId: s.vcnId,
                cidrBlock: s.cidrBlock,
                prohibitPublicIpOnVnic: s.prohibitPublicIpOnVnic,
                routeTableId: s.routeTableId,
                securityListIds: s.securityListIds ?? [],
              })),
              networkSecurityGroups: nsgDetails,
              securityLists: secLists.items.map((sl) => ({
                id: sl.id,
                displayName: sl.displayName,
                vcnId: sl.vcnId,
                ingressSecurityRules: sl.ingressSecurityRules ?? [],
                egressSecurityRules: sl.egressSecurityRules ?? [],
              })),
              routeTables: routeTables.items.map((rt) => ({
                id: rt.id,
                displayName: rt.displayName,
                vcnId: rt.vcnId,
                routeRules: rt.routeRules ?? [],
              })),
              internetGateways: igws.items.map((gw) => ({
                id: gw.id,
                displayName: gw.displayName,
                vcnId: gw.vcnId,
                isEnabled: gw.isEnabled,
                lifecycleState: gw.lifecycleState,
              })),
              natGateways: natGws.items.map((ngw) => ({
                id: ngw.id,
                displayName: ngw.displayName,
                vcnId: ngw.vcnId,
                natIp: ngw.natIp,
                blockTraffic: ngw.blockTraffic,
                lifecycleState: ngw.lifecycleState,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 2. List Public IPs (Reserved + Ephemeral)
  server.registerTool(
    "oci_list_public_ips",
    {
      title: "List OCI Public IPs (Reserved & Ephemeral)",
      description:
        "List Reserved Public IPs (regional) and Ephemeral Public IPs across Availability Domains in a compartment, showing assignment status.",
      inputSchema: {
        compartmentId: z.string().optional(),
        includeEphemeral: z
          .boolean()
          .default(true)
          .describe("Also list AD-scoped ephemeral public IPs"),
        region: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, includeEphemeral, region }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        const tenancyId = resolveTenancyId(ctx, targetCompartment);
        return await withClients(
          [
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
          ] as const,
          async (vnetClient, idClient) => {
            const regionalRes = await vnetClient.listPublicIps({
              compartmentId: targetCompartment,
              scope: core.requests.ListPublicIpsRequest.Scope.Region,
            });

            let ephemeralItems: core.models.PublicIp[] = [];
            if (includeEphemeral) {
              const ads = await idClient.listAvailabilityDomains({ compartmentId: tenancyId });
              const perAd = await Promise.all(
                ads.items.map((ad) =>
                  vnetClient
                    .listPublicIps({
                      compartmentId: targetCompartment,
                      scope: core.requests.ListPublicIpsRequest.Scope.AvailabilityDomain,
                      availabilityDomain: ad.name!,
                    })
                    .then((r) => r.items)
                    .catch(() => []),
                ),
              );
              ephemeralItems = perAd.flat();
            }

            const mapIp = (ip: core.models.PublicIp) => ({
              id: ip.id,
              displayName: ip.displayName,
              ipAddress: ip.ipAddress,
              lifetime: ip.lifetime,
              scope: ip.scope,
              availabilityDomain: ip.availabilityDomain ?? null,
              assignedEntityId: ip.assignedEntityId ?? null,
              assignedEntityType: ip.assignedEntityType ?? null,
              lifecycleState: ip.lifecycleState,
            });

            return okJson({
              compartmentId: targetCompartment,
              regionalPublicIps: regionalRes.items.map(mapIp),
              ephemeralPublicIps: ephemeralItems.map(mapIp),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 3. List Load Balancers & Network Load Balancers
  server.registerTool(
    "oci_list_load_balancers",
    {
      title: "List OCI Load Balancers & Network Load Balancers",
      description:
        "List classic/flexible Load Balancers (L7) and Network Load Balancers (L4) in a compartment, including shapes, IP addresses, and lifecycle states.",
      inputSchema: {
        compartmentId: z.string().optional(),
        type: z
          .enum(["all", "lb", "nlb"])
          .default("all")
          .describe("Query both (all), only L7 Load Balancers (lb), or only L4 Network Load Balancers (nlb). Specify lb or nlb when passing `page`."),
        region: z.string().optional(),
        ...paginationSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, type, region, limit, page }) => {
      try {
        if (page && type === "all") {
          throw new Error(
            'Pass type="lb" or type="nlb" when using pagination cursor `page` so the cursor is only sent to the matching OCI API.',
          );
        }
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        return await withClients(
          [
            configureClientRegion(
              new loadbalancer.LoadBalancerClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
            configureClientRegion(
              new networkloadbalancer.NetworkLoadBalancerClient({
                authenticationDetailsProvider: ctx.provider,
              }),
              ctx,
              region,
            ),
          ] as const,
          async (lbClient, nlbClient) => {
            const [lbs, nlbs] = await Promise.all([
              type === "nlb"
                ? Promise.resolve({ items: [] as loadbalancer.models.LoadBalancer[], opcNextPage: undefined })
                : lbClient.listLoadBalancers({
                    compartmentId: targetCompartment,
                    limit: limit ?? 50,
                    page: type === "lb" ? page : undefined,
                  }),
              type === "lb"
                ? Promise.resolve({
                    networkLoadBalancerCollection: {
                      items: [] as networkloadbalancer.models.NetworkLoadBalancerSummary[],
                    },
                    opcNextPage: undefined,
                  })
                : nlbClient
                    .listNetworkLoadBalancers({
                      compartmentId: targetCompartment,
                      limit: limit ?? 50,
                      page: type === "nlb" ? page : undefined,
                    })
                    .catch(() => ({
                      networkLoadBalancerCollection: {
                        items: [] as networkloadbalancer.models.NetworkLoadBalancerSummary[],
                      },
                      opcNextPage: undefined,
                    })),
            ]);

            return okJson({
              compartmentId: targetCompartment,
              type,
              lbNextPage: lbs.opcNextPage ?? null,
              nlbNextPage: nlbs.opcNextPage ?? null,
              loadBalancers: lbs.items.map((lb) => ({
                id: lb.id,
                displayName: lb.displayName,
                shapeName: lb.shapeName,
                shapeDetails: lb.shapeDetails ?? null,
                isPrivate: lb.isPrivate,
                ipAddresses: lb.ipAddresses ?? [],
                lifecycleState: lb.lifecycleState,
              })),
              networkLoadBalancers: (nlbs.networkLoadBalancerCollection?.items ?? []).map((nlb) => ({
                id: nlb.id,
                displayName: nlb.displayName,
                isPrivate: nlb.isPrivate,
                ipAddresses: nlb.ipAddresses ?? [],
                lifecycleState: nlb.lifecycleState,
              })),
            });
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 4. List OCI DNS Zones & Optional Zone Records
  server.registerTool(
    "oci_list_dns_zones",
    {
      title: "List OCI DNS Zones & Records",
      description:
        "List OCI DNS zones in a compartment, or fetch DNS records inside a specific zoneNameOrId (with optional domain/rtype filters and pagination).",
      inputSchema: {
        compartmentId: z.string().optional(),
        zoneNameOrId: z
          .string()
          .optional()
          .describe("Optional zone name or OCID to list records inside"),
        domain: z.string().optional().describe("Optional exact domain filter when listing zone records"),
        rtype: z.string().optional().describe("Optional record type filter (A, AAAA, CNAME, TXT, MX, etc.)"),
        region: z.string().optional(),
        ...paginationSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ compartmentId, zoneNameOrId, domain, rtype, region, limit, page }) => {
      try {
        const ctx = await getContext();
        const targetCompartment = resolveCompartmentId(ctx, compartmentId);
        return await withClients(
          [
            configureClientRegion(
              new dns.DnsClient({ authenticationDetailsProvider: ctx.provider }),
              ctx,
              region,
            ),
          ] as const,
          async (dnsClient) => {
            if (zoneNameOrId?.trim()) {
              const recRes = await dnsClient.getZoneRecords({
                zoneNameOrId: zoneNameOrId.trim(),
                domain,
                rtype,
                limit: limit ?? 100,
                page,
              });
              const items = recRes.recordCollection.items ?? [];
              return okJson({
                zoneNameOrId: zoneNameOrId.trim(),
                count: items.length,
                nextPage: recRes.opcNextPage ?? null,
                records: items.map((r) => ({
                  domain: r.domain,
                  rtype: r.rtype,
                  ttl: r.ttl,
                  rdata: r.rdata,
                  isProtected: r.isProtected ?? false,
                })),
              });
            }

            const zonesRes = await dnsClient.listZones({
              compartmentId: targetCompartment,
              limit: limit ?? 100,
              page,
            });
            return okJson({
              compartmentId: targetCompartment,
              count: zonesRes.items.length,
              nextPage: zonesRes.opcNextPage ?? null,
              zones: zonesRes.items.map((zItem) => ({
                id: zItem.id,
                name: zItem.name,
                zoneType: zItem.zoneType,
                scope: zItem.scope,
                isProtected: zItem.isProtected,
                lifecycleState: zItem.lifecycleState,
                viewId: zItem.viewId ?? null,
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
