import { PassThrough, type Readable } from "node:stream";

/**
 * `input` as a stream that never ends.
 *
 * The SDK's stdio transport closes the server when its input ends, which drops
 * the response to any request still being handled. A client that writes its
 * requests and closes the pipe still reads every answer: the process exits once
 * nothing is left to do.
 */
export function withoutEnd(input: Readable): Readable {
  const output = new PassThrough();
  input.on("error", (error) => output.emit("error", error));
  input.pipe(output, { end: false });
  return output;
}
