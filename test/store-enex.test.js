import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeCapture } from "../src/article.js";
import { articleToEnex } from "../src/enex.js";
import { ArchiveStore } from "../src/store.js";
import { verifyArchive } from "../src/verify.js";

function testConfig(dataDir) {
  return {
    dataDir,
    assetDownload: {
      maxImages: 10,
      maxBytesPerImage: 1024 * 1024,
      maxTotalBytes: 5 * 1024 * 1024,
      timeoutMs: 1000
    }
  };
}

test("archives a clip atomically, localizes images, deduplicates, and exports valid ENEX resources", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "multicut-store-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const imageBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from("test-png-payload")
  ]);
  const coverBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from("cover-png-payload")
  ]);
  const fetchImpl = async (url) => {
    const bytes = String(url).includes("cover") ? coverBytes : imageBytes;
    return new Response(bytes, {
    status: 200,
    // Some WeChat CDN responses are mislabeled; the archiver must trust image bytes, not this header.
      headers: { "content-type": "application/octet-stream", "content-length": String(bytes.length) }
    });
  };
  const store = new ArchiveStore(testConfig(dataDir), { fetchImpl });
  await store.init();
  const article = normalizeCapture({
    sourceUrl: "https://mp.weixin.qq.com/s/test",
    title: "带图片的文章",
    accountName: "测试号",
    coverUrl: "https://mmbiz.qpic.cn/cover.png",
    contentHtml: '<p>正文内容足够长，应该被完整归档。</p><img src="https://mmbiz.qpic.cn/a.png" alt="图 A">'
  });
  Object.defineProperty(article, "sourceHtml", { value: "<html>原始响应</html>", enumerable: false });

  const created = await store.create(article);
  assert.equal(created.duplicate, false);
  assert.equal(created.record.imageCount, 2);
  assert.equal(created.record.imageTotal, 2);
  assert.match(created.article.contentHtml, /src="assets\/002-/);
  const files = await fs.readdir(created.archiveDirectory);
  assert.deepEqual(files.sort(), ["article.html", "article.json", "article.md", "assets", "manifest.json", "source"]);
  const manifest = JSON.parse(await fs.readFile(path.join(created.archiveDirectory, "manifest.json"), "utf8"));
  assert.ok(manifest.files.some((file) => file.path === "article.html" && /^[a-f0-9]{64}$/.test(file.sha256)));
  assert.ok(manifest.files.some((file) => file.path === "source/original-response.html"));
  assert.equal((await verifyArchive(created.archiveDirectory)).ok, true);
  assert.match(await fs.readFile(path.join(created.archiveDirectory, "article.html"), "utf8"), /class="cover" src="assets\/001-/);
  assert.match(await fs.readFile(path.join(created.archiveDirectory, "article.md"), "utf8"), /!\[封面\]\(assets\/001-/);

  const duplicate = await store.create({
    ...article,
    author: "测试作者",
    publishedAt: "2026-07-18T13:29:00.000Z"
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.article.author, "测试作者");
  assert.equal(duplicate.article.publishedAt, "2026-07-18T13:29:00.000Z");
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].author, "测试作者");
  assert.match(await fs.readFile(path.join(created.archiveDirectory, "article.md"), "utf8"), /author: "测试作者"/);
  assert.equal((await verifyArchive(created.archiveDirectory)).ok, true);

  const enex = await articleToEnex(created.article, created.archiveDirectory);
  const md5 = crypto.createHash("md5").update(imageBytes).digest("hex");
  assert.match(enex, new RegExp(`<en-media[^>]+hash="${md5}"`));
  assert.equal((enex.match(/<en-media/g) || []).length, 2);
  assert.match(enex, new RegExp(imageBytes.toString("base64")));
  assert.match(enex, /<source-url>https:\/\/mp\.weixin\.qq\.com\/s\/test<\/source-url>/);
  assert.match(enex, /<resource-attributes><source-url>[^<]+<\/source-url><file-name>[^<]+<\/file-name><\/resource-attributes>/);
  assert.doesNotMatch(enex, /<script/i);

  await store.saveMhtml(created.record.id, Buffer.from("MIME-Version: 1.0\nContent-Type: multipart/related\n"));
  assert.equal((await store.get(created.record.id)).article.sourceSnapshot.type, "mhtml");
  assert.equal((await store.get(created.record.id)).record.hasMhtml, true);
  const replacementSnapshot = Buffer.from("MIME-Version: 1.0\nContent-Type: multipart/related\n\nreplacement");
  const replaced = await store.saveMhtml(created.record.id, replacementSnapshot);
  const afterReplacement = await store.get(created.record.id);
  assert.equal(replaced.bytes, replacementSnapshot.length);
  assert.equal(afterReplacement.article.sourceSnapshot.bytes, replacementSnapshot.length);
  assert.deepEqual(
    await fs.readFile(path.join(created.archiveDirectory, "source", "page.mhtml")),
    replacementSnapshot
  );
});

test("serializes concurrent creates so identical content produces one archive", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "multicut-concurrent-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const store = new ArchiveStore(testConfig(dataDir), { fetchImpl: async () => new Response("", { status: 404 }) });
  await store.init();
  const article = normalizeCapture({
    sourceUrl: "https://mp.weixin.qq.com/s/concurrent",
    title: "并发剪藏",
    contentHtml: "<p>同一篇文章被多个请求同时提交时只应留下一个归档。</p>"
  });

  const results = await Promise.all(Array.from({ length: 8 }, () => store.create(article)));
  assert.equal(results.filter((result) => !result.duplicate).length, 1);
  assert.equal(results.filter((result) => result.duplicate).length, 7);
  assert.equal(store.list().length, 1);
  const yearDirectory = path.join(dataDir, "clips", String(new Date().getUTCFullYear()));
  const articleFiles = [];
  async function findArticles(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) await findArticles(fullPath);
      else if (entry.name === "article.json") articleFiles.push(fullPath);
    }
  }
  await findArticles(yearDirectory);
  assert.equal(articleFiles.length, 1);
});

test("rebuilds the index from on-disk article archives after an interrupted index write", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "multicut-reconcile-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const config = testConfig(dataDir);
  config.assetDownload.maxImages = 0;
  const firstStore = new ArchiveStore(config);
  await firstStore.init();
  const created = await firstStore.create(normalizeCapture({
    sourceUrl: "https://mp.weixin.qq.com/s/orphan",
    title: "孤儿归档",
    contentHtml: "<p>正文已经安全落盘，但模拟索引没有记录这篇文章。</p>"
  }));
  await fs.writeFile(path.join(dataDir, "index.json"), '{"schemaVersion":1,"clips":[]}\n');

  const restarted = new ArchiveStore(config);
  await restarted.init();
  assert.equal(restarted.list().length, 1);
  assert.equal(restarted.list()[0].id, created.record.id);
  assert.equal((await restarted.get(created.record.id)).article.title, "孤儿归档");
});

test("automatically retries only remote images when duplicate content is captured again", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "multicut-retry-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const imageBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from("retry-success")
  ]);
  let imageAvailable = false;
  let requests = 0;
  const fetchImpl = async () => {
    requests += 1;
    if (!imageAvailable) return new Response("unavailable", { status: 503 });
    return new Response(imageBytes, {
      status: 200,
      headers: { "content-type": "image/png", "content-length": String(imageBytes.length) }
    });
  };
  const store = new ArchiveStore(testConfig(dataDir), { fetchImpl });
  await store.init();
  const article = normalizeCapture({
    sourceUrl: "https://mp.weixin.qq.com/s/retry",
    title: "图片补抓",
    contentHtml: '<p>正文先落盘，图片稍后恢复。</p><img src="https://mmbiz.qpic.cn/retry.png" alt="待补图片">'
  });

  const first = await store.create(article);
  assert.equal(first.record.imageCount, 0);
  assert.equal(first.record.warningCount, 1);
  imageAvailable = true;
  const duplicate = await store.create(article);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.retried, true);
  assert.deepEqual(duplicate.retrySummary, { attempted: 1, saved: 1, remaining: 0 });
  assert.equal(duplicate.record.imageCount, 1);
  assert.equal(duplicate.record.warningCount, 0);
  assert.match(duplicate.article.contentHtml, /src="assets\/001-/);
  assert.equal(requests, 4);
  assert.equal((await verifyArchive(duplicate.archiveDirectory)).ok, true);
});

test("ENEX filters invalid XML, splits oversized notes, and converts unsupported image MIME types", async (t) => {
  const archiveDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "multicut-enex-edge-"));
  t.after(() => fs.rm(archiveDirectory, { recursive: true, force: true }));
  await fs.mkdir(path.join(archiveDirectory, "assets"));
  const sharp = (await import("sharp")).default;
  const webp = await sharp({
    create: { width: 2, height: 2, channels: 4, background: { r: 30, g: 120, b: 200, alpha: 1 } }
  }).webp().toBuffer();
  await fs.writeFile(path.join(archiveDirectory, "assets", "edge.webp"), webp);
  const text = "文&".repeat(800);
  const base = normalizeCapture({
    sourceUrl: "https://mp.weixin.qq.com/s/enex-edge",
    title: `${"标题".repeat(180)}\u0001`,
    contentHtml: `<p>${text}</p><img src="https://mmbiz.qpic.cn/edge.webp" alt="边界图片">`
  });
  const article = {
    ...base,
    id: "enex-edge",
    contentHtml: `<p>${text}</p><img src="assets/edge.webp" data-multicut-original-src="https://mmbiz.qpic.cn/edge.webp" alt="边界图片">`,
    resources: [{
      status: "saved",
      relativePath: "assets/edge.webp",
      fileName: "edge.webp",
      originalUrl: "https://mmbiz.qpic.cn/edge.webp",
      mime: "image/webp",
      bytes: webp.length
    }]
  };

  const enex = await articleToEnex(article, archiveDirectory, { maxContentCharacters: 700 });
  assert.ok((enex.match(/<note>/g) || []).length > 1);
  assert.doesNotMatch(enex, /\u0001/);
  for (const title of enex.matchAll(/<title>(.*?)<\/title>/g)) {
    assert.ok(Array.from(title[1]).length <= 255);
  }
  assert.match(enex, /<mime>image\/png<\/mime>/);
  assert.match(enex, /<file-name>edge\.png<\/file-name>/);
  assert.equal((enex.match(/文/g) || []).length, 800);
  assert.ok((enex.match(/&amp;/g) || []).length >= 800);
});
