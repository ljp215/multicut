import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createMultiCutServer } from "../src/server.js";

function config(dataDir) {
  return {
    deploymentMode: "local",
    host: "127.0.0.1",
    port: 0,
    cwd: process.cwd(),
    dataDir,
    configPath: path.join(dataDir, "config.local.json"),
    apiToken: "pair-token",
    allowedHosts: [],
    allowedOrigins: [],
    assetDownload: { maxImages: 10, maxBytesPerImage: 1000, maxTotalBytes: 1000, timeoutMs: 1000 },
    notion: { token: "", parentPageId: "", apiVersion: "2026-03-11" }
  };
}

const CLOUD_HOST = "clips.example.test";
const CLOUD_ORIGIN = "https://console.example.test";
const CLOUD_TOKEN = "cloud-token-abcdefghijklmnopqrstuvwxyz";

function cloudConfig(dataDir) {
  return {
    ...config(dataDir),
    deploymentMode: "cloud",
    host: "0.0.0.0",
    apiToken: CLOUD_TOKEN,
    allowedHosts: [CLOUD_HOST],
    allowedOrigins: [CLOUD_ORIGIN]
  };
}

async function start(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

function requestWithHost(baseUrl, pathname, options = {}) {
  const target = new URL(pathname, baseUrl);
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: options.method || "GET",
      headers: options.headers || {}
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const body = chunks.length ? Buffer.concat(chunks) : null;
        resolve(new Response(body, {
          status: response.statusCode,
          headers: response.headers
        }));
      });
    });
    request.on("error", reject);
    request.end(options.body);
  });
}

test("serves the dashboard API, requires extension pairing, stores a clip, and accepts MHTML", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "multicut-server-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const imageBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from("server-retry")
  ]);
  let imageAvailable = false;
  const fetchImpl = async () => imageAvailable
    ? new Response(imageBytes, { headers: { "content-type": "image/png" } })
    : new Response("unavailable", { status: 503 });
  const { server } = await createMultiCutServer({ config: config(dataDir), fetchImpl });
  const baseUrl = await start(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const health = await fetch(`${baseUrl}/api/health`).then((response) => response.json());
  assert.equal(health.ok, true);
  const unauthorizedRead = await fetch(`${baseUrl}/api/clips`, {
    headers: { origin: "chrome-extension://unpaired" }
  });
  assert.equal(unauthorizedRead.status, 401);
  const authorizedRead = await fetch(`${baseUrl}/api/clips`, {
    headers: { origin: "chrome-extension://paired", authorization: "Bearer pair-token" }
  });
  assert.equal(authorizedRead.status, 200);
  const payload = {
    sourceUrl: "https://mp.weixin.qq.com/s/server-test",
    title: "服务测试",
    contentHtml: '<p>这是从浏览器扩展提交的一段完整正文。</p><img src="https://mmbiz.qpic.cn/server.png">'
  };
  const unauthorized = await fetch(`${baseUrl}/api/clips`, {
    method: "POST",
    headers: { origin: "chrome-extension://abc", "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  assert.equal(unauthorized.status, 401);
  const authenticated = await fetch(`${baseUrl}/api/auth-check`, {
    method: "POST",
    headers: { origin: "chrome-extension://abc", authorization: "Bearer pair-token" }
  });
  assert.equal(authenticated.status, 200);
  const notionSettings = await fetch(`${baseUrl}/api/settings/notion`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: "ntn_test_token",
      parentPageId: "https://www.notion.so/Workspace-1234567890abcdef1234567890abcdef"
    })
  });
  assert.equal(notionSettings.status, 200);
  const savedConfig = JSON.parse(await fs.readFile(path.join(dataDir, "config.local.json"), "utf8"));
  assert.equal(savedConfig.notion.token, "ntn_test_token");

  const createdResponse = await fetch(`${baseUrl}/api/clips`, {
    method: "POST",
    headers: {
      origin: "chrome-extension://abc",
      authorization: "Bearer pair-token",
      "content-type": "application/json"
    },
    body: JSON.stringify(payload)
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.title, "服务测试");
  assert.equal(created.hasMhtml, false);
  assert.equal(created.imageCount, 0);
  assert.equal(created.warningCount, 1);
  for (const sensitivePath of Object.values(created.paths)) {
    const unauthorizedClipRead = await fetch(`${baseUrl}${sensitivePath}`, {
      headers: { origin: "chrome-extension://unpaired" }
    });
    assert.equal(unauthorizedClipRead.status, 401, sensitivePath);
  }
  const authorizedArticleRead = await fetch(`${baseUrl}${created.paths.article}`, {
    headers: { origin: "chrome-extension://paired", authorization: "Bearer pair-token" }
  });
  assert.equal(authorizedArticleRead.status, 200);

  imageAvailable = true;
  const retriedResponse = await fetch(`${baseUrl}/api/clips/${created.id}/retry-assets`, {
    method: "POST",
    headers: {
      origin: "chrome-extension://abc",
      authorization: "Bearer pair-token",
      "content-type": "application/json"
    },
    body: "{}"
  });
  assert.equal(retriedResponse.status, 200);
  const retried = await retriedResponse.json();
  assert.deepEqual(retried.retrySummary, { attempted: 1, saved: 1, remaining: 0 });
  assert.equal(retried.imageCount, 1);
  assert.equal(retried.warningCount, 0);

  const snapshot = await fetch(`${baseUrl}/api/clips/${created.id}/source/mhtml`, {
    method: "POST",
    headers: {
      origin: "chrome-extension://abc",
      authorization: "Bearer pair-token",
      "content-type": "multipart/related"
    },
    body: "MIME-Version: 1.0\nContent-Type: multipart/related; boundary=multicut\n\n--multicut--\n"
  });
  assert.equal(snapshot.status, 201);
  assert.equal((await snapshot.json()).hasMhtml, true);
  const article = await fetch(`${baseUrl}${created.paths.article}`).then((response) => response.json());
  assert.equal(article.sourceSnapshot.type, "mhtml");

  const downloadedSnapshot = await fetch(`${baseUrl}${created.paths.mhtml}`);
  assert.equal(downloadedSnapshot.status, 200);
  assert.match(downloadedSnapshot.headers.get("content-disposition"), /\.mhtml/);

  const duplicateResponse = await fetch(`${baseUrl}/api/clips`, {
    method: "POST",
    headers: {
      origin: "chrome-extension://abc",
      authorization: "Bearer pair-token",
      "content-type": "application/json"
    },
    body: JSON.stringify(payload)
  });
  const duplicate = await duplicateResponse.json();
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.hasMhtml, true);

  const clips = await fetch(`${baseUrl}/api/clips`).then((response) => response.json());
  assert.equal(clips.clips.length, 1);
});

test("cloud mode validates Host first, requires bearer auth, and disables local control surfaces", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "multicut-cloud-server-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const { server } = await createMultiCutServer({
    config: cloudConfig(dataDir),
    fetchImpl: async () => new Response("not found", { status: 404 })
  });
  const baseUrl = await start(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const request = (pathname, options = {}) => requestWithHost(baseUrl, pathname, {
    ...options,
    headers: { host: CLOUD_HOST, ...(options.headers || {}) }
  });
  const authorization = { authorization: `Bearer ${CLOUD_TOKEN}` };

  const health = await request("/api/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const wrongHost = await request("/api/health", {
    headers: { host: "attacker.example.test", origin: CLOUD_ORIGIN }
  });
  assert.equal(wrongHost.status, 403);
  assert.equal(wrongHost.headers.get("access-control-allow-origin"), null);

  const noOriginAndNoToken = await request("/api/clips");
  assert.equal(noOriginAndNoToken.status, 401);
  const allowedOriginButNoToken = await request("/api/clips", {
    headers: { origin: CLOUD_ORIGIN }
  });
  assert.equal(allowedOriginButNoToken.status, 401);
  assert.equal(allowedOriginButNoToken.headers.get("access-control-allow-origin"), CLOUD_ORIGIN);
  const postHealthWithoutToken = await request("/api/health", { method: "POST" });
  assert.equal(postHealthWithoutToken.status, 401);

  const preflight = await request("/api/clips", {
    method: "OPTIONS",
    headers: {
      origin: CLOUD_ORIGIN,
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization,content-type"
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), CLOUD_ORIGIN);
  const rejectedPreflight = await request("/api/clips", {
    method: "OPTIONS",
    headers: { origin: `${CLOUD_ORIGIN}.attacker.test`, "access-control-request-method": "POST" }
  });
  assert.equal(rejectedPreflight.status, 403);
  assert.equal(rejectedPreflight.headers.get("access-control-allow-origin"), null);

  const authorizedRead = await request("/api/clips", { headers: authorization });
  assert.equal(authorizedRead.status, 200);
  const unlistedOrigin = await request("/api/clips", {
    headers: { ...authorization, origin: `${CLOUD_ORIGIN}.attacker.test` }
  });
  assert.equal(unlistedOrigin.status, 200);
  assert.equal(unlistedOrigin.headers.get("access-control-allow-origin"), null);

  const dashboard = await request("/", { headers: authorization });
  assert.equal(dashboard.status, 404);
  const pairingWithoutToken = await request("/api/pairing");
  assert.equal(pairingWithoutToken.status, 401);
  const pairing = await request("/api/pairing", { headers: authorization });
  assert.equal(pairing.status, 404);
  assert.equal(JSON.stringify(await pairing.json()).includes(CLOUD_TOKEN), false);
  const notionSettings = await request("/api/settings/notion", {
    method: "POST",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({
      token: "must-not-be-written",
      parentPageId: "1234567890abcdef1234567890abcdef"
    })
  });
  assert.equal(notionSettings.status, 404);
  await assert.rejects(fs.access(path.join(dataDir, "config.local.json")), { code: "ENOENT" });

  const createdResponse = await request("/api/clips", {
    method: "POST",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({
      sourceUrl: "https://mp.weixin.qq.com/s/cloud-server-test",
      title: "云端服务测试",
      contentHtml: "<p>这是用于验证云端归档鉴权和私有缓存响应头的完整正文。</p>"
    })
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  const archivedArticle = await request(created.paths.article, { headers: authorization });
  assert.equal(archivedArticle.status, 200);
  assert.equal(archivedArticle.headers.get("cache-control"), "private, no-store");
  assert.equal(archivedArticle.headers.get("referrer-policy"), "no-referrer");
  const archivedHtml = await request(created.paths.html, { headers: authorization });
  assert.equal(archivedHtml.status, 200);
  assert.equal(archivedHtml.headers.get("cache-control"), "private, no-store");
  assert.equal(archivedHtml.headers.get("referrer-policy"), "no-referrer");
});
