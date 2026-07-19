const state = { pairing: null, file: null };

const elements = {
  healthDot: document.querySelector("#health-dot"),
  healthText: document.querySelector("#health-text"),
  captureForm: document.querySelector("#capture-form"),
  captureStatus: document.querySelector("#capture-status"),
  articleUrl: document.querySelector("#article-url"),
  extensionDirectory: document.querySelector("#extension-directory"),
  pairingToken: document.querySelector("#pairing-token"),
  htmlFile: document.querySelector("#html-file"),
  htmlSourceUrl: document.querySelector("#html-source-url"),
  fileLabel: document.querySelector("#file-label"),
  importButton: document.querySelector("#import-button"),
  importStatus: document.querySelector("#import-status"),
  refreshButton: document.querySelector("#refresh-button"),
  clipList: document.querySelector("#clip-list"),
  emptyState: document.querySelector("#empty-state"),
  clipTemplate: document.querySelector("#clip-template")
};
elements.notionForm = document.querySelector("#notion-form");
elements.notionToken = document.querySelector("#notion-token");
elements.notionPage = document.querySelector("#notion-page");
elements.notionStatus = document.querySelector("#notion-status");
elements.notionState = document.querySelector("#notion-state");

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error?.message || `请求失败（HTTP ${response.status}）`);
    error.code = payload.error?.code;
    error.details = payload.error?.details;
    throw error;
  }
  return payload;
}

function showStatus(element, message, isError = false) {
  element.hidden = false;
  element.textContent = message;
  element.classList.toggle("error", isError);
}

function describeCaptureError(error) {
  if (error.code === "browser_capture_required") {
    return `${error.message} 请按下方步骤安装扩展；正文一旦在浏览器里显示出来，扩展就能读取。`;
  }
  return error.message;
}

async function loadPairing() {
  const health = await api("/api/health");
  elements.healthDot.className = "ok";
  elements.healthText.textContent = `${health.name} ${health.version} 正在本机运行`;
  state.pairing = await api("/api/pairing");
  elements.extensionDirectory.textContent = state.pairing.extensionDirectory;
  elements.pairingToken.textContent = `••••••••••••${state.pairing.apiToken.slice(-6)}`;
  elements.notionState.textContent = state.pairing.notionConfigured ? "已连接" : "尚未配置";
}

function formatDate(value) {
  try {
    return new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
  } catch {
    return value || "";
  }
}

function renderClip(clip) {
  const card = elements.clipTemplate.content.firstElementChild.cloneNode(true);
  card.dataset.id = clip.id;
  card.querySelector(".clip-account").textContent = clip.accountName || clip.author || "微信公众号文章";
  card.querySelector(".clip-title").textContent = clip.title;
  const imageTotal = Number.isInteger(clip.imageTotal) ? clip.imageTotal : clip.imageCount;
  const imageSummary = imageTotal === clip.imageCount
    ? `${clip.imageCount} 张图片`
    : `${clip.imageCount} / ${imageTotal} 张图片已保存`;
  card.querySelector(".clip-meta").textContent = `${formatDate(clip.capturedAt)} · ${imageSummary} · ${clip.method}`;
  const warning = card.querySelector(".clip-warning");
  if (clip.warningCount) {
    warning.hidden = false;
    warning.textContent = `${clip.warningCount} 个资源未能本地化，正文已经保存，可稍后重试图片。`;
    const retryButton = document.createElement("button");
    retryButton.type = "button";
    retryButton.className = "retry-assets-button";
    retryButton.textContent = "重试图片";
    card.querySelector(".clip-actions").append(retryButton);
    retryButton.addEventListener("click", async () => {
      const status = card.querySelector(".clip-status");
      retryButton.disabled = true;
      showStatus(status, "正在重试未保存的图片…");
      try {
        const result = await api(`/api/clips/${encodeURIComponent(clip.id)}/retry-assets`, {
          method: "POST",
          body: "{}"
        });
        const total = Number.isInteger(result.imageTotal) ? result.imageTotal : result.imageCount;
        const imageStatus = total === result.imageCount
          ? `${result.imageCount} 张图片`
          : `${result.imageCount} / ${total} 张图片已保存`;
        card.querySelector(".clip-meta").textContent = `${formatDate(result.capturedAt)} · ${imageStatus} · ${result.method}`;
        if (result.warningCount) {
          warning.textContent = `${result.warningCount} 个资源仍未能本地化，可以再次重试。`;
        } else {
          warning.hidden = true;
          retryButton.remove();
        }
        const saved = result.retrySummary?.saved || 0;
        showStatus(status, result.warningCount
          ? `本次补存 ${saved} 张图片，仍有 ${result.warningCount} 张失败。`
          : `图片补存完成，本次保存 ${saved} 张。`);
      } catch (error) {
        showStatus(status, error.message, true);
      } finally {
        retryButton.disabled = false;
      }
    });
  }
  card.querySelector(".html-link").href = clip.paths.html;
  card.querySelector(".markdown-link").href = clip.paths.markdown;
  card.querySelector(".enex-link").href = clip.paths.enex;
  const mhtmlLink = card.querySelector(".mhtml-link");
  if (clip.hasMhtml) {
    mhtmlLink.hidden = false;
    mhtmlLink.href = clip.paths.mhtml;
  }
  card.querySelector(".source-link").href = clip.sourceUrl;
  const notionButton = card.querySelector(".notion-button");
  if (state.pairing && !state.pairing.notionConfigured) notionButton.title = "请先在 config.local.json 配置 Notion";
  notionButton.addEventListener("click", async () => {
    const status = card.querySelector(".clip-status");
    notionButton.disabled = true;
    showStatus(status, "正在创建 Notion 页面并上传本地图片…");
    try {
      const result = await api(`/api/clips/${encodeURIComponent(clip.id)}/export/notion`, { method: "POST", body: "{}" });
      status.replaceChildren(document.createTextNode("已转存到 Notion："));
      const link = document.createElement("a");
      link.href = result.pageUrl;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = "打开页面";
      status.append(link);
      status.classList.remove("error");
    } catch (error) {
      showStatus(status, error.message, true);
    } finally {
      notionButton.disabled = false;
    }
  });
  return card;
}

async function loadClips() {
  const { clips } = await api("/api/clips");
  elements.clipList.replaceChildren(...clips.map(renderClip));
  elements.emptyState.hidden = clips.length !== 0;
}

elements.captureForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = elements.captureForm.querySelector("button");
  button.disabled = true;
  showStatus(elements.captureStatus, "正在尝试读取文章并下载图片…");
  try {
    const result = await api("/api/capture-url", {
      method: "POST",
      body: JSON.stringify({ url: elements.articleUrl.value })
    });
    showStatus(elements.captureStatus, result.duplicate ? "这篇内容已经保存过，未重复创建。" : `已保存《${result.title}》。`);
    await loadClips();
  } catch (error) {
    showStatus(elements.captureStatus, describeCaptureError(error), true);
  } finally {
    button.disabled = false;
  }
});

elements.htmlFile.addEventListener("change", () => {
  state.file = elements.htmlFile.files?.[0] || null;
  elements.fileLabel.textContent = state.file ? state.file.name : "选择 HTML 文件";
  elements.importButton.disabled = !state.file;
});

elements.importButton.addEventListener("click", async () => {
  if (!state.file) return;
  elements.importButton.disabled = true;
  showStatus(elements.importStatus, "正在导入网页文件…");
  try {
    const html = await state.file.text();
    const result = await api("/api/import-html", {
      method: "POST",
      body: JSON.stringify({ html, sourceUrl: elements.htmlSourceUrl.value || undefined })
    });
    showStatus(elements.importStatus, result.duplicate ? "这篇内容已经保存过。" : `已保存《${result.title}》。`);
    await loadClips();
  } catch (error) {
    showStatus(elements.importStatus, error.message, true);
  } finally {
    elements.importButton.disabled = false;
  }
});

elements.notionForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = elements.notionForm.querySelector("button");
  button.disabled = true;
  showStatus(elements.notionStatus, "正在把 Notion 设置安全保存到本机…");
  try {
    await api("/api/settings/notion", {
      method: "POST",
      body: JSON.stringify({ token: elements.notionToken.value, parentPageId: elements.notionPage.value })
    });
    state.pairing.notionConfigured = true;
    elements.notionState.textContent = "已连接";
    elements.notionToken.value = "";
    showStatus(elements.notionStatus, "Notion 已连接。现在可以在文章卡片点击“转存 Notion”。");
    await loadClips();
  } catch (error) {
    showStatus(elements.notionStatus, error.message, true);
  } finally {
    button.disabled = false;
  }
});

for (const button of document.querySelectorAll("[data-copy]")) {
  button.addEventListener("click", async () => {
    const target = document.querySelector(`#${button.dataset.copy}`);
    const copyValue = button.dataset.copy === "pairing-token" ? state.pairing?.apiToken : target.textContent;
    await navigator.clipboard.writeText(copyValue || "");
    const original = button.textContent;
    button.textContent = "已复制";
    setTimeout(() => { button.textContent = original; }, 1200);
  });
}

elements.refreshButton.addEventListener("click", loadClips);

try {
  await loadPairing();
  await loadClips();
} catch (error) {
  elements.healthDot.className = "error";
  elements.healthText.textContent = `本机服务异常：${error.message}`;
}
