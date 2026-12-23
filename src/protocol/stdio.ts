import { PassThrough, type Readable } from "node:stream";

export interface EndlessInput {
  readonly stream: Readable;
  /** Stop reading the input, so that it no longer keeps the process alive. */
  release(): void;
}

/**
 * `input` as a stream that never ends.
 *
 * The SDK's stdio transport closes the server when its input ends, which drops
 * the response to any request still being handled. A client that writes its
 * requests and closes the pipe still reads every answer: the process exits once
 * nothing is left to do. The transport can only pause the stream it was given,
 * so whoever closes the server also calls `release`.
 */
export function withoutEnd(input: Readable): EndlessInput {
  const stream = new PassThrough();
  input.on("error", (error) => stream.emit("error", error));
  input.pipe(stream, { end: false });
  return {
    stream,
    release: () => {
      input.unpipe(stream);
      input.pause();
    },
  };
}
