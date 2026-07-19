const DEFAULT_CONFIG = { serverUrl: "http://127.0.0.1:3210", apiToken: "", saveMhtml: true };

async function getConfig() {
  return { ...DEFAULT_CONFIG, ...await chrome.storage.local.get(DEFAULT_CONFIG) };
}

async function requestServer(path, options = {}) {
  const config = await getConfig();
  const serverUrl = config.serverUrl.replace(/\/+$/, "");
  const response = await fetch(`${serverUrl}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${config.apiToken}`,
      ...(options.body instanceof Blob ? {} : { "content-type": "application/json" }),
      ...(options.headers || {})
    }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error?.message || `本机服务返回 HTTP ${response.status}`);
  return payload;
}

function captureMhtml(tabId) {
  return new Promise((resolve, reject) => {
    chrome.pageCapture.saveAsMHTML({ tabId }, (blob) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else if (!blob) reject(new Error("浏览器没有生成 MHTML 快照"));
      else resolve(blob);
    });
  });
}

async function captureTab(tabId) {
  const config = await getConfig();
  if (!config.apiToken) throw new Error("请先打开扩展设置，填写 MultiCut 配对码。");
  const extracted = await chrome.tabs.sendMessage(tabId, { type: "MULTICUT_EXTRACT" }).catch(async () => {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    return chrome.tabs.sendMessage(tabId, { type: "MULTICUT_EXTRACT" });
  });
  if (!extracted?.ok) throw new Error(extracted?.error || "没有从页面读取到文章正文。");
  const clip = await requestServer("/api/clips", {
    method: "POST",
    body: JSON.stringify(extracted.article)
  });

  let snapshotWarning = "";
  let hasMhtml = Boolean(clip.hasMhtml);
  if (config.saveMhtml && !hasMhtml) {
    try {
      const blob = await captureMhtml(tabId);
      const snapshot = await requestServer(`/api/clips/${encodeURIComponent(clip.id)}/source/mhtml`, {
        method: "POST",
        body: blob,
        headers: { "content-type": "multipart/related" }
      });
      hasMhtml = Boolean(snapshot.hasMhtml);
    } catch (error) {
      snapshotWarning = `正文已保存；高保真网页快照未保存：${error.message}`;
    }
  }
  return { ...clip, hasMhtml, snapshotWarning };
}

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(Object.keys(DEFAULT_CONFIG));
  await chrome.storage.local.set({ ...DEFAULT_CONFIG, ...current });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "MULTICUT_CAPTURE_TAB") return undefined;
  captureTab(message.tabId)
    .then((clip) => sendResponse({ ok: true, clip }))
    .catch((error) => sendResponse({ ok: false, error: error.message }));
  return true;
});
