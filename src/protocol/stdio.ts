import { PassThrough, type Readable, type Writable } from "node:stream";

import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

/**
 * The SDK's stdio transport, closing once every request read has been answered.
 *
 * The SDK closes at the end of the input, which drops the answer to any request
 * still being handled. A client that writes its requests and closes the pipe
 * still reads every answer here. The transport closes after the last of them,
 * so that whatever the server holds until it is closed is released and the
 * process can exit.
 */
export class DrainingStdioTransport extends StdioServerTransport {
  readonly #input: Readable;
  readonly #relay: PassThrough;
  readonly #pending = new Set<RequestId>();
  #inputEnded = false;

  constructor(input: Readable = process.stdin, output: Writable = process.stdout) {
    // The relay never ends, so the SDK's own reaction to the end of its input does not run.
    const relay = new PassThrough();
    super(relay, output);
    this.#input = input;
    this.#relay = relay;
  }

  override async start(): Promise<void> {
    const receive = this.onmessage;
    this.onmessage = (message) => {
      this.#track(message);
      receive?.(message);
    };
    await super.start();
    this.#input.on("error", this.#onInputError);
    // "close" covers an input destroyed before it ended.
    this.#input.once("end", this.#onInputEnd);
    this.#input.once("close", this.#onInputEnd);
    this.#input.pipe(this.#relay, { end: false });
  }

  override async send(message: JSONRPCMessage): Promise<void> {
    try {
      await super.send(message);
    } finally {
      if (!("method" in message) && message.id !== undefined) this.#settle(message.id);
    }
  }

  override async close(): Promise<void> {
    this.#input.off("end", this.#onInputEnd);
    this.#input.off("close", this.#onInputEnd);
    this.#input.unpipe(this.#relay);
    // An input still open would keep the process alive with nobody reading it.
    this.#input.pause();
    await super.close();
  }

  #track(message: JSONRPCMessage): void {
    if (!("method" in message)) return;
    if ("id" in message) this.#pending.add(message.id);
    else if (message.method === "notifications/cancelled") {
      // A cancelled request is never answered.
      const id = message.params?.requestId;
      if (typeof id === "string" || typeof id === "number") this.#settle(id);
    }
  }

  #settle(id: RequestId): void {
    this.#pending.delete(id);
    this.#closeWhenDone();
  }

  #closeWhenDone(): void {
    if (this.#inputEnded && this.#pending.size === 0) void this.close();
  }

  readonly #onInputError = (error: Error): void => {
    this.onerror?.(error);
  };

  readonly #onInputEnd = (): void => {
    if (this.#inputEnded) return;
    // What the relay still buffers holds requests that have not been counted.
    if (this.#relay.readableLength > 0 || this.#relay.writableLength > 0) {
      setImmediate(this.#onInputEnd);
      return;
    }
    this.#inputEnded = true;
    this.#closeWhenDone();
  };
}
