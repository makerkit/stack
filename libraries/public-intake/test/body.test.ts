import { describe, expect, it } from "vite-plus/test";

import { isRefusal, refusalResponse } from "../src/index.ts";
import { bytes, post, setup, trackedStream } from "./support.ts";

describe("readCapped", () => {
  it("cancels an endless chunked body without Content-Length once it passes the cap", async () => {
    const { guard } = setup();
    function* flood() {
      for (;;) {
        yield bytes("xxxx");
      }
    }
    const { stream, state } = trackedStream(flood());
    const req = post(stream);
    expect(req.headers.get("content-length")).toBeNull();

    const result = await guard.readCapped(req, 10);

    expect(isRefusal(result) && result.kind).toBe("too_large");
    expect(state.cancelled).toBe(true);
    // 3 chunks of 4 bytes cross 10; nothing past that is pulled into memory
    expect(state.pulled).toBeLessThanOrEqual(4);
  });

  it("refuses a chunked body one byte over the cap and accepts it at the cap", async () => {
    const { guard } = setup();
    const chunks = [bytes('{"a":'), bytes('"0123'), bytes('4"}')];
    const size = chunks.reduce((n, c) => n + c.byteLength, 0);

    const over = await guard.readCapped(post(trackedStream(chunks).stream), size - 1);
    const at = await guard.readCapped(post(trackedStream(chunks).stream), size);

    expect(isRefusal(over) && over.kind).toBe("too_large");
    expect(at).toEqual(bytes('{"a":"01234"}'));
  });

  it("counts multi-byte UTF-8 as bytes, not characters", async () => {
    const { guard } = setup();
    const text = "é".repeat(6); // 6 characters, 12 bytes

    const over = await guard.readCapped(post(trackedStream([bytes(text)]).stream), 11);
    const at = await guard.readCapped(post(trackedStream([bytes(text)]).stream), 12);

    expect(isRefusal(over)).toBe(true);
    expect(at).toEqual(bytes(text));
  });

  it("refuses a declared Content-Length over the cap without reading the body", async () => {
    const { guard } = setup();
    const { stream, state } = trackedStream([bytes("tiny")]);

    const result = await guard.readCapped(post(stream, { "content-length": "11" }), 10);

    expect(isRefusal(result) && result.kind).toBe("too_large");
    expect(state.pulled).toBe(0);
  });

  it("still caps a body whose Content-Length lies low", async () => {
    const { guard } = setup();
    const { stream } = trackedStream([bytes("0123456789"), bytes("abc")]);

    const result = await guard.readCapped(post(stream, { "content-length": "2" }), 10);

    expect(isRefusal(result) && result.kind).toBe("too_large");
  });

  it("answers a size refusal with 413", async () => {
    const { guard } = setup();
    const result = await guard.readCapped(post("x".repeat(11)), 10);

    expect(isRefusal(result) && refusalResponse(result).status).toBe(413);
  });

  it("refuses, rather than throws, when the body is already locked", async () => {
    const { guard } = setup();
    const req = post(trackedStream([bytes("{}")]).stream);
    req.body?.getReader();

    const result = await guard.readCapped(req, 100);

    expect(isRefusal(result) && result.kind).toBe("refused");
  });

  it("refuses, rather than throws, when the client aborts mid-body", async () => {
    const { guard } = setup();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes('{"a"'));
        controller.error(new Error("client aborted"));
      },
    });

    const result = await guard.readCapped(post(stream), 100);

    expect(isRefusal(result) && result.kind).toBe("refused");
  });
});
