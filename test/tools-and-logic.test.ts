import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type * as common from "oci-common";
import type * as OciMcpModule from "../dist/index.js";

function extractText(result: unknown): string {
  const rec = typeof result === "object" && result !== null ? (result as { content?: unknown }) : {};
  const items = Array.isArray(rec.content)
    ? (rec.content as Array<{ type?: string; text?: string }>)
    : [];
  return items.map((c) => c.text ?? "").join("\n");
}

async function assertSchemaRejected(
  promise: Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  try {
    const res = await promise;
    const isErr = typeof res === "object" && res !== null && (res as { isError?: unknown }).isError === true;
    assert.equal(isErr, true, `expected isError=true tool validation error, got: ${JSON.stringify(res)}`);
    assert.match(extractText(res), pattern);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    assert.match(msg, pattern);
  }
}

function makeMockContext(overrides: Partial<OciMcpModule.OciRuntimeContext> = {}): OciMcpModule.OciRuntimeContext {
  return {
    provider: {} as common.AuthenticationDetailsProvider,
    authMode: "EnvApiKey",
    regionId: "eu-frankfurt-1",
    tenancyId: "ocid1.tenancy.oc1..mocktenancy",
    defaultCompartmentId: "ocid1.compartment.oc1..mockcompartment",
    namespace: "mockns",
    allowMutations: false,
    ...overrides,
  };
}

async function createConnectedClient(
  mod: typeof OciMcpModule,
  options: OciMcpModule.CreateOciMcpServerOptions,
) {
  const server = mod.createOciMcpServer(options);
  const client = new Client({ name: "unit-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

describe("oci-mcp-server tool execution & guardrails (InMemoryTransport)", () => {
  let mod: typeof OciMcpModule;

  before(async () => {
    mod = (await import(new URL("../dist/index.js", import.meta.url).href)) as typeof OciMcpModule;
  });

  test("oci_whoami and oci://context return exact context JSON and handle auth errors cleanly", async () => {
    const conn = await createConnectedClient(mod, {
      toolsets: "core,cost",
      getContext: async () => makeMockContext({ allowMutations: false }),
    });
    try {
      const res = await conn.client.callTool({ name: "oci_whoami", arguments: {} });
      assert.notEqual(res.isError, true);
      const body = JSON.parse(extractText(res)) as Record<string, unknown>;
      assert.equal(body.authMode, "EnvApiKey");
      assert.equal(body.region, "eu-frankfurt-1");
      assert.equal(body.tenancyId, "ocid1.tenancy.oc1..mocktenancy");
      assert.equal(body.defaultCompartmentId, "ocid1.compartment.oc1..mockcompartment");
      assert.equal(body.namespace, "mockns");
      assert.equal(body.allowMutations, false);
      assert.deepEqual(body.enabledToolsets, ["core", "cost"]);

      const resource = await conn.client.readResource({ uri: "oci://context" });
      const first = resource.contents[0] as { text?: string } | undefined;
      const resJson = JSON.parse(first?.text ?? "{}") as Record<string, unknown>;
      assert.equal(resJson.authMode, "EnvApiKey");
      assert.deepEqual(resJson.enabledToolsets, ["core", "cost"]);
    } finally {
      await conn.close();
    }

    // Auth failure returns structured isError tool result instead of crashing transport
    const failing = await createConnectedClient(mod, {
      toolsets: "core",
      getContext: async () => {
        throw new Error("simulated auth failure");
      },
    });
    try {
      const errRes = await failing.client.callTool({ name: "oci_whoami", arguments: {} });
      assert.equal(errRes.isError, true);
      assert.match(extractText(errRes), /simulated auth failure/);
    } finally {
      await failing.close();
    }
  });

  test("all 5 mutating tool paths block read-only mode, missing confirm, and disallowed actions", async () => {
    const readOnlyConn = await createConnectedClient(mod, {
      getContext: async () => makeMockContext({ allowMutations: false }),
    });
    try {
      // 1. oci_instance_action blocked in read-only mode
      const instBlock = await readOnlyConn.client.callTool({
        name: "oci_instance_action",
        arguments: { instanceId: "ocid1.instance.oc1..test", action: "SOFTRESET", confirm: true },
      });
      assert.equal(instBlock.isError, true);
      assert.match(extractText(instBlock), /read-only mode/);

      // Zod rejects TERMINATE before handler runs
      await assertSchemaRejected(
        readOnlyConn.client.callTool({
          name: "oci_instance_action",
          arguments: { instanceId: "ocid1.instance.oc1..test", action: "TERMINATE", confirm: true },
        }),
        /validation|invalid|START|expected/i,
      );

      // 2. oci_autonomous_database_action blocked in read-only mode & TERMINATE rejected by schema
      const adbBlock = await readOnlyConn.client.callTool({
        name: "oci_autonomous_database_action",
        arguments: { autonomousDatabaseId: "ocid1.autonomousdatabase.oc1..test", action: "STOP", confirm: true },
      });
      assert.equal(adbBlock.isError, true);
      assert.match(extractText(adbBlock), /read-only mode/);

      await assertSchemaRejected(
        readOnlyConn.client.callTool({
          name: "oci_autonomous_database_action",
          arguments: { autonomousDatabaseId: "ocid1.autonomousdatabase.oc1..test", action: "TERMINATE", confirm: true },
        }),
        /validation|invalid|START|expected/i,
      );

      // 3. oci_create_volume_backup blocked in read-only mode
      const backupBlock = await readOnlyConn.client.callTool({
        name: "oci_create_volume_backup",
        arguments: { volumeType: "block", volumeId: "ocid1.volume.oc1..test", confirm: true },
      });
      assert.equal(backupBlock.isError, true);
      assert.match(extractText(backupBlock), /read-only mode/);

      // 4. oci_create_par blocked in read-only mode & TTL > 1440 rejected by schema
      const parBlock = await readOnlyConn.client.callTool({
        name: "oci_create_par",
        arguments: { bucketName: "my-bucket", objectName: "a.txt", confirm: true },
      });
      assert.equal(parBlock.isError, true);
      assert.match(extractText(parBlock), /read-only mode/);

      await assertSchemaRejected(
        readOnlyConn.client.callTool({
          name: "oci_create_par",
          arguments: {
            bucketName: "my-bucket",
            objectName: "a.txt",
            expiresInMinutes: 1441,
            confirm: true,
          },
        }),
        /validation|1440|too_big|<=/i,
      );

      // 5. oci_get_console_history(capture=true) blocked in read-only mode
      const capBlock = await readOnlyConn.client.callTool({
        name: "oci_get_console_history",
        arguments: { instanceId: "ocid1.instance.oc1..test", capture: true, confirm: true },
      });
      assert.equal(capBlock.isError, true);
      assert.match(extractText(capBlock), /read-only mode/);
    } finally {
      await readOnlyConn.close();
    }

    // With allowMutations=true, confirm=false must still block, and PAR without objectName/allowBucketRead must fail
    const mutableConn = await createConnectedClient(mod, {
      getContext: async () => makeMockContext({ allowMutations: true }),
    });
    try {
      const noConfirm = await mutableConn.client.callTool({
        name: "oci_instance_action",
        arguments: { instanceId: "ocid1.instance.oc1..test", action: "START", confirm: false },
      });
      assert.equal(noConfirm.isError, true);
      assert.match(extractText(noConfirm), /confirm=true/);

      const capNoConfirm = await mutableConn.client.callTool({
        name: "oci_get_console_history",
        arguments: { instanceId: "ocid1.instance.oc1..test", capture: true, confirm: false },
      });
      assert.equal(capNoConfirm.isError, true);
      assert.match(extractText(capNoConfirm), /confirm=true/);

      const parMissingTarget = await mutableConn.client.callTool({
        name: "oci_create_par",
        arguments: { bucketName: "my-bucket", confirm: true },
      });
      assert.equal(parMissingTarget.isError, true);
      assert.match(extractText(parMissingTarget), /Provide objectName/);
    } finally {
      await mutableConn.close();
    }
  });

  test("input validation defends against MQL injection, invalid/inverted dates, dual-stream pagination, and schema bounds", async () => {
    const conn = await createConnectedClient(mod, {
      getContext: async () => makeMockContext(),
    });
    try {
      // MQL injection attempts rejected before OCI API call
      for (const badId of [
        'ocid1.instance" || 1==1',
        "ocid1.instance} .max()",
        "ocid1.instance\ninjected",
      ]) {
        const res = await conn.client.callTool({
          name: "oci_get_instance_metrics",
          arguments: { instanceId: badId },
        });
        assert.equal(res.isError, true);
        assert.match(extractText(res), /Invalid instanceId for MQL query/);
      }

      // Invalid calendar dates & inverted date ranges
      const badDate = await conn.client.callTool({
        name: "oci_get_usage_cost",
        arguments: { startDate: "2026-02-30", endDate: "2026-03-01" },
      });
      assert.equal(badDate.isError, true);
      assert.match(extractText(badDate), /Invalid calendar date/);

      const badFormat = await conn.client.callTool({
        name: "oci_get_usage_cost",
        arguments: { startDate: "2026-01-01 extra" },
      });
      assert.equal(badFormat.isError, true);
      assert.match(extractText(badFormat), /strict YYYY-MM-DD/);

      const inverted = await conn.client.callTool({
        name: "oci_get_usage_cost",
        arguments: { startDate: "2026-05-10", endDate: "2026-05-10" },
      });
      assert.equal(inverted.isError, true);
      assert.match(extractText(inverted), /must be earlier than endDate/);

      // Dual-stream pagination guards
      const lbPageAll = await conn.client.callTool({
        name: "oci_list_load_balancers",
        arguments: { type: "all", page: "cursor123" },
      });
      assert.equal(lbPageAll.isError, true);
      assert.match(extractText(lbPageAll), /Pass type="lb" or type="nlb"/);

      const backupPageAll = await conn.client.callTool({
        name: "oci_list_volume_backups",
        arguments: { volumeType: "all", page: "cursor123" },
      });
      assert.equal(backupPageAll.isError, true);
      assert.match(extractText(backupPageAll), /Pass volumeType="block" or volumeType="boot"/);

      // Pagination & maxBytes schema bounds
      await assertSchemaRejected(
        conn.client.callTool({ name: "oci_list_instances", arguments: { limit: 0 } }),
        /validation|too_small|>=1|limit/i,
      );
      await assertSchemaRejected(
        conn.client.callTool({ name: "oci_list_instances", arguments: { limit: 501 } }),
        /validation|too_big|<=500|limit/i,
      );
      await assertSchemaRejected(
        conn.client.callTool({
          name: "oci_get_console_history",
          arguments: { instanceId: "ocid1.instance.oc1..test", maxBytes: 100 },
        }),
        /validation|too_small|1024|maxBytes/i,
      );
    } finally {
      await conn.close();
    }
  });
});

describe("oci-mcp-server pure business logic helpers", () => {
  let mod: typeof OciMcpModule;

  before(async () => {
    mod = (await import(new URL("../dist/index.js", import.meta.url).href)) as typeof OciMcpModule;
  });

  test("redactInstanceMetadata redacts ssh_authorized_keys and user_data while preserving safe keys", () => {
    const out = mod.redactInstanceMetadata({
      ssh_authorized_keys: "ssh-ed25519 AAAA... user@host",
      user_data: "IyEvYmluL3NoCmVjaG8gaGk=",
      oci_region: "eu-frankfurt-1",
      custom_tag: "cloudtop",
    });

    assert.equal(out.ssh_authorized_keys, "<redacted:29chars>");
    assert.equal(out.user_data, "<redacted:24chars>");
    assert.equal(out.oci_region, "eu-frankfurt-1");
    assert.equal(out.custom_tag, "cloudtop");
    assert.deepEqual(mod.redactInstanceMetadata(undefined), {});
  });

  test("summarizeMetricPoints handles empty series, rounding, and non-finite entries", () => {
    assert.deepEqual(mod.summarizeMetricPoints([]), {
      samples: 0,
      min: null,
      avg: null,
      max: null,
      latest: null,
    });

    const t1 = new Date("2026-12-11T10:00:00.000Z");
    const t2 = new Date("2026-12-11T10:05:00.000Z");
    const t3 = new Date("2026-12-11T10:10:00.000Z");
    const summary = mod.summarizeMetricPoints([
      { timestamp: t1, value: 10.126 },
      { timestamp: t2, value: Number.NaN },
      { timestamp: t3, value: 20.444 },
      { timestamp: new Date("2026-12-11T10:15:00.000Z"), value: undefined },
    ]);

    assert.equal(summary.samples, 2);
    assert.equal(summary.min, 10.13);
    assert.equal(summary.max, 20.44);
    assert.equal(summary.avg, 15.29);
    assert.equal(summary.latest, 20.44);
    assert.equal(summary.latestTimestamp, t3);
  });

  test("evaluateAlwaysFreeAudit enforces exact Always Free boundaries across all OCI dimensions", () => {
    const exactFreeBoundary: OciMcpModule.AlwaysFreeAuditInput = {
      a1Ocpus: 4,
      a1MemoryGb: 24,
      e2MicroCount: 2,
      nonFreeShapes: [],
      totalStorageGb: 200,
      highVpuVolumes: [],
      totalVolumeBackups: 5,
      unassignedReservedIps: [],
      customImageCount: 0,
      customImagesBillableGb: 0,
      objectStorageTotalGb: 20,
      paidVaultNames: [],
      activeLbCount: 1,
      paidLbCount: 0,
      paidAdbNames: [],
    };

    const passEval = mod.evaluateAlwaysFreeAudit(exactFreeBoundary);
    assert.equal(passEval.withinAlwaysFree, true);
    assert.deepEqual(passEval.findings, []);
    assert.deepEqual(passEval.warnings, []);

    // Unassigned Reserved IP emits a warning without failing withinAlwaysFree
    const warnEval = mod.evaluateAlwaysFreeAudit({
      ...exactFreeBoundary,
      unassignedReservedIps: [{ ipAddress: "198.51.100.10" }],
    });
    assert.equal(warnEval.withinAlwaysFree, true);
    assert.equal(warnEval.warnings.length, 1);

    // Exceeding every single paid boundary produces a distinct finding for each
    const overEval = mod.evaluateAlwaysFreeAudit({
      a1Ocpus: 5,
      a1MemoryGb: 25,
      e2MicroCount: 3,
      nonFreeShapes: [{ name: "gpu-box", shape: "VM.GPU.A10.1" }],
      totalStorageGb: 201,
      highVpuVolumes: [{ displayName: "fast-vol", vpusPerGB: 20 }],
      totalVolumeBackups: 6,
      unassignedReservedIps: [],
      customImageCount: 1,
      customImagesBillableGb: 3,
      objectStorageTotalGb: 20.1,
      paidVaultNames: ["vp-vault"],
      activeLbCount: 2,
      paidLbCount: 1,
      paidAdbNames: ["prod-adb"],
    });

    assert.equal(overEval.withinAlwaysFree, false);
    assert.equal(overEval.findings.length, 11);
  });
});
