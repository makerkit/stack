import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { fail, snapshot } from "@makerkit/workflows-core";

export type Bucket =
  | "flow"
  | "version"
  | "receipt"
  | "run"
  | "attempt"
  | "command"
  | "signal"
  | "audit";
export type Row = {
  bucket: Bucket;
  key: string;
  owner: string;
  body: unknown;
  tag?: string;
  status?: string;
  time?: number;
};
export type Query = {
  bucket: Bucket;
  limit: number;
  owner?: string;
  status?: string;
  tag?: string;
  from?: number;
  to?: number;
  after?: string;
  revision?: string;
  reverse?: boolean;
  provider?: string;
};
export type Entry = Row & { position: string };
export interface Session {
  sql?: SqlExecutor;
  get(bucket: Bucket, owner: string, key: string): Promise<Entry | undefined>;
  scan(query: Query): Promise<Entry[]>;
  put(row: Row, replace?: boolean): Promise<void>;
}
export interface WorkflowsStore {
  transaction<T>(
    tenant: string,
    tx: SqlExecutor | undefined,
    work: (session: Session) => Promise<T>,
  ): Promise<T>;
}
export function memoryWorkflowsStore(): WorkflowsStore {
  const tenants = new Map<string, Map<string, Entry>>();
  let tail = Promise.resolve(),
    sequence = 0;
  return {
    async transaction(tenant, tx, work) {
      if (tx) fail("UNSUPPORTED");
      const before = tail;
      let unlock!: () => void;
      tail = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      await before;
      const rows = new Map(tenants.get(tenant));
      const key = (bucket: Bucket, owner: string, name: string) =>
        JSON.stringify([bucket, owner, name]);
      try {
        const value = await work({
          async get(bucket, owner, name) {
            return structuredClone(rows.get(key(bucket, owner, name)));
          },
          async put(row, replace = false) {
            const name = key(row.bucket, row.owner, row.key),
              old = rows.get(name);
            if (old && !replace) fail("CONFLICT");
            rows.set(
              name,
              snapshot({ ...row, position: old?.position ?? String(++sequence) }, 4194304),
            );
          },
          async scan(q) {
            const matches: Entry[] = [];
            for (const r of rows.values()) {
              if (
                (q.provider !== undefined &&
                  (r.body as { provider?: string }).provider !== q.provider) ||
                (q.revision !== undefined &&
                  (r.body as { revision: string }).revision !== q.revision) ||
                q.bucket !== r.bucket ||
                (q.owner !== undefined && r.owner !== q.owner) ||
                (q.status !== undefined && r.status !== q.status) ||
                (q.tag !== undefined && r.tag !== q.tag) ||
                (q.from !== undefined && (r.time ?? 0) < q.from) ||
                (q.to !== undefined && (r.time ?? 0) >= q.to) ||
                (q.after !== undefined &&
                  (q.reverse
                    ? Number(r.position) >= Number(q.after)
                    : Number(r.position) <= Number(q.after)))
              )
                continue;
              matches.push(r);
              if (!q.reverse && matches.length === q.limit) break;
            }
            return structuredClone((q.reverse ? matches.reverse() : matches).slice(0, q.limit));
          },
        });
        tenants.set(tenant, rows);
        return value;
      } finally {
        unlock();
      }
    },
  };
}
