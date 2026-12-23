import {
  ProtocolError,
  ProtocolErrorCode,
  Server,
  type Implementation,
  type JSONRPCMessage,
  type ServerOptions,
  type Transport,
} from "@modelcontextprotocol/server";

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
const INVALID_PARAMS: number = ProtocolErrorCode.InvalidParams;
const INTERNAL_ERROR: number = ProtocolErrorCode.InternalError;

export interface WireRules {
  /** The server answers on protocol revision 2026-07-28 or later, which has no -32002. */
  readonly modern?: boolean;
  /**
   * Withhold the message of an internal error the bridge did not write itself:
   * an unexpected exception can name a path on this machine.
   */
  readonly redactInternalErrors?: boolean;
}

/**
 * The SDK's low-level server, answering "resource not found" with the code the
 * protocol revision defines: -32002 up to 2025-11-25, -32602 after it.
 *
 * The SDK rewrites that code to -32602 on every protocol revision it encodes.
 * The message a {@link BridgeProtocolError} carries still names the original
 * code, and from it either the code is put back or the message is brought into
 * line, as the response leaves for the transport. No state is held per request.
 */
export class BridgeServer extends Server {
  readonly #rules: WireRules;

  constructor(identity: Implementation, options: ServerOptions, rules: WireRules = {}) {
    super(identity, options);
    this.#rules = rules;
  }

  override async connect(transport: Transport): Promise<void> {
    const send = transport.send.bind(transport);
    transport.send = (message, options) => send(applyRules(message, this.#rules), options);
    await super.connect(transport);
  }
}

function applyRules(message: JSONRPCMessage, rules: WireRules): JSONRPCMessage {
  if (!("error" in message)) return message;
  const { error } = message;
  if (error.message.startsWith(NOT_FOUND_PREFIX)) {
    const corrected =
      rules.modern === true
        ? { code: INVALID_PARAMS, message: `MCP error ${INVALID_PARAMS}: ${error.message.slice(NOT_FOUND_PREFIX.length)}` }
        : { code: RESOURCE_NOT_FOUND };
    return { ...message, error: { ...error, ...corrected } };
  }
  if (
    rules.redactInternalErrors === true &&
    error.code === INTERNAL_ERROR &&
    !error.message.startsWith(`MCP error ${INTERNAL_ERROR}: `)
  ) {
    return { ...message, error: { code: INTERNAL_ERROR, message: "Internal error" } };
  }
  return message;
}
