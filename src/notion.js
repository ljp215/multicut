import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import * as cheerio from "cheerio";
import { findStandaloneCoverResource } from "./article.js";
import { AppError } from "./errors.js";

const NOTION_API = "https://api.notion.com";
const NOTION_JOB_SCHEMA_VERSION = 2;
const MAX_NOTION_URL_LENGTH = 2000;
const MAX_SINGLE_PART_BYTES = 20 * 1024 * 1024;
const UNOWNED_LOCK_STALE_MS = 5 * 60 * 1000;
const SUPPORTED_IMAGE_MIMES = new Set([
  "image/gif",
  "image/heic",
  "image/jpeg",
  "image/png",
  "image/apng",
  "image/avif",
  "image/bmp",
  "image/svg+xml",
  "image/tiff",
  "image/webp",
  "image/vnd.microsoft.icon"
]);
const INLINE_TAGS = new Set(["a", "abbr", "b", "code", "del", "em", "i", "ins", "kbd", "mark", "q", "s", "small", "span", "strong", "sub", "sup", "u", "var"]);
const BLOCK_TAGS = new Set(["address", "article", "aside", "blockquote", "details", "div", "dl", "figure", "figcaption", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "ol", "p", "pre", "section", "table", "ul"]);
const archiveQueues = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeNotionUrl(value, protocols = ["http:", "https:", "mailto:", "tel:"]) {
  if (!value || Array.from(value).length > MAX_NOTION_URL_LENGTH) return null;
  try {
    const url = new URL(value);
    return protocols.includes(url.protocol) && Array.from(url.href).length <= MAX_NOTION_URL_LENGTH
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function truncateText(value, maxLength = 2000) {
  return Array.from(String(value || "")).slice(0, maxLength).join("");
}

function textObject(content, annotations, link) {
  const safeLink = safeNotionUrl(link);
  const value = {
    type: "text",
    text: { content, link: safeLink ? { url: safeLink } : null },
    annotations: {
      bold: Boolean(annotations.bold),
      italic: Boolean(annotations.italic),
      strikethrough: Boolean(annotations.strikethrough),
      underline: Boolean(annotations.underline),
      code: Boolean(annotations.code),
      color: "default"
    }
  };
  return value;
}

function sameFormatting(left, right) {
  return left?.text?.link?.url === right?.text?.link?.url
    && JSON.stringify(left?.annotations) === JSON.stringify(right?.annotations);
}

function splitText(value, maxLength = 2000) {
  const characters = Array.from(value);
  const parts = [];
  for (let index = 0; index < characters.length; index += maxLength) {
    parts.push(characters.slice(index, index + maxLength).join(""));
  }
  return parts;
}

function inlineParts($, nodes, inherited = {}, inheritedLink = null) {
  const result = [];

  function pushText(value, annotations, link) {
    if (!value) return;
    const normalized = value.replace(/[\t\r\f\v]+/g, " ");
    if (!normalized) return;
    for (const part of splitText(normalized)) {
      const next = textObject(part, annotations, link);
      const previous = result.at(-1);
      if (previous?.type === "text" && sameFormatting(previous, next)
          && Array.from(previous.text.content).length + Array.from(part).length <= 2000) {
        previous.text.content += part;
      } else {
        result.push(next);
      }
    }
  }

  function visit(node, annotations, link) {
    if (node.type === "text") {
      pushText(node.data, annotations, link);
      return;
    }
    if (node.type !== "tag") return;
    const tag = node.name.toLowerCase();
    if (tag === "br") {
      pushText("\n", annotations, link);
      return;
    }
    if (tag === "img") {
      result.push(imagePlaceholder($, node));
      return;
    }
    const nextAnnotations = { ...annotations };
    if (tag === "b" || tag === "strong") nextAnnotations.bold = true;
    if (tag === "i" || tag === "em") nextAnnotations.italic = true;
    if (tag === "s" || tag === "del") nextAnnotations.strikethrough = true;
    if (tag === "u" || tag === "ins") nextAnnotations.underline = true;
    if (tag === "code" || tag === "kbd") nextAnnotations.code = true;
    const nextLink = tag === "a" ? $(node).attr("href") || link : link;
    for (const child of node.children || []) visit(child, nextAnnotations, nextLink);
  }

  for (const node of nodes) visit(node, inherited, inheritedLink);
  return result;
}

function inlineRichText($, nodes, inherited = {}) {
  return inlineParts($, nodes, inherited).map((item) => {
    if (item.type === "text") return item;
    const label = truncateText(`[图片：${item.__caption || "未命名"}]`);
    return textObject(label, {}, item.__originalUrl);
  });
}

function chunkRichText(richText, maxItems = 100) {
  const chunks = [];
  for (let index = 0; index < richText.length; index += maxItems) {
    chunks.push(richText.slice(index, index + maxItems));
  }
  return chunks.length ? chunks : [[]];
}

function richBlock(type, richText) {
  return { object: "block", type, [type]: { rich_text: richText, color: "default" } };
}

function paragraphBlocks(richText, firstType = "paragraph") {
  return chunkRichText(richText).map((chunk, index) => richBlock(index === 0 ? firstType : "paragraph", chunk));
}

function imagePlaceholder($, node) {
  const image = $(node);
  return {
    __multicutImage: image.attr("src") || "",
    __originalUrl: image.attr("data-multicut-original-src") || image.attr("src") || "",
    __caption: image.attr("alt") || image.attr("title") || ""
  };
}

function codeBlocks(text) {
  return splitText(text).map((part) => ({
    object: "block",
    type: "code",
    code: { rich_text: [textObject(part, {}, null)], language: "plain text", caption: [] }
  }));
}

function tableAsText($, rows) {
  return rows.map((row) => $(row).find("th, td").toArray()
    .map((cell) => $(cell).text().replace(/\s+/g, " ").trim())
    .join("\t"))
    .join("\n");
}

function tableBlocks($, tableNode) {
  const rows = $(tableNode).find("tr").toArray();
  if (!rows.length) return [];
  const width = Math.max(1, ...rows.map((row) => $(row).find("th, td").length));
  const cellRows = rows.map((row) => {
    const cells = $(row).find("th, td").toArray().slice(0, width).map((cell) => {
      return inlineRichText($, cell.children || []);
    });
    while (cells.length < width) cells.push([]);
    return cells;
  });
  const cannotRepresentSafely = width > 20
    || cellRows.some((cells) => cells.some((richText) => richText.length > 100));
  if (cannotRepresentSafely) return codeBlocks(tableAsText($, rows));

  const hasHeader = $(rows[0]).find("th").length > 0;
  const blocks = [];
  const dataStart = hasHeader ? 1 : 0;
  const dataRows = cellRows.slice(dataStart);
  const chunks = [];
  if (!dataRows.length) chunks.push([]);
  for (let index = 0; index < dataRows.length; index += 49) chunks.push(dataRows.slice(index, index + 49));
  for (const chunk of chunks) {
    const rowsForBlock = hasHeader ? [cellRows[0], ...chunk] : chunk;
    const block = {
      object: "block",
      type: "table",
      table: {
        table_width: width,
        has_column_header: hasHeader,
        has_row_header: false,
        children: rowsForBlock.map((cells) => ({
          object: "block",
          type: "table_row",
          table_row: { cells }
        }))
      }
    };
    if (Buffer.byteLength(JSON.stringify(block)) > 350_000) return codeBlocks(tableAsText($, rows));
    blocks.push(block);
  }
  return blocks;
}

export function articleToNotionBlocks(article) {
  const $ = cheerio.load(article.contentHtml, null, false);
  const blocks = [];

  blocks.push({
    object: "block",
    type: "callout",
    callout: {
      icon: { type: "emoji", emoji: "🔖" },
      color: "gray_background",
      rich_text: [textObject(
        [article.accountName, article.author, article.publishedAt].filter(Boolean).join(" · ") || "由 MultiCut 保存",
        {},
        null
      )]
    }
  });
  const sourceUrl = safeNotionUrl(article.source.canonicalUrl, ["http:", "https:"]);
  if (sourceUrl) {
    blocks.push({
      object: "block",
      type: "bookmark",
      bookmark: { url: sourceUrl, caption: [textObject("微信公众号原文", {}, null)] }
    });
  } else {
    blocks.push(richBlock("paragraph", [textObject("微信公众号原文链接过长或无效，请在本地归档中查看。", {}, null)]));
  }
  blocks.push({ object: "block", type: "divider", divider: {} });
  const cover = findStandaloneCoverResource(article);
  if (cover) {
    blocks.push({
      __multicutImage: cover.relativePath,
      __originalUrl: cover.originalUrl,
      __caption: "封面"
    });
  }

  function flushInline(buffer, type = "paragraph") {
    if (!buffer.length) return;
    const parts = inlineParts($, buffer);
    let richText = [];
    let nextType = type;
    function flushRichText() {
      if (richText.some((item) => item.text.content.trim())) {
        blocks.push(...paragraphBlocks(richText, nextType));
        nextType = "paragraph";
      }
      richText = [];
    }
    for (const part of parts) {
      if (part.__multicutImage) {
        flushRichText();
        blocks.push(part);
        nextType = "paragraph";
      } else {
        richText.push(part);
      }
    }
    flushRichText();
    buffer.length = 0;
  }

  function visitChildren(nodes) {
    const inlineBuffer = [];
    for (const node of nodes) {
      if (node.type === "text" || (node.type === "tag" && (INLINE_TAGS.has(node.name) || node.name === "br"))) {
        inlineBuffer.push(node);
        continue;
      }
      flushInline(inlineBuffer);
      visit(node);
    }
    flushInline(inlineBuffer);
  }

  function visit(node) {
    if (node.type === "text") {
      const richText = inlineRichText($, [node]);
      if (richText.some((item) => item.text.content.trim())) blocks.push(...paragraphBlocks(richText));
      return;
    }
    if (node.type !== "tag") return;
    const tag = node.name.toLowerCase();
    if (tag === "img") {
      blocks.push(imagePlaceholder($, node));
      return;
    }
    if (/^h[1-6]$/.test(tag)) {
      const headingType = `heading_${Math.min(Number(tag.slice(1)), 3)}`;
      const children = [...(node.children || [])];
      flushInline(children, headingType);
      return;
    }
    if (tag === "blockquote") {
      const children = [...(node.children || [])];
      flushInline(children, "quote");
      return;
    }
    if (tag === "pre") {
      blocks.push(...codeBlocks($(node).text()));
      return;
    }
    if (tag === "hr") {
      blocks.push({ object: "block", type: "divider", divider: {} });
      return;
    }
    if (tag === "table") {
      blocks.push(...tableBlocks($, node));
      return;
    }
    if (tag === "ul" || tag === "ol") {
      const type = tag === "ul" ? "bulleted_list_item" : "numbered_list_item";
      for (const item of $(node).children("li").toArray()) {
        const children = [...(item.children || [])];
        flushInline(children, type);
      }
      return;
    }
    if (tag === "p" || tag === "div" || BLOCK_TAGS.has(tag)) {
      visitChildren(node.children || []);
      return;
    }
    visitChildren(node.children || []);
  }

  visitChildren($.root().contents().toArray());
  return blocks;
}

function markerBlock(marker) {
  return richBlock("paragraph", [textObject(marker, { code: true }, null)]);
}

function richTextPlainText(richText) {
  return (richText || []).map((item) => item.plain_text ?? item.text?.content ?? "").join("");
}

function blockContainsMarker(block, marker) {
  const value = block?.[block.type];
  return richTextPlainText(value?.rich_text).includes(marker);
}

export class NotionClient {
  constructor({ token, apiVersion = "2026-03-11", fetchImpl = fetch }) {
    this.token = token;
    this.apiVersion = apiVersion;
    this.fetchImpl = fetchImpl;
  }

  async request(endpoint, { method = "GET", body, multipart = false } = {}) {
    const replaySafe = method === "GET" || method === "HEAD";
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const headers = {
        authorization: `Bearer ${this.token}`,
        "notion-version": this.apiVersion
      };
      if (!multipart) headers["content-type"] = "application/json";
      let response;
      try {
        response = await this.fetchImpl(`${NOTION_API}${endpoint}`, {
          method,
          headers,
          body: multipart ? body : body === undefined ? undefined : JSON.stringify(body)
        });
      } catch (error) {
        if (replaySafe && attempt < 5) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        throw new AppError(502, "notion_network_error", "连接 Notion API 失败。", {
          reason: error.message,
          outcomeUnknown: !replaySafe
        });
      }
      if (response.ok) {
        try {
          return await response.json();
        } catch (error) {
          if (replaySafe && attempt < 5) {
            await sleep(500 * 2 ** attempt);
            continue;
          }
          throw new AppError(502, "notion_invalid_response", "Notion API 返回了无法读取的成功响应。", {
            reason: error.message,
            outcomeUnknown: !replaySafe
          });
        }
      }
      const payload = await response.json().catch(() => ({}));
      if ((response.status === 429 || (replaySafe && response.status >= 500)) && attempt < 5) {
        const retryAfter = Number(response.headers.get("retry-after") || 0);
        await sleep(Math.max(350, retryAfter * 1000 || 500 * 2 ** attempt));
        continue;
      }
      throw new AppError(
        response.status >= 400 && response.status < 500 ? 400 : 502,
        "notion_api_error",
        payload.message || `Notion API 返回 HTTP ${response.status}。`,
        {
          notionStatus: response.status,
          notionCode: payload.code,
          outcomeUnknown: !replaySafe && response.status >= 500
        }
      );
    }
  }

  createPage(parentPageId, title, marker) {
    return this.request("/v1/pages", {
      method: "POST",
      body: {
        parent: { page_id: parentPageId },
        properties: {
          title: {
            title: [textObject(Array.from(title).slice(0, 2000).join(""), {}, null)]
          }
        },
        children: [markerBlock(marker)]
      }
    });
  }

  appendBlocks(pageId, children) {
    return this.request(`/v1/blocks/${encodeURIComponent(pageId)}/children`, {
      method: "PATCH",
      body: { children }
    });
  }

  async listBlockChildren(blockId) {
    const results = [];
    let startCursor;
    do {
      const query = new URLSearchParams({ page_size: "100" });
      if (startCursor) query.set("start_cursor", startCursor);
      const page = await this.request(
        `/v1/blocks/${encodeURIComponent(blockId)}/children?${query.toString()}`
      );
      results.push(...(page.results || []));
      startCursor = page.has_more ? page.next_cursor : null;
    } while (startCursor);
    return results;
  }

  async pageHasMarker(pageId, marker) {
    const children = await this.listBlockChildren(pageId);
    return children.some((block) => blockContainsMarker(block, marker));
  }

  async findChildPagesByMarker(parentPageId, marker) {
    const children = await this.listBlockChildren(parentPageId);
    const matches = [];
    for (const child of children) {
      if (child.type !== "child_page" || !child.id) continue;
      if (await this.pageHasMarker(child.id, marker)) matches.push(child);
    }
    return matches;
  }

  async verifyReadable(blockId) {
    await this.request(
      `/v1/blocks/${encodeURIComponent(blockId)}/children?page_size=1`
    );
  }

  async uploadFile(filePath, resource) {
    const created = await this.request("/v1/file_uploads", {
      method: "POST",
      body: {
        mode: "single_part",
        filename: resource.fileName,
        content_type: resource.mime
      }
    });
    const bytes = await fs.readFile(filePath);
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: resource.mime }), resource.fileName);
    const uploaded = await this.request(`/v1/file_uploads/${encodeURIComponent(created.id)}/send`, {
      method: "POST",
      body: form,
      multipart: true
    });
    if (uploaded.status !== "uploaded") {
      throw new AppError(502, "notion_upload_failed", `Notion 未完成图片上传：${resource.fileName}`);
    }
    return uploaded.id;
  }
}

async function writeJob(filePath, job) {
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let temporaryHandle;
  try {
    temporaryHandle = await fs.open(temporaryPath, "wx", 0o600);
    await temporaryHandle.writeFile(`${JSON.stringify(job, null, 2)}\n`);
    await temporaryHandle.sync();
    await temporaryHandle.close();
    temporaryHandle = null;
    await fs.rename(temporaryPath, filePath);

    let directoryHandle;
    try {
      directoryHandle = await fs.open(path.dirname(filePath), "r");
      await directoryHandle.sync();
    } catch (error) {
      // Some filesystems do not support fsync on directories. The file itself
      // is still synced; retain portability while taking the stronger path
      // wherever Node and the filesystem expose it.
      if (!["EINVAL", "ENOTSUP", "EISDIR"].includes(error.code)) throw error;
    } finally {
      await directoryHandle?.close().catch(() => {});
    }
  } finally {
    await temporaryHandle?.close().catch(() => {});
    await fs.unlink(temporaryPath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

async function readJob(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

async function withArchiveQueue(archiveDirectory, task) {
  const key = path.resolve(archiveDirectory);
  const previous = archiveQueues.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const queued = previous.catch(() => {}).then(() => gate);
  archiveQueues.set(key, queued);
  await previous.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (archiveQueues.get(key) === queued) archiveQueues.delete(key);
  }
}

async function acquireFileLock(lockPath) {
  const token = crypto.randomUUID();
  let handle;
  while (!handle) {
    try {
      handle = await fs.open(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }

    let lock = {};
    let stat;
    try {
      [lock, stat] = await Promise.all([
        fs.readFile(lockPath, "utf8").then((value) => JSON.parse(value)).catch(() => ({})),
        fs.stat(lockPath)
      ]);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }

    const ownerAlive = isProcessAlive(lock.pid);
    const unownedAndOld = !Number.isInteger(lock.pid)
      && Date.now() - stat.mtimeMs >= UNOWNED_LOCK_STALE_MS;
    if (ownerAlive !== false && !unownedAndOld) {
      throw new AppError(409, "notion_export_locked", "这篇文章正在由另一个进程转存到 Notion，请稍后重试。", {
        lockPath,
        pid: lock.pid
      });
    }

    // Atomically claim the stale inode before removing it. If another process
    // won this rename race, loop back and contend for the newly created lock.
    const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomUUID()}`;
    try {
      await fs.rename(lockPath, stalePath);
      await fs.unlink(stalePath);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
  }

  try {
    await handle.writeFile(`${JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() })}\n`);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.unlink(lockPath).catch(() => {});
    throw error;
  }
  await handle.close();

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      const current = JSON.parse(await fs.readFile(lockPath, "utf8"));
      if (current.token === token) await fs.unlink(lockPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  };
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    // EPERM means the process exists but is owned by somebody else. Unknown
    // process-query failures fail closed to preserve mutual exclusion.
    return true;
  }
}

function countBlockElements(block) {
  const value = block?.[block.type];
  const children = Array.isArray(value?.children) ? value.children : [];
  return 1 + children.reduce((total, child) => total + countBlockElements(child), 0);
}

function takeBlockBatch(blocks, startIndex) {
  const batch = [];
  let elements = 0;
  for (let index = startIndex; index < blocks.length && batch.length < 99; index += 1) {
    const block = blocks[index];
    const nextElements = elements + countBlockElements(block);
    const nextBatch = [...batch, block];
    const bytes = Buffer.byteLength(JSON.stringify({ children: nextBatch }));
    if (batch.length && (nextElements > 900 || bytes > 450_000)) break;
    if (!batch.length && (nextElements > 900 || bytes > 450_000)) {
      throw new AppError(400, "notion_block_too_large", "单个内容块超过 Notion 请求限制，请改用 Markdown 或 ENEX 导出。", {
        blockType: block.type
      });
    }
    batch.push(block);
    elements = nextElements;
  }
  return batch;
}

function addWarning(job, warning) {
  job.warnings ||= [];
  if (!job.warnings.includes(warning)) job.warnings.push(warning);
}

function imageFallbackBlock(block) {
  const caption = truncateText(block.__caption || "未保存", 500);
  const originalUrl = safeNotionUrl(block.__originalUrl, ["http:", "https:"]);
  const label = truncateText(`[图片：${caption}]${originalUrl ? " 点击查看原图" : ""}`);
  return richBlock("paragraph", [textObject(label, {}, originalUrl)]);
}

function uploadedImageBlock(block, uploadId) {
  return {
    object: "block",
    type: "image",
    image: {
      type: "file_upload",
      file_upload: { id: uploadId },
      caption: block.__caption ? [textObject(truncateText(block.__caption), {}, null)] : []
    }
  };
}

function operationMarker(kind, article, suffix = crypto.randomUUID()) {
  const clipId = truncateText(article.id || article.contentHash || "clip", 80).replace(/\s+/g, "-");
  return `⟦multicut:${kind}:${clipId}:${suffix}⟧`;
}

function notionPageUrl(pageId) {
  return `https://www.notion.so/${String(pageId).replaceAll("-", "")}`;
}

function notionJobIdentity(article, config) {
  const resources = (article.resources || []).map((resource) => ({
    status: resource.status,
    relativePath: resource.relativePath,
    originalUrl: resource.originalUrl,
    mime: resource.mime,
    bytes: resource.bytes,
    sha256: resource.sha256
  }));
  const inputFingerprint = crypto.createHash("sha256").update(JSON.stringify({
    clipId: article.id || "",
    contentHash: article.contentHash || "",
    title: article.title,
    sourceUrl: article.source?.canonicalUrl,
    contentHtml: article.contentHtml,
    resources
  })).digest("hex");
  return {
    clipId: article.id || "",
    contentHash: article.contentHash || "",
    parentPageId: String(config.parentPageId),
    inputFingerprint
  };
}

function validateJobIdentity(job, identity) {
  const compatibleSchema = job.schemaVersion === NOTION_JOB_SCHEMA_VERSION
    && typeof job.inputFingerprint === "string"
    && typeof job.parentPageId === "string";
  if (!compatibleSchema) {
    throw new AppError(
      409,
      "notion_job_state_incompatible",
      "检测到旧版或不完整的 Notion 转存状态。为避免重复写入，MultiCut 不会自动升级或重放；请先人工核对远端页面。",
      { schemaVersion: job.schemaVersion }
    );
  }

  const mismatches = ["clipId", "contentHash", "parentPageId", "inputFingerprint"]
    .filter((key) => String(job[key] || "") !== String(identity[key] || ""));
  if (mismatches.length) {
    throw new AppError(
      409,
      "notion_job_identity_mismatch",
      "文章内容或 Notion 目标页已发生变化。为避免断点错位或写入错误页面，当前转存已停止。",
      { mismatches }
    );
  }
}

function unknownOutcomeError(kind, job) {
  const creating = kind === "create";
  return new AppError(
    409,
    creating ? "notion_create_outcome_unknown" : "notion_append_outcome_unknown",
    creating
      ? "Notion 创建页面的结果无法确认。MultiCut 已停止自动重试以避免重复页面；请确认网络恢复后再次点击以仅执行远端对账。"
      : "Notion 写入本批正文的结果无法确认。MultiCut 已停止自动重试以避免重复内容；请确认网络恢复后再次点击以仅执行远端对账。",
    {
      pageId: job.pageId,
      marker: creating ? job.createOperation?.marker : job.appendOperation?.marker
    }
  );
}

async function reconcileCreatedPage(client, config, job, jobPath) {
  const marker = job.createOperation?.marker;
  if (!marker) return false;
  const matches = await client.findChildPagesByMarker(config.parentPageId, marker);
  if (matches.length > 1) {
    throw new AppError(409, "notion_duplicate_create_marker", "Notion 中发现多个具有同一 MultiCut 标记的页面，已停止以避免继续写入错误页面。", {
      marker,
      pageIds: matches.map((page) => page.id)
    });
  }
  if (!matches.length) return false;
  const page = matches[0];
  job.pageId = page.id;
  job.pageUrl = page.url || notionPageUrl(page.id);
  job.createOperation.state = "completed";
  job.createOperation.completedAt = new Date().toISOString();
  job.status = "in_progress";
  await writeJob(jobPath, job);
  return true;
}

async function ensurePage({ article, client, config, job, jobPath }) {
  if (job.pageId) return;

  let mayCreate = false;
  if (!job.createOperation || job.createOperation.state === "failed") {
    // This GET is replay-safe and must happen before persisting a create
    // intent. A denied preflight therefore remains retryable after the user
    // grants Read Content, without being mistaken for an unknown POST.
    await client.verifyReadable(config.parentPageId);
    job.createOperation = {
      marker: job.createOperation?.marker || operationMarker("create", article),
      state: "pending",
      preparedAt: new Date().toISOString()
    };
    await writeJob(jobPath, job);
    mayCreate = true;
  } else {
    const reconciled = await reconcileCreatedPage(client, config, job, jobPath);
    if (reconciled) return;
    job.createOperation.state = "unknown";
    await writeJob(jobPath, job);
    throw unknownOutcomeError("create", job);
  }

  if (!mayCreate) return;
  let page;
  try {
    page = await client.createPage(config.parentPageId, article.title, job.createOperation.marker);
  } catch (error) {
    if (!error.details?.outcomeUnknown) {
      job.createOperation.state = "failed";
      job.createOperation.error = error.message;
      await writeJob(jobPath, job);
      throw error;
    }
    job.createOperation.state = "unknown";
    job.createOperation.error = error.message;
    await writeJob(jobPath, job);
    if (await reconcileCreatedPage(client, config, job, jobPath)) return;
    throw unknownOutcomeError("create", job);
  }

  // Keep local persistence outside the request catch. If the remote write
  // succeeded but this write fails, the durable state remains `pending` and a
  // later run reconciles the marker instead of treating creation as failed.
  job.pageId = page.id;
  job.pageUrl = page.url || notionPageUrl(page.id);
  job.createOperation.state = "completed";
  job.createOperation.completedAt = new Date().toISOString();
  await writeJob(jobPath, job);
}

async function reconcileAppend(client, job, jobPath) {
  const operation = job.appendOperation;
  if (!operation) return;
  if (operation.state === "completed") {
    job.nextBlock = Math.max(job.nextBlock || 0, operation.endBlock);
    return;
  }
  if (operation.state === "failed") {
    job.appendOperation = null;
    await writeJob(jobPath, job);
    return;
  }
  if (await client.pageHasMarker(job.pageId, operation.marker)) {
    operation.state = "completed";
    operation.completedAt = new Date().toISOString();
    job.nextBlock = operation.endBlock;
    await writeJob(jobPath, job);
    return;
  }
  operation.state = "unknown";
  await writeJob(jobPath, job);
  throw unknownOutcomeError("append", job);
}

async function resolveBatchImages({ rawBatch, resources, article, archiveDirectory, client, job, jobPath }) {
  const resolved = [];
  for (const block of rawBatch) {
    if (!block.__multicutImage) {
      resolved.push(block);
      continue;
    }

    const resource = resources.get(block.__multicutImage);
    if (resource?.status !== "saved") {
      addWarning(job, `图片未本地保存，Notion 中已降级为原图链接：${block.__originalUrl || block.__caption || "未知图片"}`);
      resolved.push(imageFallbackBlock(block));
      continue;
    }
    if (!SUPPORTED_IMAGE_MIMES.has(resource.mime)) {
      addWarning(job, `Notion 不支持图片格式 ${resource.mime || "unknown"}，已降级为原图链接：${resource.originalUrl}`);
      resolved.push(imageFallbackBlock(block));
      continue;
    }
    let resourceBytes = Number(resource.bytes);
    if (!Number.isFinite(resourceBytes) || resourceBytes < 0) {
      try {
        resourceBytes = (await fs.stat(path.join(archiveDirectory, resource.relativePath))).size;
      } catch (error) {
        addWarning(job, `无法读取本地图片，Notion 中已降级为原图链接：${resource.originalUrl}（${error.message}）`);
        resolved.push(imageFallbackBlock(block));
        continue;
      }
    }
    if (resourceBytes > MAX_SINGLE_PART_BYTES) {
      addWarning(job, `图片超过 Notion 单次上传的 20 MiB 限制，已降级为原图链接：${resource.originalUrl}`);
      resolved.push(imageFallbackBlock(block));
      continue;
    }

    try {
      let uploadId = job.uploads[resource.relativePath];
      if (!uploadId) {
        uploadId = await client.uploadFile(path.join(archiveDirectory, resource.relativePath), resource);
        job.uploads[resource.relativePath] = uploadId;
        await writeJob(jobPath, job);
      }
      resolved.push(uploadedImageBlock(block, uploadId));
    } catch (error) {
      addWarning(job, `图片上传失败，Notion 中已降级为原图链接：${resource.originalUrl}（${error.message}）`);
      resolved.push(imageFallbackBlock(block));
    }
  }
  return resolved;
}

async function appendBatch({ rawBatch, resources, article, archiveDirectory, client, job, jobPath }) {
  const startBlock = job.nextBlock;
  const endBlock = startBlock + rawBatch.length;
  const operation = {
    marker: operationMarker("batch", article, `${startBlock}:${crypto.randomUUID()}`),
    state: "pending",
    startBlock,
    endBlock,
    preparedAt: new Date().toISOString()
  };
  job.appendOperation = operation;

  let resolvedBatch = await resolveBatchImages({
    rawBatch,
    resources,
    article,
    archiveDirectory,
    client,
    job,
    jobPath
  });
  await writeJob(jobPath, job);

  let refreshedExpiredUploads = false;
  let replacedRejectedImages = false;
  while (true) {
    try {
      await client.appendBlocks(job.pageId, [...resolvedBatch, markerBlock(operation.marker)]);
    } catch (error) {
      if (error.details?.outcomeUnknown) {
        operation.state = "unknown";
        operation.error = error.message;
        await writeJob(jobPath, job);
        if (await client.pageHasMarker(job.pageId, operation.marker)) {
          operation.state = "completed";
          operation.completedAt = new Date().toISOString();
          job.nextBlock = endBlock;
          await writeJob(jobPath, job);
          return;
        }
        throw unknownOutcomeError("append", job);
      }

      const batchPaths = rawBatch
        .map((block) => block.__multicutImage)
        .filter((relativePath) => relativePath && job.uploads[relativePath]);
      const looksExpired = /(?:expired|file\s*upload|file_upload|not found)/i.test(error.message);
      if (looksExpired && batchPaths.length && !refreshedExpiredUploads) {
        for (const relativePath of batchPaths) delete job.uploads[relativePath];
        refreshedExpiredUploads = true;
        addWarning(job, "检测到过期的 Notion 图片上传凭证，已自动重新上传本批图片。");
        operation.state = "pending";
        await writeJob(jobPath, job);
        resolvedBatch = await resolveBatchImages({
          rawBatch,
          resources,
          article,
          archiveDirectory,
          client,
          job,
          jobPath
        });
        continue;
      }

      if (error.details?.notionStatus === 400
          && resolvedBatch.some((block) => block.type === "image")
          && !replacedRejectedImages) {
        for (const relativePath of batchPaths) delete job.uploads[relativePath];
        resolvedBatch = resolvedBatch.map((block, index) => (
          block.type === "image" ? imageFallbackBlock(rawBatch[index]) : block
        ));
        replacedRejectedImages = true;
        operation.state = "pending";
        addWarning(job, "Notion 拒绝了本批中的图片块；这些图片已降级为普通原图链接，正文继续写入。");
        await writeJob(jobPath, job);
        continue;
      }

      operation.state = "failed";
      operation.error = error.message;
      await writeJob(jobPath, job);
      throw error;
    }

    // As with page creation, a local checkpoint failure after a successful
    // append must leave the persisted operation pending for marker recovery.
    // Do not route that filesystem error through the remote-request catch.
    operation.state = "completed";
    operation.completedAt = new Date().toISOString();
    job.nextBlock = endBlock;
    await writeJob(jobPath, job);
    return;
  }
}

async function exportArticleToNotionLocked({ article, archiveDirectory, config, fetchImpl, exportsDirectory }) {
  const jobPath = path.join(exportsDirectory, "notion.json");
  const job = await readJob(jobPath);
  const identity = notionJobIdentity(article, config);
  if (Object.keys(job).length) {
    validateJobIdentity(job, identity);
    if (job.status === "completed") return job;
  } else {
    Object.assign(job, {
      schemaVersion: NOTION_JOB_SCHEMA_VERSION,
      status: "in_progress",
      ...identity,
      nextBlock: 0,
      uploads: {},
      warnings: [],
      startedAt: new Date().toISOString()
    });
    await writeJob(jobPath, job);
  }

  const client = new NotionClient({
    token: config.token,
    apiVersion: config.apiVersion,
    fetchImpl
  });
  const blocks = articleToNotionBlocks(article);
  await ensurePage({ article, client, config, job, jobPath });
  await client.verifyReadable(job.pageId);
  await reconcileAppend(client, job, jobPath);

  const resources = new Map((article.resources || []).map((resource) => [resource.relativePath, resource]));
  while (job.nextBlock < blocks.length) {
    const rawBatch = takeBlockBatch(blocks, job.nextBlock);
    await appendBatch({ rawBatch, resources, article, archiveDirectory, client, job, jobPath });
  }

  job.status = "completed";
  job.completedAt = new Date().toISOString();
  await writeJob(jobPath, job);
  return job;
}

export async function exportArticleToNotion({ article, archiveDirectory, config, fetchImpl = fetch }) {
  if (!config.token || !config.parentPageId) {
    throw new AppError(
      400,
      "notion_not_configured",
      "请先在 config.local.json 中填写 notion.token 和 notion.parentPageId，并把目标页面共享给该集成。"
    );
  }

  return withArchiveQueue(archiveDirectory, async () => {
    const exportsDirectory = path.join(archiveDirectory, "exports");
    await fs.mkdir(exportsDirectory, { recursive: true });
    const releaseLock = await acquireFileLock(path.join(exportsDirectory, "notion.lock"));
    try {
      return await exportArticleToNotionLocked({
        article,
        archiveDirectory,
        config,
        fetchImpl,
        exportsDirectory
      });
    } finally {
      await releaseLock();
    }
  });
}
