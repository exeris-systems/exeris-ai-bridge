import { ProtocolError, ProtocolErrorCode, Server, type JSONRPCMessage, type RequestId, type Transport } from "@modelcontextprotocol/server";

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

/**
 * The SDK's low-level server, answering "resource not found" with -32002.
 *
 * The SDK rewrites that code to -32602 on every protocol revision it encodes,
 * while the 2025 revisions served here define -32002. A handler names the
 * request whose code must survive, and the code is put back as the response
 * leaves for the transport.
 */
export class BridgeServer extends Server {
  private readonly notFound = new Set<RequestId>();

  /** The error response to request `id` carries {@link RESOURCE_NOT_FOUND}. */
  answerNotFound(id: RequestId): void {
    this.notFound.add(id);
  }

  override async connect(transport: Transport): Promise<void> {
    const send = transport.send.bind(transport);
    transport.send = (message, options) => send(this.restoreCode(message), options);
    await super.connect(transport);
  }

  private restoreCode(message: JSONRPCMessage): JSONRPCMessage {
    if (!("error" in message) || message.id === undefined || !this.notFound.delete(message.id)) return message;
    return { ...message, error: { ...message.error, code: RESOURCE_NOT_FOUND } };
  }
}
