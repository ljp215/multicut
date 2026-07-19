import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { findStandaloneCoverResource } from "./article.js";

function yamlString(value) {
  return JSON.stringify(String(value || ""));
}

export function articleToMarkdown(article) {
  const turndown = new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    emDelimiter: "*"
  });
  turndown.use(gfm);
  turndown.addRule("removeEmptyLinks", {
    filter: (node) => node.nodeName === "A" && !node.getAttribute("href"),
    replacement: (content) => content
  });

  const body = turndown.turndown(article.contentHtml).trim();
  const cover = findStandaloneCoverResource(article);
  const coverMarkdown = cover ? `![封面](${cover.relativePath})\n\n` : "";
  const frontmatter = [
    "---",
    `title: ${yamlString(article.title)}`,
    `source: ${yamlString(article.source.canonicalUrl)}`,
    `account: ${yamlString(article.accountName)}`,
    `author: ${yamlString(article.author)}`,
    `published: ${yamlString(article.publishedAt)}`,
    `captured: ${yamlString(article.source.capturedAt)}`,
    "---"
  ].join("\n");
  return `${frontmatter}\n\n# ${article.title}\n\n${coverMarkdown}${body}\n`;
}
