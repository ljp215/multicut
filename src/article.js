import crypto from "node:crypto";
import * as cheerio from "cheerio";
import sanitizeHtml from "sanitize-html";
import { AppError } from "./errors.js";

const CONTENT_SELECTORS = ["#js_content", ".rich_media_content", "article"];
const BLOCKED_PAGE_MARKERS = [
  "环境异常",
  "访问过于频繁",
  "完成验证",
  "wappoc_appmsgcaptcha",
  "为了你的账号安全",
  "该内容已被发布者删除"
];

const ALLOWED_TAGS = [
  "a", "abbr", "address", "article", "aside", "b", "blockquote", "br", "caption",
  "code", "col", "colgroup", "dd", "del", "details", "div", "dl", "dt", "em",
  "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img",
  "ins", "kbd", "li", "mark", "ol", "p", "pre", "q", "s", "section", "small",
  "span", "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th",
  "thead", "tr", "u", "ul", "var", "video", "source"
];

const SAFE_STYLES = {
  "*": {
    color: [/^#[0-9a-f]{3,8}$/i, /^rgba?\([\d\s.,%]+\)$/i, /^[a-z]+$/i],
    "background-color": [/^#[0-9a-f]{3,8}$/i, /^rgba?\([\d\s.,%]+\)$/i, /^[a-z]+$/i],
    "font-size": [/^[\d.]+(?:px|em|rem|%|pt)$/],
    "font-weight": [/^(?:normal|bold|bolder|lighter|[1-9]00)$/],
    "font-style": [/^(?:normal|italic|oblique)$/],
    "font-family": [/^[\w\s,"'\-\u4e00-\u9fff]+$/],
    "text-align": [/^(?:left|right|center|justify|start|end)$/],
    "text-decoration": [/^[\w\s-]+$/],
    "line-height": [/^[\d.]+(?:px|em|rem|%)?$/],
    "letter-spacing": [/^-?[\d.]+(?:px|em|rem)$/],
    "white-space": [/^(?:normal|nowrap|pre|pre-wrap|pre-line)$/],
    "word-break": [/^(?:normal|break-all|keep-all|break-word)$/],
    "vertical-align": [/^[\w.%-]+$/],
    display: [/^(?:block|inline|inline-block|flex|grid|table|none)$/],
    width: [/^(?:auto|[\d.]+(?:px|em|rem|%|vw))$/],
    "max-width": [/^(?:none|[\d.]+(?:px|em|rem|%|vw))$/],
    height: [/^(?:auto|[\d.]+(?:px|em|rem|%|vh))$/],
    "max-height": [/^(?:none|[\d.]+(?:px|em|rem|%|vh))$/],
    margin: [/^[\d.\s-]+(?:px|em|rem|%|auto\s*)+$/],
    "margin-top": [/^(?:auto|-?[\d.]+(?:px|em|rem|%))$/],
    "margin-right": [/^(?:auto|-?[\d.]+(?:px|em|rem|%))$/],
    "margin-bottom": [/^(?:auto|-?[\d.]+(?:px|em|rem|%))$/],
    "margin-left": [/^(?:auto|-?[\d.]+(?:px|em|rem|%))$/],
    padding: [/^[\d.\s]+(?:px|em|rem|%)(?:\s+[\d.]+(?:px|em|rem|%))*$/],
    "padding-top": [/^[\d.]+(?:px|em|rem|%)$/],
    "padding-right": [/^[\d.]+(?:px|em|rem|%)$/],
    "padding-bottom": [/^[\d.]+(?:px|em|rem|%)$/],
    "padding-left": [/^[\d.]+(?:px|em|rem|%)$/],
    border: [/^[\w\s.#(),%-]+$/],
    "border-radius": [/^[\d.\s%]+(?:px|em|rem|%)?$/],
    "list-style-type": [/^[a-z-]+$/]
  }
};

function firstText($, selectors) {
  for (const selector of selectors) {
    const value = $(selector).first().text().replace(/\s+/g, " ").trim();
    if (value) return value;
  }
  return "";
}

function firstMeta($, selectors) {
  for (const selector of selectors) {
    const value = $(selector).first().attr("content")?.trim();
    if (value) return value;
  }
  return "";
}

function scriptPublishTime($) {
  for (const element of $("script").toArray()) {
    const source = $(element).text();
    const match = source.match(/(?:oriCreateTime|create_time|\bct)\s*[:=]\s*["']?(\d{10,13})/);
    if (!match) continue;
    const numeric = Number(match[1]);
    const date = new Date(match[1].length === 10 ? numeric * 1000 : numeric);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return "";
}

function measureArticleContent(contentHtml) {
  const $ = cheerio.load(contentHtml, null, false);
  const textContent = $.root().text().replace(/\s+/g, " ").trim();
  let imageCount = 0;
  $("img[src]").each((_, element) => {
    try {
      if (/^https?:$/.test(new URL($(element).attr("src")).protocol)) imageCount += 1;
    } catch {
      // Invalid and relative image sources do not prove that an article is complete.
    }
  });
  return {
    textContent,
    textLength: textContent.replace(/\s+/g, "").length,
    imageCount
  };
}

function resolveWebUrl(value, sourceUrl) {
  if (!value || /^data:/i.test(value) || /^blob:/i.test(value)) return value || "";
  try {
    return new URL(value, sourceUrl).href;
  } catch {
    return "";
  }
}

export function canonicalizeWechatUrl(value) {
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol)) {
    throw new AppError(400, "invalid_url", "文章地址必须使用 http 或 https。", { url: value });
  }
  url.hash = "";
  if (url.hostname === "mp.weixin.qq.com" && url.pathname === "/s") {
    const keep = new Set(["__biz", "mid", "idx", "sn"]);
    for (const key of [...url.searchParams.keys()]) {
      if (!keep.has(key)) url.searchParams.delete(key);
    }
  }
  return url.href;
}

function normalizeMediaAndLinks($, root, sourceUrl) {
  root.find('[style*="background"]').each((_, element) => {
    const node = $(element);
    const style = node.attr("style") || "";
    const matches = [...style.matchAll(/(?:background(?:-image)?\s*:[^;]*?)url\(\s*['"]?([^'"\)]+)['"]?\s*\)/gi)];
    for (const match of matches) {
      const src = resolveWebUrl(match[1], sourceUrl);
      if (src && !node.find(`img[src="${src.replaceAll('"', '\\"')}"]`).length) {
        node.prepend(`<img src="${escapeAttribute(src)}" data-multicut-original-src="${escapeAttribute(src)}" alt="背景图片" loading="lazy">`);
      }
    }
    if (matches.length) {
      const cleaned = style
        .replace(/background-image\s*:[^;]+;?/gi, "")
        .replace(/background\s*:[^;]*url\([^;]+;?/gi, "")
        .trim();
      if (cleaned) node.attr("style", cleaned);
      else node.removeAttr("style");
    }
  });

  root.find("a[href]").each((_, element) => {
    const href = resolveWebUrl($(element).attr("href"), sourceUrl);
    if (href) $(element).attr("href", href);
    else $(element).removeAttr("href");
  });

  root.find("img").each((_, element) => {
    const image = $(element);
    const original = image.attr("data-src")
      || image.attr("data-original")
      || image.attr("data-backsrc")
      || image.attr("src");
    const src = resolveWebUrl(original, sourceUrl);
    if (src) {
      image.attr("src", src);
      image.attr("data-multicut-original-src", src);
    } else {
      image.removeAttr("src");
    }
    image.removeAttr("srcset");
    image.removeAttr("data-src");
    image.removeAttr("data-original");
    image.removeAttr("data-backsrc");
    image.attr("loading", "lazy");
  });

  root.find("video").each((_, element) => {
    const media = $(element);
    const src = resolveWebUrl(
      media.attr("data-src") || media.attr("src") || media.find("source").first().attr("src"),
      sourceUrl
    );
    media.replaceWith(src
      ? `<p><a href="${escapeAttribute(src)}">视频内容（在原页面查看）</a></p>`
      : "<p>视频内容（请在原页面查看）</p>");
  });
  root.find("source").remove();

  root.find("iframe").each((_, element) => {
    const frame = $(element);
    const src = resolveWebUrl(frame.attr("data-src") || frame.attr("src"), sourceUrl);
    if (src) frame.replaceWith(`<p><a href="${escapeAttribute(src)}">嵌入内容：${escapeText(src)}</a></p>`);
    else frame.remove();
  });
}

function normalizeWideSliders($, root) {
  root.find("[style]").each((_, element) => {
    const node = $(element);
    const style = node.attr("style") || "";
    const widthMatch = style.match(/(?:^|;)\s*width\s*:\s*([\d.]+)%/i);
    if (!widthMatch || Number(widthMatch[1]) <= 100 || !node.find("img").length) return;
    const normalizedStyle = style
      .replace(/(^|;)\s*width\s*:[^;]+/i, "$1width:100%")
      .replace(/(^|;)\s*max-width\s*:[^;]+/i, "$1max-width:100%");
    node.attr("style", normalizedStyle);
    node.children().each((__, child) => {
      const childNode = $(child);
      const childStyle = childNode.attr("style") || "";
      if (!/(?:^|;)\s*width\s*:\s*[\d.]+%/i.test(childStyle)) return;
      const staticStyle = childStyle
        .replace(/(^|;)\s*width\s*:[^;]+/i, "$1width:100%")
        .replace(/(^|;)\s*display\s*:[^;]+/i, "$1display:block");
      childNode.attr("style", staticStyle.includes("display:") ? staticStyle : `${staticStyle};display:block`);
    });
  });
}

function escapeAttribute(value) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

function escapeText(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function sanitizeArticleHtml(contentHtml, sourceUrl) {
  const $ = cheerio.load(`<main id="multicut-root">${contentHtml}</main>`, null, false);
  const root = $("#multicut-root");
  root.find("script, style, noscript, form, input, button, object, embed, canvas").remove();
  root.find(".js_ad_link, .rich_media_tool, #js_pc_qr_code, .qr_code_pc, .wx_follow_card").remove();
  normalizeMediaAndLinks($, root, sourceUrl);
  normalizeWideSliders($, root);

  root.find("*").each((_, element) => {
    const node = $(element);
    for (const attribute of Object.keys(element.attribs || {})) {
      if (/^on/i.test(attribute)) node.removeAttr(attribute);
    }
    const style = node.attr("style");
    if (style && /(?:url\s*\(|expression\s*\(|behavior\s*:|-moz-binding)/i.test(style)) {
      node.removeAttr("style");
    }
  });

  return sanitizeHtml(root.html() || "", {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: {
      "*": ["class", "style", "title", "data-multicut-original-src"],
      a: ["href", "name", "target", "rel", "title"],
      img: ["src", "alt", "title", "width", "height", "loading", "data-multicut-original-src"],
      video: ["src", "poster", "controls", "width", "height"],
      source: ["src", "type"],
      td: ["colspan", "rowspan"],
      th: ["colspan", "rowspan"],
      col: ["span", "width"]
    },
    allowedSchemes: ["http", "https", "mailto", "tel"],
    allowedSchemesByTag: { img: ["http", "https"], source: ["http", "https"] },
    allowedStyles: SAFE_STYLES,
    transformTags: {
      a: (_tagName, attribs) => ({
        tagName: "a",
        attribs: { ...attribs, target: "_blank", rel: "noopener noreferrer" }
      })
    },
    disallowedTagsMode: "discard"
  }).trim();
}

export function extractFromDocument(rawHtml, sourceUrl, method = "direct-fetch") {
  const $ = cheerio.load(rawHtml);
  const bodyText = $("body").text();
  const contentNode = CONTENT_SELECTORS.map((selector) => $(selector).first()).find((node) => node.length);
  const hasBlockedMarker = BLOCKED_PAGE_MARKERS.some((marker) => rawHtml.includes(marker) || bodyText.includes(marker));
  if (!contentNode
      || sourceUrl.includes("/mp/wappoc_appmsgcaptcha")) {
    throw new AppError(
      409,
      "browser_capture_required",
      "微信没有向直接抓取请求返回可用正文，请在浏览器中打开文章后使用 MultiCut 扩展保存。",
      { sourceUrl }
    );
  }

  const title = firstText($, ["#activity-name", "h1.rich_media_title", "h1"])
    || firstMeta($, ['meta[property="og:title"]'])
    || $("title").text().trim();
  const accountName = firstText($, ["#js_name", ".rich_media_meta_nickname"])
    || firstMeta($, ['meta[property="og:article:author"]']);
  const author = firstText($, ["#author", ".rich_media_meta_text.rich_media_meta_text_meta"])
    || firstMeta($, ['meta[name="author"]', 'meta[property="og:article:author"]', 'meta[name="twitter:creator"]']);
  const publishedAt = firstText($, ["#publish_time", "em.rich_media_meta_text"])
    || firstMeta($, ['meta[property="article:published_time"]'])
    || scriptPublishTime($);
  const summary = firstMeta($, ['meta[name="description"]', 'meta[property="og:description"]']);
  const coverUrl = firstMeta($, ['meta[property="og:image"]']);
  const normalizedContentHtml = sanitizeArticleHtml(contentNode.html() || "", sourceUrl);
  const contentMetrics = measureArticleContent(normalizedContentHtml);
  if (!title
      || (contentMetrics.textLength < 20 && contentMetrics.imageCount === 0)
      || hasBlockedMarker) {
    throw new AppError(
      409,
      "browser_capture_required",
      "页面没有返回完整文章内容，请在浏览器中打开文章后使用 MultiCut 扩展保存。",
      { sourceUrl }
    );
  }

  return normalizeCapture({
    sourceUrl,
    canonicalUrl: firstMeta($, ['meta[property="og:url"]']) || sourceUrl,
    method,
    title,
    accountName,
    author,
    publishedAt,
    summary,
    coverUrl,
    contentHtml: normalizedContentHtml
  });
}

export function normalizeCapture(payload) {
  if (!payload || typeof payload !== "object") {
    throw new AppError(400, "invalid_capture", "剪藏数据必须是 JSON 对象。");
  }
  if (typeof payload.sourceUrl !== "string" || !payload.sourceUrl.trim()) {
    throw new AppError(400, "missing_source_url", "缺少文章原始地址。");
  }
  if (typeof payload.contentHtml !== "string" || !payload.contentHtml.trim()) {
    throw new AppError(400, "missing_content", "没有检测到文章正文。");
  }
  if (payload.contentHtml.length > 12 * 1024 * 1024) {
    throw new AppError(413, "content_too_large", "文章 HTML 超过 12 MB，建议先保存网页文件再导入。");
  }

  let sourceUrl;
  try {
    sourceUrl = new URL(payload.sourceUrl).href;
  } catch {
    throw new AppError(400, "invalid_url", "文章原始地址格式无效。", { url: payload.sourceUrl });
  }
  const canonicalUrl = canonicalizeWechatUrl(payload.canonicalUrl || sourceUrl);
  const contentHtml = sanitizeArticleHtml(payload.contentHtml, sourceUrl);
  if (!contentHtml) throw new AppError(400, "empty_after_sanitize", "正文清理后为空。");

  const contentMetrics = measureArticleContent(contentHtml);
  if (contentMetrics.textLength < 20 && contentMetrics.imageCount === 0) {
    throw new AppError(400, "empty_after_sanitize", "正文清理后没有足够的文字或有效图片。");
  }
  const textContent = contentMetrics.textContent;
  const title = String(payload.title || "未命名文章").replace(/\s+/g, " ").trim().slice(0, 500);
  const contentHash = crypto
    .createHash("sha256")
    .update(`${canonicalUrl}\n${title}\n${contentHtml}`)
    .digest("hex");

  return {
    schemaVersion: 1,
    source: {
      url: sourceUrl,
      canonicalUrl,
      platform: sourceUrl.includes("mp.weixin.qq.com") ? "wechat" : "web",
      method: String(payload.method || "browser-extension"),
      capturedAt: new Date().toISOString()
    },
    title,
    author: String(payload.author || "").trim().slice(0, 300),
    accountName: String(payload.accountName || "").trim().slice(0, 300),
    publishedAt: String(payload.publishedAt || "").trim().slice(0, 100),
    summary: String(payload.summary || "").trim().slice(0, 2000),
    coverUrl: resolveWebUrl(payload.coverUrl || "", sourceUrl),
    contentHtml,
    textContent,
    contentHash
  };
}

export function collectRemoteImages(article) {
  const $ = cheerio.load(article.contentHtml, null, false);
  const seen = new Set();
  const images = [];
  $("img[src]").each((_, element) => {
    const src = $(element).attr("src");
    if (!src || seen.has(src) || !/^https?:\/\//i.test(src)) return;
    seen.add(src);
    images.push({ src, alt: $(element).attr("alt") || "" });
  });
  if (article.coverUrl && !seen.has(article.coverUrl)) {
    images.unshift({ src: article.coverUrl, alt: "封面" });
  }
  return images;
}

export function findStandaloneCoverResource(article) {
  if (!article.coverUrl) return null;
  const $ = cheerio.load(article.contentHtml || "", null, false);
  const alreadyInBody = $("img").toArray().some((element) => {
    const image = $(element);
    return image.attr("data-multicut-original-src") === article.coverUrl
      || image.attr("src") === article.coverUrl;
  });
  if (alreadyInBody) return null;
  return (article.resources || []).find((resource) => (
    resource.status === "saved" && resource.originalUrl === article.coverUrl
  )) || null;
}
