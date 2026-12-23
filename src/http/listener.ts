import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  createMcpHandler,
  isJsonContentType,
  ProtocolErrorCode,
  validateHostHeader,
  validateOriginHeader,
  type McpServerFactory,
} from "@modelcontextprotocol/server";

import type { HttpSettings } from "../config/transport.js";
import { addressKey, clientKey } from "./client.js";
import { RateLimiter } from "./rate-limit.js";

// Streamable HTTP over node:http.
//
// The SDK's createMcpHandler does the protocol; this file does what the SDK
// leaves to its host: who may ask, how much, how often and for how long. The
// adapter between node:http and the handler's web-standard face is written out
// because the body has to be read here anyway, under the cap, and the packaged
// adapter brings a web framework with it.
//
// Serving is stateless. Every request gets its own MCP server and nothing is
// kept between requests, so there is no session to hijack or to exhaust.
//
// Nothing here logs a request: not its body, its headers or its address.

export const MCP_PATH = "/mcp";
export const LIVENESS_PATH = "/healthz";

/** Time to receive the headers, and then the whole request. */
const HEADERS_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;
/** Time from the first byte of a request being handled to the last byte of its response. */
const EXCHANGE_TIMEOUT_MS = 60_000;
/** How often node:http looks for connections past the timeouts above. */
const TIMEOUT_CHECK_MS = 2_000;
const MAX_CONNECTIONS = 1024;
/** Connections one address may hold when clients connect directly. */
const MAX_CONNECTIONS_PER_CLIENT = 128;
/** How long the rest of an oversized body is discarded before the connection is cut. */
const DISCARD_MS = 1_000;
/** How long a shutdown waits for responses in flight. */
const SHUTDOWN_GRACE_MS = 5_000;

/** JSON-RPC code for a refusal made before the request reached MCP. */
const REFUSED = -32_000;

export interface HttpTimeouts {
  readonly headersMs?: number;
  readonly requestMs?: number;
  readonly exchangeMs?: number;
  readonly graceMs?: number;
  readonly discardMs?: number;
}

export interface HttpListener {
  readonly address: AddressInfo;
  /** Stop accepting, let requests in flight finish within the grace period, then close. */
  close(): Promise<void>;
}

/**
 * Serve MCP over HTTP.
 *
 * @param factory - builds the MCP server of one request.
 * @param timeouts - replaces the built-in timeouts; for tests.
 */
export async function listenHttp(
  factory: McpServerFactory,
  settings: HttpSettings,
  timeouts: HttpTimeouts = {},
): Promise<HttpListener> {
  const allowedHosts = [...settings.allowedHosts];
  const limiter = new RateLimiter(settings.requestsPerMinute);
  const slots = new Slots(settings.maxConcurrent);
  const mcp = createMcpHandler(factory);
  const exchangeMs = timeouts.exchangeMs ?? EXCHANGE_TIMEOUT_MS;
  let draining = false;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (draining) res.setHeader("Connection", "close");
    const path = pathOf(req.url);
    // Before the Host check, because a container's probe names an address
    // nobody configured. It says only that the process answers.
    if (path === LIVENESS_PATH && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(200, { "Content-Type": "text/plain" }).end("ok\n");
      return;
    }
    if (!validateHostHeader(req.headers.host, allowedHosts).ok) return refuse(res, 403, "Host not allowed");
    if (!validateOriginHeader(req.headers.origin, allowedHosts).ok) return refuse(res, 403, "Origin not allowed");

    const client = clientKey(req, settings.trustProxy);
    const wait = limiter.take(client);
    if (wait > 0) return tooMany(res, wait);
    if (path !== MCP_PATH) return refuse(res, 404, "Not found");
    if (req.method !== "POST") return refuse(res, 405, "Method not allowed", { Allow: "POST" });
    if (!isJsonContentType(req.headers["content-type"] ?? null)) {
      return refuse(res, 415, "Content-Type must be application/json");
    }

    const held = slots.hold(client);
    const busy = held.take(1);
    if (busy !== null) return tooBusy(res, busy);
    try {
      await exchange(req, res, client, held);
    } finally {
      held.release();
    }
  }

  async function exchange(req: IncomingMessage, res: ServerResponse, client: string, held: Hold): Promise<void> {
    const abort = new AbortController();
    const deadline = setTimeout(() => res.destroy(), exchangeMs);
    res.once("close", () => {
      clearTimeout(deadline);
      abort.abort();
    });

    const bytes = await readBody(req, settings.maxBodyBytes);
    if (bytes === null) {
      const cut = setTimeout(() => req.socket.destroy(), timeouts.discardMs ?? DISCARD_MS);
      req.once("close", () => clearTimeout(cut));
      return refuse(res, 413, `Request body must not exceed ${settings.maxBodyBytes} bytes`);
    }
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(bytes.toString("utf8"));
    } catch {
      return refuse(res, 400, "Parse error: the request body is not valid JSON", {}, ProtocolErrorCode.ParseError);
    }
    // A batch is as many requests as it holds, in the rate and in the slots:
    // its answers are kept in memory together until the client has read them.
    if (Array.isArray(parsedBody) && parsedBody.length > 1) {
      const most = Math.min(slots.perClient, settings.requestsPerMinute);
      if (parsedBody.length > most) {
        return refuse(res, 400, `A batch must not hold more than ${most} messages`, {}, ProtocolErrorCode.InvalidRequest);
      }
      const wait = limiter.take(client, parsedBody.length - 1);
      if (wait > 0) return tooMany(res, wait);
      const busy = held.take(parsedBody.length - 1);
      if (busy !== null) return tooBusy(res, busy);
    }

    const request = new Request(`http://localhost${MCP_PATH}`, {
      method: "POST",
      headers: headersOf(req),
      signal: abort.signal,
    });
    const response = await mcp.fetch(request, { parsedBody });
    if (response.status >= 500) logFailure();
    response.headers.forEach((value, name) => {
      if (name !== "connection") res.setHeader(name, value);
    });
    res.statusCode = response.status;
    if (response.body === null) res.end();
    else await pipeline(Readable.fromWeb(response.body), res);
  }

  const server = createServer(
    {
      headersTimeout: timeouts.headersMs ?? HEADERS_TIMEOUT_MS,
      requestTimeout: timeouts.requestMs ?? REQUEST_TIMEOUT_MS,
      keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
      connectionsCheckingInterval: Math.min(TIMEOUT_CHECK_MS, timeouts.headersMs ?? TIMEOUT_CHECK_MS),
    },
    (req, res) => {
      res.once("close", () => {
        if (draining) setImmediate(() => server.closeIdleConnections());
      });
      handle(req, res).catch(() => {
        // A client that went away is not a failure of the server.
        if (res.destroyed) return;
        logFailure();
        if (res.headersSent) res.destroy();
        else refuse(res, 500, "Internal server error", {}, ProtocolErrorCode.InternalError);
      });
    },
  );
  server.maxConnections = MAX_CONNECTIONS;
  // A trusted proxy is one address carrying everyone, so the share is for direct clients only.
  if (!settings.trustProxy) limitConnections(server, MAX_CONNECTIONS_PER_CLIENT);
  // Closes a connection on which nothing moves, one that never sent a request included.
  server.setTimeout(exchangeMs);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(settings.port, settings.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    address: server.address() as AddressInfo,
    async close() {
      draining = true;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const force = setTimeout(() => server.closeAllConnections(), timeouts.graceMs ?? SHUTDOWN_GRACE_MS);
      await closed;
      clearTimeout(force);
      await mcp.close();
    },
  };
}

/** The slots one HTTP request holds. */
interface Hold {
  /** Null when `count` more slots were taken, else the status to refuse with. */
  take(count: number): 429 | 503 | null;
  /** Give back every slot taken. */
  release(): void;
}

/**
 * The JSON-RPC requests being served, which bounds the answers held in memory.
 * One client holds at most a quarter of the slots, so that a client sending its
 * bodies slowly cannot keep everyone else out.
 */
class Slots {
  readonly perClient: number;
  readonly #held = new Map<string, number>();
  #total = 0;

  constructor(private readonly max: number) {
    this.perClient = Math.ceil(max / 4);
  }

  hold(client: string): Hold {
    let mine = 0;
    return {
      take: (count) => {
        const held = this.#held.get(client) ?? 0;
        if (this.#total + count > this.max) return 503;
        if (held + count > this.perClient) return 429;
        this.#total += count;
        this.#held.set(client, held + count);
        mine += count;
        return null;
      },
      release: () => {
        this.#total -= mine;
        const held = (this.#held.get(client) ?? 0) - mine;
        if (held <= 0) this.#held.delete(client);
        else this.#held.set(client, held);
        mine = 0;
      },
    };
  }
}

/** Close a connection at once when its address already holds `max` of them. */
function limitConnections(server: Server, max: number): void {
  const open = new Map<string, number>();
  server.on("connection", (socket: Socket) => {
    const client = addressKey(socket.remoteAddress ?? "");
    const held = open.get(client) ?? 0;
    if (held >= max) {
      socket.destroy();
      return;
    }
    open.set(client, held + 1);
    socket.once("close", () => {
      const left = open.get(client)! - 1;
      if (left === 0) open.delete(client);
      else open.set(client, left);
    });
  });
}

function pathOf(url: string | undefined): string | null {
  try {
    return new URL(url ?? "", "http://localhost").pathname;
  } catch {
    return null;
  }
}

function headersOf(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, values] of Object.entries(req.headersDistinct)) {
    for (const value of values ?? []) headers.append(name, value);
  }
  return headers;
}

/**
 * The request body, or null once it exceeds `max` bytes. The rest of an
 * oversized body is discarded as it arrives, not kept, so that a client that
 * finishes sending soon reads the refusal.
 */
function readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size <= max) {
        chunks.push(chunk);
        return;
      }
      chunks.length = 0;
      req.off("data", onData);
      req.resume();
      resolve(null);
    };
    req.on("data", onData);
    req.once("end", () => resolve(Buffer.concat(chunks)));
    req.once("error", reject);
    req.once("close", () => reject(new Error("The request ended before its body did")));
  });
}

function tooBusy(res: ServerResponse, status: 429 | 503): void {
  refuse(res, status, "Too many requests in progress", { "Retry-After": "1" });
}

function tooMany(res: ServerResponse, seconds: number): void {
  refuse(res, 429, "Rate limit exceeded", { "Retry-After": String(seconds) });
}

function refuse(
  res: ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
  code: number = REFUSED,
): void {
  res
    .writeHead(status, { "Content-Type": "application/json", ...headers })
    .end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

function logFailure(): void {
  process.stderr.write("[exeris-ai-bridge] error: a request failed inside the server\n");
}
