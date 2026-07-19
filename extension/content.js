(() => {
  const ARTICLE_SELECTORS = ["#js_content", ".rich_media_content", "article"];

  function firstElement(selectors) {
    for (const selector of selectors) {
      const element = document.querySelector(selector);
      if (element) return element;
    }
    return null;
  }

  function firstText(selectors) {
    for (const selector of selectors) {
      const value = document.querySelector(selector)?.textContent?.replace(/\s+/g, " ").trim();
      if (value) return value;
    }
    return "";
  }

  function metaContent(selectors) {
    for (const selector of selectors) {
      const value = document.querySelector(selector)?.getAttribute("content")?.trim();
      if (value) return value;
    }
    return "";
  }

  function absoluteUrl(value) {
    if (!value || value.startsWith("data:") || value.startsWith("blob:")) return value || "";
    try {
      return new URL(value, location.href).href;
    } catch {
      return "";
    }
  }

  function isHttpUrl(value) {
    try {
      return /^https?:$/.test(new URL(value).protocol);
    } catch {
      return false;
    }
  }

  function backgroundImageUrls(element) {
    const styles = [element.getAttribute("style") || ""];
    if (typeof getComputedStyle === "function") {
      try {
        const computed = getComputedStyle(element).backgroundImage;
        if (computed && computed !== "none") styles.push(`background-image:${computed}`);
      } catch {
        // Detached or synthetic DOM nodes may not expose computed styles.
      }
    }
    const urls = styles.flatMap((style) => [...style.matchAll(/(?:background(?:-image)?\s*:[^;]*?)url\(\s*['"]?([^'"\)]+)['"]?\s*\)/gi)]
      .map((match) => absoluteUrl(match[1])))
      .filter(isHttpUrl);
    return [...new Set(urls)];
  }

  function scriptPublishTime() {
    for (const script of Array.from(document.querySelectorAll("script"))) {
      const match = script.textContent.match(/(?:oriCreateTime|create_time|\bct)\s*[:=]\s*["']?(\d{10,13})/);
      if (!match) continue;
      const numeric = Number(match[1]);
      const date = new Date(match[1].length === 10 ? numeric * 1000 : numeric);
      if (!Number.isNaN(date.getTime())) return date.toISOString();
    }
    return "";
  }

  async function waitForArticle(timeoutMs = 8000) {
    const existing = firstElement(ARTICLE_SELECTORS);
    if (existing) return existing;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        observer.disconnect();
        reject(new Error("没有检测到微信公众号正文。请确认文章已完整显示，并尝试刷新页面。"));
      }, timeoutMs);
      const observer = new MutationObserver(() => {
        const article = firstElement(ARTICLE_SELECTORS);
        if (!article) return;
        clearTimeout(timeout);
        observer.disconnect();
        resolve(article);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    });
  }

  async function waitForQuiet(element, quietMs = 500, maxMs = 2500) {
    await new Promise((resolve) => {
      let quietTimer = setTimeout(done, quietMs);
      const maxTimer = setTimeout(done, maxMs);
      const observer = new MutationObserver(() => {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(done, quietMs);
      });
      function done() {
        clearTimeout(quietTimer);
        clearTimeout(maxTimer);
        observer.disconnect();
        resolve();
      }
      observer.observe(element, { attributes: true, childList: true, subtree: true });
    });
  }

  function copyResolvedAttributes(originalRoot, cloneRoot) {
    const originals = [originalRoot, ...originalRoot.querySelectorAll("*")];
    const clones = [cloneRoot, ...cloneRoot.querySelectorAll("*")];
    for (let index = 0; index < Math.min(originals.length, clones.length); index += 1) {
      const original = originals[index];
      const clone = clones[index];
      if (original.tagName === "IMG") {
        const src = original.getAttribute("data-src")
          || original.getAttribute("data-original-src")
          || original.getAttribute("data-original")
          || original.getAttribute("data-backsrc")
          || original.getAttribute("data-lazy-src")
          || original.getAttribute("data-actualsrc")
          || original.currentSrc
          || original.getAttribute("src");
        const resolved = absoluteUrl(src);
        if (resolved) {
          clone.setAttribute("src", resolved);
          clone.setAttribute("data-multicut-original-src", resolved);
        }
        clone.removeAttribute("srcset");
        for (const attribute of ["data-src", "data-original-src", "data-original", "data-backsrc", "data-lazy-src", "data-actualsrc"]) {
          clone.removeAttribute(attribute);
        }
        clone.setAttribute("loading", "lazy");
      } else if (original.tagName === "A") {
        const href = absoluteUrl(original.getAttribute("href"));
        if (href) clone.setAttribute("href", href);
      } else if (["IFRAME", "VIDEO", "SOURCE"].includes(original.tagName)) {
        const src = absoluteUrl(original.getAttribute("data-src") || original.getAttribute("src"));
        if (src) clone.setAttribute("src", src);
        clone.removeAttribute("data-src");
      }
      if (!["IMG", "BR", "HR", "SOURCE", "INPUT", "COL"].includes(original.tagName)) {
        for (const src of backgroundImageUrls(original)) {
          const exists = [...clone.querySelectorAll("img[src]")]
            .some((image) => image.getAttribute("src") === src);
          if (exists) continue;
          const image = clone.ownerDocument.createElement("img");
          image.setAttribute("src", src);
          image.setAttribute("data-multicut-original-src", src);
          image.setAttribute("alt", "背景图片");
          image.setAttribute("loading", "lazy");
          clone.insertBefore(image, clone.firstChild);
        }
      }
    }
  }

  function cleanCodeBlocks(root) {
    root.querySelectorAll(".code-snippet__line-index, .code-snippet__line-number, .code-snippet__copy").forEach((node) => node.remove());
    root.querySelectorAll("pre code").forEach((code) => {
      if (!code.textContent.includes("\n") && code.querySelector("br")) {
        code.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
      }
    });
  }

  function cloneArticle(article) {
    const clone = article.cloneNode(true);
    copyResolvedAttributes(article, clone);
    clone.querySelectorAll("script, noscript, style, form, button, input, object, embed, canvas").forEach((node) => node.remove());
    clone.querySelectorAll(".js_ad_link, .rich_media_tool, #js_pc_qr_code, .qr_code_pc, .wx_follow_card").forEach((node) => node.remove());
    clone.querySelectorAll("*").forEach((node) => {
      for (const attribute of [...node.attributes]) {
        if (attribute.name.toLowerCase().startsWith("on")) node.removeAttribute(attribute.name);
      }
    });
    clone.style.removeProperty("visibility");
    clone.style.removeProperty("opacity");
    cleanCodeBlocks(clone);
    return clone;
  }

  async function extractArticle() {
    const article = await waitForArticle();
    await waitForQuiet(article);
    const clone = cloneArticle(article);
    const textLength = clone.textContent.replace(/\s+/g, "").length;
    const imageCount = [...clone.querySelectorAll("img[src]")]
      .filter((image) => isHttpUrl(image.getAttribute("src"))).length;
    if (textLength < 20 && imageCount === 0) {
      throw new Error("检测到正文容器，但里面没有可保存的文字或图片。请等待文章加载完成后重试。 ");
    }

    return {
      sourceUrl: location.href,
      canonicalUrl: metaContent(['meta[property="og:url"]']) || location.href,
      method: "browser-extension",
      title: firstText(["#activity-name", "#js_text_title", "h1.rich_media_title", "h1"])
        || metaContent(['meta[property="og:title"]'])
        || document.title,
      accountName: firstText(["#js_name", ".wx_follow_nickname", ".rich_media_meta_nickname"])
        || metaContent(['meta[property="og:article:author"]']),
      author: firstText(["#author", ".rich_media_meta_text.rich_media_meta_text_meta"])
        || metaContent(['meta[name="author"]', 'meta[property="og:article:author"]', 'meta[name="twitter:creator"]']),
      publishedAt: firstText(["#publish_time", "em.rich_media_meta_text"]) || scriptPublishTime(),
      summary: metaContent(['meta[name="description"]', 'meta[property="og:description"]']),
      coverUrl: absoluteUrl(metaContent(['meta[property="og:image"]'])),
      contentHtml: clone.innerHTML,
      captureMetrics: { textLength, imageCount }
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "MULTICUT_EXTRACT") return undefined;
    extractArticle()
      .then((article) => sendResponse({ ok: true, article }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  });
})();
