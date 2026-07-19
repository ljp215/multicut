import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import * as cheerio from "cheerio";
import { collectRemoteImages } from "./article.js";
import { fetchPublicUrl, releasePublicResponse } from "./network.js";

const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const MIME_EXTENSIONS = new Map([
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/gif", ".gif"],
  ["image/webp", ".webp"],
  ["image/avif", ".avif"],
  ["image/bmp", ".bmp"]
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sniffImageMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (bytes.length >= 12
      && bytes.subarray(0, 4).toString("ascii") === "RIFF"
      && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (bytes.length >= 2 && bytes.subarray(0, 2).toString("ascii") === "BM") return "image/bmp";
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = bytes.subarray(8, 12).toString("ascii");
    if (brand === "avif" || brand === "avis") return "image/avif";
  }
  return "";
}

async function readLimitedBody(response, maxBytes) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("image size limit exceeded");
        throw new Error("图片超过单图大小限制");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function downloadOne(image, index, directory, articleUrl, limits, fetchImpl) {
  const response = await fetchPublicUrl(image.src, {
    signal: AbortSignal.timeout(limits.timeoutMs),
    headers: {
      "user-agent": USER_AGENT,
      accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8,*/*;q=0.5",
      referer: articleUrl
    }
  }, fetchImpl);
  try {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const advertised = Number(response.headers.get("content-length") || 0);
    if (advertised > limits.maxBytesPerImage) throw new Error("图片超过单图大小限制");
    const bytes = await readLimitedBody(response, limits.maxBytesPerImage);
    const mime = sniffImageMime(bytes);
    if (!mime || !MIME_EXTENSIONS.has(mime)) {
      throw new Error("图片内容与受支持的位图格式不符");
    }
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const fileName = `${String(index + 1).padStart(3, "0")}-${sha256.slice(0, 12)}${MIME_EXTENSIONS.get(mime)}`;
    await fs.writeFile(path.join(directory, fileName), bytes);
    return {
      originalUrl: image.src,
      relativePath: `assets/${fileName}`,
      fileName,
      alt: image.alt,
      mime,
      bytes: bytes.length,
      sha256,
      status: "saved"
    };
  } finally {
    await releasePublicResponse(response);
  }
}

function isRetryableDownloadError(error) {
  const status = Number(String(error.message || "").match(/^HTTP (\d{3})$/)?.[1]);
  if (status) return status === 408 || status === 425 || status === 429 || status >= 500;
  if ([
    "private_url_blocked",
    "invalid_url",
    "url_credentials_blocked",
    "too_many_redirects"
  ].includes(error.code)) return false;
  return !/(?:超过.*大小限制|不支持的图片类型|图片内容与受支持的位图格式不符)/.test(error.message || "");
}

async function downloadWithRetry(image, index, directory, articleUrl, limits, fetchImpl) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await downloadOne(image, index, directory, articleUrl, limits, fetchImpl);
    } catch (error) {
      lastError = error;
      if (attempt === 2 || !isRetryableDownloadError(error)) throw error;
      await sleep(250 * 2 ** attempt);
    }
  }
  throw lastError;
}

export async function localizeArticleAssets(article, archiveDirectory, limits, { fetchImpl = fetch } = {}) {
  const assetsDirectory = path.join(archiveDirectory, "assets");
  await fs.mkdir(assetsDirectory, { recursive: true });
  const allCandidates = collectRemoteImages(article);
  const candidates = allCandidates.slice(0, limits.maxImages);
  const resources = new Array(allCandidates.length);
  let cursor = 0;
  let totalBytes = 0;

  async function worker() {
    while (cursor < candidates.length) {
      const index = cursor;
      cursor += 1;
      const candidate = candidates[index];
      try {
        const resource = await downloadWithRetry(
          candidate,
          index,
          assetsDirectory,
          article.source.url,
          limits,
          fetchImpl
        );
        if (totalBytes + resource.bytes > limits.maxTotalBytes) {
          await fs.unlink(path.join(archiveDirectory, resource.relativePath));
          throw new Error("文章图片累计超过大小限制");
        }
        totalBytes += resource.bytes;
        resources[index] = resource;
      } catch (error) {
        resources[index] = {
          originalUrl: candidate.src,
          alt: candidate.alt,
          status: "remote-only",
          error: error.message
        };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, worker));
  for (let index = candidates.length; index < allCandidates.length; index += 1) {
    resources[index] = {
      originalUrl: allCandidates[index].src,
      alt: allCandidates[index].alt,
      status: "remote-only",
      error: `超过每篇最多 ${limits.maxImages} 张图片的下载限制`
    };
  }
  const localized = new Map(
    resources.filter((resource) => resource.status === "saved")
      .map((resource) => [resource.originalUrl, resource.relativePath])
  );
  const $ = cheerio.load(article.contentHtml, null, false);
  $("img[src]").each((_, element) => {
    const src = $(element).attr("src");
    if (localized.has(src)) $(element).attr("src", localized.get(src));
  });

  return {
    article: { ...article, contentHtml: $.root().html() || "", resources },
    resources,
    warnings: resources
      .filter((resource) => resource.status !== "saved")
      .map((resource) => `图片未能本地化：${resource.originalUrl}（${resource.error}）`)
  };
}
