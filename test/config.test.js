import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";

const MULTICUT_ENVIRONMENT = [
  "MULTICUT_MODE",
  "MULTICUT_HOST",
  "MULTICUT_PORT",
  "MULTICUT_DATA_DIR",
  "MULTICUT_API_TOKEN",
  "MULTICUT_ALLOWED_HOSTS",
  "MULTICUT_ALLOWED_ORIGINS"
];

async function withMultiCutEnvironment(values, task) {
  const previous = new Map(MULTICUT_ENVIRONMENT.map((name) => [name, process.env[name]]));
  try {
    for (const name of MULTICUT_ENVIRONMENT) delete process.env[name];
    for (const [name, value] of Object.entries(values)) process.env[name] = value;
    return await task();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function temporaryDirectory(t, prefix) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test("loads local defaults and enforces explicit cloud secrets and host policy", async (t) => {
  await t.test("local mode keeps generating a private local pairing token", async (t) => {
    const cwd = await temporaryDirectory(t, "multicut-config-local-");
    await withMultiCutEnvironment({}, async () => {
      const config = await loadConfig(cwd);
      assert.equal(config.deploymentMode, "local");
      assert.equal(config.host, "127.0.0.1");
      assert.equal(Buffer.byteLength(config.apiToken, "utf8") >= 32, true);
      const local = JSON.parse(await fs.readFile(path.join(cwd, "config.local.json"), "utf8"));
      assert.equal(local.apiToken, config.apiToken);
    });
  });

  await t.test("cloud mode rejects a missing or short environment token", async (t) => {
    const cwd = await temporaryDirectory(t, "multicut-config-token-");
    const base = {
      MULTICUT_MODE: "cloud",
      MULTICUT_HOST: "0.0.0.0",
      MULTICUT_ALLOWED_HOSTS: "clips.example.com"
    };
    await withMultiCutEnvironment(base, async () => {
      await assert.rejects(loadConfig(cwd), /MULTICUT_API_TOKEN.*32/);
    });
    await withMultiCutEnvironment({ ...base, MULTICUT_API_TOKEN: "too-short" }, async () => {
      await assert.rejects(loadConfig(cwd), /MULTICUT_API_TOKEN.*32/);
    });
  });

  await t.test("cloud mode rejects an empty host allowlist", async (t) => {
    const cwd = await temporaryDirectory(t, "multicut-config-host-");
    await withMultiCutEnvironment({
      MULTICUT_MODE: "cloud",
      MULTICUT_HOST: "0.0.0.0",
      MULTICUT_API_TOKEN: "a".repeat(32),
      MULTICUT_ALLOWED_HOSTS: ""
    }, async () => {
      await assert.rejects(loadConfig(cwd), /MULTICUT_ALLOWED_HOSTS/);
    });
  });

  await t.test("cloud mode normalizes allowlists and never writes config.local.json", async (t) => {
    const cwd = await temporaryDirectory(t, "multicut-config-cloud-");
    await withMultiCutEnvironment({
      MULTICUT_MODE: "cloud",
      MULTICUT_HOST: "0.0.0.0",
      MULTICUT_DATA_DIR: "./archive",
      MULTICUT_API_TOKEN: "z".repeat(32),
      MULTICUT_ALLOWED_HOSTS: "Clips.Example.com, api.example.com:443, Clips.Example.com",
      MULTICUT_ALLOWED_ORIGINS: "https://console.example.com, https://admin.example.com"
    }, async () => {
      const config = await loadConfig(cwd);
      assert.equal(config.deploymentMode, "cloud");
      assert.deepEqual(config.allowedHosts, ["clips.example.com", "api.example.com"]);
      assert.deepEqual(config.allowedOrigins, [
        "https://console.example.com",
        "https://admin.example.com"
      ]);
      assert.equal(config.apiToken, "z".repeat(32));
      await assert.rejects(fs.access(path.join(cwd, "config.local.json")), { code: "ENOENT" });
    });
  });
});
