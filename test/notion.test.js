import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeCapture } from "../src/article.js";
import { articleToNotionBlocks, exportArticleToNotion } from "../src/notion.js";

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

function fakeNotion(options = {}) {
  const state = {
    calls: [],
    createPosts: 0,
    appendPatches: 0,
    fileUploadPosts: 0,
    parentChildren: [],
    pageChildren: new Map()
  };

  async function fetchImpl(url, request = {}) {
    const parsed = new URL(url);
    const method = request.method || "GET";
    const body = typeof request.body === "string" ? JSON.parse(request.body) : request.body;
    state.calls.push({ url, method, body, request });

    if (method === "POST" && parsed.pathname === "/v1/pages") {
      state.createPosts += 1;
      if (options.rateLimitCreateOnce && state.createPosts === 1) {
        return jsonResponse({ code: "rate_limited", message: "slow down" }, 429, { "retry-after": "0" });
      }
      if (options.createDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.createDelayMs));
      }
      const pageId = "page-1";
      if (!options.loseCreateWithoutCommit) {
        if (!state.pageChildren.has(pageId)) {
          state.parentChildren.push({
            object: "block",
            id: pageId,
            type: "child_page",
            child_page: { title: body.properties.title.title[0].text.content }
          });
          state.pageChildren.set(pageId, [...(body.children || [])]);
        }
      }
      if ((options.loseCreateResponse || options.loseCreateWithoutCommit) && state.createPosts === 1) {
        throw new Error("create response lost");
      }
      if (options.invalidCreateJsonOnce && state.createPosts === 1) {
        return new Response("{", { status: 200, headers: { "content-type": "application/json" } });
      }
      return jsonResponse({ id: pageId, url: "https://notion.so/page-1" });
    }

    const childrenMatch = parsed.pathname.match(/^\/v1\/blocks\/([^/]+)\/children$/);
    if (method === "GET" && childrenMatch) {
      const blockId = decodeURIComponent(childrenMatch[1]);
      if (options.denyParentRead && blockId === "parent") {
        return jsonResponse({ code: "restricted_resource", message: "read content required" }, 403);
      }
      const results = blockId === "parent"
        ? state.parentChildren
        : state.pageChildren.get(blockId) || [];
      return jsonResponse({ object: "list", results, has_more: false, next_cursor: null });
    }

    if (method === "PATCH" && childrenMatch) {
      state.appendPatches += 1;
      const blockId = decodeURIComponent(childrenMatch[1]);
      const hasImage = body.children.some((block) => block.type === "image");
      if (options.rejectImageBlocksOnce && hasImage && state.appendPatches === 1) {
        return jsonResponse({ code: "validation_error", message: "invalid image block" }, 400);
      }
      if (options.loseAppendWithoutCommit && state.appendPatches === 1) {
        throw new Error("append response lost before commit");
      }
      const current = state.pageChildren.get(blockId) || [];
      state.pageChildren.set(blockId, [...current, ...body.children]);
      if (options.loseAppendResponse && state.appendPatches === 1) {
        throw new Error("append response lost after commit");
      }
      if (options.invalidAppendJsonOnce && state.appendPatches === 1) {
        return new Response("{", { status: 200, headers: { "content-type": "application/json" } });
      }
      return jsonResponse({ object: "list", results: body.children });
    }

    if (method === "POST" && parsed.pathname === "/v1/file_uploads") {
      state.fileUploadPosts += 1;
      if (options.rejectFileUploads) {
        return jsonResponse({ code: "validation_error", message: "file rejected" }, 400);
      }
      return jsonResponse({ id: `upload-${state.fileUploadPosts}`, status: "pending" });
    }
    if (method === "POST" && /^\/v1\/file_uploads\/[^/]+\/send$/.test(parsed.pathname)) {
      const uploadId = parsed.pathname.split("/").at(-2);
      return jsonResponse({ id: uploadId, status: "uploaded" });
    }

    throw new Error(`unexpected ${method} ${url}`);
  }

  return { state, fetchImpl };
}

function simpleArticle(overrides = {}) {
  return {
    ...normalizeCapture({
      sourceUrl: "https://mp.weixin.qq.com/s/notion-state",
      title: "Notion 状态测试",
      contentHtml: "<p>这是用于验证 Notion 幂等状态机的完整测试正文。</p>"
    }),
    id: "clip-state",
    ...overrides
  };
}

const notionConfig = { token: "secret", parentPageId: "parent", apiVersion: "2026-03-11" };

async function tempArchive(t, prefix) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test("maps headings, long text, lists, tables, and images to Notion blocks without truncating", () => {
  const longText = "长".repeat(4200);
  const article = normalizeCapture({
    sourceUrl: "https://mp.weixin.qq.com/s/notion",
    title: "Notion 转换",
    contentHtml: `<h2>标题</h2><p><strong>${longText}</strong></p><ul><li>第一项</li><li>第二项</li></ul><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table><img src="https://mmbiz.qpic.cn/n.png" alt="插图">`
  });
  const blocks = articleToNotionBlocks(article);
  assert.ok(blocks.some((block) => block.type === "heading_2"));
  assert.ok(blocks.some((block) => block.type === "paragraph"));
  assert.equal(blocks.filter((block) => block.type === "bulleted_list_item").length, 2);
  assert.ok(blocks.some((block) => block.type === "table"));
  assert.ok(blocks.some((block) => block.__multicutImage));
  const richItems = blocks.flatMap((block) => block[block.type]?.rich_text || []);
  assert.ok(richItems.every((item) => Array.from(item.text.content).length <= 2000));
  assert.ok(richItems.filter((item) => item.text.content.includes("长")).length >= 3);
});

test("preserves tables beyond 100 rows by splitting them into multiple Notion table blocks", () => {
  const rows = Array.from({ length: 130 }, (_, index) => `<tr><td>${index}</td><td>第 ${index} 行</td></tr>`).join("");
  const article = normalizeCapture({
    sourceUrl: "https://mp.weixin.qq.com/s/large-table",
    title: "长表格",
    contentHtml: `<table><tr><th>序号</th><th>内容</th></tr>${rows}</table>`
  });
  const tables = articleToNotionBlocks(article).filter((block) => block.type === "table");
  assert.equal(tables.length, 3);
  const dataRows = tables.reduce((total, block) => total + block.table.children.length - 1, 0);
  assert.equal(dataRows, 130);
});

test("preserves images inside table cells as linked text", () => {
  const article = normalizeCapture({
    sourceUrl: "https://mp.weixin.qq.com/s/table-image",
    title: "表格图片",
    contentHtml: '<table><tr><td><img src="https://mmbiz.qpic.cn/table.png" alt="表格插图"></td></tr></table>'
  });
  const table = articleToNotionBlocks(article).find((block) => block.type === "table");
  const richText = table.table.children[0].table_row.cells[0];
  assert.match(richText[0].text.content, /表格插图/);
  assert.equal(richText[0].text.link.url, "https://mmbiz.qpic.cn/table.png");
});

test("adds a separately saved cover to Notion exactly once", () => {
  const coverUrl = "https://mmbiz.qpic.cn/cover.png";
  const base = normalizeCapture({
    sourceUrl: "https://mp.weixin.qq.com/s/cover",
    title: "封面文章",
    coverUrl,
    contentHtml: "<p>正文内容足够长，单独保存的封面图片应当准确位于正文前面。</p>"
  });
  const article = {
    ...base,
    resources: [{
      status: "saved",
      relativePath: "assets/cover.png",
      originalUrl: coverUrl,
      fileName: "cover.png",
      mime: "image/png",
      bytes: 10
    }]
  };
  const images = articleToNotionBlocks(article).filter((block) => block.__multicutImage);
  assert.equal(images.length, 1);
  assert.equal(images[0].__multicutImage, "assets/cover.png");
});

test("creates a Notion page, uploads local images, appends blocks, and persists an idempotent job", async (t) => {
  const archiveDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "multicut-notion-"));
  t.after(() => fs.rm(archiveDirectory, { recursive: true, force: true }));
  await fs.mkdir(path.join(archiveDirectory, "assets"));
  await fs.writeFile(path.join(archiveDirectory, "assets", "image.png"), Buffer.from("image"));
  const base = normalizeCapture({
    sourceUrl: "https://mp.weixin.qq.com/s/notion-export",
    title: "转存测试",
    contentHtml: '<p>正文</p><img src="https://mmbiz.qpic.cn/image.png" alt="图片">'
  });
  const article = {
    ...base,
    id: "clip-1",
    contentHtml: '<p>正文</p><img src="assets/image.png" data-multicut-original-src="https://mmbiz.qpic.cn/image.png" alt="图片">',
    resources: [{
      status: "saved",
      relativePath: "assets/image.png",
      fileName: "image.png",
      originalUrl: "https://mmbiz.qpic.cn/image.png",
      mime: "image/png",
      bytes: 5
    }]
  };
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.includes("/v1/blocks/parent/children")) return jsonResponse({ object: "list", results: [], has_more: false });
    if (url.endsWith("/v1/pages")) return jsonResponse({ id: "page-1", url: "https://notion.so/page-1" });
    if (url.endsWith("/v1/file_uploads")) return jsonResponse({ id: "upload-1", status: "pending" });
    if (url.endsWith("/v1/file_uploads/upload-1/send")) return jsonResponse({ id: "upload-1", status: "uploaded" });
    if (url.includes("/v1/blocks/page-1/children")) return jsonResponse({ object: "list", results: [] });
    throw new Error(`unexpected URL ${url}`);
  };
  const config = { token: "secret", parentPageId: "parent", apiVersion: "2026-03-11" };
  const result = await exportArticleToNotion({ article, archiveDirectory, config, fetchImpl });
  assert.equal(result.status, "completed");
  assert.equal(result.pageUrl, "https://notion.so/page-1");
  assert.ok(calls.some((call) => call.url.endsWith("/send") && call.options.body instanceof FormData));
  const appendCall = calls.find((call) => call.url.includes("/blocks/") && call.options.method === "PATCH");
  const appendBody = JSON.parse(appendCall.options.body);
  assert.ok(appendBody.children.some((block) => block.type === "image" && block.image.type === "file_upload"));

  const count = calls.length;
  const repeated = await exportArticleToNotion({ article, archiveDirectory, config, fetchImpl });
  assert.equal(repeated.pageId, "page-1");
  assert.equal(calls.length, count);
});

test("emits images wrapped at any inline depth in DOM order", () => {
  const article = normalizeCapture({
    sourceUrl: "https://mp.weixin.qq.com/s/inline-images",
    title: "行内图片",
    contentHtml: '<p>前<a href="https://example.com"><span><img src="https://mmbiz.qpic.cn/a.png" alt="A"></span>中</a>后<span><img src="https://mmbiz.qpic.cn/b.png" alt="B"></span>末</p>'
  });
  const content = articleToNotionBlocks(article).slice(3);
  assert.deepEqual(content.map((block) => block.__multicutImage ? "image" : block.type), [
    "paragraph",
    "image",
    "paragraph",
    "image",
    "paragraph"
  ]);
  assert.deepEqual(content.filter((block) => block.__multicutImage).map((block) => block.__caption), ["A", "B"]);
  assert.equal(content[0].paragraph.rich_text[0].text.content, "前");
  assert.equal(content[2].paragraph.rich_text.map((item) => item.text.content).join(""), "中后");
  assert.equal(content[4].paragraph.rich_text[0].text.content, "末");
});

test("drops overlong Notion links and replaces an overlong bookmark with text", () => {
  const longUrl = `https://example.com/${"a".repeat(2100)}`;
  const article = normalizeCapture({
    sourceUrl: longUrl,
    title: "长链接",
    contentHtml: `<p><a href="${longUrl}">仍保留这段完整的微信公众号文章链接文字内容用于阅读</a></p>`
  });
  const blocks = articleToNotionBlocks(article);
  assert.equal(blocks[1].type, "paragraph");
  const linkedText = blocks.flatMap((block) => block[block.type]?.rich_text || [])
    .find((item) => item.text.content === "仍保留这段完整的微信公众号文章链接文字内容用于阅读");
  assert.equal(linkedText.text.link, null);
});

test("reconciles lost create and append responses by marker without replaying writes", async (t) => {
  const archiveDirectory = await tempArchive(t, "multicut-notion-reconcile-");
  const notion = fakeNotion({ loseCreateResponse: true, loseAppendResponse: true });
  const result = await exportArticleToNotion({
    article: simpleArticle(),
    archiveDirectory,
    config: notionConfig,
    fetchImpl: notion.fetchImpl
  });
  assert.equal(result.status, "completed");
  assert.equal(result.pageId, "page-1");
  assert.equal(notion.state.createPosts, 1);
  assert.equal(notion.state.appendPatches, 1);
  const remoteChildren = notion.state.pageChildren.get("page-1");
  assert.ok(remoteChildren.some((block) => block.type === "paragraph"
    && block.paragraph.rich_text[0].text.content.includes("multicut:batch")));
});

test("treats unreadable 2xx create and append bodies as unknown and reconciles markers", async (t) => {
  const archiveDirectory = await tempArchive(t, "multicut-notion-invalid-success-");
  const notion = fakeNotion({ invalidCreateJsonOnce: true, invalidAppendJsonOnce: true });
  const result = await exportArticleToNotion({
    article: simpleArticle(),
    archiveDirectory,
    config: notionConfig,
    fetchImpl: notion.fetchImpl
  });
  assert.equal(result.status, "completed");
  assert.equal(notion.state.createPosts, 1);
  assert.equal(notion.state.appendPatches, 1);
});

test("persists an unknown create outcome and never automatically creates a second page", async (t) => {
  const archiveDirectory = await tempArchive(t, "multicut-notion-create-unknown-");
  const notion = fakeNotion({ loseCreateWithoutCommit: true });
  const run = () => exportArticleToNotion({
    article: simpleArticle(),
    archiveDirectory,
    config: notionConfig,
    fetchImpl: notion.fetchImpl
  });
  await assert.rejects(run, (error) => error.code === "notion_create_outcome_unknown");
  await assert.rejects(run, (error) => error.code === "notion_create_outcome_unknown");
  assert.equal(notion.state.createPosts, 1);
  const job = JSON.parse(await fs.readFile(path.join(archiveDirectory, "exports", "notion.json"), "utf8"));
  assert.equal(job.createOperation.state, "unknown");
});

test("persists an unknown append outcome and never automatically appends a second batch", async (t) => {
  const archiveDirectory = await tempArchive(t, "multicut-notion-append-unknown-");
  const notion = fakeNotion({ loseAppendWithoutCommit: true });
  const run = () => exportArticleToNotion({
    article: simpleArticle(),
    archiveDirectory,
    config: notionConfig,
    fetchImpl: notion.fetchImpl
  });
  await assert.rejects(run, (error) => error.code === "notion_append_outcome_unknown");
  await assert.rejects(run, (error) => error.code === "notion_append_outcome_unknown");
  assert.equal(notion.state.createPosts, 1);
  assert.equal(notion.state.appendPatches, 1);
  const job = JSON.parse(await fs.readFile(path.join(archiveDirectory, "exports", "notion.json"), "utf8"));
  assert.equal(job.appendOperation.state, "unknown");
});

test("serializes two in-process exports for the same archive", async (t) => {
  const archiveDirectory = await tempArchive(t, "multicut-notion-concurrent-");
  const notion = fakeNotion({ createDelayMs: 25 });
  const input = {
    article: simpleArticle(),
    archiveDirectory,
    config: notionConfig,
    fetchImpl: notion.fetchImpl
  };
  const [first, second] = await Promise.all([
    exportArticleToNotion(input),
    exportArticleToNotion(input)
  ]);
  assert.equal(first.pageId, "page-1");
  assert.equal(second.pageId, "page-1");
  assert.equal(notion.state.createPosts, 1);
  assert.equal(notion.state.appendPatches, 1);
});

test("refuses an existing cross-process lock before making a remote request", async (t) => {
  const archiveDirectory = await tempArchive(t, "multicut-notion-file-lock-");
  const exportsDirectory = path.join(archiveDirectory, "exports");
  await fs.mkdir(exportsDirectory, { recursive: true });
  await fs.writeFile(path.join(exportsDirectory, "notion.lock"), JSON.stringify({ pid: process.pid, token: "other" }));
  const notion = fakeNotion();
  await assert.rejects(
    exportArticleToNotion({
      article: simpleArticle(),
      archiveDirectory,
      config: notionConfig,
      fetchImpl: notion.fetchImpl
    }),
    (error) => error.code === "notion_export_locked"
  );
  assert.equal(notion.state.calls.length, 0);
});

test("reclaims a lock owned by a process that no longer exists", async (t) => {
  const archiveDirectory = await tempArchive(t, "multicut-notion-stale-lock-");
  const exportsDirectory = path.join(archiveDirectory, "exports");
  await fs.mkdir(exportsDirectory, { recursive: true });
  await fs.writeFile(path.join(exportsDirectory, "notion.lock"), JSON.stringify({
    pid: 99_999_999,
    token: "dead-owner"
  }));
  const notion = fakeNotion();
  const result = await exportArticleToNotion({
    article: simpleArticle(),
    archiveDirectory,
    config: notionConfig,
    fetchImpl: notion.fetchImpl
  });
  assert.equal(result.status, "completed");
  await assert.rejects(fs.access(path.join(exportsDirectory, "notion.lock")), { code: "ENOENT" });
});

test("fails closed when a resume uses changed content or a different parent page", async (t) => {
  const archiveDirectory = await tempArchive(t, "multicut-notion-job-identity-");
  const notion = fakeNotion({ loseAppendWithoutCommit: true });
  const run = (article = simpleArticle(), config = notionConfig) => exportArticleToNotion({
    article,
    archiveDirectory,
    config,
    fetchImpl: notion.fetchImpl
  });
  await assert.rejects(run(), (error) => error.code === "notion_append_outcome_unknown");
  const callCount = notion.state.calls.length;

  await assert.rejects(
    run(simpleArticle({ contentHash: "changed-content-hash" })),
    (error) => error.code === "notion_job_identity_mismatch"
  );
  await assert.rejects(
    run(simpleArticle(), { ...notionConfig, parentPageId: "different-parent" }),
    (error) => error.code === "notion_job_identity_mismatch"
  );
  assert.equal(notion.state.calls.length, callCount);
});

test("does not silently upgrade a legacy in-progress job without markers", async (t) => {
  const archiveDirectory = await tempArchive(t, "multicut-notion-legacy-job-");
  const exportsDirectory = path.join(archiveDirectory, "exports");
  await fs.mkdir(exportsDirectory, { recursive: true });
  await fs.writeFile(path.join(exportsDirectory, "notion.json"), JSON.stringify({
    schemaVersion: 1,
    status: "in_progress",
    pageId: "legacy-page",
    nextBlock: 3
  }));
  const notion = fakeNotion();
  await assert.rejects(
    exportArticleToNotion({
      article: simpleArticle(),
      archiveDirectory,
      config: notionConfig,
      fetchImpl: notion.fetchImpl
    }),
    (error) => error.code === "notion_job_state_incompatible"
  );
  assert.equal(notion.state.calls.length, 0);
});

test("verifies read access before the first remote mutation", async (t) => {
  const archiveDirectory = await tempArchive(t, "multicut-notion-read-preflight-");
  const behavior = { denyParentRead: true };
  const notion = fakeNotion(behavior);
  const input = {
    article: simpleArticle(),
    archiveDirectory,
    config: notionConfig,
    fetchImpl: notion.fetchImpl
  };
  await assert.rejects(
    exportArticleToNotion(input),
    (error) => error.code === "notion_api_error"
  );
  assert.equal(notion.state.createPosts, 0);
  assert.equal(notion.state.appendPatches, 0);

  behavior.denyParentRead = false;
  const result = await exportArticleToNotion(input);
  assert.equal(result.status, "completed");
  assert.equal(notion.state.createPosts, 1);
});

test("falls back unsupported, oversized, and failed uploads to ordinary links", async (t) => {
  const archiveDirectory = await tempArchive(t, "multicut-notion-image-fallback-");
  await fs.mkdir(path.join(archiveDirectory, "assets"));
  await fs.writeFile(path.join(archiveDirectory, "assets", "small.png"), Buffer.from("small"));
  const article = simpleArticle({
    contentHtml: [
      '<img src="assets/a.jxl" data-multicut-original-src="https://mmbiz.qpic.cn/a.jxl" alt="JPEG XL">',
      '<img src="assets/huge.png" data-multicut-original-src="https://mmbiz.qpic.cn/huge.png" alt="大图">',
      '<img src="assets/small.png" data-multicut-original-src="https://mmbiz.qpic.cn/small.png" alt="上传失败">'
    ].join(""),
    resources: [
      { status: "saved", relativePath: "assets/a.jxl", fileName: "a.jxl", originalUrl: "https://mmbiz.qpic.cn/a.jxl", mime: "image/jxl", bytes: 10 },
      { status: "saved", relativePath: "assets/huge.png", fileName: "huge.png", originalUrl: "https://mmbiz.qpic.cn/huge.png", mime: "image/png", bytes: 20 * 1024 * 1024 + 1 },
      { status: "saved", relativePath: "assets/small.png", fileName: "small.png", originalUrl: "https://mmbiz.qpic.cn/small.png", mime: "image/png", bytes: 5 }
    ]
  });
  const notion = fakeNotion({ rejectFileUploads: true });
  const result = await exportArticleToNotion({ article, archiveDirectory, config: notionConfig, fetchImpl: notion.fetchImpl });
  assert.equal(result.status, "completed");
  assert.equal(result.warnings.length, 3);
  assert.equal(notion.state.fileUploadPosts, 1);
  const appended = notion.state.pageChildren.get("page-1").slice(1);
  assert.equal(appended.filter((block) => block.type === "image").length, 0);
  assert.equal(appended.filter((block) => block.type === "paragraph"
    && block.paragraph.rich_text[0].text.link).length, 3);
});

test("retries a rejected image batch once with ordinary links", async (t) => {
  const archiveDirectory = await tempArchive(t, "multicut-notion-image-reject-");
  await fs.mkdir(path.join(archiveDirectory, "assets"));
  await fs.writeFile(path.join(archiveDirectory, "assets", "image.png"), Buffer.from("image"));
  const article = simpleArticle({
    contentHtml: '<p>正文</p><img src="assets/image.png" data-multicut-original-src="https://mmbiz.qpic.cn/image.png" alt="图片">',
    resources: [{
      status: "saved",
      relativePath: "assets/image.png",
      fileName: "image.png",
      originalUrl: "https://mmbiz.qpic.cn/image.png",
      mime: "image/png",
      bytes: 5
    }]
  });
  const notion = fakeNotion({ rejectImageBlocksOnce: true });
  const result = await exportArticleToNotion({ article, archiveDirectory, config: notionConfig, fetchImpl: notion.fetchImpl });
  assert.equal(result.status, "completed");
  assert.equal(notion.state.appendPatches, 2);
  assert.ok(result.warnings.some((warning) => warning.includes("拒绝了本批中的图片块")));
  assert.equal(notion.state.pageChildren.get("page-1").filter((block) => block.type === "image").length, 0);
});

test("retries a definitively rejected 429 create response", async (t) => {
  const archiveDirectory = await tempArchive(t, "multicut-notion-rate-limit-");
  const notion = fakeNotion({ rateLimitCreateOnce: true });
  const result = await exportArticleToNotion({
    article: simpleArticle(),
    archiveDirectory,
    config: notionConfig,
    fetchImpl: notion.fetchImpl
  });
  assert.equal(result.status, "completed");
  assert.equal(notion.state.createPosts, 2);
});
