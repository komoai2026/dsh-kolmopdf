import { createWriteStream, openAsBlob } from "node:fs";
import { basename } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { apiError, KolmoPdfError } from "./errors.js";

export interface ClientOptions {
  apiKey: string;
  baseUrl: string;
  httpTimeoutMs: number;
  uploadTimeoutMs: number;
}

/** Hard cap on one result download (2 GiB), enforced against headers and streamed bytes. */
export const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;

export interface SubmitResult {
  task_id: string;
  status: string;
  points_deducted: number;
  remaining_points: number;
  queue_info?: { position: number; ahead_tasks: number };
}

export interface JobResultMeta {
  task_id: string;
  download_url?: string;
  filename?: string | null;
  kind?: string | null;
  content_type?: string | null;
  sha256?: string | null;
  bytes?: number | null;
  files?: Array<{ name: string; kind: string }> | null;
}

export interface StatusResult {
  success: boolean;
  status: string;
  message?: string;
  error_code?: string;
  queue_info?: { position: number; ahead_tasks: number };
  result?: JobResultMeta;
}

export interface BalanceResult {
  success: boolean;
  points: number;
  api_key: string;
}

function timeoutSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return parent === undefined ? timeout : AbortSignal.any([parent, timeout]);
}

function normalizeStatus(value: unknown): string {
  const status = typeof value === "string" && value.length > 0 ? value : "processing";
  if (status === "completed") return "succeeded";
  if (status === "pending" || status === "waiting") return "queued";
  return status;
}

const MULTIPART_LIMIT = 2 * 1024 * 1024;
type JobOperation = "parse" | "translate-pdf" | "convert";

function uploadFields(options: Record<string, unknown>, names: Record<string, string>): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [key, field] of Object.entries(names)) {
    const value = options[key];
    if (value !== undefined) fields[field] = Array.isArray(value) ? value.join(",") : String(value);
  }
  return fields;
}

export class KolmoPdfClient {
  constructor(private readonly options: ClientOptions) {}

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.options.apiKey}` };
  }

  private async json(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, { redirect: "error", ...init });
      text = await response.text();
    } catch (error) {
      if (init.signal?.aborted && init.signal.reason?.name !== "TimeoutError") throw new KolmoPdfError("client_aborted", { cause: error });
      throw new KolmoPdfError("client_network_error", { message: "KolmoPDF request interrupted.", httpStatus: null, cause: error });
    }
    let body: Record<string, unknown> = {};
    if (text.length > 0) {
      try { body = JSON.parse(text) as Record<string, unknown>; }
      catch { if (!response.ok) throw new KolmoPdfError("api_task_error", { message: `HTTP ${response.status}: non-JSON response`, httpStatus: response.status }); }
    }
    if (!response.ok || body.success === false) throw apiError(body, response.status);
    return body;
  }

  private async upload(
    operation: JobOperation, filePath: string, options: Record<string, string>,
    requestedId: unknown, signal?: AbortSignal,
  ): Promise<SubmitResult> {
    if (signal?.aborted) throw new KolmoPdfError("client_aborted");
    const id = requestedId === undefined ? randomUUID() : requestedId;
    if (typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
      throw new KolmoPdfError("invalid_upload_id", { message: "upload_id must be a UUID.", remediation: "" });
    }
    const uploadId = id.toLowerCase();
    const file = await openAsBlob(filePath);
    const fileName = basename(filePath);
    const base = `${this.options.baseUrl}/api/intake/v1/jobs/uploads`;
    const send = (url: string, method: string, body?: BodyInit, headers: Record<string, string> = {}) => {
      if (signal?.aborted) throw new KolmoPdfError("client_aborted");
      return this.json(url, {
        method, headers: { ...this.headers(), ...headers }, body: body ?? null,
        signal: timeoutSignal(signal, this.options.uploadTimeoutMs),
      });
    };
    const multipart = async () => {
      const form = new FormData();
      form.append("file", file, fileName);
      for (const [key, value] of Object.entries(options)) form.append(key, value);
      return this.submit(await send(`${this.options.baseUrl}/api/v1/jobs/${operation}`, "POST", form, { "Idempotency-Key": uploadId }));
    };

    try {
      if (file.size <= MULTIPART_LIMIT) return await multipart();
      let state: Record<string, unknown>;
      try {
        state = await send(base, "POST", JSON.stringify({ uploadId, fileName, fileSize: file.size, operation, options }),
          { "Content-Type": "application/json" });
      } catch (error) {
        // Never switch submission protocols when resuming a possibly accepted job.
        if (requestedId === undefined && error instanceof KolmoPdfError && (error.httpStatus === 404 || error.httpStatus === 405)) {
          return await multipart();
        }
        throw error;
      }
      const { chunkSize, chunks } = state;
      if (state.uploadId !== uploadId || typeof chunkSize !== "number" || !Number.isSafeInteger(chunkSize) || chunkSize < 1 || !Array.isArray(chunks)) {
        throw new KolmoPdfError("api_task_error", { message: "Invalid KolmoPDF upload session." });
      }
      const count = Math.ceil(file.size / chunkSize);
      const confirmed = new Set<number>();
      for (const { idx, size, sha256 } of chunks) {
        if (signal?.aborted) throw new KolmoPdfError("client_aborted");
        const part = file.slice(idx * chunkSize, (idx + 1) * chunkSize);
        if (!Number.isSafeInteger(idx) || idx < 0 || idx >= count || part.size !== size ||
            createHash("sha256").update(new Uint8Array(await part.arrayBuffer())).digest("hex") !== sha256) {
          throw new KolmoPdfError("upload_conflict", { httpStatus: 409, message: "File differs from the confirmed upload.", remediation: "Resume with the original file." });
        }
        confirmed.add(idx);
      }
      const session = `${base}/${uploadId}`;
      // A chunk and a commit are both idempotent within the same session.
      const transfer = async (path: string, part?: Blob) => {
        const request = () => send(`${session}/${path}`, part ? "PUT" : "POST", part);
        try { return await request(); }
        catch (error) {
          if (signal?.aborted || !(error instanceof KolmoPdfError) ||
              (error.code !== "client_network_error" && ![408, 502, 503, 504].includes(error.httpStatus ?? 0))) throw error;
          return request();
        }
      };
      for (let i = 0; i < count; i++) {
        if (confirmed.has(i)) continue;
        await transfer(`chunks/${i}`, file.slice(i * chunkSize, (i + 1) * chunkSize));
      }
      return this.submit(await transfer("commit"));
    } catch (error) {
      if (!(error instanceof KolmoPdfError) || (error.httpStatus !== null && error.httpStatus < 500 && error.httpStatus !== 408)) throw error;
      throw new KolmoPdfError(error.code, {
        message: signal?.aborted ? "Upload cancelled." : "Submission not confirmed.",
        remediation: `To resume, use upload_id=${uploadId} with the same key, file and options.`,
        httpStatus: error.httpStatus, cause: error,
      });
    }
  }

  private submit(body: Record<string, unknown>): SubmitResult {
    const id = String(body.id ?? body.task_id ?? body.legacy_task_id ?? "");
    if (id.length === 0) throw new KolmoPdfError("api_task_error", { message: "KolmoPDF response did not include a task id." });
    const queue = typeof body.queue === "object" && body.queue !== null ? body.queue as Record<string, unknown> : undefined;
    return {
      task_id: id,
      status: normalizeStatus(body.status),
      points_deducted: Number(body.points_deducted ?? 0),
      remaining_points: Number(body.remaining_points ?? 0),
      ...(typeof queue?.ahead === "number" ? { queue_info: { position: Number(queue.position ?? 0), ahead_tasks: queue.ahead } } : {}),
    };
  }

  async parse(filePath: string, options: Record<string, unknown>, signal?: AbortSignal): Promise<SubmitResult> {
    return this.upload("parse", filePath, uploadFields(options, {
      table_mode: "table_mode", formula_format: "formula_format", enable_translation: "enable_translation",
      target_language: "target_language", output_options: "output_options", images_as_url: "images_as_url",
      skip_rotation_detection: "skip_rotation_detection", enable_cross_page_merge: "enable_cross_page_merge", enrichment: "enrichment",
    }), options.upload_id, signal);
  }

  async translate(filePath: string, options: Record<string, unknown>, signal?: AbortSignal): Promise<SubmitResult> {
    return this.upload("translate-pdf", filePath, uploadFields(options, {
      source_language: "sourceLanguage", target_language: "targetLanguage", layout_modes: "layoutModes",
      enable_image_translation: "enableImageTranslation", enable_table_translation: "enableTableTranslation",
    }), options.upload_id, signal);
  }

  async convert(filePath: string, targetFormat: string, signal?: AbortSignal, uploadId?: string): Promise<SubmitResult> {
    return this.upload("convert", filePath, { targetFormat }, uploadId, signal);
  }

  async getStatus(taskId: string, signal?: AbortSignal): Promise<StatusResult> {
    const body = await this.json(`${this.options.baseUrl}/api/v1/jobs/${encodeURIComponent(taskId)}`, {
      method: "GET", headers: this.headers(), signal: timeoutSignal(signal, this.options.httpTimeoutMs),
    });
    const status = normalizeStatus(body.status);
    const error = typeof body.error === "object" && body.error !== null ? body.error as Record<string, unknown> : undefined;
    const queue = typeof body.queue === "object" && body.queue !== null ? body.queue as Record<string, unknown> : undefined;
    const result = typeof body.result === "object" && body.result !== null ? body.result as Record<string, unknown> : undefined;
    return {
      success: status === "succeeded",
      status,
      ...(typeof body.message === "string" ? { message: body.message } : typeof error?.message === "string" ? { message: error.message } : {}),
      ...(typeof error?.code === "string" ? { error_code: error.code } : {}),
      ...(typeof queue?.ahead === "number" ? { queue_info: { position: Number(queue.position ?? 0), ahead_tasks: queue.ahead } } : {}),
      ...(result
        ? {
            result: {
              task_id: taskId,
              ...(typeof result.download_url === "string" ? { download_url: result.download_url } : {}),
              ...(typeof result.filename === "string" ? { filename: result.filename } : {}),
              ...(typeof result.kind === "string" ? { kind: result.kind } : {}),
              ...(typeof result.content_type === "string" ? { content_type: result.content_type } : {}),
              ...(typeof result.sha256 === "string" ? { sha256: result.sha256 } : {}),
              ...(typeof result.bytes === "number" ? { bytes: result.bytes } : {}),
              ...(Array.isArray(result.files)
                ? { files: result.files as Array<{ name: string; kind: string }> }
                : {}),
            },
          }
        : {}),
    };
  }

  async openEvents(taskId: string, signal?: AbortSignal): Promise<Response> {
    const response = await fetch(`${this.options.baseUrl}/api/v1/jobs/${encodeURIComponent(taskId)}/events`, {
      method: "GET",
      headers: { ...this.headers(), Accept: "text/event-stream" },
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) {
      throw new KolmoPdfError("api_task_error", { message: `SSE failed with HTTP ${response.status}.`, httpStatus: response.status });
    }
    return response;
  }

  async download(taskId: string, destination: string, signal?: AbortSignal): Promise<{ contentType: string | null; bytesWritten: number }> {
    const response = await fetch(`${this.options.baseUrl}/api/v1/jobs/${encodeURIComponent(taskId)}/download`, {
      method: "GET", headers: this.headers(), signal: timeoutSignal(signal, this.options.uploadTimeoutMs),
    });
    if (!response.ok) throw new KolmoPdfError("api_task_error", { message: `Download failed with HTTP ${response.status}.`, httpStatus: response.status });
    if (response.body === null) throw new KolmoPdfError("api_task_error", { message: "Download response was empty." });
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_DOWNLOAD_BYTES) {
      throw new KolmoPdfError("client_download_too_large", { message: `Download is ${declaredLength} bytes; the plugin limit is ${MAX_DOWNLOAD_BYTES}.` });
    }
    let written = 0;
    const reader = response.body.getReader();
    const output = createWriteStream(destination);
    while (true) {
      if (signal?.aborted === true) {
        await new Promise<void>((accept) => output.end(() => accept()));
        throw new KolmoPdfError("client_aborted");
      }
      const { done, value } = await reader.read();
      if (done) break;
      written += value.byteLength;
      if (written > MAX_DOWNLOAD_BYTES) {
        await new Promise<void>((accept) => output.end(() => accept()));
        throw new KolmoPdfError("client_download_too_large");
      }
      const ok = output.write(Buffer.from(value));
      if (!ok) await new Promise<void>((accept) => output.once("drain", () => accept()));
    }
    await new Promise<void>((accept, reject) => output.end((error: Error | null | undefined) => error === undefined || error === null ? accept() : reject(error)));
    return { contentType: response.headers.get("content-type"), bytesWritten: written };
  }

  async getBalance(signal?: AbortSignal): Promise<BalanceResult> {
    const body = await this.json(`${this.options.baseUrl}/api/v1/balance`, {
      method: "GET", headers: this.headers(), signal: timeoutSignal(signal, this.options.httpTimeoutMs),
    });
    return { success: body.success !== false, points: Number(body.points ?? 0), api_key: String(body.api_key ?? "") };
  }
}
