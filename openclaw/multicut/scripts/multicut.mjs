#!/usr/bin/env node

import fs from "node:fs/promises";

function usage(message) {
  if (message) console.error(message);
  console.error("用法: multicut.mjs <微信文章 URL> [--notion] [--html-file <path>]");
  process.exitCode = 2;
}

function parseArguments(argv) {
  const args = [...argv];
  const sourceUrl = args.shift();
  if (!sourceUrl) return null;
  let exportNotion = false;
  let htmlFile = "";
  while (args.length) {
    const argument = args.shift();
    if (argument === "--notion") exportNotion = true;
    else if (argument === "--html-file") htmlFile = args.shift() || "";
    else throw new Error(`未知参数：${argument}`);
  }
  if (!htmlFile && argv.includes("--html-file")) throw new Error("--html-file 缺少文件路径");
  return { sourceUrl, exportNotion, htmlFile };
}

function serviceBaseUrl() {
  const raw = String(process.env.MULTICUT_URL || "").trim();
  if (!raw) throw new Error("缺少 MULTICUT_URL");
  const url = new URL(raw);
  const isLoopback = ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    throw new Error("云端 MULTICUT_URL 必须使用 HTTPS");
  }
  return new URL(url.href.endsWith("/") ? url.href : `${url.href}/`);
}

function validateWechatUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.hostname !== "mp.weixin.qq.com") {
    throw new Error("只接受 https://mp.weixin.qq.com 的文章地址");
  }
  return url.href;
}

async function request(baseUrl, pathname, token, init = {}) {
  const response = await fetch(new URL(pathname.replace(/^\//, ""), baseUrl), {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers || {})
    },
    signal: AbortSignal.timeout(180_000)
  });
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`MultiCut 返回了无法解析的响应（HTTP ${response.status}）`);
  }
  if (!response.ok) {
    const code = payload?.error?.code || `http_${response.status}`;
    const message = payload?.error?.message || "MultiCut 请求失败";
    const error = new Error(`${code}: ${message}`);
    error.code = code;
    error.status = response.status;
    throw error;
  }
  return payload;
}

function captureSummary(capture) {
  return {
    id: capture.id,
    title: capture.title,
    accountName: capture.accountName,
    author: capture.author,
    publishedAt: capture.publishedAt,
    method: capture.method,
    imageCount: capture.imageCount,
    imageTotal: capture.imageTotal,
    warningCount: capture.warningCount,
    duplicate: Boolean(capture.duplicate),
    warnings: capture.warnings || []
  };
}

async function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    usage(error.message);
    return;
  }
  if (!options) {
    usage();
    return;
  }

  const baseUrl = serviceBaseUrl();
  const token = String(process.env.MULTICUT_API_TOKEN || "");
  if (!token) throw new Error("缺少 MULTICUT_API_TOKEN");
  const sourceUrl = validateWechatUrl(options.sourceUrl);

  let capture;
  if (options.htmlFile) {
    const html = await fs.readFile(options.htmlFile, "utf8");
    capture = await request(baseUrl, "/api/import-html", token, {
      method: "POST",
      body: JSON.stringify({ sourceUrl, html })
    });
  } else {
    capture = await request(baseUrl, "/api/capture-url", token, {
      method: "POST",
      body: JSON.stringify({ url: sourceUrl })
    });
  }

  const output = { capture: captureSummary(capture) };
  if (options.exportNotion) {
    try {
      output.notion = await request(
        baseUrl,
        `/api/clips/${encodeURIComponent(capture.id)}/export/notion`,
        token,
        { method: "POST", body: "{}" }
      );
    } catch (error) {
      output.notionError = { message: error.message, clipId: capture.id };
      console.log(JSON.stringify(output, null, 2));
      process.exitCode = 3;
      return;
    }
  }
  console.log(JSON.stringify(output, null, 2));
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: { message: error.message } }));
  process.exitCode = 1;
});
