// Local hook harness: exercises the plugin without a New API host.
// Run: node test.mjs
import {
  meta,
  protocols,
  buildSubmitRequest,
  parseSubmitResponse,
  buildQueryRequest,
  parseTaskResult,
  listArtifacts,
  buildContentRequest,
  extractUsage,
} from "./plugin.js";

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log("PASS  " + name);
  } catch (error) {
    failures += 1;
    console.log("FAIL  " + name + " :: " + error.message);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message || "assertion failed");
}
function assertEqual(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error((message || "value mismatch") + "\n  actual   " + a + "\n  expected " + e);
}
function assertThrows(fn, fragment) {
  try {
    fn();
  } catch (error) {
    assert(error.message.includes(fragment), "unexpected error: " + error.message);
    return;
  }
  throw new Error("expected a throw containing: " + fragment);
}

const ctx = {
  baseUrl: "https://gzs.qudongapi.top",
  authHeader: "Bearer sk-test",
  model: "gpt-image-2.6",
};

check("meta declares the openai_image protocol", () => {
  assertEqual(meta.key, "gzs-studio");
  assertEqual(meta.protocols[0].name, "openai_image");
  assert(meta.models.includes("gpt-image-2.6"));
  assert(meta.usageSchema.image_count.unit === "count");
});

check("text-to-image submits a studio task", () => {
  const intent = protocols.openai_image.decodeRequest({
    ...ctx,
    body: { kind: "json", value: { prompt: "a cat by a window", size: "1024x1536", n: 1 } },
  });
  assertEqual(intent.kind, "submit");
  assertEqual(intent.requestBody.prompt, "a cat by a window");
  assertEqual(intent.requestBody.size, "1024x1536");
  assertEqual(intent.requestBody.images, undefined);

  const descriptor = buildSubmitRequest({ ...ctx, requestBody: intent.requestBody });
  assertEqual(descriptor.url, "https://gzs.qudongapi.top/v1/studio/images");
  assertEqual(descriptor.method, "POST");
  assertEqual(descriptor.headers.Authorization, "Bearer sk-test");
  assertEqual(descriptor.body.model, "gpt-image-2.6");
  assertEqual(descriptor.body.n, 1);
  assertEqual(descriptor.body.output_format, "png");
});

check("multipart image edit becomes data-URL reference images", () => {
  const intent = protocols.openai_image.decodeRequest({
    ...ctx,
    body: {
      kind: "multipart",
      fields: { prompt: ["把苹果换成橙子"], size: ["1024x1024"] },
      files: [{ ref: "file-1", field: "image[]", filename: "a.png", mimeType: "image/png", size: 100 }],
    },
  });
  assertEqual(intent.action, "image_to_image");
  assertEqual(intent.requestBody.images.length, 1);
  assertEqual(intent.requestBody.images[0].__fileRef, "file-1");
  assertEqual(intent.requestBody.images[0].encoding, "dataUrl");

  const descriptor = buildSubmitRequest({ ...ctx, requestBody: intent.requestBody });
  assertEqual(descriptor.body.images[0].mimeType, "image/png");
});

check("n > 1 is rejected with a clear message", () => {
  assertThrows(
    () => protocols.openai_image.decodeRequest({
      ...ctx,
      body: { kind: "json", value: { prompt: "x", n: 2 } },
    }),
    "n must be 1",
  );
});

check("unsupported output format is rejected", () => {
  assertThrows(
    () => protocols.openai_image.decodeRequest({
      ...ctx,
      body: { kind: "json", value: { prompt: "x", output_format: "gif" } },
    }),
    "output_format must be",
  );
});

check("empty prompt is rejected", () => {
  assertThrows(
    () => protocols.openai_image.decodeRequest({ ...ctx, body: { kind: "json", value: { prompt: "  " } } }),
    "prompt is required",
  );
});

check("submit response keeps the upstream task id", () => {
  const parsed = parseSubmitResponse({}, {
    statusCode: 202,
    headers: {},
    body: { task_id: "task_abc", status: "SUCCESS", platform: "codex-image" },
  });
  assertEqual(parsed.taskId, "task_abc");
  assertEqual(parsed.state.phase, "status");
});

check("upstream submit errors surface their message", () => {
  assertThrows(
    () => parseSubmitResponse({}, { statusCode: 401, headers: {}, body: { code: "INVALID_API_KEY", message: "Invalid API key" } }),
    "Invalid API key",
  );
});

check("polling walks status -> artifacts -> success", () => {
  const statusReq = buildQueryRequest({ ...ctx, taskId: "task_abc", state: { phase: "status" } });
  assertEqual(statusReq.url, "https://gzs.qudongapi.top/v1/studio/tasks/task_abc");

  const running = parseTaskResult({ ...ctx, taskId: "task_abc", state: { phase: "status" } },
    { status: "RUNNING", progress: "40%" });
  assertEqual(running.status, "IN_PROGRESS");
  assertEqual(running.progress, "40%");

  const done = parseTaskResult({ ...ctx, taskId: "task_abc", state: { phase: "status" } },
    { status: "SUCCESS", progress: "100%" });
  assertEqual(done.status, "IN_PROGRESS", "success must trigger one artifact poll");
  assertEqual(done.state.phase, "artifacts");

  const artifactsReq = buildQueryRequest({ ...ctx, taskId: "task_abc", state: { phase: "artifacts" } });
  assertEqual(artifactsReq.url, "https://gzs.qudongapi.top/v1/studio/tasks/task_abc/artifacts");

  const succeeded = parseTaskResult({ ...ctx, taskId: "task_abc", state: { phase: "artifacts" }, data: {} },
    { task_id: "task_abc", artifacts: [{ key: "image-1", type: "image", mime_type: "image/png", content_url: "https://gzs.qudongapi.top/v1/tasks/task_abc/artifacts/image-1/content?access=xyz" }] });
  assertEqual(succeeded.status, "SUCCESS");
  assert(succeeded.data.artifacts.length === 1, "artifact snapshot must be kept");
});

check("failure status is reported with its reason", () => {
  const failed = parseTaskResult({ ...ctx, taskId: "t", state: { phase: "status" } },
    { status: "FAILURE", fail_reason: "moderation blocked" });
  assertEqual(failed.status, "FAILURE");
  assertEqual(failed.reason, "moderation blocked");
});

check("upscaling rejections carry a retryable code", () => {
  const failed = parseTaskResult({ ...ctx, taskId: "t", state: { phase: "status" } },
    { status: "FAILURE", fail_reason: "Image AI upscaling failed; generated output was not accepted" });
  assertEqual(failed.status, "FAILURE");
  assert(failed.reason.startsWith("[upscale_rejected] "), "reason must carry the retryable code");
});

check("unknown status stays UNKNOWN", () => {
  const unknown = parseTaskResult({ ...ctx, taskId: "t", state: { phase: "status" } }, { status: "WAT" });
  assertEqual(unknown.status, "UNKNOWN");
});

check("artifacts and content requests use the signed URL", () => {
  const task = {
    task_id: "task_abc",
    status: "SUCCESS",
    created_at: 1700000000,
    data: { artifacts: [{ key: "image-1", type: "image", mime_type: "image/png", content_url: "https://gzs.qudongapi.top/v1/tasks/task_abc/artifacts/image-1/content?access=xyz" }] },
  };
  const artifacts = listArtifacts(task);
  assertEqual(artifacts, [{ key: "image-1", type: "image", mimeType: "image/png" }]);

  const content = buildContentRequest({
    ...ctx,
    artifactKey: "image-1",
    data: task.data,
    upstreamTaskId: "task_abc",
    clientRequest: { method: "GET", headers: {} },
  });
  assert(content.url.includes("access=xyz"), "signed URL must be used");
  assertEqual(content.credentialless, true);

  const rendered = protocols.openai_image.render({}, task);
  assertEqual(rendered.data.length, 1);
  assert(rendered.data[0].url.includes("/artifacts/image-1/content"), "render must point at the artifact");
});

check("usage reports one image", () => {
  assertEqual(extractUsage(), { image_count: 1 });
});

if (failures) {
  console.log("\n" + failures + " check(s) failed");
  process.exit(1);
}
console.log("\nall checks passed");
