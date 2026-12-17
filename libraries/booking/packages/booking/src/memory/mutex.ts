import { BookingError } from "@makerkit/booking-core";

function waitForLock(previous: Promise<void>, lockTimeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new BookingError("ADAPTER_ERROR", "Timed out waiting for the memory transaction lock.", {
          details: { reason: "lock_timeout", value: "transaction" },
          retryable: true,
        }),
      );
    }, lockTimeoutMs);

    void previous.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Serializes writes with a bounded lock wait, without poisoning the queue on failure. */
export function createMutex(lockTimeoutMs: number): <T>(run: () => Promise<T>) => Promise<T> {
  let tail = Promise.resolve();

  return async <T>(run: () => Promise<T>): Promise<T> => {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    try {
      await waitForLock(previous, lockTimeoutMs);
    } catch (error) {
      // A timed-out entry must keep later callers behind the current lock holder.
      // Release its queue position once the predecessor finishes, without running it.
      void previous.then(release);
      throw error;
    }

    try {
      return await run();
    } finally {
      release();
    }
  };
}
