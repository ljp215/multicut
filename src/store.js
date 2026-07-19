import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { localizeArticleAssets } from "./assets.js";
import { renderStandaloneArticle } from "./html.js";
import { articleToMarkdown } from "./markdown.js";
import { AppError } from "./errors.js";
import { writeManifest } from "./manifest.js";

function safeFileName(value) {
  const name = String(value || "article")
    .normalize("NFKC")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
  return name || "article";
}

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

async function collectArticleFiles(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collectArticleFiles(fullPath));
    else if (entry.isFile() && entry.name === "article.json") files.push(fullPath);
  }
  return files;
}

function warningForResource(resource) {
  return `图片未能本地化：${resource.originalUrl}（${resource.error || "未知错误"}）`;
}

export class ArchiveStore {
  constructor(config, dependencies = {}) {
    this.config = config;
    this.fetchImpl = dependencies.fetchImpl || fetch;
    this.indexPath = path.join(config.dataDir, "index.json");
    this.index = { schemaVersion: 1, clips: [] };
    this.writeQueue = Promise.resolve();
    this.mutationQueue = Promise.resolve();
  }

  async init() {
    const clipsDirectory = path.join(this.config.dataDir, "clips");
    await fs.mkdir(clipsDirectory, { recursive: true });
    await fs.mkdir(path.join(this.config.dataDir, ".tmp"), { recursive: true });
    this.index = await readJson(this.indexPath, { schemaVersion: 1, clips: [] });
    if (!Array.isArray(this.index.clips)) throw new Error("data/index.json 格式无效");
    await this.reconcileIndex(clipsDirectory);
  }

  list() {
    return [...this.index.clips].sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
  }

  findByHash(contentHash) {
    return this.index.clips.find((clip) => clip.contentHash === contentHash);
  }

  async get(id) {
    const record = this.index.clips.find((clip) => clip.id === id);
    if (!record) throw new AppError(404, "clip_not_found", "没有找到这条剪藏。", { id });
    const archiveDirectory = path.join(this.config.dataDir, record.relativeDirectory);
    const article = await readJson(path.join(archiveDirectory, "article.json"));
    return { record, article, archiveDirectory };
  }

  enqueueMutation(task) {
    const pending = this.mutationQueue.catch(() => {}).then(task);
    this.mutationQueue = pending.catch(() => {});
    return pending;
  }

  recordFor(article, relativeDirectory, hasMhtml = false) {
    const resources = article.resources || [];
    return {
      id: article.id,
      title: article.title,
      accountName: article.accountName,
      author: article.author,
      publishedAt: article.publishedAt,
      capturedAt: article.source.capturedAt,
      sourceUrl: article.source.canonicalUrl,
      platform: article.source.platform,
      method: article.source.method,
      contentHash: article.contentHash,
      imageCount: resources.filter((resource) => resource.status === "saved").length,
      imageTotal: resources.length,
      warningCount: resources.filter((resource) => resource.status !== "saved").length,
      hasMhtml: Boolean(hasMhtml),
      relativeDirectory
    };
  }

  async reconcileIndex(clipsDirectory) {
    const records = [];
    for (const articlePath of await collectArticleFiles(clipsDirectory)) {
      const archiveDirectory = path.dirname(articlePath);
      const article = await readJson(articlePath);
      article.id ||= path.basename(archiveDirectory);
      const snapshotPath = path.join(archiveDirectory, "source", "page.mhtml");
      let snapshotStat;
      try {
        snapshotStat = await fs.stat(snapshotPath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const hasMhtml = Boolean(snapshotStat?.isFile());
      const expectedSnapshot = hasMhtml
        ? { type: "mhtml", path: "source/page.mhtml", bytes: snapshotStat.size }
        : undefined;
      if (JSON.stringify(article.sourceSnapshot) !== JSON.stringify(expectedSnapshot)) {
        if (expectedSnapshot) article.sourceSnapshot = expectedSnapshot;
        else delete article.sourceSnapshot;
        await this.writeArticleJson(article, archiveDirectory);
        await writeManifest(archiveDirectory, article);
      }
      const relativeDirectory = path.relative(this.config.dataDir, archiveDirectory);
      records.push(this.recordFor(article, relativeDirectory, hasMhtml));
    }
    this.index = { schemaVersion: 1, clips: records };
    await this.persistIndex();
  }

  create(article) {
    return this.enqueueMutation(() => this.createSerialized(article));
  }

  async createSerialized(article) {
    const duplicate = this.findByHash(article.contentHash);
    if (duplicate) {
      const existing = await this.retryAssetsSerialized(duplicate.id);
      const metadata = {};
      for (const field of ["accountName", "author", "publishedAt", "summary", "coverUrl"]) {
        if (!existing.article[field] && article[field]) metadata[field] = article[field];
      }
      if (Object.keys(metadata).length) {
        existing.article = { ...existing.article, ...metadata };
        await this.writeGeneratedArticleFiles(existing.article, existing.archiveDirectory);
        Object.assign(existing.record, this.recordFor(
          existing.article,
          existing.record.relativeDirectory,
          existing.record.hasMhtml
        ));
        await this.persistIndex();
      }
      return { ...existing, duplicate: true };
    }

    const date = new Date(article.source.capturedAt);
    const datePrefix = date.toISOString().replace(/[-:]/g, "").slice(0, 15).replace("T", "-");
    const id = `${datePrefix}-${article.contentHash.slice(0, 10)}`;
    const relativeDirectory = path.join(
      "clips",
      String(date.getUTCFullYear()),
      String(date.getUTCMonth() + 1).padStart(2, "0"),
      id
    );
    const archiveDirectory = path.join(this.config.dataDir, relativeDirectory);
    const temporaryDirectory = path.join(
      this.config.dataDir,
      ".tmp",
      `${id}-${crypto.randomBytes(5).toString("hex")}`
    );
    await fs.mkdir(temporaryDirectory, { recursive: true });

    try {
      const localized = await localizeArticleAssets(
        article,
        temporaryDirectory,
        this.config.assetDownload,
        { fetchImpl: this.fetchImpl }
      );
      const archivedArticle = { ...localized.article, id, warnings: localized.warnings };
      if (article.sourceHtml) {
        await fs.mkdir(path.join(temporaryDirectory, "source"), { recursive: true });
        await fs.writeFile(path.join(temporaryDirectory, "source", "original-response.html"), article.sourceHtml);
      }
      await Promise.all([
        fs.writeFile(
          path.join(temporaryDirectory, "article.json"),
          `${JSON.stringify(archivedArticle, null, 2)}\n`
        ),
        fs.writeFile(path.join(temporaryDirectory, "article.html"), renderStandaloneArticle(archivedArticle)),
        fs.writeFile(path.join(temporaryDirectory, "article.md"), articleToMarkdown(archivedArticle))
      ]);
      await writeManifest(temporaryDirectory, archivedArticle);
      await fs.mkdir(path.dirname(archiveDirectory), { recursive: true });
      await fs.rename(temporaryDirectory, archiveDirectory);

      const record = this.recordFor(archivedArticle, relativeDirectory, false);
      this.index.clips.push(record);
      await this.persistIndex();
      return { record, article: archivedArticle, archiveDirectory, duplicate: false };
    } catch (error) {
      await fs.rm(temporaryDirectory, { recursive: true, force: true });
      throw error;
    }
  }

  async persistIndex() {
    this.writeQueue = this.writeQueue.catch(() => {}).then(async () => {
      const temporaryPath = `${this.indexPath}.${process.pid}.tmp`;
      await fs.writeFile(temporaryPath, `${JSON.stringify(this.index, null, 2)}\n`);
      await fs.rename(temporaryPath, this.indexPath);
    });
    return this.writeQueue;
  }

  async writeGeneratedArticleFiles(article, archiveDirectory) {
    const stagingDirectory = path.join(
      this.config.dataDir,
      ".tmp",
      `generated-${article.id}-${crypto.randomBytes(5).toString("hex")}`
    );
    await fs.mkdir(stagingDirectory, { recursive: true });
    try {
      await Promise.all([
        fs.writeFile(path.join(stagingDirectory, "article.json"), `${JSON.stringify(article, null, 2)}\n`),
        fs.writeFile(path.join(stagingDirectory, "article.html"), renderStandaloneArticle(article)),
        fs.writeFile(path.join(stagingDirectory, "article.md"), articleToMarkdown(article))
      ]);
      for (const fileName of ["article.json", "article.html", "article.md"]) {
        await fs.rename(path.join(stagingDirectory, fileName), path.join(archiveDirectory, fileName));
      }
      await writeManifest(archiveDirectory, article);
    } finally {
      await fs.rm(stagingDirectory, { recursive: true, force: true });
    }
  }

  async writeArticleJson(article, archiveDirectory) {
    const temporaryPath = path.join(
      this.config.dataDir,
      ".tmp",
      `article-${article.id}-${crypto.randomBytes(5).toString("hex")}.json`
    );
    await fs.writeFile(temporaryPath, `${JSON.stringify(article, null, 2)}\n`);
    await fs.rename(temporaryPath, path.join(archiveDirectory, "article.json"));
  }

  retryAssets(id) {
    return this.enqueueMutation(() => this.retryAssetsSerialized(id));
  }

  async retryAssetsSerialized(id) {
    const existing = await this.get(id);
    const failedResources = (existing.article.resources || []).filter((resource) => resource.status !== "saved");
    if (!failedResources.length) {
      return {
        ...existing,
        retried: false,
        retrySummary: { attempted: 0, saved: 0, remaining: 0 }
      };
    }

    const failedUrls = new Set(failedResources.map((resource) => resource.originalUrl));
    const retryDirectory = path.join(
      this.config.dataDir,
      ".tmp",
      `retry-${id}-${crypto.randomBytes(5).toString("hex")}`
    );
    await fs.mkdir(retryDirectory, { recursive: true });
    try {
      const retryInput = {
        ...existing.article,
        coverUrl: failedUrls.has(existing.article.coverUrl) ? existing.article.coverUrl : ""
      };
      const existingBytes = (existing.article.resources || [])
        .filter((resource) => resource.status === "saved")
        .reduce((total, resource) => total + (resource.bytes || 0), 0);
      const retryLimits = {
        ...this.config.assetDownload,
        maxTotalBytes: Math.max(0, this.config.assetDownload.maxTotalBytes - existingBytes)
      };
      const localized = await localizeArticleAssets(
        retryInput,
        retryDirectory,
        retryLimits,
        { fetchImpl: this.fetchImpl }
      );
      const retriedByUrl = new Map(localized.resources.map((resource) => [resource.originalUrl, resource]));
      const mergedResources = (existing.article.resources || []).map((resource) => {
        return retriedByUrl.get(resource.originalUrl) || resource;
      });
      const savedOnRetry = mergedResources.filter((resource) => {
        return resource.status === "saved" && failedUrls.has(resource.originalUrl);
      });
      for (const resource of savedOnRetry) {
        await fs.copyFile(
          path.join(retryDirectory, resource.relativePath),
          path.join(existing.archiveDirectory, resource.relativePath)
        );
      }
      const warnings = mergedResources
        .filter((resource) => resource.status !== "saved")
        .map(warningForResource);
      const article = {
        ...existing.article,
        contentHtml: localized.article.contentHtml,
        resources: mergedResources,
        warnings
      };
      await this.writeGeneratedArticleFiles(article, existing.archiveDirectory);
      Object.assign(existing.record, this.recordFor(
        article,
        existing.record.relativeDirectory,
        existing.record.hasMhtml
      ));
      await this.persistIndex();
      return {
        record: existing.record,
        article,
        archiveDirectory: existing.archiveDirectory,
        retried: true,
        retrySummary: {
          attempted: failedResources.length,
          saved: savedOnRetry.length,
          remaining: warnings.length
        }
      };
    } finally {
      await fs.rm(retryDirectory, { recursive: true, force: true });
    }
  }

  pathsFor(record) {
    const base = `/api/clips/${encodeURIComponent(record.id)}`;
    return {
      article: `${base}/article`,
      html: `${base}/file/article.html`,
      markdown: `${base}/file/article.md`,
      enex: `${base}/export/evernote`,
      mhtml: `${base}/file/source/page.mhtml`
    };
  }

  safeDownloadName(article, extension) {
    return `${safeFileName(article.title)}.${extension}`;
  }

  saveMhtml(id, bytes) {
    return this.enqueueMutation(() => this.saveMhtmlSerialized(id, bytes));
  }

  async saveMhtmlSerialized(id, bytes) {
    const { record, article, archiveDirectory } = await this.get(id);
    const sourceDirectory = path.join(archiveDirectory, "source");
    await fs.mkdir(sourceDirectory, { recursive: true });
    const temporaryPath = path.join(
      this.config.dataDir,
      ".tmp",
      `mhtml-${id}-${crypto.randomBytes(5).toString("hex")}.tmp`
    );
    await fs.writeFile(temporaryPath, bytes);
    await fs.rename(temporaryPath, path.join(sourceDirectory, "page.mhtml"));
    const snapshotStat = await fs.stat(path.join(sourceDirectory, "page.mhtml"));
    record.hasMhtml = true;
    article.sourceSnapshot = { type: "mhtml", path: "source/page.mhtml", bytes: snapshotStat.size };
    await this.writeArticleJson(article, archiveDirectory);
    await writeManifest(archiveDirectory, article);
    await this.persistIndex();
    return { ok: true, id, bytes: snapshotStat.size, hasMhtml: true };
  }
}
