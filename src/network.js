import dns from "node:dns/promises";
import net from "node:net";
import { Agent } from "undici";
import { AppError } from "./errors.js";

const responseDispatchers = new WeakMap();

function isPrivateIpv4(address) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return true;
  return parts[0] === 0
    || parts[0] === 10
    || parts[0] === 127
    || (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127)
    || (parts[0] === 169 && parts[1] === 254)
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168)
    || (parts[0] === 192 && parts[1] === 0 && (parts[2] === 0 || parts[2] === 2))
    || (parts[0] === 192 && parts[1] === 88 && parts[2] === 99)
    || (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19))
    || (parts[0] === 198 && parts[1] === 51 && parts[2] === 100)
    || (parts[0] === 203 && parts[1] === 0 && parts[2] === 113)
    || parts[0] >= 224;
}

function ipv6Groups(address) {
  let normalized = address.toLowerCase().split("%")[0];
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    const ipv4 = normalized.slice(lastColon + 1);
    const parts = ipv4.split(".").map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    normalized = `${normalized.slice(0, lastColon)}:${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => Number.parseInt(group, 16));
}

function isPrivateIpv6(address) {
  const normalized = address.toLowerCase().split("%")[0];
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice(7);
    if (net.isIP(mapped) === 4) return isPrivateIpv4(mapped);
    const groups = mapped.split(":");
    if (groups.length === 2 && groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) {
      const numeric = (Number.parseInt(groups[0], 16) << 16) + Number.parseInt(groups[1], 16);
      const ipv4 = [24, 16, 8, 0].map((shift) => (numeric >>> shift) & 0xff).join(".");
      return isPrivateIpv4(ipv4);
    }
  }
  const groups = ipv6Groups(normalized);
  if (!groups) return true;
  const first = groups[0];
  const isDocumentation = (first === 0x2001 && groups[1] === 0x0db8)
    || (first === 0x3fff && groups[1] <= 0x0fff);
  const isTransitionOrExperimental = first === 0x2001
    && (groups[1] === 0x0000
      || groups[1] === 0x0002
      || (groups[1] >= 0x0010 && groups[1] <= 0x002f));
  return normalized === "::"
    || normalized === "::1"
    || normalized.startsWith("fc")
    || normalized.startsWith("fd")
    || normalized.startsWith("fe8")
    || normalized.startsWith("fe9")
    || normalized.startsWith("fea")
    || normalized.startsWith("feb")
    || normalized.startsWith("ff")
    || first < 0x2000
    || first > 0x3fff
    || isDocumentation
    || isTransitionOrExperimental;
}

export function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return isPrivateIpv4(address);
  if (family === 6) return isPrivateIpv6(address);
  return true;
}

async function inspectPublicHttpUrl(value, { resolveDns = true, lookupImpl = dns.lookup } = {}) {
  let url;
  try {
    url = value instanceof URL ? value : new URL(value);
  } catch {
    throw new AppError(400, "invalid_url", "地址格式无效。", { url: String(value) });
  }
  if (!/^https?:$/.test(url.protocol)) {
    throw new AppError(400, "invalid_url", "只允许访问 http 或 https 地址。");
  }
  if (url.username || url.password) {
    throw new AppError(400, "url_credentials_blocked", "抓取地址不能包含用户名或密码。");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (hostname === "localhost"
      || hostname.endsWith(".localhost")
      || hostname.endsWith(".local")
      || hostname.endsWith(".internal")
      || hostname.endsWith(".home.arpa")) {
    throw new AppError(400, "private_url_blocked", "不允许抓取本机或内网地址。");
  }
  if (net.isIP(hostname) && isPrivateAddress(hostname)) {
    throw new AppError(400, "private_url_blocked", "不允许抓取本机或内网地址。");
  }
  let addresses = [];
  if (net.isIP(hostname)) {
    addresses = [{ address: hostname, family: net.isIP(hostname) }];
  } else if (resolveDns) {
    let addresses;
    try {
      addresses = await lookupImpl(hostname, { all: true, verbatim: true });
    } catch (error) {
      throw new AppError(502, "dns_failed", "无法解析目标地址。", { reason: error.message });
    }
    if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
      throw new AppError(400, "private_url_blocked", "目标地址解析到了本机或内网地址。");
    }
    return { url, addresses };
  }
  return { url, addresses };
}

export async function assertPublicHttpUrl(value, options = {}) {
  return (await inspectPublicHttpUrl(value, options)).url;
}

function pinnedLookup(addresses) {
  let cursor = 0;
  return (_hostname, options, callback) => {
    const requestedFamily = typeof options === "number" ? options : options?.family;
    const eligible = requestedFamily && requestedFamily !== 0
      ? addresses.filter(({ family }) => family === requestedFamily)
      : addresses;
    if (!eligible.length) {
      const error = new Error("No validated address matches the requested IP family");
      error.code = "ENOTFOUND";
      callback(error);
      return;
    }
    if (typeof options === "object" && options?.all) {
      callback(null, eligible.map(({ address, family }) => ({ address, family })));
      return;
    }
    const selected = eligible[cursor % eligible.length];
    cursor += 1;
    callback(null, selected.address, selected.family);
  };
}

function createPinnedDispatcher(addresses) {
  return new Agent({
    connect: { lookup: pinnedLookup(addresses) },
    keepAliveTimeout: 1_000,
    keepAliveMaxTimeout: 1_000
  });
}

async function closeDispatcher(dispatcher) {
  if (!dispatcher) return;
  await dispatcher.close?.().catch(() => {});
}

export async function releasePublicResponse(response) {
  const dispatcher = responseDispatchers.get(response);
  if (!dispatcher) return;
  responseDispatchers.delete(response);
  if (response.body && !response.body.locked) await response.body.cancel().catch(() => {});
  await closeDispatcher(dispatcher);
}

export async function fetchPublicUrl(value, options = {}, fetchImpl = fetch, dependencies = {}) {
  const pinDns = dependencies.pinDns ?? fetchImpl === fetch;
  const lookupImpl = dependencies.lookupImpl || dns.lookup;
  const dispatcherFactory = dependencies.dispatcherFactory || createPinnedDispatcher;
  let inspected = await inspectPublicHttpUrl(value, { resolveDns: pinDns, lookupImpl });
  for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
    const dispatcher = pinDns ? dispatcherFactory(inspected.addresses, inspected.url) : undefined;
    let response;
    try {
      response = await fetchImpl(inspected.url, {
        ...options,
        redirect: "manual",
        ...(dispatcher ? { dispatcher } : {})
      });
    } catch (error) {
      await closeDispatcher(dispatcher);
      throw error;
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      if (dispatcher) responseDispatchers.set(response, dispatcher);
      return response;
    }
    const location = response.headers.get("location");
    if (!location) {
      if (dispatcher) responseDispatchers.set(response, dispatcher);
      return response;
    }
    if (response.body && !response.body.locked) await response.body.cancel().catch(() => {});
    await closeDispatcher(dispatcher);
    inspected = await inspectPublicHttpUrl(new URL(location, inspected.url), { resolveDns: pinDns, lookupImpl });
  }
  throw new AppError(502, "too_many_redirects", "目标地址重定向次数过多。");
}
