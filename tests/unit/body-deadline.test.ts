/**
 * Unit tests for withBodyDeadline() — the no-progress bound that keeps a
 * stalled origin or request body from holding an upload worker slot.
 *
 * Sanitizers stay ON: every timer the wrapper arms must be cleared by a cut,
 * a completed or failed source, or a cancel, so a leaked timer fails a test.
 */

import { assert, assertEquals, assertInstanceOf, assertRejects, assertStrictEquals } from "@std/assert";
import { BODY_IDLE_TIMEOUT_ERROR, BODY_TOTAL_TIMEOUT_ERROR, withBodyDeadline } from "../../src/utils/streams.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const byte = (value: number) => new Uint8Array([value]);

/** An origin or client that sends a chunk immediately and then keeps sending, until it is cancelled. */
function steadySource(intervalMs: number): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  let cancelled = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(byte(1));
      timer = setInterval(() => {
        try {
          controller.enqueue(byte(1));
        } catch {
          clearInterval(timer);
        }
      }, intervalMs);
    },
    cancel() {
      cancelled = true;
      clearInterval(timer);
    },
  });
  return { stream, cancelled: () => cancelled };
}

Deno.test("withBodyDeadline: the idle bound errors the stream with its sentinel and cancels the source", async () => {
  let cancelReason: unknown = "source was not cancelled";
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(byte(1)); // one chunk, then silence
    },
    cancel(reason) {
      cancelReason = reason;
    },
  });

  const reader = withBodyDeadline(source, { idleMs: 40, idleReason: "no data for 40ms" }).getReader();
  assertEquals((await reader.read()).value, byte(1));

  const started = performance.now();
  const err = await assertRejects(() => reader.read());
  assertInstanceOf(err, Error);
  assertEquals(err.message, `${BODY_IDLE_TIMEOUT_ERROR}: no data for 40ms`);
  assert(performance.now() - started >= 35, "the cut waits for the idle window");
  assertEquals(cancelReason, err, "the source is cancelled with the same error");
});

Deno.test("withBodyDeadline: the idle timer restarts on every chunk, so a steady source is never cut", async () => {
  // Ten chunks 50 ms apart take 500 ms in total — longer than the 250 ms idle
  // window — but no single gap comes near it.
  let pulls = 0;
  const source = new ReadableStream<Uint8Array>({
    async pull(controller) {
      pulls++;
      if (pulls > 10) {
        controller.close();
        return;
      }
      await sleep(50);
      controller.enqueue(byte(pulls));
    },
  });

  const reader = withBodyDeadline(source, { idleMs: 250, idleReason: "stalled" }).getReader();
  const received: number[] = [];
  for (;;) {
    const result = await reader.read();
    if (result.done) break;
    received.push(result.value![0]!);
  }
  assertEquals(received, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assertEquals(pulls, 11, "the source closed after the last chunk");
});

Deno.test("withBodyDeadline: the total cap fires however much progress the source makes", async () => {
  const { stream, cancelled } = steadySource(10);
  const reader = withBodyDeadline(stream, { idleMs: 0, idleReason: "unused", totalMs: 300, totalReason: "transfer took over 300ms" }).getReader();

  const started = performance.now();
  let received = 0;
  let err: unknown;
  for (;;) {
    try {
      const result = await reader.read();
      if (result.done) break;
      received++;
    } catch (error) {
      err = error;
      break;
    }
  }
  assertInstanceOf(err, Error);
  assertEquals(err.message, `${BODY_TOTAL_TIMEOUT_ERROR}: transfer took over 300ms`);
  assert(received >= 2, "data was still arriving when the cap fired");
  assert(performance.now() - started >= 290, "the cap waits for its window");
  assertEquals(cancelled(), true, "the source is cancelled");
});

Deno.test("withBodyDeadline: a source error passes through as the same object", async () => {
  const boom = new Error("connection reset");
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(byte(1));
    },
    pull(controller) {
      controller.error(boom);
    },
  });

  const reader = withBodyDeadline(source, { idleMs: 60, idleReason: "stalled" }).getReader();
  assertEquals((await reader.read()).value, byte(1));
  const err = await assertRejects(() => reader.read());
  assertStrictEquals(err, boom);
});

Deno.test("withBodyDeadline: cancelling the downstream cancels the source and clears an armed idle timer", async () => {
  let cancelReason: unknown = "source was not cancelled";
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(byte(1));
    },
    cancel(reason) {
      cancelReason = reason;
    },
  });
  const reader = withBodyDeadline(source, { idleMs: 40, idleReason: "stalled" }).getReader();
  assertEquals((await reader.read()).value, byte(1));

  // A read is outstanding (its idle timer is armed) when the consumer walks away.
  const pending = reader.read();
  await reader.cancel("consumer is gone");
  assertEquals((await pending).done, true);
  assertEquals(cancelReason, "consumer is gone");
});

Deno.test("withBodyDeadline: cancelling the downstream clears the total timer", async () => {
  let cancelReason: unknown = "source was not cancelled";
  const source = new ReadableStream<Uint8Array>({
    cancel(reason) {
      cancelReason = reason;
    },
  });
  const reader = withBodyDeadline(source, { idleMs: 0, idleReason: "unused", totalMs: 40, totalReason: "too long" }).getReader();

  await reader.cancel("consumer is gone");
  await sleep(120); // the cleared timer would have fired by now
  assertEquals(cancelReason, "consumer is gone");
  assertEquals((await reader.read()).done, true, "the stream closed cleanly; the cancelled total timer did not error it");
});

Deno.test("withBodyDeadline: idleMs 0 leaves a read pending for as long as the source is silent", async () => {
  let cancelled = false;
  const source = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  const reader = withBodyDeadline(source, { idleMs: 0, idleReason: "disabled" }).getReader();

  const read = reader.read();
  const state = await Promise.race([read.then(() => "settled", () => "rejected"), sleep(200).then(() => "pending")]);
  assertEquals(state, "pending");

  await reader.cancel();
  assertEquals(cancelled, true);
});

Deno.test("withBodyDeadline: no idle timer runs while a chunk waits unread in the queue", async () => {
  // All three chunks are ready before the wrapper is created. Its queue holds
  // one (the default high-water mark), so no read is outstanding while the
  // consumer below spends several idle windows between chunks.
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(byte(1));
      controller.enqueue(byte(2));
      controller.enqueue(byte(3));
      controller.close();
    },
  });
  const reader = withBodyDeadline(source, { idleMs: 40, idleReason: "stalled" }).getReader();

  await sleep(200);
  assertEquals((await reader.read()).value, byte(1));
  await sleep(200);
  assertEquals((await reader.read()).value, byte(2));
  await sleep(200);
  assertEquals((await reader.read()).value, byte(3));
  assertEquals((await reader.read()).done, true);
});
