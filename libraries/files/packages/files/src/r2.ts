import { AwsClient } from "aws4fetch";
import { XMLParser } from "fast-xml-parser";

import { isStorageError } from "./index.ts";
import type { MultipartStorage, UploadedPart } from "./index.ts";
import {
  filesError,
  invalidStorageResponse,
  storageStatusError,
  storageUnreachable,
} from "./errors.ts";

/** Options for {@link r2MultipartStorage}. */
export interface R2Options {
  /** The S3 API endpoint, such as `https://<account>.r2.cloudflarestorage.com`. */
  endpoint: string;
  bucket: string;
  credentials: { accessKeyId: string; secretAccessKey: string };
}

const parser = new XMLParser({ parseTagValue: false, removeNSPrefix: true });

function asElement(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalidStorageResponse("xml_element");
  }
  return value as Record<string, unknown>;
}

async function parseXml(response: Response) {
  const body = await response.text();
  if (body.includes("<!DOCTYPE") || body.includes("<!ENTITY")) {
    throw invalidStorageResponse("xml_entity");
  }
  const result = asElement(parser.parse(body) as unknown);
  // S3 completion can return a successful HTTP status with an XML error.
  if ("Error" in result) throw storageStatusError(response.status, "an XML error");
  return result;
}

function parsePart(value: unknown): UploadedPart {
  const part = asElement(value);
  const number = Number(part.PartNumber);
  const size = Number(part.Size);
  const etag = part.ETag;
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    typeof etag !== "string" ||
    !etag
  ) {
    throw invalidStorageResponse("part");
  }
  return { number, size, etag };
}

function escapeXml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** The ISO 8601 basic format of SigV4's `X-Amz-Date`, such as `20260101T000000Z`. */
function amzDate(time: Date): string {
  return time.toISOString().replace(/[:-]|\.\d{3}/gu, "");
}

/** S3-compatible multipart storage for Cloudflare R2 (or any S3 API) through `aws4fetch`. */
export function r2MultipartStorage(options: R2Options): MultipartStorage {
  const endpoint = new URL(options.endpoint);
  const client = new AwsClient({
    ...options.credentials,
    region: "auto",
    service: "s3",
    retries: 0,
  });

  function objectUrl(key: string, parameters: Record<string, string> = {}) {
    const url = new URL(endpoint);
    const encodedKey = key.split("/").map(encodeURIComponent).join("/");
    url.pathname = `${url.pathname.replace(/\/$/u, "")}/${encodeURIComponent(options.bucket)}/${encodedKey}`;
    url.search = new URLSearchParams(parameters).toString();
    return url;
  }

  async function request(url: URL, init: RequestInit, allowMissing = false) {
    let response: Response;
    try {
      response = await client.fetch(url.toString(), { ...init, redirect: "manual" });
    } catch (error) {
      throw storageUnreachable(init.method ?? "GET", error);
    }
    if (response.ok || (allowMissing && response.status === 404)) return response;
    await response.body?.cancel();
    throw storageStatusError(response.status, init.method ?? "GET");
  }

  return {
    async create(key, marker) {
      const response = await request(objectUrl(key, { uploads: "" }), {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-amz-meta-files-upload": marker },
      });
      const data = asElement((await parseXml(response)).InitiateMultipartUploadResult);
      if (typeof data.UploadId !== "string" || !data.UploadId) {
        throw invalidStorageResponse("upload_id");
      }
      return data.UploadId;
    },

    async list(key, uploadId) {
      const parts: UploadedPart[] = [];
      const parameters = { uploadId, "part-number-marker": "0" };
      for (;;) {
        const response = await request(objectUrl(key, parameters), { method: "GET" });
        const data = asElement((await parseXml(response)).ListPartsResult);
        if (Array.isArray(data.Part)) {
          parts.push(...data.Part.map(parsePart));
        } else if (data.Part) {
          parts.push(parsePart(data.Part));
        }

        if (data.IsTruncated !== "true") return parts;
        // Refuse a cursor that does not advance, so a faulty response cannot loop forever.
        const marker = data.NextPartNumberMarker;
        const previous = parameters["part-number-marker"];
        if (typeof marker !== "string" || !(Number(marker) > Number(previous))) {
          throw invalidStorageResponse("parts_cursor");
        }
        parameters["part-number-marker"] = marker;
      }
    },

    async sign({ key, uploadId, number, size, seconds, issuedAt }) {
      const signed = await client.sign(
        objectUrl(key, {
          uploadId,
          partNumber: String(number),
          "X-Amz-Expires": String(seconds),
        }).toString(),
        {
          method: "PUT",
          headers: { "content-length": String(size) },
          // aws4fetch signs with the system time unless given one, which would ignore the
          // service's clock and could disagree with the expiry the service reports.
          aws: { signQuery: true, allHeaders: true, datetime: amzDate(issuedAt) },
        },
      );
      return { url: signed.url, headers: {} };
    },

    async complete({ key, uploadId, parts }) {
      const entries = parts.map(
        ({ number, etag }) =>
          `<Part><PartNumber>${number}</PartNumber><ETag>${escapeXml(etag)}</ETag></Part>`,
      );
      const response = await request(objectUrl(key, { uploadId }), {
        method: "POST",
        headers: { "content-type": "application/xml", "if-none-match": "*" },
        body: `<CompleteMultipartUpload>${entries.join("")}</CompleteMultipartUpload>`,
      });
      await parseXml(response);
    },

    async abort(key, uploadId) {
      const response = await request(objectUrl(key, { uploadId }), { method: "DELETE" }, true);
      await response.body?.cancel();
    },

    async stat(key) {
      const response = await request(objectUrl(key), { method: "HEAD" }, true);
      if (response.status === 404) return null;
      const etag = response.headers.get("etag");
      const contentLength = response.headers.get("content-length");
      const size = Number(contentLength);
      if (!etag || contentLength === null || !Number.isSafeInteger(size) || size < 0) {
        throw invalidStorageResponse("head");
      }
      return { etag, size, uploadMarker: response.headers.get("x-amz-meta-files-upload") ?? "" };
    },

    async open(key, object) {
      let response: Response;
      try {
        response = await request(objectUrl(key), {
          method: "GET",
          headers: { "if-match": object.etag },
        });
      } catch (error) {
        const status = isStorageError(error) ? error.details.status : null;
        if (status === 404 || status === 412) {
          throw filesError("SOURCE_CHANGED", { cause: error });
        }
        throw error;
      }

      const contentLength = response.headers.get("content-length");
      const marker = response.headers.get("x-amz-meta-files-upload");
      if (
        !response.body ||
        marker !== object.uploadMarker ||
        response.headers.get("etag") !== object.etag ||
        contentLength === null ||
        Number(contentLength) !== object.size
      ) {
        await response.body?.cancel();
        throw filesError("SOURCE_CHANGED");
      }
      return response.body;
    },

    async remove(key) {
      // Only Files writes this prefix. Core checks the object's marker and ETag.
      const response = await request(objectUrl(key), { method: "DELETE" }, true);
      await response.body?.cancel();
    },
  };
}
