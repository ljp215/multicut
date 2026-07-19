import { AppError } from "./errors.js";
import { extractFromDocument } from "./article.js";
import { fetchPublicUrl, releasePublicResponse } from "./network.js";

const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

async function readHtmlLimited(response, maxBytes) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("page size limit exceeded");
        throw new AppError(413, "page_too_large", "文章网页超过 15 MB，请改用浏览器扩展保存。");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export async function captureUrl(url, { fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new AppError(400, "invalid_url", "请输入完整的 http 或 https 文章地址。");
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    throw new AppError(400, "invalid_url", "只支持 http 或 https 地址。");
  }
  if (parsed.hostname !== "mp.weixin.qq.com") {
    throw new AppError(400, "invalid_wechat_url", "快速抓取只接受 mp.weixin.qq.com 的微信公众号文章地址。");
  }

  const response = await fetchPublicUrl(parsed, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.7"
    }
  }, fetchImpl).catch((error) => {
    if (error instanceof AppError) throw error;
    throw new AppError(502, "fetch_failed", "无法连接文章页面。", { reason: error.message });
  });

  try {
    if (!response.ok) {
      throw new AppError(
        response.status === 429 ? 409 : 502,
        response.status === 429 ? "browser_capture_required" : "fetch_failed",
        response.status === 429
          ? "微信限制了直接访问，请在浏览器中打开文章后使用扩展保存。"
          : `文章页面返回 HTTP ${response.status}。`
      );
    }
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
      throw new AppError(415, "not_html", "该地址没有返回网页内容。");
    }
    const advertisedLength = Number(response.headers.get("content-length") || 0);
    if (advertisedLength > 15 * 1024 * 1024) {
      throw new AppError(413, "page_too_large", "文章网页超过 15 MB，请改用浏览器扩展保存。");
    }
    const rawHtml = await readHtmlLimited(response, 15 * 1024 * 1024);
    const article = extractFromDocument(rawHtml, response.url || parsed.href, "direct-fetch");
    Object.defineProperty(article, "sourceHtml", { value: rawHtml, enumerable: false });
    return article;
  } finally {
    await releasePublicResponse(response);
  }
}
