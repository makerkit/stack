import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";

/**
 * Drops exactly one PostgreSQL COMMIT acknowledgement after the server sent it.
 * The transaction is durable, but its client observes a real socket closure.
 * This test-only proxy uses plaintext local PostgreSQL; never point it at production.
 */
export async function commitAckProxy() {
  let destination: { host: string; port: number } | undefined;
  let armed = false;
  let dropped = 0;
  const sockets = new Set<Socket>();
  const server = createServer((downstream) => {
    if (!destination) {
      downstream.destroy();
      return;
    }
    const upstream = createConnection(destination);
    sockets.add(downstream);
    sockets.add(upstream);
    downstream.on("close", () => {
      sockets.delete(downstream);
      upstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
      downstream.destroy();
    });
    downstream.on("error", () => upstream.destroy());
    upstream.on("error", () => downstream.destroy());
    downstream.pipe(upstream);
    let pending = Buffer.alloc(0);
    upstream.on("data", (data: Buffer) => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 5) {
        const size = pending.readInt32BE(1) + 1;
        if (size < 5 || size > 16 * 1024 * 1024) {
          upstream.destroy();
          return;
        }
        if (pending.length < size) return;
        const packet = pending.subarray(0, size);
        pending = pending.subarray(size);
        if (armed && packet[0] === 67 && packet.subarray(5).toString() === "COMMIT\0") {
          armed = false;
          dropped++;
          upstream.destroy();
          downstream.destroy();
          return;
        }
        downstream.write(packet);
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing proxy address");
  return {
    poolUrl(url: string): string {
      const parsed = new URL(url);
      destination = { host: parsed.hostname, port: Number(parsed.port || 5432) };
      parsed.hostname = "127.0.0.1";
      parsed.port = String(address.port);
      parsed.searchParams.set("sslmode", "disable");
      return parsed.toString();
    },
    arm() {
      armed = true;
    },
    dropped: () => dropped,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
