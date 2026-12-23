import { request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";

// A parsed JSON-RPC message is untyped by nature: the tests make their claims
// about it, so its shape is what is under test and not something to assume.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type WireMessage = any;

export interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly text: string;
}

export interface Send {
  readonly method?: string;
  readonly path?: string;
  readonly headers?: OutgoingHttpHeaders;
  readonly body?: string;
}

/** One request over its own connection. node:http, because fetch refuses to send a chosen Host. */
export function send(port: number, { method = "POST", path = "/mcp", headers = {}, body }: Send = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, agent: false, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

export const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "MCP-Protocol-Version": "2025-11-25",
};

export function rpcBody(method: string, params: unknown = {}, id = 1): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

/** The JSON-RPC message of a reply, whether it came as JSON or as an event stream. */
export function messageOf(reply: Reply): WireMessage {
  const data = reply.headers["content-type"]?.startsWith("text/event-stream")
    ? /^data: (.+)$/m.exec(reply.text)?.[1]
    : reply.text;
  return JSON.parse(data ?? "null");
}

export async function rpc(port: number, method: string, params: unknown = {}, headers: OutgoingHttpHeaders = {}): Promise<WireMessage> {
  return messageOf(await send(port, { headers: { ...MCP_HEADERS, ...headers }, body: rpcBody(method, params) }));
}
