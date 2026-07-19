import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import * as cheerio from "cheerio";
import sanitizeHtml from "sanitize-html";
import { findStandaloneCoverResource } from "./article.js";

const MAX_NOTE_CONTENT_CHARACTERS = 5_242_880;
const MAX_RESOURCE_BYTES = 25 * 1024 * 1024;
const DIRECT_ENEX_IMAGE_TYPES = new Set(["image/gif", "image/jpeg", "image/png"]);

function validXml(value) {
  return Array.from(String(value || ""))
    .filter((character) => {
      const point = character.codePointAt(0);
      return point === 0x09
        || point === 0x0a
        || point === 0x0d
        || (point >= 0x20 && point <= 0xd7ff)
        || (point >= 0xe000 && point <= 0xfffd)
        || (point >= 0x10000 && point <= 0x10ffff);
    })
    .join("");
}

function xml(value) {
  return validXml(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function cdata(value) {
  return validXml(value).replaceAll("]]>", "]]]]><![CDATA[>");
}

function characterLength(value) {
  return Array.from(value).length;
}

function takeCharacters(value, count) {
  return Array.from(value).slice(0, count).join("");
}

function enexDate(value) {
  const date = value ? new Date(value) : new Date();
  const valid = Number.isNaN(date.getTime()) ? new Date() : date;
  return valid.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function normalizeEnml(html) {
  return sanitizeHtml(validXml(html), {
    allowedTags: [
      "a", "abbr", "acronym", "address", "area", "b", "bdo", "big", "blockquote", "br",
      "caption", "center", "cite", "code", "col", "colgroup", "dd", "del", "dfn", "div",
      "dl", "dt", "em", "en-media", "font", "h1", "h2", "h3", "h4", "h5", "h6", "hr",
      "i", "ins", "kbd", "li", "map", "ol", "p", "pre", "q", "s", "samp", "small",
      "span", "strike", "strong", "sub", "sup", "table", "tbody", "td", "tfoot", "th",
      "thead", "title", "tr", "tt", "u", "ul", "var"
    ],
    allowedAttributes: {
      "*": ["style", "title"],
      a: ["href", "name", "title"],
      area: ["alt", "coords", "href", "shape"],
      col: ["span", "width"],
      colgroup: ["span", "width"],
      "en-media": ["type", "hash", "alt", "title", "width", "height"],
      td: ["colspan", "rowspan"],
      th: ["colspan", "rowspan"]
    },
    allowedSchemes: ["http", "https", "mailto", "tel"],
    disallowedTagsMode: "discard"
  });
}

function serializeOpeningTag(node, includeAttributes = true) {
  const attributes = includeAttributes
    ? Object.entries(node.attribs || {}).map(([name, value]) => ` ${name}="${xml(value)}"`).join("")
    : "";
  return `<${node.name}${attributes}>`;
}

function splitText(value, maxCharacters) {
  const parts = [];
  let current = "";
  for (const character of Array.from(validXml(value))) {
    const escaped = xml(character);
    if (current && characterLength(current) + characterLength(escaped) > maxCharacters) {
      parts.push(current);
      current = "";
    }
    if (characterLength(escaped) > maxCharacters) {
      throw new Error("ENEX 文本字符转义后超过分卷限制");
    }
    current += escaped;
  }
  if (current) parts.push(current);
  return parts.length ? parts : [""];
}

function splitNode($, node, maxCharacters) {
  if (node.type === "text") return splitText(node.data || "", maxCharacters);
  if (node.type !== "tag") return [];
  const serialized = $.html(node);
  if (characterLength(serialized) <= maxCharacters) return [serialized];
  if (!node.children?.length) {
    throw new Error(`ENEX 元素 <${node.name}> 超过单条笔记大小限制`);
  }

  let opening = serializeOpeningTag(node);
  const closing = `</${node.name}>`;
  let innerLimit = maxCharacters - characterLength(opening) - characterLength(closing);
  if (innerLimit < 64) {
    opening = serializeOpeningTag(node, false);
    innerLimit = maxCharacters - characterLength(opening) - characterLength(closing);
  }
  if (innerLimit < 1) throw new Error(`ENEX 元素 <${node.name}> 无法安全分卷`);

  const fragments = node.children.flatMap((child) => splitNode($, child, innerLimit));
  const groups = [];
  let current = "";
  for (const fragment of fragments) {
    if (current && characterLength(current) + characterLength(fragment) > innerLimit) {
      groups.push(current);
      current = "";
    }
    if (characterLength(fragment) > innerLimit) {
      throw new Error(`ENEX 子元素 <${node.name}> 无法安全分卷`);
    }
    current += fragment;
  }
  if (current || !groups.length) groups.push(current);
  return groups.map((group) => `${opening}${group}${closing}`);
}

function splitEnmlBody(html, maxBodyCharacters) {
  const $ = cheerio.load(html, { xmlMode: true }, false);
  const parts = [];
  let current = "";
  for (const node of $.root().contents().toArray()) {
    for (const fragment of splitNode($, node, maxBodyCharacters)) {
      if (current && characterLength(current) + characterLength(fragment) > maxBodyCharacters) {
        parts.push(current);
        current = "";
      }
      current += fragment;
    }
  }
  if (current || !parts.length) parts.push(current);
  return parts;
}

async function convertResourceForEnex(bytes, resource) {
  if (DIRECT_ENEX_IMAGE_TYPES.has(resource.mime)) {
    return { bytes, mime: resource.mime, fileName: resource.fileName };
  }
  let sharp;
  try {
    sharp = (await import("sharp")).default;
  } catch {
    throw new Error(`无法转换 ${resource.mime} 图片；请重新运行 npm install 后再导出 ENEX`);
  }
  const metadata = await sharp(bytes, { animated: true }).metadata();
  const animated = (metadata.pages || 1) > 1;
  let converted = animated
    ? await sharp(bytes, { animated: true }).gif({ effort: 7 }).toBuffer()
    : await sharp(bytes).png({ compressionLevel: 9 }).toBuffer();
  let mime = animated ? "image/gif" : "image/png";
  let extension = animated ? ".gif" : ".png";
  if (converted.length > MAX_RESOURCE_BYTES) {
    converted = await sharp(bytes, { animated: false }).jpeg({ quality: 90, mozjpeg: true }).toBuffer();
    mime = "image/jpeg";
    extension = ".jpg";
  }
  if (converted.length > MAX_RESOURCE_BYTES) {
    throw new Error(`图片 ${resource.fileName} 转换后仍超过 Evernote 25 MB 单资源限制`);
  }
  return {
    bytes: converted,
    mime,
    fileName: `${path.basename(resource.fileName, path.extname(resource.fileName))}${extension}`
  };
}

function cleanTitle(value) {
  const normalized = validXml(value).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  return normalized || "未命名文章";
}

function partTitle(baseTitle, index, total) {
  const suffix = total > 1 ? `（${index + 1}/${total}）` : "";
  return `${takeCharacters(baseTitle, Math.max(1, 255 - characterLength(suffix)))}${suffix}`;
}

function noteXml({ title, body, created, tags, sourceUrl, resources }) {
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd">
<en-note>${body}</en-note>`;
  if (characterLength(content) > MAX_NOTE_CONTENT_CHARACTERS) {
    throw new Error("ENEX 分卷后的单条笔记仍超过 Evernote 正文限制");
  }
  return `  <note>
    <title>${xml(title)}</title>
    <content><![CDATA[${cdata(content)}]]></content>
    <created>${created}</created>
    <updated>${created}</updated>
    ${tags.map((tag) => `<tag>${xml(tag)}</tag>`).join("\n    ")}
    <note-attributes><source>web.clip</source><source-url>${xml(sourceUrl)}</source-url></note-attributes>
    ${resources.join("\n    ")}
  </note>`;
}

export async function articleToEnex(article, archiveDirectory, options = {}) {
  const maxContentCharacters = options.maxContentCharacters || MAX_NOTE_CONTENT_CHARACTERS;
  const maxBodyCharacters = Math.max(256, maxContentCharacters - 512);
  const $ = cheerio.load(article.contentHtml, null, false);
  const cover = findStandaloneCoverResource(article);
  if (cover) {
    $.root().prepend(`<img src="${xml(cover.relativePath)}" data-multicut-original-src="${xml(cover.originalUrl)}" alt="封面">`);
  }
  const resourcesByPath = new Map(
    (article.resources || [])
      .filter((resource) => resource.status === "saved")
      .map((resource) => [resource.relativePath, resource])
  );
  const resourcesByHash = new Map();

  for (const [relativePath, resource] of resourcesByPath) {
    const filePath = path.join(archiveDirectory, relativePath);
    const originalBytes = await fs.readFile(filePath);
    const converted = await convertResourceForEnex(originalBytes, resource);
    const md5 = crypto.createHash("md5").update(converted.bytes).digest("hex");
    resourcesByHash.set(md5, `<resource>
      <data encoding="base64">${converted.bytes.toString("base64")}</data>
      <mime>${xml(converted.mime)}</mime>
      <resource-attributes><source-url>${xml(resource.originalUrl)}</source-url><file-name>${xml(converted.fileName)}</file-name></resource-attributes>
    </resource>`);
    $(`img[src="${relativePath.replaceAll('"', '\\"')}"]`).each((_, element) => {
      const image = $(element);
      image.replaceWith(`<en-media type="${xml(converted.mime)}" hash="${md5}" alt="${xml(image.attr("alt") || resource.alt || "")}" />`);
    });
  }

  $("img[src]").each((_, element) => {
    const image = $(element);
    const src = image.attr("data-multicut-original-src") || image.attr("src");
    image.replaceWith(src ? `<a href="${xml(src)}">${xml(image.attr("alt") || "原文图片")}</a>` : "");
  });
  $("article, section, aside, figure, figcaption, details, summary").each((_, element) => {
    $(element).replaceWith(`<div>${$(element).html() || ""}</div>`);
  });
  $("video").each((_, element) => {
    const src = $(element).attr("src");
    $(element).replaceWith(src ? `<p><a href="${xml(src)}">视频内容</a></p>` : "");
  });
  $("source").remove();

  const sourceUrl = takeCharacters(validXml(article.source.canonicalUrl), 4096);
  const sourceLine = `<p>原文：<a href="${xml(sourceUrl)}">${xml(sourceUrl)}</a></p>`;
  const enmlBody = normalizeEnml(`${sourceLine}${$.root().html() || ""}`);
  const bodyParts = splitEnmlBody(enmlBody, maxBodyCharacters);
  const created = enexDate(article.source.capturedAt);
  const tags = ["MultiCut", article.source.platform === "wechat" ? "微信公众号" : "网页剪藏"];
  const baseTitle = cleanTitle(article.title);
  const notes = bodyParts.map((body, index) => {
    const resourceXml = [...resourcesByHash.entries()]
      .filter(([hash]) => body.includes(`hash="${hash}"`))
      .map(([, value]) => value);
    return noteXml({
      title: partTitle(baseTitle, index, bodyParts.length),
      body,
      created,
      tags,
      sourceUrl,
      resources: resourceXml
    });
  });

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export4.dtd">
<en-export export-date="${created}" application="MultiCut" version="0.1.0">
${notes.join("\n")}
</en-export>
`;
}
