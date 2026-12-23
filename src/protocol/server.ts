import { ProtocolError, ProtocolErrorCode, Server, type JSONRPCMessage, type Transport } from "@modelcontextprotocol/server";

/** The code a read of absent content answers with on protocol revisions up to 2025-11-25. */
export const RESOURCE_NOT_FOUND: number = ProtocolErrorCode.ResourceNotFound;

/**
 * A JSON-RPC error as this server puts it on the wire: the message names its
 * code, so a client that shows only the message still shows the code.
 */
export class BridgeProtocolError extends ProtocolError {
  constructor(code: number, message: string, data?: unknown) {
    super(code, `MCP error ${code}: ${message}`, data);
  }
}

const NOT_FOUND_PREFIX = `MCP error ${RESOURCE_NOT_FOUND}: `;

/**
 * The SDK's low-level server, answering "resource not found" with -32002.
 *
 * The SDK rewrites that code to -32602 on every protocol revision it encodes,
 * while the 2025 revisions served here define -32002. The message a
 * {@link BridgeProtocolError} carries still names the original code, and the
 * code is put back from it as the response leaves for the transport, so no
 * state is held per request.
 */
export class BridgeServer extends Server {
  override async connect(transport: Transport): Promise<void> {
    const send = transport.send.bind(transport);
    transport.send = (message, options) => send(restoreCode(message), options);
    await super.connect(transport);
  }
}

function restoreCode(message: JSONRPCMessage): JSONRPCMessage {
  if (!("error" in message) || !message.error.message.startsWith(NOT_FOUND_PREFIX)) return message;
  return { ...message, error: { ...message.error, code: RESOURCE_NOT_FOUND } };
}
