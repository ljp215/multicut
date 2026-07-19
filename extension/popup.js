const title = document.querySelector("#page-title");
const captureButton = document.querySelector("#capture-button");
const status = document.querySelector("#status");
const archive = document.querySelector("#open-archive");
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
title.textContent = tab?.title || "当前页面";
const config = await chrome.storage.local.get({ serverUrl: "http://127.0.0.1:3210", apiToken: "" });
archive.href = config.serverUrl;

if (!tab?.url?.startsWith("https://mp.weixin.qq.com/")) {
  captureButton.disabled = true;
  status.textContent = "请先打开一篇微信公众号文章。";
  status.classList.add("error");
} else if (!config.apiToken) {
  captureButton.disabled = true;
  status.textContent = "请先在设置中填写配对码。";
  status.classList.add("error");
}

captureButton.addEventListener("click", async () => {
  captureButton.disabled = true;
  status.textContent = "正在读取正文、下载图片并保存快照…";
  status.classList.remove("error", "success");
  const response = await chrome.runtime.sendMessage({ type: "MULTICUT_CAPTURE_TAB", tabId: tab.id });
  if (response?.ok) {
    status.textContent = response.clip.duplicate
      ? "这篇内容已经保存过。"
      : response.clip.snapshotWarning || `已保存《${response.clip.title}》。`;
    status.classList.add("success");
  } else {
    status.textContent = response?.error || "保存失败，请打开设置检查本机服务。";
    status.classList.add("error");
  }
  captureButton.disabled = false;
});

document.querySelector("#options-button").addEventListener("click", () => chrome.runtime.openOptionsPage());
