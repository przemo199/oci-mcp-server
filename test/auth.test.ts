import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type * as OciMcpModule from "../dist/index.js";

const TEST_TENANCY = "ocid1.tenancy.oc1..exampletesttenancy000000000000000000000000000000000000";
const TEST_USER = "ocid1.user.oc1..exampletestuser000000000000000000000000000000000000000";
const TEST_COMPARTMENT = "ocid1.compartment.oc1..exampletestcomp00000000000000000000000000000000";
const TEST_FINGERPRINT = "aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99";

describe("oci-mcp-server auth & config resolution", () => {
  let mod: typeof OciMcpModule;
  let tmpDir: string;
  let ephemeralPem: string;
  let pemPath: string;
  let ociConfigPath: string;

  before(async () => {
    mod = (await import(new URL("../dist/index.js", import.meta.url).href)) as typeof OciMcpModule;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oci-mcp-auth-test-"));

    // Generate an ephemeral RSA key strictly in memory/temp dir for unit testing
    const { privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    ephemeralPem = privateKey;
    pemPath = path.join(tmpDir, "test_api_key.pem");
    fs.writeFileSync(pemPath, ephemeralPem, { mode: 0o600 });

    ociConfigPath = path.join(tmpDir, "oci_config");
    fs.writeFileSync(
      ociConfigPath,
      [
        "[DEFAULT]",
        `user=${TEST_USER}`,
        `fingerprint=${TEST_FINGERPRINT}`,
        `tenancy=${TEST_TENANCY}`,
        "region=eu-frankfurt-1",
        `key_file=${pemPath.replace(/\\/g, "/")}`,
        "",
        "[PROD]",
        `user=${TEST_USER}`,
        `fingerprint=${TEST_FINGERPRINT}`,
        `tenancy=${TEST_TENANCY}`,
        "region=us-ashburn-1",
        `key_file=${pemPath.replace(/\\/g, "/")}`,
        "",
      ].join("\n"),
      "utf8",
    );
  });

  after(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("EnvApiKey succeeds with escaped-newline inline PEM and defaults compartment to tenancy", async () => {
    const escapedInlinePem = ephemeralPem.replace(/\r?\n/g, "\\n");
    const ctx = await mod.createOciRuntimeContext({
      OCI_AUTH_MODE: "EnvApiKey",
      OCI_TENANCY_OCID: TEST_TENANCY,
      OCI_USER_OCID: TEST_USER,
      OCI_FINGERPRINT: TEST_FINGERPRINT,
      OCI_REGION: "eu-frankfurt-1",
      OCI_PRIVATE_KEY: escapedInlinePem,
      OCI_MCP_ALLOW_MUTATIONS: "false",
    });

    assert.equal(ctx.authMode, "EnvApiKey");
    assert.equal(ctx.regionId, "eu-frankfurt-1");
    assert.equal(ctx.tenancyId, TEST_TENANCY);
    assert.equal(ctx.defaultCompartmentId, TEST_TENANCY);
    assert.equal(ctx.allowMutations, false);
  });

  test("EnvApiKey decodes base64-encoded OCI_PRIVATE_KEY and honors compartment/mutation overrides", async () => {
    const base64Pem = Buffer.from(ephemeralPem, "utf8").toString("base64");
    const ctx = await mod.createOciRuntimeContext({
      OCI_TENANCY_OCID: TEST_TENANCY,
      OCI_USER_OCID: TEST_USER,
      OCI_FINGERPRINT: TEST_FINGERPRINT,
      OCI_REGION: "eu-frankfurt-1",
      OCI_COMPARTMENT_OCID: TEST_COMPARTMENT,
      OCI_NAMESPACE: "testns",
      OCI_PRIVATE_KEY: base64Pem,
      OCI_MCP_ALLOW_MUTATIONS: "true",
    });

    assert.equal(ctx.authMode, "EnvApiKey");
    assert.equal(ctx.defaultCompartmentId, TEST_COMPARTMENT);
    assert.equal(ctx.namespace, "testns");
    assert.equal(ctx.allowMutations, true);
  });

  test("EnvApiKey loads key from OCI_PRIVATE_KEY_PATH file", async () => {
    const ctx = await mod.createOciRuntimeContext({
      OCI_TENANCY_OCID: TEST_TENANCY,
      OCI_USER_OCID: TEST_USER,
      OCI_FINGERPRINT: TEST_FINGERPRINT,
      OCI_REGION: "uk-london-1",
      OCI_PRIVATE_KEY_PATH: pemPath,
    });

    assert.equal(ctx.authMode, "EnvApiKey");
    assert.equal(ctx.regionId, "uk-london-1");
  });

  test("ConfigFile loads custom OCI_CONFIG_PROFILE and explicit OCI_AUTH_MODE=ConfigFile ignores stray env vars", async () => {
    const ctx = await mod.createOciRuntimeContext({
      OCI_AUTH_MODE: "ConfigFile",
      OCI_CONFIG_FILE: ociConfigPath,
      OCI_CONFIG_PROFILE: "PROD",
      // Stray incomplete env vars & bad SOPS path should be ignored in explicit ConfigFile mode
      OCI_SOPS_ENV_FILE: path.join(tmpDir, "missing.enc.env"),
      OCI_USER_OCID: "ignored-user",
    });

    assert.equal(ctx.authMode, "ConfigFile");
    assert.equal(ctx.regionId, "us-ashburn-1");
    assert.equal(ctx.tenancyId, TEST_TENANCY);
    assert.equal(ctx.defaultCompartmentId, TEST_TENANCY);
  });

  test("OCI_SKIP_SOPS=true bypasses even an explicit OCI_SOPS_ENV_FILE", async () => {
    const ctx = await mod.createOciRuntimeContext({
      OCI_SKIP_SOPS: "true",
      OCI_SOPS_ENV_FILE: path.join(tmpDir, "does-not-exist.enc.env"),
      OCI_CONFIG_FILE: ociConfigPath,
    });

    assert.equal(ctx.authMode, "ConfigFile");
    assert.equal(ctx.regionId, "eu-frankfurt-1");
  });

  test("configureClientRegion and resolveCompartmentId honor overrides and throw cleanly when unset", async () => {
    const ctx = await mod.createOciRuntimeContext({
      OCI_CONFIG_FILE: ociConfigPath,
    });

    const client = { regionId: "" };
    mod.configureClientRegion(client, ctx);
    assert.equal(client.regionId, "eu-frankfurt-1");

    mod.configureClientRegion(client, ctx, "ap-tokyo-1");
    assert.equal(client.regionId, "ap-tokyo-1");

    assert.equal(mod.resolveCompartmentId(ctx), TEST_TENANCY);
    assert.equal(mod.resolveCompartmentId(ctx, TEST_COMPARTMENT), TEST_COMPARTMENT);

    const ctxWithoutCompartment = { ...ctx, defaultCompartmentId: undefined };
    assert.throws(
      () => mod.resolveCompartmentId(ctxWithoutCompartment),
      /compartmentId is required/,
    );
  });
});
