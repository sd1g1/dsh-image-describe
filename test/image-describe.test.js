import { test } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  apply, attachmentFromFile, collectImageBlocks, contentHasImage, DEFAULT_IMAGE_AUTO_RESIZE,
  describeAttachment, inferImageMediaType, installDefaultConfig, loadConfig, markerText,
  parseConfigSection, resolveAttachmentRef, rewriteMessages, stripJsonComments,
  supportsImageInput, streamText
} from "../lib/index.js";
import { formatDimensionNote, resizeImage, resizeImageInProcess } from "../lib/image-resize.js";

/** 每个测试套件的临时目录；每个测试使用各自的文件路径（模块缓存按路径区分）。 */
const TEST_HOME = mkdtempSync(join(tmpdir(), "vf-test-"));
/** 一个确保不存在的配置路径，防止 harness 主目录默认文件泄漏进测试。 */
const ABSENT_PATH = join(TEST_HOME, "absent.json");
/** 随包分发的默认配置模板；测试直接使用仓库内文件，不触碰用户主目录。 */
const TEMPLATE_PATH = fileURLToPath(new URL("../image-describe.example.json", import.meta.url));

let configSeq = 0;
/** 在全新路径写入一个专用配置文件并返回该路径。 */
const writeConfig = (content) => {
  const path = join(TEST_HOME, `cfg-${++configSeq}.json`);
  writeFileSync(path, content);
  return path;
};
const VISION_CONFIG = `{"vision": {"provider": "my-vision-provider", "model": "vision-model"}}`;

const ref = { attachmentId: "sha256:aaa", mediaType: "image/png", bytes: 123, width: 10, height: 10 };
const image = { type: "image", attachment: ref };
const text = { type: "text", text: "hello" };
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 2001x2 的合法 PNG：刚好超过 pi-coding-agent 默认 2000px 宽，用于触发缩放。 */
const WIDE_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAB9EAAAACCAIAAABgybu6AAAALUlEQVR42u3QMQEAMAgAoLkg3vZPYSxD6AkRiM56AAAAAADA2lcAAAAAAAAnBgbaARLk1D87AAAAAElFTkSuQmCC", "base64");

test("markerText embeds the attachmentId and hints at the tool", () => {
  const marker = markerText(image);
  assert.ok(marker.includes("sha256:aaa"));
  assert.ok(marker.includes("describe_image"));
  assert.match(markerText({ type: "image" }), /附件不可用/);
});

test("resizeImage follows the pi-coding-agent strategy (worker path)", async () => {
  const result = await resizeImage(new Uint8Array(WIDE_PNG), "image/png");
  assert.ok(result !== null);
  assert.equal(result.originalWidth, 2001);
  assert.equal(result.originalHeight, 2);
  assert.equal(result.width, 2000);
  assert.equal(result.height, 2);
  assert.equal(result.wasResized, true);
  assert.ok(["image/png", "image/jpeg"].includes(result.mimeType));
  assert.ok(result.data.length > 0);
  const note = formatDimensionNote(result);
  assert.match(note, /original 2001x2/);
  assert.match(note, /displayed at 2000x2/);
});

test("resizeImageInProcess keeps images already within limits untouched", async () => {
  const result = await resizeImageInProcess(new Uint8Array(WIDE_PNG), "image/png", { maxWidth: 2001, maxHeight: 2 });
  assert.equal(result.wasResized, false);
  assert.equal(result.width, 2001);
  assert.equal(result.mimeType, "image/png");
});

test("contentHasImage walks top-level and nested tool-result blocks", () => {
  assert.equal(contentHasImage([text]), false);
  assert.equal(contentHasImage([image]), true);
  assert.equal(contentHasImage([{ type: "tool-result", content: [text] }]), false);
  assert.equal(contentHasImage([{ type: "tool-result", content: [image] }]), true);
  assert.equal(contentHasImage("nope"), false);
  assert.equal(contentHasImage(undefined), false);
});

test("collectImageBlocks finds top-level and nested images", () => {
  const messages = [
    { content: [text, image] },
    { content: [{ type: "tool-result", content: [image, text] }] },
    { content: [text] }
  ];
  const found = collectImageBlocks(messages);
  assert.equal(found.length, 2);
  assert.equal(found[0].attachment.attachmentId, "sha256:aaa");
});

test("rewriteMessages replaces images recursively and preserves everything else", () => {
  const nested = { type: "tool-result", toolCallId: "t1", content: [text, image] };
  const messages = [
    { role: "user", content: [text, image, { type: "tool-result", content: [nested] }] }
  ];
  const rewritten = rewriteMessages(messages, (block) => ({ type: "text", text: `desc:${block.attachment.attachmentId}` }));
  assert.deepEqual(rewritten[0].content, [
    text,
    { type: "text", text: "desc:sha256:aaa" },
    { type: "tool-result", content: [{ type: "tool-result", toolCallId: "t1", content: [text, { type: "text", text: "desc:sha256:aaa" }] }] }
  ]);
  const original = { role: "user", content: [text] };
  assert.equal(rewriteMessages([original], () => text)[0], original);
});

test("supportsImageInput", () => {
  assert.equal(supportsImageInput({ inputModalities: ["text"] }), false);
  assert.equal(supportsImageInput({ inputModalities: ["text", "image"] }), true);
  assert.equal(supportsImageInput(undefined), false);
});

test("streamText collects text deltas and throws on error finish", async () => {
  const llm = { stream: async function* () {
    yield { type: "text-delta", index: 0, text: "一张" };
    yield { type: "text-delta", index: 0, text: "猫的照片" };
    yield { type: "finish", reason: { kind: "completed" } };
  } };
  assert.equal(await streamText(llm, {}), "一张猫的照片");
  const failing = { stream: async function* () {
    yield { type: "finish", reason: { kind: "error", failure: { message: "boom" } } };
  } };
  await assert.rejects(() => streamText(failing, {}), /boom/);
});

test("installDefaultConfig copies the template and never overwrites an existing file", () => {
  const path = join(TEST_HOME, "auto-install", "image-describe.json");
  assert.equal(installDefaultConfig(path, TEMPLATE_PATH), true);
  assert.equal(readFileSync(path, "utf8"), readFileSync(TEMPLATE_PATH, "utf8"));
  assert.equal(installDefaultConfig(path, TEMPLATE_PATH), false);
  writeFileSync(path, "{ custom }", "utf8");
  assert.equal(installDefaultConfig(path, TEMPLATE_PATH), false);
  assert.equal(readFileSync(path, "utf8"), "{ custom }");
});

test("shipped template stays dormant until provider/model are filled", () => {
  const path = join(TEST_HOME, "shipped-template.json");
  assert.equal(installDefaultConfig(path, TEMPLATE_PATH), true);
  const ctx = { get: () => ({}), logger: { warn() {} } };
  assert.equal(loadConfig(ctx, path), null); // JSONC 模板可解析，但 vision 为空
  writeFileSync(path, `{"vision": {"provider": "p", "model": "m"}}`);
  assert.equal(loadConfig(ctx, path).provider, "p");
});

test("resolveAttachmentRef accepts a ref object and finds an id in the session", () => {
  assert.equal(resolveAttachmentRef(undefined, ref), ref);
  const agent = { session: { deriveMessages: () => [
    { content: [text] },
    { content: [image] }
  ] } };
  assert.equal(resolveAttachmentRef(agent, "sha256:aaa"), ref);
  assert.equal(resolveAttachmentRef(agent, "  sha256:aaa  "), ref);
  assert.throws(() => resolveAttachmentRef(agent, "sha256:nope"), /was found/);
  assert.throws(() => resolveAttachmentRef(agent, ""), /attachmentId string/);
  assert.throws(() => resolveAttachmentRef(agent, "   "), /attachmentId string/);
  assert.throws(() => resolveAttachmentRef({ session: { deriveMessages: () => [] } }, "sha256:aaa"), /was found/);
});

test("resolveAttachmentRef finds compacted history and other loaded sessions", () => {
  const compacted = {
    session: {
      deriveMessages: () => [],
      events: [{ type: "user/message", data: { role: "user", content: [text, image] } }]
    }
  };
  assert.equal(resolveAttachmentRef(compacted, "sha256:aaa"), ref);

  const otherSession = {
    deriveMessages: () => [],
    events: [{ type: "tool/result", data: { message: { role: "tool", content: [image] } } }]
  };
  const store = { list: () => [otherSession] };
  assert.equal(resolveAttachmentRef({ session: { deriveMessages: () => [] } }, "sha256:aaa", store), ref);
});

test("inferImageMediaType uses the extension first and magic bytes as fallback", () => {
  assert.equal(inferImageMediaType("a.PNG", new Uint8Array()), "image/png");
  assert.equal(inferImageMediaType("photo.jpeg", new Uint8Array()), "image/jpeg");
  assert.equal(inferImageMediaType("a.webp", new Uint8Array()), "image/webp");
  assert.equal(inferImageMediaType("unknown.bin", PNG_MAGIC), "image/png");
  assert.equal(inferImageMediaType("unknown.bin", new Uint8Array([1, 2, 3])), undefined);
});

test("attachmentFromFile reads through ctx.fs and persists via ctx.attachments", async () => {
  const seen = [];
  const ctx = {
    get: (name) => name === "fs" ? {
      resolve: async (filePath, options) => { seen.push(["resolve", filePath, options]); return { targetKey: filePath, displayPath: filePath }; },
      stat: async (target) => { seen.push(["stat", target.displayPath]); return { version: "v1", type: "file", size: PNG_MAGIC.length }; },
      readBytes: async (target, signal, maxBytes) => { seen.push(["readBytes", target.displayPath, maxBytes]); return PNG_MAGIC; }
    } : name === "attachments" ? {
      imageLimits: { maxImageBytes: 1024 },
      saveImage: async (input) => { seen.push(["saveImage", input]); return { attachmentId: "sha256:file", ...input }; }
    } : undefined
  };
  const saved = await attachmentFromFile(ctx, "/tmp/pic.unknown", { cwd: "/work", signal: undefined });
  assert.equal(saved.attachmentId, "sha256:file");
  const save = seen.find(([name]) => name === "saveImage")[1];
  assert.equal(save.mediaType, "image/png"); // 未知扩展名回退到魔数
  assert.equal(save.name, "pic.unknown");
  const read = seen.find(([name]) => name === "readBytes")[2];
  assert.equal(read, 1024);
});

test("describeAttachment verifies bytes then streams the instruction + image to the vision model", async () => {
  const seen = [];
  const ctx = {
    get: (name) => name === "attachments" ? {
      readImage: async (r) => { seen.push(["readImage", r.attachmentId]); return { ref: r, data: new Uint8Array(4) }; }
    } : name === "llm" ? {
      stream: (request) => {
        seen.push(["stream", request]);
        return (async function* () {
          yield { type: "text-delta", index: 0, text: "图表里有 42" };
          yield { type: "finish", reason: { kind: "completed" } };
        })();
      }
    } : undefined
  };
  const out = await describeAttachment(ctx, { provider: "my-vision-provider", model: "vision-model", prompt: "d", maxTokens: 100 }, ref, "提取数字", undefined);
  assert.equal(out, "图表里有 42");
  assert.equal(seen.length, 2);
  const request = seen[1][1];
  assert.equal(request.model, "vision-model");
  assert.equal(request.maxTokens, 100);
  assert.equal(request.messages[0].content[0].text, "提取数字");
  assert.equal(request.messages[0].content[1].type, "image");
  assert.equal(request.messages[0].content[1].attachment.attachmentId, "sha256:aaa");
});

test("describeAttachment resizes oversized images before calling the vision model", async () => {
  const seen = [];
  const ctx = {
    logger: { warn() {} },
    get: (name) => name === "attachments" ? {
      readImage: async (r) => { seen.push(["readImage", r.attachmentId]); return { ref: r, data: new Uint8Array(WIDE_PNG) }; },
      saveImage: async (input) => {
        seen.push(["saveImage", input]);
        return { attachmentId: "sha256:resized", mediaType: input.mediaType, bytes: input.data.byteLength, width: 2000, height: 2 };
      }
    } : name === "llm" ? {
      stream: (request) => {
        seen.push(["stream", request]);
        return (async function* () {
          yield { type: "text-delta", index: 0, text: "一张宽图" };
          yield { type: "finish", reason: { kind: "completed" } };
        })();
      }
    } : undefined
  };
  const out = await describeAttachment(ctx, { provider: "my-vision-provider", model: "vision-model", prompt: "d", maxTokens: 100 }, ref, "提取文字", undefined);
  assert.equal(out, "一张宽图");
  const saved = seen.find(([name]) => name === "saveImage")[1];
  assert.equal(saved.mediaType, "image/png");
  assert.ok(saved.data instanceof Uint8Array);
  const request = seen.find(([name]) => name === "stream")[1];
  assert.equal(request.messages[0].content[0].text, "[Image: original 2001x2, displayed at 2000x2. Multiply coordinates by 1.00 to map to original image.]\n\n提取文字");
  assert.equal(request.messages[0].content[1].attachment.attachmentId, "sha256:resized");
});

test("describeAttachment skips preprocessing when image.autoResize is false", async () => {
  const seen = [];
  const ctx = {
    logger: { warn() {} },
    get: (name) => name === "attachments" ? {
      readImage: async (r) => { seen.push(["readImage", r.attachmentId]); return { ref: r, data: new Uint8Array(WIDE_PNG) }; },
      saveImage: async () => { seen.push(["saveImage"]); return ref; }
    } : name === "llm" ? {
      stream: (request) => {
        seen.push(["stream", request]);
        return (async function* () {
          yield { type: "text-delta", index: 0, text: "原图" };
          yield { type: "finish", reason: { kind: "completed" } };
        })();
      }
    } : undefined
  };
  await describeAttachment(ctx, { provider: "my-vision-provider", model: "vision-model", prompt: "d", maxTokens: 100, image: { autoResize: false } }, ref, "只看原图", undefined);
  assert.equal(seen.some(([name]) => name === "saveImage"), false);
  const request = seen.find(([name]) => name === "stream")[1];
  assert.equal(request.messages[0].content[0].text, "只看原图");
  assert.equal(request.messages[0].content[1].attachment.attachmentId, "sha256:aaa");
});

test("describeAttachment falls back to the original image when preprocessing fails", async () => {
  const seen = [];
  const ctx = {
    logger: { warn() {} },
    get: (name) => name === "attachments" ? {
      readImage: async (r) => { seen.push(["readImage", r.attachmentId]); return { ref: r, data: new Uint8Array(WIDE_PNG) }; },
      saveImage: async () => { seen.push(["saveImage"]); throw new Error("save failed"); }
    } : name === "llm" ? {
      stream: (request) => {
        seen.push(["stream", request]);
        return (async function* () {
          yield { type: "text-delta", index: 0, text: "原图兜底" };
          yield { type: "finish", reason: { kind: "completed" } };
        })();
      }
    } : undefined
  };
  const out = await describeAttachment(ctx, { provider: "my-vision-provider", model: "vision-model", prompt: "d", maxTokens: 100 }, ref, "仍要描述", undefined);
  assert.equal(out, "原图兜底");
  assert.equal(seen.some(([name]) => name === "saveImage"), true);
  const request = seen.find(([name]) => name === "stream")[1];
  assert.equal(request.messages[0].content[0].text, "仍要描述");
  assert.equal(request.messages[0].content[1].attachment.attachmentId, "sha256:aaa");
});

/** 构建一个 mock ctx：llm、attachments、tools 捕获。配置仅来自文件。 */
function mockCtx({ targetSupportsImage = false, visionFails = false, toolsAvailable = true } = {}) {
  const calls = [];
  const registrations = [];
  const injectCallbacks = [];
  const state = { toolsAvailable, sessions: [], files: new Map(), savedImages: [] };
  const llm = {
    resolveModelInfo: async (provider, model) => {
      if (model === "vision-model") return { provider, id: model, inputModalities: ["text", "image"] };
      if (model === "text-model") return { provider, id: model, inputModalities: targetSupportsImage ? ["text", "image"] : ["text"] };
      throw new Error("UNKNOWN_MODEL");
    },
    stream: (options) => {
      calls.push(options);
      const hasImage = options.messages.some((m) => m.content.some((b) => b.type === "image"));
      if (hasImage) {
        return (async function* () {
          if (visionFails) yield { type: "finish", reason: { kind: "error", failure: { message: "vision down" } } };
          else {
            yield { type: "text-delta", index: 0, text: "描述内容" };
            yield { type: "finish", reason: { kind: "completed" } };
          }
        })();
      }
      return (async function* () {
        yield { type: "text-delta", index: 0, text: "主模型回复" };
        yield { type: "finish", reason: { kind: "completed" } };
      })();
    }
  };
  const ctx = {
    _listener: null,
    _assembleListener: null,
    _tools: registrations,
    _injectCallbacks: injectCallbacks,
    on: (name, listener) => {
      if (name === "llm/stream") ctx._listener = listener;
      if (name === "system-prompt/assemble") ctx._assembleListener = listener;
    },
    get: (name) => name === "llm" ? llm : name === "attachments" ? {
      imageLimits: { maxImageBytes: 1024 * 1024 },
      readImage: async (r) => ({ ref: r, data: new Uint8Array(4) }),
      saveImage: async (input) => {
        state.savedImages.push(input);
        return { attachmentId: "sha256:file", ...input };
      }
    } : name === "sessions" ? { list: () => state.sessions } : name === "fs" ? {
      resolve: async (filePath, options = {}) => {
        const resolved = options.cwd !== void 0 && !filePath.startsWith("/") ? join(options.cwd, filePath) : filePath;
        return { targetKey: resolved, displayPath: resolved };
      },
      stat: async (target) => {
        const data = state.files.get(target.targetKey);
        return data === void 0 ? void 0 : { version: "v1", type: "file", size: data.length };
      },
      readBytes: async (target) => state.files.get(target.targetKey)
    } : name === "tools" && state.toolsAvailable ? { register: (definition) => { registrations.push(definition); return () => {}; } } : undefined,
    inject: (names, callback) => {
      injectCallbacks.push({ names, callback });
      // 模拟 Cordis：所依赖服务当前全部可用时立即执行回调。
      const available = names.every((n) => n === "llm" || n === "attachments" || (n === "tools" && state.toolsAvailable));
      if (available) callback(ctx);
      return () => {};
    },
    logger: { info: () => {}, warn: () => {} }
  };
  return { ctx, calls, registrations, injectCallbacks, state };
}

const options = (content) => ({ provider: "my-vision-provider", model: "text-model", messages: [{ role: "user", content }] });

/** 监听器返回惰性异步生成器：排空它以执行函数体。 */
const drain = async (gen) => {
  const chunks = [];
  for await (const chunk of gen) chunks.push(chunk);
  return chunks;
};
const emptyStream = () => (async function* () {})();

test("apply: text-only target gets markers, no hidden LLM calls in the pipeline", async () => {
  const { ctx, calls } = mockCtx();
  apply(ctx, { configPath: writeConfig(VISION_CONFIG) });
  const listener = ctx._listener;
  let nextCalled = false;
  const result = await drain(listener(options([text, image]), () => { nextCalled = true; return emptyStream(); }));
  assert.equal(nextCalled, false);
  assert.equal(result.length, 2); // 主模型回复的分块
  assert.equal(calls.length, 1); // 只有被重写后的主模型调用
  const main = calls[0];
  assert.equal(main.provider, "my-vision-provider");
  assert.equal(main.model, "text-model");
  assert.equal(main.messages[0].content.length, 2);
  assert.equal(main.messages[0].content[0], text);
  assert.equal(main.messages[0].content[1].type, "text");
  assert.ok(main.messages[0].content[1].text.includes("sha256:aaa"));
});

test("apply: admission shim allows the host preflight but remains text-only to fallback", async () => {
  const { ctx } = mockCtx();
  apply(ctx, { configPath: writeConfig(VISION_CONFIG) });
  const info = await ctx.get("llm").resolveModelInfo("my-vision-provider", "text-model");
  assert.equal(info.inputModalities, undefined);
  assert.equal(supportsImageInput(info), false);
});

test("apply: dormant mode does not alter model capability metadata", async () => {
  const { ctx } = mockCtx();
  apply(ctx, { configPath: ABSENT_PATH });
  const info = await ctx.get("llm").resolveModelInfo("my-vision-provider", "text-model");
  assert.deepEqual(info.inputModalities, ["text"]);
});

test("apply: vision-capable target passes through untouched", async () => {
  const { ctx, calls } = mockCtx({ targetSupportsImage: true });
  apply(ctx, { configPath: writeConfig(VISION_CONFIG) });
  let nextCalled = false;
  await drain(ctx._listener(options([text, image]), () => { nextCalled = true; return emptyStream(); }));
  assert.equal(nextCalled, true);
  assert.equal(calls.length, 0);
});

test("apply: the vision call itself is never intercepted", async () => {
  const { ctx, calls } = mockCtx();
  apply(ctx, { configPath: writeConfig(VISION_CONFIG) });
  let nextCalled = false;
  await drain(ctx._listener({ provider: "my-vision-provider", model: "vision-model", messages: [{ role: "user", content: [text, image] }] }, () => { nextCalled = true; return emptyStream(); }));
  assert.equal(nextCalled, true);
  assert.equal(calls.length, 0);
});

test("apply: dormant without a config file", async () => {
  const { ctx, calls } = mockCtx();
  apply(ctx, { configPath: ABSENT_PATH });
  let nextCalled = false;
  await drain(ctx._listener(options([text, image]), () => { nextCalled = true; return emptyStream(); }));
  assert.equal(nextCalled, true);
  assert.equal(calls.length, 0);
  assert.equal(existsSync(ABSENT_PATH), false); // 自定义路径绝不自动创建模板
});

test("apply: default path installs the shipped template in an isolated DSH_HOME", () => {
  const home = mkdtempSync(join(tmpdir(), "vf-dsh-home-"));
  const entry = new URL("../lib/index.js", import.meta.url).href;
  const code = `
    import { apply } from ${JSON.stringify(entry)};
    const ctx = { get() {}, on() {}, inject() {}, logger: { info() {}, warn() {} } };
    apply(ctx);
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", code], {
    cwd: TEST_HOME,
    env: { ...process.env, DSH_HOME: home },
    encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr);
  const path = join(home, "image-describe.json");
  assert.equal(readFileSync(path, "utf8"), readFileSync(TEMPLATE_PATH, "utf8"));
  assert.equal(existsSync(path), true);
});

test("apply: registers the describe_image tool with the right schema", () => {
  const { ctx, registrations } = mockCtx();
  apply(ctx, { configPath: ABSENT_PATH });
  assert.equal(registrations.length, 1);
  const tool = registrations[0];
  assert.equal(tool.name, "describe_image");
  assert.equal(tool.parameters.type, "object");
  assert.equal(tool.parameters.required, undefined);
  assert.deepEqual(tool.parameters.anyOf, [{ required: ["attachment"] }, { required: ["path"] }]);
  assert.equal(typeof tool.parameters.properties.attachment.type, "string");
  assert.equal(typeof tool.parameters.properties.path.type, "string");
  assert.equal(typeof tool.output.render, "function");
  assert.equal(typeof tool.execute, "function");
});

test("apply: a late tools service still registers describe_image", async () => {
  const { ctx, registrations, injectCallbacks, state } = mockCtx({ toolsAvailable: false });
  apply(ctx, { configPath: ABSENT_PATH });
  // tools 服务尚未提供：拦截器已注册，但工具还不能注册。
  assert.equal(registrations.length, 0);
  assert.equal(typeof ctx._listener, "function");
  assert.equal(typeof ctx._assembleListener, "function");
  // 模拟 Cordis 在 tools 服务出现后触发注入回调。
  state.toolsAvailable = true;
  for (const { names, callback } of injectCallbacks) {
    if (!names.includes("tools")) continue;
    callback(ctx);
  }
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].name, "describe_image");
});

/** 针对一个 agent 路由，在工具集上运行 assemble 监听器。 */
const assemble = async (configPath, route, agentOptions) => {
  const { ctx } = mockCtx();
  apply(ctx, { configPath });
  const assembly = { tools: [
    { name: "read", description: "x", parameters: {} },
    { name: "describe_image", description: "y", parameters: {} }
  ] };
  const agent = {
    session: route === undefined ? { requestHeader: () => undefined } : { requestHeader: () => ({ config: route }) },
    options: agentOptions ?? {}
  };
  const out = await ctx._assembleListener(assembly, { agent }, async () => assembly);
  return out.tools.map((t) => t.name);
};

test("assemble filter: tool is shown only for text-only sessions", async () => {
  const configPath = writeConfig(VISION_CONFIG);
  const textOnly = await assemble(configPath, { provider: "my-vision-provider", model: "text-model" });
  assert.deepEqual(textOnly, ["read", "describe_image"]);
  const vision = await assemble(configPath, { provider: "my-vision-provider", model: "vision-model" });
  assert.deepEqual(vision, ["read"]);
});

test("assemble filter: falls back to agent options when no request header exists", async () => {
  const configPath = writeConfig(VISION_CONFIG);
  const textOnly = await assemble(configPath, undefined, { provider: "my-vision-provider", model: "text-model" });
  assert.deepEqual(textOnly, ["read", "describe_image"]);
  const vision = await assemble(configPath, undefined, { provider: "my-vision-provider", model: "vision-model" });
  assert.deepEqual(vision, ["read"]);
});

test("assemble filter: dormant (no config file) hides the tool", async () => {
  const dormant = await assemble(ABSENT_PATH, { provider: "my-vision-provider", model: "text-model" });
  assert.deepEqual(dormant, ["read"]);
});

test("assemble filter: unresolvable route keeps the tool", async () => {
  const unknown = await assemble(writeConfig(VISION_CONFIG), { provider: "my-vision-provider", model: "some-new-model" });
  assert.deepEqual(unknown, ["read", "describe_image"]);
});

test("assemble filter: no route at all leaves the toolset unchanged", async () => {
  const { ctx } = mockCtx();
  apply(ctx, { configPath: writeConfig(VISION_CONFIG) });
  const assembly = { tools: [{ name: "describe_image", description: "y", parameters: {} }] };
  const out = await ctx._assembleListener(assembly, { agent: {} }, async () => assembly);
  assert.deepEqual(out.tools.map((t) => t.name), ["describe_image"]);
});

test("assemble filter: capability results are cached per route", async () => {
  const { ctx } = mockCtx();
  apply(ctx, { configPath: writeConfig(VISION_CONFIG) });
  const llm = ctx.get("llm");
  let calls = 0;
  const original = llm.resolveModelInfo;
  llm.resolveModelInfo = async (p, m) => { calls += 1; return original(p, m); };
  const assembly = { tools: [{ name: "describe_image", description: "y", parameters: {} }] };
  const agent = { session: { requestHeader: () => ({ config: { provider: "my-vision-provider", model: "text-model" } }) }, options: {} };
  await ctx._assembleListener(assembly, { agent }, async () => assembly);
  await ctx._assembleListener(assembly, { agent }, async () => assembly);
  assert.equal(calls, 1);
});

test("tool execute: describes with the model's own instruction", async () => {
  const { ctx, calls, registrations } = mockCtx();
  apply(ctx, { configPath: writeConfig(VISION_CONFIG) });
  const tool = registrations[0];
  const exec = { agent: { session: { deriveMessages: () => [{ content: [image] }] } }, signal: undefined };
  const out = await tool.execute({ attachment: "sha256:aaa", instruction: "提取图表中的具体数值" }, exec);
  assert.deepEqual(out, { text: "描述内容" });
  const visionCall = calls.find((c) => c.messages.some((m) => m.content.some((b) => b.type === "image")));
  assert.ok(visionCall, "a vision call was dispatched");
  assert.equal(visionCall.model, "vision-model");
  assert.equal(visionCall.messages[0].content[0].text, "提取图表中的具体数值");
});

test("tool execute: omitted instruction falls back to the configured prompt", async () => {
  const { ctx, calls, registrations } = mockCtx();
  apply(ctx, { configPath: writeConfig(VISION_CONFIG) });
  const tool = registrations[0];
  const exec = { agent: { session: { deriveMessages: () => [{ content: [image] }] } }, signal: undefined };
  const out = await tool.execute({ attachment: "sha256:aaa" }, exec);
  assert.deepEqual(out, { text: "描述内容" });
  const visionCall = calls.find((c) => c.messages.some((m) => m.content.some((b) => b.type === "image")));
  assert.match(visionCall.messages[0].content[0].text, /^请详细描述/); // 内置默认提示词
});

test("tool execute: describes a local image file by path", async () => {
  const { ctx, calls, registrations, state } = mockCtx();
  apply(ctx, { configPath: writeConfig(VISION_CONFIG) });
  state.files.set("/work/photo.png", PNG_MAGIC);
  const tool = registrations[0];
  const exec = { agent: { session: { header: { cwd: "/work" }, deriveMessages: () => [] } }, signal: undefined };
  const out = await tool.execute({ path: "photo.png", instruction: "提取颜色" }, exec);
  assert.deepEqual(out, { text: "描述内容" });
  assert.equal(state.savedImages.length, 1);
  assert.equal(state.savedImages[0].mediaType, "image/png");
  assert.equal(state.savedImages[0].name, "photo.png");
  const visionCall = calls.find((c) => c.messages.some((m) => m.content.some((b) => b.type === "image")));
  assert.equal(visionCall.messages[0].content[1].attachment.attachmentId, "sha256:file");
  assert.equal(visionCall.messages[0].content[0].text, "提取颜色");
});

test("tool execute: resolves an attachment id from another loaded session", async () => {
  const { ctx, calls, registrations, state } = mockCtx();
  apply(ctx, { configPath: writeConfig(VISION_CONFIG) });
  state.sessions = [{
    deriveMessages: () => [],
    events: [{ type: "user/message", data: { role: "user", content: [image] } }]
  }];
  const tool = registrations[0];
  const exec = { agent: { session: { deriveMessages: () => [] } }, signal: undefined };
  const out = await tool.execute({ attachment: "sha256:aaa" }, exec);
  assert.deepEqual(out, { text: "描述内容" });
  assert.ok(calls.some((c) => c.messages.some((m) => m.content.some((b) => b.type === "image"))));
});

test("tool execute: errors surface clearly", async () => {
  const unconfigured = mockCtx();
  apply(unconfigured.ctx, { configPath: ABSENT_PATH });
  const tool = unconfigured.registrations[0];
  const exec = { agent: { session: { deriveMessages: () => [{ content: [image] }] } }, signal: undefined };
  await assert.rejects(() => tool.execute({ attachment: "sha256:aaa" }, exec), /no vision model is configured/);

  const configured = mockCtx();
  apply(configured.ctx, { configPath: writeConfig(VISION_CONFIG) });
  const tool2 = configured.registrations[0];
  const missing = { agent: { session: { deriveMessages: () => [{ content: [text] }] } }, signal: undefined };
  await assert.rejects(() => tool2.execute({ attachment: "sha256:nope" }, missing), /was found/);
  await assert.rejects(() => tool2.execute({ attachment: "" }, missing), /provide exactly one of/);
  await assert.rejects(() => tool2.execute({ attachment: "sha256:aaa", path: "/tmp/x.png" }, missing), /provide exactly one of/);
});

// --- 专用配置文件 -------------------------------------------------------------

test("stripJsonComments removes // and /* */ comments but not inside strings", () => {
  const input = `{
    // line comment
    "a": "http://x // not a comment",
    "b": "/* not a comment */",
    /* block
       comment */
    "c": 1
  }`;
  const stripped = stripJsonComments(input);
  assert.doesNotThrow(() => JSON.parse(stripped));
  assert.equal(JSON.parse(stripped).a, "http://x // not a comment");
  assert.equal(JSON.parse(stripped).b, "/* not a comment */");
  assert.equal(JSON.parse(stripped).c, 1);
  assert.ok(!stripped.includes("line comment"));
});

test("parseConfigSection normalizes a raw object with defaults", () => {
  assert.equal(parseConfigSection(null), null);
  assert.equal(parseConfigSection({ vision: { provider: "my-vision-provider" } }), null);
  const config = parseConfigSection({ vision: { provider: "my-vision-provider", model: "vision-model" } });
  assert.equal(config.provider, "my-vision-provider");
  assert.equal(config.model, "vision-model");
  assert.equal(config.maxTokens, 1500);
  assert.equal(config.image.autoResize, DEFAULT_IMAGE_AUTO_RESIZE);
  assert.ok(config.prompt.length > 0);
  const full = parseConfigSection({ vision: { provider: "my-vision-provider", model: "vision-model" }, prompt: "extract", maxTokens: 300 });
  assert.equal(full.prompt, "extract");
  assert.equal(full.maxTokens, 300);
  assert.equal(parseConfigSection({ vision: { provider: "  ", model: "vision-model" } }), null);
  const trimmed = parseConfigSection({ vision: { provider: "  my-vision-provider  ", model: " vision-model " }, prompt: "  提取内容  " });
  assert.equal(trimmed.provider, "my-vision-provider");
  assert.equal(trimmed.model, "vision-model");
  assert.equal(trimmed.prompt, "提取内容");
  assert.equal(parseConfigSection({ vision: { provider: "p", model: "m" }, image: { autoResize: false } }).image.autoResize, false);
  assert.equal(parseConfigSection({ vision: { provider: "p", model: "m" }, image: false }).image.autoResize, false);
});

test("loadConfig: the dedicated JSONC file is the only config source", () => {
  const path = join(TEST_HOME, "only-source.json");
  writeFileSync(path, `{
    // 注释
    "vision": { "provider": "file-provider", "model": "file-model" },
    "maxTokens": 77
  }`);
  const ctx = { get: () => ({ document: { "image-describe": { vision: { provider: "settings-provider", model: "settings-model" } } } }), logger: { warn() {} } };
  const config = loadConfig(ctx, path);
  assert.equal(config.provider, "file-provider");
  assert.equal(config.model, "file-model");
  assert.equal(config.maxTokens, 77);
});

test("loadConfig: no file -> null (settings section is ignored)", () => {
  const ctx = { get: () => ({ document: { "image-describe": { vision: { provider: "settings-provider", model: "settings-model" } } } }), logger: { warn() {} } };
  assert.equal(loadConfig(ctx, ABSENT_PATH), null);
});

test("loadConfig: invalid file warns once, yields null, reloads after fix", () => {
  const path = join(TEST_HOME, "invalid.json");
  writeFileSync(path, "{ not json ");
  const warns = [];
  const ctx = { get: () => ({}), logger: { warn: (m) => warns.push(m) } };
  assert.equal(loadConfig(ctx, path), null);
  assert.equal(loadConfig(ctx, path), null); // 失败已缓存：不重复警告、不重新解析
  assert.equal(warns.length, 1);
  assert.match(warns[0], /cannot read config file/);
  writeFileSync(path, `{"vision": {"provider": "fixed", "model": "fixed-model"}}`);
  assert.equal(loadConfig(ctx, path).provider, "fixed"); // mtime/大小变化触发重载
});

test("loadConfig: mtime cache serves repeated reads and invalidates on change", () => {
  const path = join(TEST_HOME, "cache.json");
  writeFileSync(path, `{"vision": {"provider": "p1", "model": "m1"}}`);
  const ctx = { get: () => ({}), logger: { warn() {} } };
  assert.equal(loadConfig(ctx, path).model, "m1");
  assert.equal(loadConfig(ctx, path).model, "m1");
  writeFileSync(path, `{"vision": {"provider": "p2", "model": "m2"}, "maxTokens": 9}`);
  assert.equal(loadConfig(ctx, path).model, "m2");
  assert.equal(loadConfig(ctx, path).maxTokens, 9);
});

test("apply: a dedicated config file activates the plugin", async () => {
  const { ctx, calls } = mockCtx();
  apply(ctx, { configPath: writeConfig(VISION_CONFIG) });
  let nextCalled = false;
  await drain(ctx._listener(options([text, image]), () => { nextCalled = true; return emptyStream(); }));
  assert.equal(nextCalled, false);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].messages[0].content[1].text.includes("sha256:aaa"));
});

test("apply: config file without a vision model keeps the plugin dormant", async () => {
  const { ctx, calls } = mockCtx();
  apply(ctx, { configPath: writeConfig(`{"prompt": "no vision model here"}`) });
  let nextCalled = false;
  await drain(ctx._listener(options([text, image]), () => { nextCalled = true; return emptyStream(); }));
  assert.equal(nextCalled, true);
  assert.equal(calls.length, 0);
});
