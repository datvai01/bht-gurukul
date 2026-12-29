/**
 * The visitor's network address, used to limit how many codes one visitor can request.
 *
 * Behind a proxy (Azure App Service, Replit) every request arrives from the proxy, which reports the
 * visitor in X-Forwarded-For. TRUST_PROXY_HOPS says how many proxies are in front of the app, so the
 * right entry is used and a visitor cannot pretend to be someone else by sending the header: 1 for
 * App Service, 2 with Front Door or Application Gateway before it, 0 when there is no proxy.
 *
 * If it is not set in production the address is unknown and the per-address limits are off: the
 * proxy's own address would put every family under one limit.
 */
import { isIP, isIPv6 } from "node:net";
import type { Request } from "express";

export function proxyHops(env: NodeJS.ProcessEnv = process.env): number | null {
  const value = env.TRUST_PROXY_HOPS?.trim();
  if (value && /^\d$/.test(value)) return Number(value);
  return env.NODE_ENV === "production" ? null : 1;
}

/** One limit per IPv4 address or IPv6 /64 (a household or phone gets a whole /64). Null = no limit. */
export function addressGroup(raw: string | undefined): string | null {
  let ip = raw?.trim().toLowerCase() ?? "";
  // App Service adds the port: "203.0.113.7:51234" or "[2001:db8::1]:51234".
  ip = ip.match(/^\[(.+)\](?::\d+)?$/)?.[1] ?? ip.match(/^([\d.]+):\d+$/)?.[1] ?? ip;
  ip = ip.replace(/%.*$/, "").replace(/^::ffff:(?=[\d.]+$)/, "");
  if (!isIP(ip) || ip === "::1" || ip.startsWith("127.")) return null;   // unknown, or this machine
  if (!isIPv6(ip)) return ip;
  const [head, tail] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(":")}::/64`;
}

export function clientAddress(req: Request): string | null {
  return proxyHops() === null ? null : addressGroup(req.ip);
}
