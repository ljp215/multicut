import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { normalizeCapture, extractFromDocument } from "./article.js";
import { loadConfig, updateNotionConfig } from "./config.js";
import { captureUrl } from "./direct-capture.js";
import { articleToEnex } from "./enex.js";
import { AppError, asAppError } from "./errors.js";
import { exportArticleToNotion } from "./notion.js";
import { ArchiveStore } from "./store.js";

const SOURCE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIRECTORY = path.resolve(SOURCE_DIRECTORY, "..", "public");
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]]
]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function sendJson(response, status, payload, headers = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "private, no-store",
    "referrer-policy": "no-referrer",
    ...headers
  });
  response.end(body);
}

function sendBuffer(response, status, body, contentType, headers = {}) {
  response.writeHead(status, {
    "content-type": contentType,
    "content-length": body.length,
    "cache-control": "private, no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    ...headers
  });
  response.end(body);
}

async function readJsonBody(request, maxBytes = 15 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) throw new AppError(413, "request_too_large", "请求内容超过 15 MB。");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AppError(400, "invalid_json", "请求不是有效的 JSON。");
  }
}

async function readBufferBody(request, maxBytes = 100 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) throw new AppError(413, "snapshot_too_large", "MHTML 网页快照超过 100 MB。");
    chunks.push(chunk);
  }
  if (!chunks.length) throw new AppError(400, "empty_snapshot", "浏览器没有发送网页快照。");
  return Buffer.concat(chunks);
}

function requestHost(request) {
  try {
    return new URL(`http://${request.headers.host || ""}`).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isCloudMode(config) {
  return config.deploymentMode === "cloud";
}

function isExplicitlyAllowed(value, allowlist) {
  return Array.isArray(allowlist) && allowlist.includes(value);
}

function isAllowedRequestHost(request, config) {
  const hostname = requestHost(request);
  if (isCloudMode(config)) return isExplicitlyAllowed(hostname, config.allowedHosts);
  return LOOPBACK_HOSTS.has(hostname);
}

function isSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return LOOPBACK_HOSTS.has(parsed.hostname) && parsed.host === request.headers.host;
  } catch {
    return false;
  }
}

function applyCors(request, response, config) {
  const origin = request.headers.origin || "";
  if (isCloudMode(config)) {
    if (isExplicitlyAllowed(origin, config.allowedOrigins)) {
      response.setHeader("access-control-allow-origin", origin);
      response.setHeader("vary", "Origin");
      response.setHeader("access-control-allow-headers", "Authorization, Content-Type");
      response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    }
    return;
  }
  if (origin.startsWith("chrome-extension://") || origin.startsWith("moz-extension://")) {
    response.setHeader("access-control-allow-origin", origin);
    response.setHeader("vary", "Origin");
    response.setHeader("access-control-allow-headers", "Authorization, Content-Type");
    response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  }
}

function requireApiAccess(request, config) {
  if (!isCloudMode(config) && isSameOrigin(request)) return;
  const authorization = request.headers.authorization || "";
  if (typeof config.apiToken !== "string" || !config.apiToken) {
    throw new AppError(401, "authentication_required", "需要有效的 MultiCut API 令牌。");
  }
  const expected = `Bearer ${config.apiToken}`;
  const actualBytes = Buffer.from(authorization);
  const expectedBytes = Buffer.from(expected);
  if (actualBytes.length !== expectedBytes.length
      || !cryptoSafeEqual(actualBytes, expectedBytes)) {
    throw new AppError(
      401,
      isCloudMode(config) ? "authentication_required" : "pairing_required",
      isCloudMode(config) ? "需要有效的 MultiCut API 令牌。" : "浏览器扩展尚未与本机 MultiCut 服务配对。"
    );
  }
}

function cryptoSafeEqual(left, right) {
  let mismatch = 0;
  for (let index = 0; index < left.length; index += 1) mismatch |= left[index] ^ right[index];
  return mismatch === 0;
}

function clipResponse(store, result) {
  return {
    ...result.record,
    duplicate: result.duplicate,
    hasMhtml: Boolean(result.record.hasMhtml),
    retried: Boolean(result.retried),
    retrySummary: result.retrySummary,
    paths: store.pathsFor(result.record),
    warnings: result.article.warnings || []
  };
}

async function serveStatic(response, pathname) {
  const definition = STATIC_FILES.get(pathname);
  if (!definition) return false;
  const [fileName, contentType] = definition;
  const body = await fs.readFile(path.join(PUBLIC_DIRECTORY, fileName));
  sendBuffer(response, 200, body, contentType, {
    "content-security-policy": "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    "cache-control": "no-cache"
  });
  return true;
}

async function serveClipFile(response, store, id, relativePath, contentType, downloadName) {
  const { archiveDirectory, article } = await store.get(id);
  const fullPath = path.join(archiveDirectory, relativePath);
  if (!fullPath.startsWith(`${archiveDirectory}${path.sep}`)) {
    throw new AppError(400, "invalid_path", "文件路径无效。");
  }
  const body = await fs.readFile(fullPath).catch((error) => {
    if (error.code === "ENOENT") throw new AppError(404, "file_not_found", "归档文件不存在。");
    throw error;
  });
  const headers = downloadName
    ? { "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}` }
    : { "content-security-policy": "sandbox; default-src 'none'; img-src 'self' data: https:; media-src 'self' https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" };
  sendBuffer(response, 200, body, contentType, headers);
  return article;
}

export async function createMultiCutServer({ cwd = process.cwd(), config: providedConfig, fetchImpl = fetch } = {}) {
  const config = providedConfig || await loadConfig(cwd);
  const store = new ArchiveStore(config, { fetchImpl });
  await store.init();

  const server = http.createServer(async (request, response) => {
    try {
      if (!isAllowedRequestHost(request, config)) {
        throw new AppError(
          403,
          "invalid_host",
          isCloudMode(config) ? "请求 Host 不在 MultiCut 允许列表中。" : "MultiCut 只接受本机访问。"
        );
      }
      const url = new URL(request.url || "/", `http://${request.headers.host}`);
      applyCors(request, response, config);
      if (request.method === "OPTIONS") {
        const origin = request.headers.origin || "";
        if (isCloudMode(config) && !isExplicitlyAllowed(origin, config.allowedOrigins)) {
          throw new AppError(403, "origin_not_allowed", "请求 Origin 不在 MultiCut 允许列表中。");
        }
        response.writeHead(204);
        response.end();
        return;
      }

      if (!isCloudMode(config)
          && request.method === "GET"
          && await serveStatic(response, url.pathname)) return;

      if (request.method === "GET" && url.pathname === "/api/health") {
        sendJson(response, 200, { ok: true, name: "MultiCut", version: "0.1.0" });
        return;
      }
      if (isCloudMode(config) && url.pathname.startsWith("/api/")) {
        requireApiAccess(request, config);
      }
      if (request.method === "GET" && url.pathname === "/api/pairing") {
        if (isCloudMode(config)) throw new AppError(404, "not_found", "没有这个页面或接口。");
        if (!isSameOrigin(request)) throw new AppError(403, "same_origin_required", "请从 MultiCut 本机页面查看配对码。");
        sendJson(response, 200, {
          serverUrl: `http://${request.headers.host}`,
          apiToken: config.apiToken,
          notionConfigured: Boolean(config.notion.token && config.notion.parentPageId),
          extensionDirectory: path.resolve(cwd, "extension")
        });
        return;
      }
      if (!isCloudMode(config)
          && request.method === "GET"
          && /^\/api\/clips(?:\/|$)/.test(url.pathname)) {
        requireApiAccess(request, config);
      }
      if (request.method === "GET" && url.pathname === "/api/clips") {
        sendJson(response, 200, { clips: store.list().map((clip) => ({ ...clip, paths: store.pathsFor(clip) })) });
        return;
      }

      const articleMatch = url.pathname.match(/^\/api\/clips\/([^/]+)\/article$/);
      if (request.method === "GET" && articleMatch) {
        const result = await store.get(decodeURIComponent(articleMatch[1]));
        sendJson(response, 200, result.article);
        return;
      }
      const htmlMatch = url.pathname.match(/^\/api\/clips\/([^/]+)\/file\/article\.html$/);
      if (request.method === "GET" && htmlMatch) {
        await serveClipFile(response, store, decodeURIComponent(htmlMatch[1]), "article.html", "text/html; charset=utf-8");
        return;
      }
      const markdownMatch = url.pathname.match(/^\/api\/clips\/([^/]+)\/file\/article\.md$/);
      if (request.method === "GET" && markdownMatch) {
        const id = decodeURIComponent(markdownMatch[1]);
        const { article } = await store.get(id);
        await serveClipFile(response, store, id, "article.md", "text/markdown; charset=utf-8", store.safeDownloadName(article, "md"));
        return;
      }
      const mhtmlDownloadMatch = url.pathname.match(/^\/api\/clips\/([^/]+)\/file\/source\/page\.mhtml$/);
      if (request.method === "GET" && mhtmlDownloadMatch) {
        const id = decodeURIComponent(mhtmlDownloadMatch[1]);
        const { article } = await store.get(id);
        if (article.sourceSnapshot?.type !== "mhtml") {
          throw new AppError(404, "snapshot_not_found", "这篇文章没有 MHTML 网页快照。");
        }
        await serveClipFile(
          response,
          store,
          id,
          "source/page.mhtml",
          "multipart/related",
          store.safeDownloadName(article, "mhtml")
        );
        return;
      }
      const assetMatch = url.pathname.match(/^\/api\/clips\/([^/]+)\/file\/assets\/([^/]+)$/);
      if (request.method === "GET" && assetMatch) {
        const id = decodeURIComponent(assetMatch[1]);
        const fileName = decodeURIComponent(assetMatch[2]);
        if (!/^[\w.-]+$/.test(fileName)) throw new AppError(400, "invalid_path", "资源文件名无效。");
        const { article } = await store.get(id);
        const resource = article.resources?.find((item) => item.fileName === fileName);
        if (!resource) throw new AppError(404, "file_not_found", "资源文件不存在。");
        await serveClipFile(response, store, id, `assets/${fileName}`, resource.mime || "application/octet-stream");
        return;
      }
      const enexMatch = url.pathname.match(/^\/api\/clips\/([^/]+)\/export\/evernote$/);
      if (request.method === "GET" && enexMatch) {
        const { article, archiveDirectory } = await store.get(decodeURIComponent(enexMatch[1]));
        const enex = Buffer.from(await articleToEnex(article, archiveDirectory));
        sendBuffer(response, 200, enex, "application/xml; charset=utf-8", {
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(store.safeDownloadName(article, "enex"))}`
        });
        return;
      }

      if (!isCloudMode(config) && request.method === "POST") requireApiAccess(request, config);
      if (request.method === "POST" && url.pathname === "/api/auth-check") {
        sendJson(response, 200, { ok: true });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/settings/notion") {
        if (isCloudMode(config)) throw new AppError(404, "not_found", "没有这个页面或接口。");
        const body = await readJsonBody(request, 16 * 1024);
        let result;
        try {
          result = await updateNotionConfig(config, body);
        } catch (error) {
          throw new AppError(400, "invalid_notion_settings", error.message);
        }
        sendJson(response, 200, result);
        return;
      }
      const retryAssetsMatch = url.pathname.match(/^\/api\/clips\/([^/]+)\/retry-assets$/);
      if (request.method === "POST" && retryAssetsMatch) {
        const result = await store.retryAssets(decodeURIComponent(retryAssetsMatch[1]));
        sendJson(response, 200, clipResponse(store, { ...result, duplicate: true }));
        return;
      }
      const mhtmlMatch = url.pathname.match(/^\/api\/clips\/([^/]+)\/source\/mhtml$/);
      if (request.method === "POST" && mhtmlMatch) {
        const contentType = request.headers["content-type"] || "";
        if (!contentType.includes("multipart/related") && !contentType.includes("message/rfc822")) {
          throw new AppError(415, "invalid_snapshot_type", "只接受浏览器生成的 MHTML 网页快照。");
        }
        const bytes = await readBufferBody(request);
        const header = bytes.subarray(0, 4096).toString("latin1");
        if (!/^MIME-Version:\s*1\.0/im.test(header)
            || !/^Content-Type:\s*multipart\/related/im.test(header)) {
          throw new AppError(400, "invalid_snapshot", "网页快照不是有效的 MHTML 文档。");
        }
        const result = await store.saveMhtml(decodeURIComponent(mhtmlMatch[1]), bytes);
        sendJson(response, 201, result);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/clips") {
        const article = normalizeCapture(await readJsonBody(request));
        const result = await store.create(article);
        sendJson(response, result.duplicate ? 200 : 201, clipResponse(store, result));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/capture-url") {
        const body = await readJsonBody(request);
        const article = await captureUrl(body.url, { fetchImpl });
        const result = await store.create(article);
        sendJson(response, result.duplicate ? 200 : 201, clipResponse(store, result));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/import-html") {
        const body = await readJsonBody(request);
        if (typeof body.html !== "string" || !body.html.trim()) {
          throw new AppError(400, "missing_html", "请选择保存下来的 HTML 文件。");
        }
        const article = extractFromDocument(body.html, body.sourceUrl || "https://mp.weixin.qq.com/", "html-import");
        Object.defineProperty(article, "sourceHtml", { value: body.html, enumerable: false });
        const result = await store.create(article);
        sendJson(response, result.duplicate ? 200 : 201, clipResponse(store, result));
        return;
      }
      const notionMatch = url.pathname.match(/^\/api\/clips\/([^/]+)\/export\/notion$/);
      if (request.method === "POST" && notionMatch) {
        const clip = await store.get(decodeURIComponent(notionMatch[1]));
        const result = await exportArticleToNotion({
          article: clip.article,
          archiveDirectory: clip.archiveDirectory,
          config: config.notion,
          fetchImpl
        });
        sendJson(response, 200, result);
        return;
      }
      throw new AppError(404, "not_found", "没有这个页面或接口。");
    } catch (error) {
      const appError = asAppError(error);
      sendJson(response, appError.status, {
        error: { code: appError.code, message: appError.message, details: appError.details }
      });
    }
  });

  return { server, config, store };
}

export async function startServer(options = {}) {
  const { server, config, store } = await createMultiCutServer(options);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  console.log(`MultiCut 已启动：http://${config.host}:${port}`);
  console.log(`已保存 ${store.list().length} 篇文章；浏览器扩展目录：${path.resolve(config.cwd, "extension")}`);
  return { server, config, store, port };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
