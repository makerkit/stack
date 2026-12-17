import Uppy from "@uppy/core";
import AwsS3 from "@uppy/aws-s3";
import { describeFile, transferFile } from "@makerkit/files/browser";

const form = document.querySelector("#upload");
const status = document.querySelector("#status");
const resume = form.elements.resume;
const download = document.querySelector("#download");

async function call(operation, payload) {
  const response = await fetch(`/api/${operation}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

// This form uses the Uppy 5 adapter for multipart files. The IDs here are
// application handles. The browser receives neither the R2 upload ID nor key.
async function uploadWithUppy({ file, declaration, session }) {
  const id = session.id;
  const proof = { id, sha256: declaration.sha256 };
  const uppy = new Uppy({ restrictions: { maxNumberOfFiles: 1 } });
  uppy.use(AwsS3, {
    shouldUseMultipart: true,
    limit: 1,
    retryDelays: [],
    getChunkSize: () => session.partSize,
    createMultipartUpload: () => ({ key: id, uploadId: id }),
    async listParts() {
      const { parts } = await call("resume", proof);
      status.textContent = `Reused ${parts.length} part(s)`;
      return parts.map(({ number, size, etag }) => ({
        PartNumber: number,
        Size: size,
        ETag: etag,
      }));
    },
    async signPart(_file, { partNumber }) {
      const { url, headers } = await call("signPart", { ...proof, number: partNumber });
      return { url, headers, method: "PUT" };
    },
    abortMultipartUpload: () => call("abort", { id }),
    async completeMultipartUpload() {
      await call("complete", { id });
      return {};
    },
  });
  const fileId = uppy.addFile({ name: file.name, type: file.type, data: file });
  uppy.setFileState(fileId, { s3Multipart: { key: id, uploadId: id } });
  const result = await uppy.upload();
  if (!result?.successful.length) throw new Error(result?.failed[0]?.error ?? "Upload failed");
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = form.querySelector("button");
  const selection = form.elements.file.files[0];
  if (!selection) return;
  const previousId = resume.value.trim();
  button.disabled = true;
  download.hidden = true;
  status.textContent = "Checking file…";
  try {
    const declaration = await describeFile(selection);
    // Keep the request key over a failed initiation response in this tab.
    let session;
    if (previousId) {
      ({ session } = await call("resume", { id: previousId, sha256: declaration.sha256 }));
    } else {
      const requestKey = form.dataset.requestKey ?? crypto.randomUUID();
      form.dataset.requestKey = requestKey;
      session = await call("start", { requestKey, declaration });
    }
    resume.value = session.id;

    if (
      session.status === "uploading" &&
      session.partCount > 1 &&
      form.elements.uploader.value === "uppy"
    ) {
      await uploadWithUppy({ file: selection, declaration, session });
    } else {
      await transferFile({
        file: selection,
        declaration,
        id: session.id,
        client: {
          resume: (input) => call("resume", input),
          signPart: (input) => call("signPart", input),
          complete: (input) => call("complete", input),
        },
        onProgress: ({ reusedParts }) => {
          status.textContent = `Reused ${reusedParts} part(s)`;
        },
      });
    }

    // The server's verification worker hashes the object; wait until it is ready.
    status.textContent = "Verifying…";
    while ((await call("complete", { id: session.id })).status !== "ready") {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    await call("claim", { id: session.id });
    download.href = `/api/download/${session.id}`;
    download.hidden = false;
    status.textContent = "Attached";
    delete form.dataset.requestKey;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
