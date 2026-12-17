import { memoryAdapter } from "@makerkit/booking/memory";
import type { MemoryTransaction } from "@makerkit/booking/memory";
import { runConformance } from "../src/index.ts";

// The memory adapter must pass the same suite as every database adapter (R1-R6).
runConformance<MemoryTransaction>(
  async () => ({ adapter: memoryAdapter(), dispose: async () => {} }),
  { name: "memory", concurrency: { connections: 64 } },
);
