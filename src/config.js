import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const DEFAULTS = {
  deploymentMode: "local",
  host: "127.0.0.1",
  port: 3210,
  dataDir: "./data",
  allowedHosts: [],
  allowedOrigins: [],
  assetDownload: {
    maxImages: 120,
    maxBytesPerImage: 20 * 1024 * 1024,
    maxTotalBytes: 200 * 1024 * 1024,
    timeoutMs: 45_000
  },
  notion: {
    token: "",
    parentPageId: "",
    apiVersion: "2026-03-11"
  }
};

function mergeConfig(local = {}) {
  return {
    ...DEFAULTS,
    ...local,
    assetDownload: { ...DEFAULTS.assetDownload, ...local.assetDownload },
    notion: { ...DEFAULTS.notion, ...local.notion }
  };
}

function applyEnvironment(config) {
  const result = structuredClone(config);
  if (process.env.MULTICUT_MODE !== undefined) result.deploymentMode = process.env.MULTICUT_MODE;
  if (process.env.MULTICUT_HOST) result.host = process.env.MULTICUT_HOST;
  if (process.env.MULTICUT_PORT) result.port = Number(process.env.MULTICUT_PORT);
  if (process.env.MULTICUT_DATA_DIR) result.dataDir = process.env.MULTICUT_DATA_DIR;
  if (process.env.MULTICUT_API_TOKEN) result.apiToken = process.env.MULTICUT_API_TOKEN;
  if (process.env.MULTICUT_ALLOWED_HOSTS !== undefined) {
    result.allowedHosts = process.env.MULTICUT_ALLOWED_HOSTS;
  }
  if (process.env.MULTICUT_ALLOWED_ORIGINS !== undefined) {
    result.allowedOrigins = process.env.MULTICUT_ALLOWED_ORIGINS;
  }
  if (process.env.NOTION_TOKEN) result.notion.token = process.env.NOTION_TOKEN;
  if (process.env.NOTION_PARENT_PAGE_ID) {
    result.notion.parentPageId = process.env.NOTION_PARENT_PAGE_ID;
  }
  if (process.env.NOTION_VERSION) result.notion.apiVersion = process.env.NOTION_VERSION;
  return result;
}

function splitConfigList(value) {
  const entries = Array.isArray(value) ? value : String(value || "").split(",");
  return [...new Set(entries.map((entry) => String(entry).trim()).filter(Boolean))];
}

function normalizeAllowedHosts(value) {
  return [...new Set(splitConfigList(value).map((entry) => {
    if (entry.includes("*") || entry.includes("://") || /[/?#@]/.test(entry)) {
      throw new Error(`allowedHosts 包含无效主机名：${entry}`);
    }
    try {
      const hostname = new URL(`http://${entry}`).hostname.toLowerCase();
      if (!hostname) throw new Error("empty hostname");
      return hostname;
    } catch {
      throw new Error(`allowedHosts 包含无效主机名：${entry}`);
    }
  }))];
}

function normalizeAllowedOrigins(value) {
  return splitConfigList(value).map((origin) => {
    if (origin === "*" || origin === "null") {
      throw new Error("allowedOrigins 不允许使用通配符或 null Origin");
    }
    return origin;
  });
}

export async function loadConfig(cwd = process.cwd()) {
  const configPath = path.join(cwd, "config.local.json");
  let local = {};
  try {
    local = JSON.parse(await fs.readFile(configPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const config = applyEnvironment(mergeConfig(local));
  config.deploymentMode = String(config.deploymentMode || "").trim().toLowerCase();
  if (!["local", "cloud"].includes(config.deploymentMode)) {
    throw new Error("deploymentMode 必须是 local 或 cloud");
  }
  config.allowedHosts = normalizeAllowedHosts(config.allowedHosts);
  config.allowedOrigins = normalizeAllowedOrigins(config.allowedOrigins);
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error("port 必须是 0 到 65535 之间的整数");
  }
  if (config.deploymentMode === "local" && !["127.0.0.1", "localhost", "::1"].includes(config.host)) {
    throw new Error("host 只能是 127.0.0.1、localhost 或 ::1；MultiCut 不对局域网公开本机归档");
  }
  if (config.deploymentMode === "cloud") {
    const environmentToken = process.env.MULTICUT_API_TOKEN;
    if (!environmentToken || Buffer.byteLength(environmentToken, "utf8") < 32) {
      throw new Error("cloud 模式必须通过 MULTICUT_API_TOKEN 提供至少 32 字节的随机令牌");
    }
    if (!config.allowedHosts.length) {
      throw new Error("cloud 模式必须通过 MULTICUT_ALLOWED_HOSTS 配置至少一个允许的主机名");
    }
  }

  config.cwd = cwd;
  config.dataDir = path.resolve(cwd, config.dataDir);
  config.configPath = configPath;
  config.apiToken ||= crypto.randomBytes(24).toString("base64url");

  if (config.deploymentMode === "local" && !local.apiToken && !process.env.MULTICUT_API_TOKEN) {
    const persisted = mergeConfig(local);
    persisted.apiToken = config.apiToken;
    const temporaryPath = `${configPath}.${process.pid}.tmp`;
    await fs.writeFile(temporaryPath, `${JSON.stringify(persisted, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporaryPath, configPath);
    await fs.chmod(configPath, 0o600);
  }

  await fs.mkdir(config.dataDir, { recursive: true });
  return config;
}

function normalizeNotionPageId(value) {
  const raw = String(value || "").trim();
  let candidate = raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      candidate = url.pathname.split("/").filter(Boolean).at(-1) || "";
    } catch {
      throw new Error("Notion 页面地址格式无效");
    }
  }
  const match = candidate.match(/([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:$|[?#])/i);
  if (!match) throw new Error("请输入 Notion 父页面 URL 或 32 位页面 ID");
  return match[1];
}

export async function updateNotionConfig(config, { token, parentPageId }) {
  const normalizedToken = String(token || "").trim();
  if (!normalizedToken || normalizedToken.length > 500) throw new Error("Notion Token 不能为空或过长");
  const normalizedParentPageId = normalizeNotionPageId(parentPageId);
  let local = {};
  try {
    local = JSON.parse(await fs.readFile(config.configPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!local.apiToken && config.apiToken) local.apiToken = config.apiToken;
  local.notion = {
    ...(local.notion || {}),
    token: normalizedToken,
    parentPageId: normalizedParentPageId,
    apiVersion: "2026-03-11"
  };
  const temporaryPath = `${config.configPath}.${process.pid}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(local, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporaryPath, config.configPath);
  await fs.chmod(config.configPath, 0o600);
  config.notion = { ...config.notion, ...local.notion };
  return { configured: true, parentPageId: normalizedParentPageId };
}
