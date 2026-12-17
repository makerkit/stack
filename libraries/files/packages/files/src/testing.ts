import type { Clock, RetryPolicy } from "@makerkit/stack-kit";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createTestDatabase } from "@makerkit/stack-kit/testing";
import { createFiles, StorageError } from "./index.ts";
import type {
  FilesOptions,
  FilesService,
  FilesStore,
  MultipartStorage,
  StoredObject,
  UploadPolicy,
} from "./index.ts";
import { filesError } from "./errors.ts";
import { migrations, postgresFilesStore } from "./postgres.ts";

/** An in-memory object store with S3 multipart semantics. */
export interface MemoryStorage extends MultipartStorage {
  /** Stores the bytes of a part as if the browser had sent them to a signed URL. */
  put(url: string, bytes: Uint8Array): void;
  /** Completed objects by key. */
  readonly objects: ReadonlyMap<string, StoredObject>;
  /** Bytes streamed out of `open` so far, so tests can prove a path never reads an object. */
  readonly bytesRead: number;
}

/** Creates an in-memory {@link MemoryStorage}. Signed URLs use the `memory:` scheme. */
export function memoryStorage(): MemoryStorage {
  const uploads = new Map<string, { marker: string; parts: Map<number, Uint8Array> }>();
  const objects = new Map<string, StoredObject & { bytes: Uint8Array }>();
  let bytesRead = 0;
  let sequence = 0;
  const etag = (bytes: Uint8Array) => `"${bytes.byteLength}-${(sequence += 1)}"`;

  function upload(uploadId: string) {
    const found = uploads.get(uploadId);
    if (!found) {
      throw new StorageError("STORAGE_REJECTED", "The multipart upload is gone.", {
        details: { status: 404, action: "upload" },
      });
    }
    return found;
  }

  return {
    objects,
    get bytesRead() {
      return bytesRead;
    },
    put(url, bytes) {
      const [uploadId = "", number = ""] = url.slice("memory:".length).split("/").slice(-2);
      upload(uploadId).parts.set(Number(number), bytes);
    },
    async create(_key, marker) {
      const uploadId = crypto.randomUUID();
      uploads.set(uploadId, { marker, parts: new Map() });
      return uploadId;
    },
    async list(_key, uploadId) {
      return [...upload(uploadId).parts]
        .sort(([left], [right]) => left - right)
        .map(([number, bytes]) => ({ number, size: bytes.byteLength, etag: `"part-${number}"` }));
    },
    async sign({ key, uploadId, number }) {
      return { url: `memory:${key}/${uploadId}/${number}`, headers: {} };
    },
    async complete({ key, uploadId, parts }) {
      const { marker, parts: stored } = upload(uploadId);
      const chunks = parts.map(({ number }) => stored.get(number) ?? new Uint8Array());
      const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      objects.set(key, { uploadMarker: marker, etag: etag(bytes), size: bytes.byteLength, bytes });
      uploads.delete(uploadId);
    },
    async abort(_key, uploadId) {
      uploads.delete(uploadId);
    },
    async stat(key) {
      const object = objects.get(key);
      return object
        ? { uploadMarker: object.uploadMarker, etag: object.etag, size: object.size }
        : null;
    },
    async open(key, expected) {
      const object = objects.get(key);
      if (!object || object.etag !== expected.etag) {
        throw filesError("SOURCE_CHANGED");
      }
      const { bytes } = object;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          bytesRead += bytes.byteLength;
          controller.enqueue(bytes);
          controller.close();
        },
      });
    },
    async remove(key) {
      objects.delete(key);
    },
  };
}

/** Options for {@link createTestFiles}. Every hook has a permissive default. */
export interface TestFilesOptions {
  /** Defaults to allowing everything. */
  authorize?: FilesOptions["authorize"];
  /** Defaults to 5 MiB parts, a one-hour upload and a 30-minute unclaimed lifetime. */
  policy?: UploadPolicy;
  /** Defaults to {@link memoryStorage}. */
  storage?: MultipartStorage;
  clock?: Clock;
  retry?: RetryPolicy;
  verificationLeaseMs?: number;
  /** Defaults to `files`. */
  schema?: string;
}

/** A service over an in-process database with the real migrations applied. */
export interface TestFiles {
  readonly service: FilesService;
  readonly store: FilesStore;
  readonly storage: MultipartStorage;
  readonly executor: TransactionalSqlExecutor;
  /** Closes the database. */
  readonly close: () => Promise<void>;
}

const testPolicy: UploadPolicy = {
  async admit() {
    return { partSize: 5 * 1024 ** 2, uploadLifetimeMs: 60 * 60 * 1000 };
  },
  unclaimedLifetimeMs: 30 * 60 * 1000,
};

/**
 * Creates a Files service on an in-memory PGlite database and in-memory storage, so consumer
 * unit tests need neither PostgreSQL nor an object store. Requires the optional peer
 * `@electric-sql/pglite`.
 *
 * @example
 * ```ts
 * const { service, close } = await createTestFiles();
 * ```
 */
export async function createTestFiles(options: TestFilesOptions = {}): Promise<TestFiles> {
  const schema = options.schema === undefined ? {} : { schema: options.schema };
  const database = await createTestDatabase({ migrations, ...schema });
  const store = postgresFilesStore(database.executor, schema);
  const storage = options.storage ?? memoryStorage();
  const service = createFiles({
    store,
    storage,
    policy: options.policy ?? testPolicy,
    authorize: options.authorize ?? (async () => true),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.retry === undefined ? {} : { retry: options.retry }),
    ...(options.verificationLeaseMs === undefined
      ? {}
      : { verificationLeaseMs: options.verificationLeaseMs }),
  });
  return {
    service,
    store,
    storage,
    executor: database.executor,
    close: () => database.close(),
  };
}
