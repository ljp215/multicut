import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

async function collectFiles(root, directory = root) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    const relativePath = path.relative(root, fullPath).split(path.sep).join("/");
    if (relativePath === "manifest.json" || relativePath.startsWith("exports/")) continue;
    if (entry.isDirectory()) files.push(...await collectFiles(root, fullPath));
    else if (entry.isFile()) {
      const bytes = await fs.readFile(fullPath);
      files.push({
        path: relativePath,
        bytes: bytes.length,
        sha256: crypto.createHash("sha256").update(bytes).digest("hex")
      });
    }
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

export async function writeManifest(archiveDirectory, article) {
  const manifest = {
    schemaVersion: 1,
    clipId: article.id,
    title: article.title,
    source: article.source,
    contentHash: article.contentHash,
    generatedAt: new Date().toISOString(),
    files: await collectFiles(archiveDirectory)
  };
  const temporaryPath = path.join(archiveDirectory, `manifest.${process.pid}.tmp`);
  await fs.writeFile(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await fs.rename(temporaryPath, path.join(archiveDirectory, "manifest.json"));
  return manifest;
}
