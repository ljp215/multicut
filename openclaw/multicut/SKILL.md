---
name: multicut
description: Stable full-text clipping for WeChat Official Account articles through a private MultiCut cloud service, with optional Notion export.
user-invocable: true
metadata: {"openclaw":{"emoji":"✂️","requires":{"bins":["node"],"env":["MULTICUT_URL","MULTICUT_API_TOKEN"]}}}
---

# MultiCut

Use this skill when the user asks to save, clip, archive, migrate, or export a WeChat Official Account article.

## Rules

- Only submit the article URL and article HTML to the configured private MultiCut service.
- Never print, log, or place `MULTICUT_API_TOKEN` in a command argument, URL, prompt, or output.
- Never claim success from an HTTP 2xx alone. Report the returned title, capture method, saved image count, total image count, and warnings.
- Treat the capture as complete only when a real title exists, the article is not an error/verification shell, and `imageCount === imageTotal` with no warnings. If the source declares an article length, compare it with the captured visible text as an additional signal.
- Do not bypass a CAPTCHA. Ask the user to finish verification in their browser, then use a rendered-HTML fallback if available.
- Do not create a second Notion page merely because a request was retried. MultiCut deduplicates the archive and reconciles Notion writes; reuse the returned clip ID.

## Fast path

Run:

```bash
node {baseDir}/scripts/multicut.mjs "<wechat-article-url>" --notion
```

Omit `--notion` when the user only wants a durable archive. The script reads the service URL and bearer token from the environment and emits sanitized JSON.

## Rendered-page fallback

If direct capture reports a WeChat verification, anti-bot, empty-page, or truncation error:

1. Open the exact URL with an available user-browser tool.
2. Let the page finish loading and scroll through the article so lazy images resolve.
3. If verification is required, ask the user to complete it; do not solve or bypass it.
4. Save the resulting full document HTML to a private temporary file.
5. Run:

```bash
node {baseDir}/scripts/multicut.mjs "<wechat-article-url>" --html-file "<private-html-file>" --notion
```

6. Remove the temporary HTML after MultiCut confirms that the archive exists, subject to the operator's file-retention policy.

If no browser is available, return the precise direct-capture error and ask the user for a saved HTML file. Never substitute a partial summary for the original article.

## Result handling

- A successful result includes `capture.id`, `capture.title`, `capture.method`, `capture.imageCount`, `capture.imageTotal`, and `capture.warningCount`.
- When Notion export is requested, also require a `notion.pageId` or `notion.url` before reporting that Notion delivery succeeded.
- If capture succeeds but Notion fails, preserve and report the clip ID, then retry only the Notion stage.
