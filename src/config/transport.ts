import { isIPv6 } from "node:net";

import { localhostAllowedHostnames } from "@modelcontextprotocol/server";

// Which transport serves, and the HTTP listener's settings.
//
// Unlike the family configuration in ./env.ts, a value here that cannot be
// honoured stops the start. A mistyped limit or allow-list that fell back to
// something else would leave an operator with a listener they did not ask for.

export type TransportKind = "stdio" | "http";

/** A setting the server refuses to start with. The message is for the operator. */
export class StartupError extends Error {
  override readonly name = "StartupError";
}

export interface HttpSettings {
  readonly host: string;
  /** 0 lets the operating system pick a free port. */
  readonly port: number;
  /** Hostnames accepted in `Host` and `Origin`, without a port; IPv6 in brackets. */
  readonly allowedHosts: readonly string[];
  /** Whether the last `X-Forwarded-For` hop names the client. */
  readonly trustProxy: boolean;
  readonly requestsPerMinute: number;
  readonly maxBodyBytes: number;
  readonly maxConcurrent: number;
}

const PREFIX = "EXERIS_AI_BRIDGE_";

export const HTTP_DEFAULTS: HttpSettings = {
  host: "127.0.0.1",
  port: 8080,
  allowedHosts: localhostAllowedHostnames(),
  trustProxy: false,
  requestsPerMinute: 120,
  // The largest prompt argument, 65,536 characters, fits even when every
  // character is sent as a six-byte JSON escape.
  maxBodyBytes: 512 * 1024,
  maxConcurrent: 64,
};

/** The transport EXERIS_AI_BRIDGE_TRANSPORT names; stdio when it is unset or blank. */
export function resolveTransport(env: NodeJS.ProcessEnv = process.env): TransportKind {
  const raw = read(env, "TRANSPORT")?.toLowerCase();
  if (raw === undefined || raw === "stdio") return "stdio";
  if (raw === "http") return "http";
  throw new StartupError(`${PREFIX}TRANSPORT must be stdio or http — got ${JSON.stringify(raw)}.`);
}

/** The listener's settings, each from its own EXERIS_AI_BRIDGE_HTTP_* variable. */
export function loadHttpSettings(env: NodeJS.ProcessEnv = process.env): HttpSettings {
  const d = HTTP_DEFAULTS;
  return {
    // The listener takes an IPv6 address bare; the allow-list writes it in brackets.
    host: (read(env, "HTTP_HOST") ?? d.host).replace(/^\[(.+)\]$/, "$1"),
    port: integer(env, "HTTP_PORT", d.port, 0, 65_535),
    allowedHosts: hostnames(env, "HTTP_ALLOWED_HOSTS") ?? d.allowedHosts,
    trustProxy: flag(env, "HTTP_TRUST_PROXY", d.trustProxy),
    requestsPerMinute: integer(env, "HTTP_RATE_LIMIT", d.requestsPerMinute, 1, 1_000_000),
    maxBodyBytes: integer(env, "HTTP_MAX_BODY_BYTES", d.maxBodyBytes, 1024, 4 * 1024 * 1024),
    maxConcurrent: integer(env, "HTTP_MAX_CONCURRENT", d.maxConcurrent, 1, 1024),
  };
}

function read(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[PREFIX + name]?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = read(env, name);
  if (raw === undefined) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(value >= min && value <= max)) {
    throw new StartupError(`${PREFIX}${name} must be a whole number from ${min} to ${max} — got ${JSON.stringify(raw)}.`);
  }
  return value;
}

function flag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = read(env, name)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new StartupError(`${PREFIX}${name} must be true or false — got ${JSON.stringify(raw)}.`);
}

function hostnames(env: NodeJS.ProcessEnv, name: string): readonly string[] | undefined {
  const raw = read(env, name);
  if (raw === undefined) return undefined;
  return raw.split(",").map((part) => {
    const given = part.trim().toLowerCase();
    const host = isIPv6(given) ? `[${given}]` : given;
    if (canonicalHostname(host) !== host) {
      throw new StartupError(
        `${PREFIX}${name} must be a comma-separated list of host names, without a scheme, port or wildcard — got ${JSON.stringify(part.trim())}.`,
      );
    }
    return host;
  });
}

function canonicalHostname(host: string): string | null {
  if (host.length === 0 || host.includes("*")) return null;
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return null;
  }
}
