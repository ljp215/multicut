import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import domino from "@mixmark-io/domino";
import {
  canonicalizeWechatUrl,
  extractFromDocument,
  normalizeCapture,
  sanitizeArticleHtml
} from "../src/article.js";

const SOURCE_URL = "https://mp.weixin.qq.com/s?__biz=abc&mid=1&idx=2&sn=xyz&scene=21#wechat_redirect";

async function extractWithContentScript(contentHtml) {
  const window = domino.createWindow(`<!doctype html><html><head>
    <title>纯图片文章</title>
    <meta name="author" content="晚点团队">
    <script>var oriCreateTime = '1784381340';</script>
  </head><body>${contentHtml}</body></html>`);
  let listener;
  const context = vm.createContext({
    URL,
    chrome: {
      runtime: {
        onMessage: {
          addListener(value) {
            listener = value;
          }
        }
      }
    },
    clearTimeout,
    document: window.document,
    location: new URL(SOURCE_URL),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout
  });
  const source = await fs.readFile(new URL("../extension/content.js", import.meta.url), "utf8");
  vm.runInContext(source, context);
  return new Promise((resolve) => listener({ type: "MULTICUT_EXTRACT" }, {}, resolve));
}

test("extracts WeChat metadata, lazy images, and safe content", () => {
  const raw = `<!doctype html><html><head>
    <meta property="og:url" content="${SOURCE_URL}">
    <meta name="description" content="摘要">
    <meta name="author" content="晚点团队">
    <script>var oriCreateTime = '1784381340';</script>
  </head><body>
    <h1 id="activity-name"> 测试文章 </h1>
    <a id="js_name">测试公众号</a>
    <div id="js_content" style="visibility:hidden;opacity:0" onclick="steal()">
      <p>这是一段足够长的微信公众号文章正文，用来验证正文不是空壳。</p>
      <img data-src="//mmbiz.qpic.cn/example.png" alt="示例图">
      <iframe data-src="/video/123"></iframe>
      <script>globalThis.hacked = true</script>
    </div>
  </body></html>`;
  const article = extractFromDocument(raw, SOURCE_URL, "test");
  assert.equal(article.title, "测试文章");
  assert.equal(article.accountName, "测试公众号");
  assert.equal(article.author, "晚点团队");
  assert.equal(article.publishedAt, "2026-07-18T13:29:00.000Z");
  assert.equal(article.source.canonicalUrl, "https://mp.weixin.qq.com/s?__biz=abc&mid=1&idx=2&sn=xyz");
  assert.match(article.contentHtml, /https:\/\/mmbiz\.qpic\.cn\/example\.png/);
  assert.match(article.contentHtml, /嵌入内容/);
  assert.doesNotMatch(article.contentHtml, /script|onclick|visibility|opacity/i);
});

test("turns CSS background images into localizable image elements", () => {
  const html = '<section style="background-image:url(//mmbiz.qpic.cn/bg.webp);color:#333"><p>背景图内容</p></section>';
  const result = sanitizeArticleHtml(html, SOURCE_URL);
  assert.match(result, /<img[^>]+src="https:\/\/mmbiz\.qpic\.cn\/bg\.webp"/);
  assert.doesNotMatch(result, /background-image/);
  assert.match(result, /color:#333/);
});

test("expands script-driven wide sliders into a static readable sequence", () => {
  const html = '<section style="width:400%;max-width:400%"><section style="display:inline-block;width:25%"><img src="https://mmbiz.qpic.cn/1.png"></section><section style="display:inline-block;width:25%"><img src="https://mmbiz.qpic.cn/2.png"></section></section>';
  const result = sanitizeArticleHtml(html, SOURCE_URL);
  assert.doesNotMatch(result, /width:400%/);
  assert.equal((result.match(/width:100%/g) || []).length >= 3, true);
  assert.equal((result.match(/<img/g) || []).length, 2);
});

test("recognizes a captcha response even when it returns HTTP-style HTML", () => {
  const raw = '<html><body><div id="js_verify">环境异常，完成验证后即可继续访问</div></body></html>';
  assert.throws(
    () => extractFromDocument(raw, "https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha", "test"),
    (error) => error.code === "browser_capture_required"
  );
});

test("rejects normalized empty shells and accepts image-only articles with recoverable images", () => {
  const captchaShell = `<html><head><title>微信公众平台</title></head><body>
    环境异常
    <div id="js_content">${"<img>".repeat(5)}</div>
  </body></html>`;
  assert.throws(
    () => extractFromDocument(captchaShell, SOURCE_URL, "test"),
    (error) => error.code === "browser_capture_required"
  );
  assert.throws(
    () => normalizeCapture({ sourceUrl: SOURCE_URL, contentHtml: "<img>" }),
    (error) => error.code === "empty_after_sanitize"
  );

  const imageOnly = extractFromDocument(
    '<html><head><title>海报</title></head><body><div id="js_content"><img data-backsrc="//mmbiz.qpic.cn/poster.png"></div></body></html>',
    SOURCE_URL,
    "test"
  );
  assert.equal(imageOnly.textContent, "");
  assert.match(imageOnly.contentHtml, /src="https:\/\/mmbiz\.qpic\.cn\/poster\.png"/);

  const backgroundOnly = extractFromDocument(
    '<html><head><title>背景海报</title></head><body><div id="js_content"><section style="background-image:url(//mmbiz.qpic.cn/background.png)"></section></div></body></html>',
    SOURCE_URL,
    "test"
  );
  assert.equal(backgroundOnly.textContent, "");
  assert.match(backgroundOnly.contentHtml, /src="https:\/\/mmbiz\.qpic\.cn\/background\.png"/);
});

test("browser extraction preserves data-backsrc and CSS backgrounds in image-only articles", async () => {
  const result = await extractWithContentScript(`<div id="js_content">
    <img data-backsrc="//mmbiz.qpic.cn/poster.png">
    <section style="background-image:url(//mmbiz.qpic.cn/background.png)"></section>
  </div>`);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.article.author, "晚点团队");
  assert.equal(result.article.publishedAt, "2026-07-18T13:29:00.000Z");
  assert.equal(result.article.captureMetrics.imageCount, 2);
  assert.match(result.article.contentHtml, /src="https:\/\/mmbiz\.qpic\.cn\/poster\.png"/);
  assert.match(result.article.contentHtml, /src="https:\/\/mmbiz\.qpic\.cn\/background\.png"/);
});

test("rejects empty and unsafe captures", () => {
  assert.throws(
    () => normalizeCapture({ sourceUrl: SOURCE_URL, contentHtml: "" }),
    (error) => error.code === "missing_content"
  );
  assert.throws(
    () => canonicalizeWechatUrl("file:///etc/passwd"),
    (error) => error.code === "invalid_url"
  );
});
