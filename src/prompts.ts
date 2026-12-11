import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ALL_TOOLSETS, type OciToolset } from "./toolsets.js";

export function registerOciPrompts(
  server: McpServer,
  enabledToolsets: ReadonlySet<OciToolset> = new Set(ALL_TOOLSETS),
): void {
  if (enabledToolsets.has("cost")) {
    server.registerPrompt(
      "audit-always-free",
      {
        title: "Audit OCI Always Free Compliance & Spend",
        description:
          "Inspect all active OCI resources against Always Free limits and check month-to-date usage costs.",
        argsSchema: {
          compartmentId: z
            .string()
            .optional()
            .describe("Optional OCI compartment OCID (defaults to OCI_COMPARTMENT_OCID)"),
          region: z.string().optional().describe("Optional OCI region ID"),
        },
      },
      async ({ compartmentId, region }) => {
        const targetNote = [
          compartmentId ? `compartmentId="${compartmentId}"` : "the default compartment",
          region ? `in region "${region}"` : "in the active region",
        ].join(" ");

        return {
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: [
                  `Perform a complete OCI Always Free compliance and billing audit for ${targetNote}.`,
                  "Follow these steps:",
                  "1. Call `oci_whoami` (if available) to verify active context.",
                  "2. Call `oci_always_free_audit` to check Ampere A1.Flex OCPUs/RAM (<= 4 / 24 GB), E2.1.Micro count (<= 2), combined boot+block storage (<= 200 GB & <= 10 VPUs/GB), volume backups (<= 5), Reserved Public IPs, custom images, Object Storage (<= 20 GB), Vault types (DEFAULT vs VIRTUAL_PRIVATE), Load Balancers, and Autonomous Databases.",
                  "3. Call `oci_search_resources` (if available) with default query to catch any forgotten or cross-compartment resources.",
                  "4. Call `oci_get_usage_cost` (month-to-date) if Usage API access is available.",
                  "5. Present a concise pass/fail table highlighting any paid or over-limit items and recommended remediations.",
                ].join("\n"),
              },
            },
          ],
        };
      },
    );
  }

  if (enabledToolsets.has("compute") && enabledToolsets.has("network")) {
    server.registerPrompt(
      "diagnose-connectivity",
      {
        title: "Diagnose OCI Instance Network & Boot Connectivity",
        description:
          "Trace compute state, VNIC IPs, NSGs, Security Lists, Route Tables, and serial console boot logs for an unreachable instance.",
        argsSchema: {
          instanceId: z.string().min(1).describe("OCI Compute Instance OCID to diagnose"),
          region: z.string().optional().describe("Optional OCI region ID"),
        },
      },
      async ({ instanceId, region }) => ({
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Diagnose why OCI instance \`${instanceId}\`${region ? ` in region \`${region}\`` : ""} may be unreachable.`,
                "Follow these steps:",
                "1. Call `oci_get_instance_details` to inspect lifecycle state, VNIC public/private IPs, subnetId, and attached NSGs.",
                "2. Call `oci_list_network` to check matching NSG rules, subnet Security Lists, Route Tables (default 0.0.0.0/0 -> Internet Gateway), and Internet/NAT Gateway enabled state.",
                "3. Call `oci_list_public_ips` to verify whether any Reserved Public IP is assigned cleanly.",
                "4. Call `oci_get_console_history` (ask for confirmation before setting capture=true, confirm=true) to check for OS boot or sshd errors.",
                "5. Summarize the root cause and exact remediation steps.",
              ].join("\n"),
            },
          },
        ],
      }),
    );
  }

  if (enabledToolsets.has("compute") && enabledToolsets.has("cost")) {
    server.registerPrompt(
      "find-a1-capacity",
      {
        title: "Find Ampere A1.Flex Capacity & Check Quotas",
        description:
          "Inspect Ampere A1 tenancy limits and live capacity across all Availability Domains in a region.",
        argsSchema: {
          ocpus: z.string().optional().describe("Requested OCPUs (default 4)"),
          memoryInGBs: z.string().optional().describe("Requested memory in GB (default 24)"),
          region: z.string().optional().describe("Optional OCI region ID"),
        },
      },
      async ({ ocpus, memoryInGBs, region }) => ({
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Check OCI Ampere A1.Flex availability for ${ocpus ?? "4"} OCPUs / ${memoryInGBs ?? "24"} GB RAM${region ? ` in region "${region}"` : ""}.`,
                "Follow these steps:",
                "1. Call `oci_check_limits` for `serviceName=\"compute\"` to confirm remaining `standard-a1` core/memory limits.",
                "2. Call `oci_check_a1_capacity` across all Availability Domains for the requested shape and size.",
                "3. If full at the requested size, also check a smaller Always Free sizing (e.g. 2 OCPU / 12 GB).",
                "4. Recommend the best Availability Domain index and shape sizing.",
              ].join("\n"),
            },
          },
        ],
      }),
    );
  }
}
