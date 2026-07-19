import { findStandaloneCoverResource } from "./article.js";

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function renderStandaloneArticle(article) {
  const byline = [article.accountName, article.author, article.publishedAt].filter(Boolean).join(" · ");
  const cover = findStandaloneCoverResource(article);
  const coverHtml = cover
    ? `<img class="cover" src="${escapeHtml(cover.relativePath)}" alt="封面">`
    : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data: https:; media-src 'self' https:; style-src 'unsafe-inline'; font-src 'self'; base-uri 'none'; form-action 'none'">
  <title>${escapeHtml(article.title)}</title>
  <style>
    :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; background: #f5f4ef; color: #20201d; }
    main { width: min(720px, calc(100% - 32px)); margin: 32px auto; padding: 40px; background: #fff; box-sizing: border-box; box-shadow: 0 6px 30px rgba(0,0,0,.08); }
    h1 { font-size: clamp(28px, 5vw, 42px); line-height: 1.2; margin: 0 0 12px; }
    .meta { color: #6a6860; margin-bottom: 28px; }
    .source { color: #28745c; overflow-wrap: anywhere; }
    .cover { width: 100%; height: auto; display: block; margin: 22px 0 28px; border-radius: 8px; }
    .article { font-size: 17px; line-height: 1.8; overflow-wrap: anywhere; overflow-x: hidden; }
    .article * { max-width: 100%; box-sizing: border-box; }
    .article img { max-width: 100% !important; height: auto !important; display: block; margin: 18px auto; }
    .article table { border-collapse: collapse; max-width: 100%; }
    .article td, .article th { border: 1px solid #ddd; padding: 6px 8px; }
    @media (max-width: 640px) { main { width: 100%; margin: 0; padding: 24px 18px; } }
    @media (prefers-color-scheme: dark) { body { background: #181916; color: #e8e6de; } main { background: #23241f; } .meta { color: #aaa79e; } }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(article.title)}</h1>
    <div class="meta">${escapeHtml(byline)}</div>
    <p><a class="source" href="${escapeHtml(article.source.canonicalUrl)}">查看原文</a></p>
    ${coverHtml}
    <div class="article">${article.contentHtml}</div>
  </main>
</body>
</html>`;
}
