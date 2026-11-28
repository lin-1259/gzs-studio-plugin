// GZS Studio task plugin for New API.
//
// Upstream: the GZS studio task API (POST /v1/studio/images, GET /v1/studio/tasks/{id},
// GET /v1/studio/tasks/{id}/artifacts). Downstream: the standard OpenAI image API
// (POST /v1/images/generations and POST /v1/images/edits), rendered by the
// `openai_image` protocol claim.
//
// The studio accepts one image per submit (`n` must be 1) and always answers with a
// task id first, so the host polls: the status endpoint tells QUEUED/IN_PROGRESS/
// SUCCESS/FAILURE, then one extra poll fetches the artifact list and its signed
// content URL.

export const meta = {
  apiVersion: 1,
  key: "gzs-studio",
  name: { en: "GZS Studio Image", zh: "驱动工作室图像" },
  description: {
    en: "Image generation and editing through the GZS studio task API",
    zh: "通过驱动工作室任务接口做文生图与图生图",
  },
  version: "1.0.1",
  author: { name: "flyreq", url: "https://github.com/lin-1259" },
  baseUrl: "https://gzs.qudongapi.top",
  auth: "api_key",
  // The artifact host is the channel host, so no extra hosts are needed.
  allowedHosts: ["gzs.qudongapi.top"],
  models: ["gpt-image-2.6", "codex-image:gpt-image-2.6"],
  fetchMode: "per_task",
  protocols: [{ name: "openai_image", models: ["gpt-image-2.6", "codex-image:gpt-image-2.6"] }],
  usageSchema: {
    image_count: {
      type: "number",
      unit: "count",
      description: { en: "Generated image count", zh: "生成图片数量" },
    },
  },
  usageExamples: [{ label: "1 image", facts: { image_count: 1 } }],
};

const DEFAULT_MODEL = "gpt-image-2.6";
const MAX_REFERENCE_IMAGES = 16;
const DEFAULT_SIZE = "1024x1024";

function trimmed(value) {
  return String(value === undefined || value === null ? "" : value).trim();
}

function apiRoot(ctx) {
  return trimmed(ctx && ctx.baseUrl).replace(/\/+$/, "") || "https://gzs.qudongapi.top";
}

function authHeaders(ctx) {
  const headers = {};
  // authHeader already carries the "Bearer " prefix for an api_key channel.
  if (trimmed(ctx && ctx.authHeader)) headers.Authorization = ctx.authHeader;
  return headers;
}

function pickModel(ctx) {
  const explicit = trimmed(ctx && ctx.upstreamModel);
  if (explicit) return explicit;
  const model = trimmed(ctx && ctx.model);
  if (model) return model;
  return DEFAULT_MODEL;
}

function bodyValue(body) {
  // Protocol decode receives a decoded body; task hooks receive a plain object.
  if (!body) return {};
  if (body.kind === "json") {
    const value = body.value;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("request body must be a JSON object");
    }
    return value;
  }
  return body;
}

function numberField(value, name) {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) throw new Error(name + " must be a positive number");
  return Math.floor(parsed);
}

function normalizeFormat(value) {
  const format = trimmed(value).toLowerCase();
  if (!format) return "png";
  if (format !== "png" && format !== "jpeg" && format !== "webp") {
    throw new Error("output_format must be png, jpeg or webp");
  }
  return format;
}

function decodeReferenceImages(body, files) {
  const images = [];
  for (const file of files || []) {
    if (!/^image(\[\d*\])?$/.test(trimmed(file.field))) {
      throw new Error(file.field + " is not a supported file field; send images as image[]");
    }
    const mimeType = trimmed(file.mimeType).toLowerCase();
    images.push({
      __fileRef: file.ref,
      encoding: "dataUrl",
      mimeType: /^image\/[a-z0-9.+-]+$/.test(mimeType) ? mimeType : "image/png",
      maxBytes: 40 * 1024 * 1024,
    });
  }
  const inline = body.images;
  if (Array.isArray(inline)) {
    for (const entry of inline) {
      if (typeof entry !== "string" || !entry) throw new Error("images[] entries must be data URLs");
      images.push(entry);
    }
  } else if (typeof inline === "string" && inline) {
    images.push(inline);
  }
  if (images.length > MAX_REFERENCE_IMAGES) {
    throw new Error("at most " + MAX_REFERENCE_IMAGES + " reference images are supported");
  }
  return images;
}

function buildRequestFromIntent(intent, files) {
  const body = bodyValue(intent);
  if (typeof body.prompt !== "string" || !trimmed(body.prompt)) {
    throw new Error("prompt is required");
  }
  const n = numberField(body.n, "n");
  if (n !== undefined && n !== 1) {
    throw new Error("n must be 1: the upstream generates one image per task; submit several tasks instead");
  }
  const request = {
    model: trimmed(body.model) || DEFAULT_MODEL,
    prompt: body.prompt,
    n: 1,
    size: trimmed(body.size) || DEFAULT_SIZE,
    output_format: normalizeFormat(body.output_format),
  };
  const images = decodeReferenceImages(body, files);
  if (images.length) request.images = images;
  return request;
}

// ---------------------------------------------------------------------------
// Protocol entry: the standard OpenAI image endpoints.
// ---------------------------------------------------------------------------

export const protocols = {
  openai_image: {
    decodeRequest(ctx) {
      const model = pickModel(ctx);
      if (ctx.body && ctx.body.kind === "multipart") {
        const fields = ctx.body.fields || {};
        const request = {};
        for (const name of Object.keys(fields)) {
          if (fields[name].length > 1) throw new Error(name + " must be provided once");
          request[name] = fields[name][0];
        }
        const files = ctx.body.files || [];
        request.model = model;
        return {
          kind: "submit",
          model,
          action: files.length ? "image_to_image" : "image_to_text",
          requestBody: buildRequestFromIntent({ kind: "json", value: request }, files),
        };
      }
      if (ctx.body && ctx.body.kind === "json") {
        const value = bodyValue(ctx.body);
        value.model = model;
        return {
          kind: "submit",
          model,
          action: value.images !== undefined ? "image_to_image" : "image_to_text",
          requestBody: buildRequestFromIntent(ctx.body, []),
        };
      }
      throw new Error("JSON or multipart body required");
    },
    render(_ctx, task) {
      const data = taskData(task);
      const entries = (data.artifacts || [])
        .map((item) => trimmed(item.content_url))
        .filter(Boolean)
        .map((url) => ({ url }));
      return { created: task.created_at, data: entries };
    },
  },
};

// ---------------------------------------------------------------------------
// Task hooks.
// ---------------------------------------------------------------------------

export function buildSubmitRequest(ctx) {
  const request = ctx.requestBody || {};
  if (!request.prompt) throw new Error("prompt is required");
  const body = {
    model: pickModel(ctx),
    prompt: request.prompt,
    n: 1,
    size: request.size || DEFAULT_SIZE,
    output_format: request.output_format || "png",
  };
  if (Array.isArray(request.images) && request.images.length) body.images = request.images;
  const headers = authHeaders(ctx);
  headers["Content-Type"] = "application/json";
  return { url: apiRoot(ctx) + "/v1/studio/images", method: "POST", headers, body };
}

export function parseSubmitResponse(_ctx, response) {
  const body = response && response.body ? response.body : {};
  if (!response || response.statusCode < 200 || response.statusCode >= 300) {
    const error = body && body.error ? body.error : body;
    const message = trimmed(error && (error.message || error.msg)) || "HTTP " + (response && response.statusCode);
    throw new Error(message);
  }
  const taskId = trimmed(body.task_id || body.id);
  if (!taskId) throw new Error("the upstream response has no task id");
  return {
    taskId,
    taskData: { status: trimmed(body.status) || "QUEUED", platform: trimmed(body.platform) },
    state: { phase: "status" },
  };
}

export function buildQueryRequest(ctx) {
  const state = (ctx && ctx.state) || {};
  const base = apiRoot(ctx) + "/v1/studio/tasks/" + encodeURIComponent(ctx.taskId);
  if (state.phase === "artifacts") {
    return { url: base + "/artifacts", method: "GET", headers: authHeaders(ctx) };
  }
  return { url: base, method: "GET", headers: authHeaders(ctx) };
}

export function parseTaskResult(ctx, body) {
  const state = (ctx && ctx.state) || {};
  const payload = body && typeof body === "object" ? body : {};

  if (state.phase === "artifacts") {
    const artifacts = Array.isArray(payload.artifacts) ? payload.artifacts : [];
    const usable = artifacts.filter((item) => trimmed(item && item.content_url));
    if (!usable.length) {
      return { status: "FAILURE", reason: "the task finished but produced no artifact", state };
    }
    return {
      status: "SUCCESS",
      url: trimmed(usable[0].content_url),
      state,
      data: { ...(ctx.data || {}), artifacts: usable },
    };
  }

  const raw = trimmed(payload.status).toUpperCase();
  const status =
    raw === "SUCCESS" ? "SUCCESS"
    : raw === "FAILURE" || raw === "FAILED" ? "FAILURE"
    : raw === "RUNNING" || raw === "IN_PROGRESS" ? "IN_PROGRESS"
    : raw === "QUEUED" || raw === "PENDING" || raw === "SUBMITTED" ? "QUEUED"
    : "UNKNOWN";

  if (status === "SUCCESS") {
    // One extra poll to collect the signed artifact URLs.
    return { status: "IN_PROGRESS", progress: trimmed(payload.progress) || "100%", state: { phase: "artifacts" } };
  }
  return {
    status,
    progress: trimmed(payload.progress) || undefined,
    reason: failureReason(payload.fail_reason),
    state,
  };
}

// The studio marks a task FAILURE when its own AI upscaling step rejects the
// generated output ("Image AI upscaling failed; generated output was not
// accepted"). Those tasks are not billed and the same request usually passes on
// the next attempt, so the reason carries a stable code a client can retry on.
function failureReason(value) {
  const reason = trimmed(value);
  if (!reason) return undefined;
  if (/upscal|not accepted/i.test(reason)) return "[upscale_rejected] " + reason;
  return reason;
}

function taskData(task) {
  const data = (task && task.data) || {};
  if (data.data && typeof data.data === "object" && !Array.isArray(data.data)) return data.data;
  return data;
}

export function listArtifacts(task) {
  if (task.status !== "SUCCESS") return [];
  const data = taskData(task);
  const artifacts = (data.artifacts || []).filter((item) => trimmed(item && item.content_url));
  return artifacts.map((item, index) => {
    const mimeType = trimmed(item.mime_type) || "image/png";
    return {
      key: "image-" + (index + 1),
      type: "image",
      mimeType,
    };
  });
}

export function buildContentRequest(ctx) {
  const data = taskData(ctx);
  const artifacts = (data.artifacts || []).filter((item) => trimmed(item && item.content_url));
  const index = Math.max(0, artifacts.findIndex((_, position) => ctx.artifactKey === "image-" + (position + 1)));
  const artifact = artifacts[index];
  if (!artifact) throw new Error("artifact_not_found");
  return {
    url: trimmed(artifact.content_url),
    method: ctx.clientRequest && ctx.clientRequest.method ? ctx.clientRequest.method : "GET",
    // The signed URL carries its own access token; the channel key must not follow it.
    credentialless: true,
  };
}

export function extractUsage() {
  return { image_count: 1 };
}
