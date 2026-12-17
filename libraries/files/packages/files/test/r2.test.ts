import { afterEach, expect, test, vi } from "vite-plus/test";
import { isFilesError, isStorageError } from "../src/index.ts";
import { r2MultipartStorage } from "../src/r2.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const storage = r2MultipartStorage({
  endpoint: "https://account.r2.example",
  bucket: "private",
  credentials: { accessKeyId: "key", secretAccessKey: "secret" },
});

function respond(response: () => Response | Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response()),
  );
}

test("storage failures throw StorageError with stable codes", async () => {
  respond(() => new Response("", { status: 503 }));
  const unavailable: unknown = await storage.stat("files/a").catch((error: unknown) => error);
  expect(isStorageError(unavailable, "STORAGE_UNAVAILABLE")).toBe(true);
  expect(unavailable).toMatchObject({ retryable: true, details: { status: 503, action: "HEAD" } });

  respond(() => new Response("", { status: 403 }));
  await expect(storage.create("files/a", "a")).rejects.toMatchObject({
    name: "StorageError",
    code: "STORAGE_REJECTED",
    retryable: false,
  });

  respond(() => Promise.reject(new TypeError("fetch failed")));
  await expect(storage.list("files/a", "upload")).rejects.toMatchObject({
    code: "STORAGE_UNAVAILABLE",
  });

  respond(
    () =>
      new Response(
        "<InitiateMultipartUploadResult><Bucket>private</Bucket></InitiateMultipartUploadResult>",
      ),
  );
  await expect(storage.create("files/a", "a")).rejects.toMatchObject({
    code: "STORAGE_INVALID_RESPONSE",
    details: { reason: "upload_id" },
  });

  respond(() => new Response('<!DOCTYPE x [<!ENTITY a "b">]><Error/>'));
  await expect(storage.create("files/a", "a")).rejects.toMatchObject({
    code: "STORAGE_INVALID_RESPONSE",
    details: { reason: "xml_entity" },
  });
});

test("a changed object reads as SOURCE_CHANGED", async () => {
  respond(() => new Response("", { status: 412 }));
  const error = await storage
    .open("files/a", { uploadMarker: "a", etag: '"e"', size: 1 })
    .catch((caught: unknown) => caught);
  expect(isFilesError(error, "SOURCE_CHANGED")).toBe(true);
});

test("presigned part URLs are signed at the time the service passes, not the system time", async () => {
  const signed = await storage.sign({
    key: "files/a",
    uploadId: "upload",
    number: 1,
    size: 5,
    seconds: 300,
    issuedAt: new Date("2026-01-02T03:04:05.678Z"),
  });
  const url = new URL(signed.url);
  expect(url.searchParams.get("X-Amz-Date")).toBe("20260102T030405Z");
  expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
  expect(url.searchParams.get("X-Amz-Credential")).toContain("/20260102/");
});
