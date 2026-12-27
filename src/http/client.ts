import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

/**
 * The key a request is rate-limited under.
 *
 * It is the socket's address. `X-Forwarded-For` counts only when the operator
 * declared a trusted proxy, and then only its last entry: that one the proxy
 * appended, while everything before it is whatever the client sent. An entry
 * that is not an address falls back to the socket.
 *
 * @param trustProxy - whether the peer is a proxy that appends the client.
 */
export function clientKey(req: IncomingMessage, trustProxy: boolean): string {
  const socket = req.socket.remoteAddress ?? "";
  if (!trustProxy) return addressKey(socket);
  const forwarded = [req.headers["x-forwarded-for"] ?? ""].flat().join(",").split(",").at(-1)!.trim();
  return addressKey(isIP(forwarded) === 0 ? socket : forwarded);
}

/**
 * One key per client address. An IPv6 client is keyed by its /64, the smallest
 * block a network is assigned, because every address inside it is its own to
 * use; an IPv4-mapped address is the IPv4 client it carries.
 */
export function addressKey(address: string): string {
  if (isIP(address) !== 6) return address === "" ? "unknown" : address;
  const canonical = new URL(`http://[${address.split("%")[0]}]`).hostname.slice(1, -1);
  const [head, tail] = canonical.split("::").map((side) => side.split(":").filter((group) => group !== ""));
  const groups = tail === undefined ? head : [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail];
  if (groups.slice(0, 5).every((group) => group === "0") && groups[5] === "ffff") {
    return groups.slice(6).flatMap((group) => [Number.parseInt(group, 16) >> 8, Number.parseInt(group, 16) & 0xff]).join(".");
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}
