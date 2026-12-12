import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { KolmoPdfClient } from "../src/api-client.js";

const client = new KolmoPdfClient({ apiKey: "test", baseUrl: "https://example.test", httpTimeoutMs: 1000, uploadTimeoutMs: 1000 });
const chunkSize = 2 * 1024 * 1024;
const uploadId = randomUUID();
const bytes = Buffer.alloc(chunkSize + 1, 42);
const first = { idx: 0, size: chunkSize, sha256: createHash("sha256").update(bytes.subarray(0, chunkSize)).digest("hex") };
const base = "https://example.test/api/intake/v1/jobs/uploads";
let directory: string;
let file: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "dsh-upload-"));
  file = join(directory, "文档.pdf");
  await writeFile(file, bytes);
});
afterAll(async () => rm(directory, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

it.each(["parse", "translate-pdf", "convert"])("resumes %s with only the missing chunk", async (operation) => {
  const calls: string[] = [];
  const input = operation === "convert" ? join(directory, "example.md") : file;
  if (operation === "convert") await writeFile(input, bytes);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push(url);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer test");
    if (url === base) {
      const options = operation === "parse" ? { images_as_url: "false" }
        : operation === "translate-pdf" ? { layoutModes: "translated_only,side_by_side" } : { targetFormat: "word" };
      expect(JSON.parse(String(init.body))).toMatchObject({ uploadId, operation, options, fileSize: bytes.length });
      return Response.json({ uploadId, chunkSize, chunks: [first] }, { status: 201 });
    }
    if (init.method === "PUT") {
      expect(new Uint8Array(await (init.body as Blob).arrayBuffer())).toEqual(new Uint8Array([42]));
      return Response.json({ success: true });
    }
    if (calls.length === 3) throw new TypeError("lost commit response");
    return Response.json({ id: "job_1", status: "queued" }, { status: 202 });
  });
  const job = operation === "parse" ? client.parse(input, { upload_id: uploadId, images_as_url: false })
    : operation === "translate-pdf" ? client.translate(input, { upload_id: uploadId, layout_modes: ["translated_only", "side_by_side"] })
    : client.convert(input, "word", undefined, uploadId);
  await expect(job).resolves.toMatchObject({ task_id: "job_1" });
  expect(calls).toEqual([base, `${base}/${uploadId}/chunks/1`, `${base}/${uploadId}/commit`, `${base}/${uploadId}/commit`]);
});

it("stops before sending anything else when local content differs", async () => {
  const fetch = vi.fn(async () => Response.json({ uploadId, chunkSize, chunks: [{ ...first, sha256: "different" }] }));
  vi.stubGlobal("fetch", fetch);
  await expect(client.parse(file, { upload_id: uploadId })).rejects.toMatchObject({ httpStatus: 409 });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("returns the generated session ID on interruption", async () => {
  let id = "";
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url !== base) return new Response(null, { status: 503 });
    id = JSON.parse(String(init.body)).uploadId;
    return Response.json({ uploadId: id, chunkSize, chunks: [] });
  });
  const error = await client.parse(file, {}).catch((e: Error) => e);
  expect(id).toHaveLength(36);
  expect(error).toMatchObject({ message: expect.stringContaining(`upload_id=${id}`) });
});

it("keeps a 2 MiB file on the multipart route", async () => {
  const small = join(directory, "small.md");
  await writeFile(small, bytes.subarray(0, chunkSize));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toBe("https://example.test/api/v1/jobs/convert");
    expect((init.body as FormData).get("targetFormat")).toBe("pdf");
    expect(new Headers(init.headers).get("Idempotency-Key")).toBe(uploadId);
    return Response.json({ id: "job_2" }, { status: 202 });
  });
  await expect(client.convert(small, "pdf", undefined, uploadId)).resolves.toMatchObject({ task_id: "job_2" });
});

it("does not retry after cancellation", async () => {
  const controller = new AbortController();
  const fetch = vi.fn(async () => {
    controller.abort();
    return Response.json({ uploadId, chunkSize, chunks: [] });
  });
  vi.stubGlobal("fetch", fetch);
  await expect(client.parse(file, { upload_id: uploadId }, controller.signal)).rejects.toMatchObject({ code: "client_aborted" });
  expect(fetch).toHaveBeenCalledTimes(1);
});
