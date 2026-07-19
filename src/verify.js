import crypto from "node:crypto";
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

async function hashFile(filePath) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

export async function verifyArchive(archiveDirectory) {
  const root = path.resolve(archiveDirectory);
  const manifestPath = path.join(root, "manifest.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const errors = [];
  for (const entry of manifest.files || []) {
    const filePath = path.resolve(root, entry.path);
    if (!filePath.startsWith(`${root}${path.sep}`)) {
      errors.push(`${entry.path}: 路径越出归档目录`);
      continue;
    }
    try {
      const stat = await fs.stat(filePath);
      if (stat.size !== entry.bytes) errors.push(`${entry.path}: 大小不符（${stat.size} != ${entry.bytes}）`);
      const sha256 = await hashFile(filePath);
      if (sha256 !== entry.sha256) errors.push(`${entry.path}: SHA-256 不符`);
    } catch (error) {
      errors.push(`${entry.path}: ${error.code === "ENOENT" ? "文件缺失" : error.message}`);
    }
  }
  return {
    ok: errors.length === 0,
    clipId: manifest.clipId,
    title: manifest.title,
    filesChecked: manifest.files?.length || 0,
    errors
  };
}

async function findArchiveDirectories(target) {
  const resolved = path.resolve(target);
  const stat = await fs.stat(resolved);
  if (!stat.isDirectory()) throw new Error(`${resolved} 不是目录`);
  try {
    await fs.access(path.join(resolved, "manifest.json"));
    return [resolved];
  } catch {}
  const results = [];
  async function walk(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === ".tmp" || entry.name === "node_modules") continue;
      const child = path.join(directory, entry.name);
      try {
        await fs.access(path.join(child, "manifest.json"));
        results.push(child);
      } catch {
        await walk(child);
      }
    }
  }
  await walk(resolved);
  return results;
}

async function main() {
  const target = process.argv[2] || path.join(process.cwd(), "data");
  const archives = await findArchiveDirectories(target);
  if (!archives.length) throw new Error(`没有在 ${path.resolve(target)} 中找到归档`);
  let failed = false;
  for (const directory of archives) {
    const result = await verifyArchive(directory);
    if (result.ok) {
      console.log(`✓ ${result.title}：${result.filesChecked} 个文件校验通过`);
    } else {
      failed = true;
      console.error(`✗ ${result.title}`);
      for (const error of result.errors) console.error(`  - ${error}`);
    }
  }
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
