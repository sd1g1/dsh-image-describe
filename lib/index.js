// dsh-image-describe —— 为纯文本模型提供图片描述（DeepSeek Harness 宿主插件）。
//
// 设计思路、工作原理与配置说明见 README.md。要点备忘：
// - 视觉能力是主模型**显式调用**的 describe_image 工具，而不是悄悄改写请求的隐藏管道；
// - 工具可凭历史 attachmentId 自行调用：依次搜索派生消息、完整事件日志与已加载会话；
// - 工具也接受本地文件路径：经宿主 fs 读取字节，再通过附件服务保存为可读引用；
// - 配置为独立文件 <DSH_HOME>/image-describe.json，mtime 热重载；默认路径首次运行
//   自动安装留空模板，填写视觉模型后热生效，未填写或文件不可读时插件休眠；
// - 仅有一个处理依赖 @silvia-odwyer/photon-node（pi-coding-agent 同款 Photon WASM），
//   其余一切均通过 Cordis 服务读取。

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatDimensionNote, resizeImage } from "./image-resize.js";

export const name = "image-describe";

export const DEFAULT_MAX_TOKENS = 1500;

/** 发送给视觉模型前默认开启 pi-coding-agent 同款图片缩放/重压缩。 */
export const DEFAULT_IMAGE_AUTO_RESIZE = true;

/** 本地路径输入时使用的默认图片字节上限（与附件服务默认值一致）。 */
export const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** 扩展名到 DSH 图片媒体类型的映射；未知扩展名时回退到魔数检测。 */
const IMAGE_MEDIA_TYPES = /* @__PURE__ */ new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"]
]);

/** 默认专用配置文件：`<harness home>/image-describe.json`。 */
const DSH_HOME = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
export const DEFAULT_CONFIG_PATH = join(DSH_HOME, "image-describe.json");

/** 随包分发的默认配置模板。 */
const EXAMPLE_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "image-describe.example.json");

/**
 * 安装默认配置文件：目标不存在时把随包的 `image-describe.example.json` 复制过去。
 * 已存在时不覆盖，避免破坏用户配置。
 * @returns 是否新建了文件。
 */
export function installDefaultConfig(configPath = DEFAULT_CONFIG_PATH, examplePath = EXAMPLE_CONFIG_PATH) {
  if (existsSync(configPath)) return false;
  mkdirSync(dirname(configPath), { recursive: true });
  copyFileSync(examplePath, configPath);
  return true;
}

/** 专用配置文件按路径的 mtime 缓存。 */
const fileCache = /* @__PURE__ */ new Map();

const DEFAULT_PROMPT = "请详细描述这张图片的内容：包括其中的文字（请原文引用）、主要对象、布局、颜色与氛围，以及任何可能对后续问题有用的细节。如果图片中有代码、表格或公式，请完整准确地转录。";

const TOOL_NAME = "describe_image";

const TOOL_DESCRIPTION = "通过配置的视觉模型描述一张图片的内容，以文本形式返回。适用于当前模型不支持图片输入的情况（read_image 在纯文本模型上不可用）。attachment 与 path 二选一：attachment 传图片的 attachmentId（形如 sha256:...），可以是当前会话或已加载会话中任意消息、工具结果里的图片标记，模型可以在之后的任意一步直接使用之前见过的 attachmentId 调用；path 传本地图片文件路径（绝对路径，或相对会话 cwd 的相对路径，支持 png/jpeg/webp/gif），插件会通过宿主文件服务读取。instruction: 可选，请写明你需要从图片中提取哪些具体信息（例如具体数值、原文文字、关键对象、布局），描述将严格按此指令生成；不提供时使用默认描述指令。";

/** 放置在原图片块位置处的标记（目标模型为纯文本时）。 */
export function markerText(block) {
  const id = block?.attachment?.attachmentId;
  if (typeof id !== "string" || id.length === 0) return "[图片：附件不可用]";
  return `[图片，attachmentId: ${id}。如需图片内容，请调用 ${TOOL_NAME} 工具，attachment 参数传 ${id}，并在 instruction 参数中写明需要提取的信息]`;
}

/** 类型化模型内容中是否含有图片块（递归遍历嵌套的工具结果内容）。 */
export function contentHasImage(content) {
  if (!Array.isArray(content)) return false;
  return content.some((block) =>
    block?.type === "image" ||
    (block?.type === "tool-result" && contentHasImage(block.content))
  );
}

/** 收集一个 content 数组内的所有图片块（包括嵌套的工具结果内容）。 */
function collectImageBlocksInContent(blocks) {
  const images = [];
  const walk = (nested) => {
    if (!Array.isArray(nested)) return;
    for (const block of nested) {
      if (block?.type === "image") images.push(block);
      else if (block?.type === "tool-result") walk(block.content);
    }
  };
  walk(blocks);
  return images;
}

/** 收集所有消息中的全部图片块（包括嵌套的工具结果内容）。 */
export function collectImageBlocks(messages) {
  const images = [];
  for (const message of Array.isArray(messages) ? messages : []) images.push(...collectImageBlocksInContent(message?.content));
  return images;
}

/**
 * 重建请求消息：通过 `resolveBlock` 替换每个图片块，并递归处理工具结果内容。
 * 未发生变更的消息/块原样返回（冻结的请求数据被复用，从不修改）。
 * @param messages - 原始请求消息（只读）。
 * @param resolveBlock - `(imageBlock) => replacementBlock`；对每个图片调用一次。
 * @returns 新的消息数组。
 */
export function rewriteMessages(messages, resolveBlock) {
  return messages.map((message) => {
    const content = rewriteContent(message?.content, resolveBlock);
    return content === message.content ? message : { ...message, content };
  });
}

function rewriteContent(blocks, resolveBlock) {
  if (!Array.isArray(blocks)) return blocks;
  let changed = false;
  const next = blocks.map((block) => {
    if (block?.type === "image") {
      changed = true;
      return resolveBlock(block);
    }
    if (block?.type === "tool-result") {
      const content = rewriteContent(block.content, resolveBlock);
      if (content !== block.content) {
        changed = true;
        return { ...block, content };
      }
    }
    return block;
  });
  return changed ? next : blocks;
}

/** 规范化一个原始配置对象（文件的根对象）；不可用时返回 null。 */
export function parseConfigSection(section) {
  if (section == null || typeof section !== "object" || Array.isArray(section)) return null;
  const vision = section["vision"];
  const provider = typeof vision?.["provider"] === "string" ? vision["provider"].trim() : "";
  const model = typeof vision?.["model"] === "string" ? vision["model"].trim() : "";
  if (provider.length === 0 || model.length === 0) return null;
  const prompt = typeof section["prompt"] === "string" ? section["prompt"].trim() : "";
  const maxTokens = section["maxTokens"];
  const image = section["image"];
  return {
    provider,
    model,
    prompt: prompt.length > 0 ? prompt : DEFAULT_PROMPT,
    maxTokens: Number.isSafeInteger(maxTokens) && maxTokens > 0 ? maxTokens : DEFAULT_MAX_TOKENS,
    image: {
      // 缺省与 pi-coding-agent 一致：自动缩放；显式 image.autoResize=false 关闭。
      autoResize: image !== false && image?.["autoResize"] !== false ? DEFAULT_IMAGE_AUTO_RESIZE : false
    }
  };
}

/**
 * 从 JSONC 文本中剥离 `//` 和 `/* *​/` 注释，同时保留字符串字面量（包括转义引号），
 * 使字符串内部的注释标记不被误伤。块注释替换为单个空格，避免粘连两个记号。
 */
export function stripJsonComments(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inString) {
      out += c;
      if (c === "\\") {
        if (next !== void 0) out += next;
        i += 1;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      if (i < text.length) i += 1; // 跳过结束的 '/'
      out += " ";
      continue;
    }
    out += c;
  }
  return out;
}

/**
 * 从专用 JSONC 文件加载插件配置（按 mtime 缓存，编辑后下次读取即生效，无需重启）。
 * 该文件是**唯一**配置来源。文件不可读或无效时，每个失败状态只警告一次并返回
 * null（休眠）。
 * @param ctx - 插件上下文（用于日志）。
 * @param filePath - 配置文件路径；默认为 `<harness home>/image-describe.json`。
 * @returns 解析后的配置，休眠时为 null。
 */
export function loadConfig(ctx, filePath = DEFAULT_CONFIG_PATH) {
  let fileConfig = null;
  let stat;
  try {
    stat = statSync(filePath);
    const cached = fileCache.get(filePath);
    if (cached !== void 0 && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      fileConfig = cached.config;
    } else {
      const text = readFileSync(filePath, "utf8");
      fileConfig = parseConfigSection(JSON.parse(stripJsonComments(text)));
      fileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, config: fileConfig });
    }
  } catch (error) {
    // 针对观察到的 stat 记住失败状态（文件不存在时使用哨兵值），
    // 使重复读取既不重新解析也不重复警告；文件变更后会重新加载。
    const mtimeMs = stat?.mtimeMs ?? 0;
    const size = stat?.size ?? 0;
    const cached = fileCache.get(filePath);
    if (cached === void 0 || cached.mtimeMs !== mtimeMs || cached.size !== size) {
      if (error?.code !== "ENOENT") {
        ctx?.logger?.warn(`image-describe: cannot read config file "${filePath}" (${String(error)}); the plugin stays dormant`);
      }
      fileCache.set(filePath, { mtimeMs, size, config: null });
    }
    fileConfig = null;
  }
  return fileConfig;
}

/** 解析出的模型元数据是否声明支持图片输入。 */
export function supportsImageInput(info) {
  return Array.isArray(info?.inputModalities) && info.inputModalities.includes("image");
}

/**
 * 让宿主 API 的图片准入预检放行可回退的请求。
 *
 * `session.prompt` 在消息进入 Agent inbox 前会拒绝明确声明不含 image 的模型；
 * 仅拦截 `llm/stream` 已经太晚。宿主预检把 `inputModalities === undefined` 当作
 * 未知能力而放行，因此这里仅在配置了视觉回退时从返回副本中移除明确的负能力，
 * 不伪造 image 能力，也不改变 adapter 的真实元数据。后续 stream 看到能力未知，
 * 仍会按本插件的安全策略把图片替换成工具标记；`read_image` 也继续拒绝未知能力。
 */
function installImageAdmissionShim(ctx, configPath, llm) {
  if (llm === void 0 || typeof llm.resolveModelInfo !== "function") return;
  const original = llm.resolveModelInfo;
  const callOriginal = (provider, model, signal) => original.apply(llm, [provider, model, signal]);
  const wrapped = async (provider, model, signal) => {
    const info = await callOriginal(provider, model, signal);
    const config = loadConfig(ctx, configPath);
    if (config === null || (provider === config.provider && model === config.model) || supportsImageInput(info) || info?.inputModalities === void 0) return info;
    const { inputModalities: _inputModalities, ...admitted } = info;
    return admitted;
  };
  llm.resolveModelInfo = wrapped;
  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      llm.resolveModelInfo = original;
    }, "image-describe image admission");
  }
}

/** 流式发送一次请求并收集其纯文本回答；出错或被中止时抛出异常。 */
export async function streamText(llm, request) {
  let text = "";
  for await (const chunk of llm.stream(request)) {
    if (chunk.type === "text-delta") text += chunk.text;
    else if (chunk.type === "finish" && (chunk.reason.kind === "error" || chunk.reason.kind === "aborted")) {
      throw new Error(chunk.reason.failure?.message ?? `call ended with ${chunk.reason.kind}`);
    }
  }
  return text.trim();
}

/**
 * 解析工具所需的完整附件引用。模型传入的是短 attachmentId（来自标记）；
 * 持久引用（含 readImage 所需的已验证元数据）在以下来源中查找：
 * 1. 当前会话的派生消息（当前模型可见的消息）；
 * 2. 当前会话的完整事件日志（被压缩/替换的历史消息仍保留原始引用）；
 * 3. 会话存储中其他已加载的会话。
 * 这样模型不需要用户在当前消息里重新发送图片，也可以在之后任意一步自行调用。
 * 完整的引用对象则原样接受。
 */
export function resolveAttachmentRef(agent, value, sessions) {
  if (value != null && typeof value === "object") {
    const id = typeof value.attachmentId === "string" ? value.attachmentId.trim() : "";
    if (id.length === 0) throw new Error(`describe_image: invalid attachment reference: missing attachmentId`);
    return id === value.attachmentId ? value : { ...value, attachmentId: id };
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`describe_image: attachment must be an attachmentId string (sha256:...) or a reference object`);
  }
  const id = value.trim();
  const candidates = [];
  const current = agent?.session;
  if (current != null) candidates.push(current);
  const listed = typeof sessions?.list === "function" ? sessions.list() : Array.isArray(sessions) ? sessions : [];
  for (const session of listed) {
    if (session != null && session !== current) candidates.push(session);
  }
  for (const session of candidates) {
    const ref = findAttachmentRefInSession(session, id);
    if (ref !== void 0) return ref;
  }
  throw new Error(`describe_image: no image with attachmentId "${id}" was found in the current or loaded sessions; the image may be too old or belong to another session`);
}

/** 在一条消息（或消息数组）中按 attachmentId 查找完整引用。 */
function findAttachmentRefInMessages(messages, id) {
  for (const block of collectImageBlocks(Array.isArray(messages) ? messages : [messages])) {
    if (block.attachment?.attachmentId === id) return block.attachment;
  }
  return void 0;
}

/**
 * 在一个会话中按 attachmentId 查找完整引用。
 * 派生消息找不到时继续扫描完整事件日志，保证被压缩的历史图片仍可描述。
 */
function findAttachmentRefInSession(session, id) {
  if (session == null) return void 0;
  const messages = typeof session.deriveMessages === "function" ? session.deriveMessages() : [];
  const derived = findAttachmentRefInMessages(messages, id);
  if (derived !== void 0) return derived;
  if (!Array.isArray(session.events)) return void 0;
  for (const event of session.events) {
    const data = event?.data;
    const eventMessages = event?.type === "user/message" ? [data] : data?.message !== void 0 ? [data.message] : [];
    const found = findAttachmentRefInMessages(eventMessages, id);
    if (found !== void 0) return found;
  }
  return void 0;
}

/** 根据扩展名和文件头魔数推断 DSH 支持的图片媒体类型；无法识别时返回 undefined。 */
export function inferImageMediaType(filePath, data = new Uint8Array()) {
  const byExtension = IMAGE_MEDIA_TYPES.get(extname(filePath).toLowerCase());
  if (byExtension !== void 0) return byExtension;
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
      data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) return "image/png";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 6 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38) return "image/gif";
  if (data.length >= 12 && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 &&
      data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) return "image/webp";
  return void 0;
}

/**
 * 通过宿主文件服务读取本地图片路径，保存为持久附件引用。
 * 字节验证与媒体类型校验由附件服务的 saveImage 完成。
 */
export async function attachmentFromFile(ctx, filePath, { cwd, signal } = {}) {
  const fs = ctx?.get?.("fs");
  if (fs == null || typeof fs.resolve !== "function" || typeof fs.stat !== "function" || typeof fs.readBytes !== "function") {
    throw new Error("describe_image: fs service unavailable, so path input cannot be read");
  }
  const attachments = ctx.get("attachments");
  if (attachments == null || typeof attachments.saveImage !== "function") {
    throw new Error("describe_image: attachment service unavailable, so path input cannot be converted");
  }
  const maxBytes = Number.isSafeInteger(attachments.imageLimits?.maxImageBytes) && attachments.imageLimits.maxImageBytes > 0
    ? attachments.imageLimits.maxImageBytes
    : DEFAULT_MAX_IMAGE_BYTES;
  const options = { ...(cwd === void 0 ? {} : { cwd }), ...(signal === void 0 ? {} : { signal }) };
  const target = await fs.resolve(filePath, options);
  const info = await fs.stat(target, signal);
  if (info === void 0) throw new Error(`describe_image: file not found: ${filePath}`);
  if (info.type !== "file") throw new Error(`describe_image: path is not a regular file: ${filePath}`);
  if (info.size !== void 0 && info.size > maxBytes) {
    throw new Error(`describe_image: image is too large (${info.size} bytes; limit is ${maxBytes} bytes)`);
  }
  const data = await fs.readBytes(target, signal, maxBytes);
  const mediaType = inferImageMediaType(filePath, data);
  if (mediaType === void 0) {
    throw new Error(`describe_image: unsupported image type for "${filePath}" (expected png/jpeg/webp/gif)`);
  }
  return await attachments.saveImage({ data, mediaType, name: basename(filePath) });
}

/**
 * 读取附件字节，连同指令一起流式发送给配置的视觉模型；返回描述文本。
 * 默认沿用 pi-coding-agent 的图片处理策略：大图先缩到 2000x2000 内，再在
 * PNG/多档 JPEG 中选最小者；处理失败时安静回退原图，保证工具仍然可用。
 */
export async function describeAttachment(ctx, config, ref, prompt, signal) {
  const attachments = ctx.get("attachments");
  if (attachments === void 0) throw new Error(`describe_image: no attachment service is mounted`);
  const stored = await attachments.readImage(ref, signal); // 先校验字节与元数据，再消耗一次模型调用
  let imageRef = stored.ref;
  let dimensionNote = "";
  if (config.image?.autoResize !== false) {
    try {
      const resized = await resizeImage(stored.data, stored.ref.mediaType);
      if (resized?.wasResized === true) {
        const saved = await attachments.saveImage({
          data: Buffer.from(resized.data, "base64"),
          mediaType: resized.mimeType,
          ...(stored.ref.name === void 0 ? {} : { name: stored.ref.name })
        });
        if (typeof saved?.attachmentId !== "string" || saved.attachmentId.length === 0) {
          throw new Error("attachment service returned no reference for the processed image");
        }
        imageRef = saved;
        dimensionNote = formatDimensionNote(resized) ?? "";
      }
    } catch (error) {
      // 预处理只是加速手段，任何失败都不能让看图工具本身不可用。
      ctx.logger?.warn?.(`image-describe: image preprocess failed (${String(error)}); using the original image`);
    }
  }
  const llm = ctx.get("llm");
  if (llm === void 0) throw new Error(`describe_image: llm service unavailable`);
  const messages = [{
    role: "user",
    content: [
      { type: "text", text: dimensionNote.length > 0 ? `${dimensionNote}\n\n${prompt}` : prompt },
      { type: "image", attachment: imageRef }
    ]
  }];
  return await streamText(llm, {
    provider: config.provider,
    model: config.model,
    messages,
    maxTokens: config.maxTokens,
    ...(signal === void 0 ? {} : { signal })
  });
}

export function apply(ctx, options = {}) {
  /** 配置文件路径：组合行配置优先，否则使用 harness 主目录默认值。 */
  const configPath = typeof options.configPath === "string" && options.configPath.trim().length > 0
    ? options.configPath.trim()
    : DEFAULT_CONFIG_PATH;

  // 首次以默认路径运行时，若用户还没有 image-describe.json，则从包内模板复制一份。
  // 显式传入自定义 configPath 时不自动创建，便于用户自行管理独立配置文件。
  if (configPath === DEFAULT_CONFIG_PATH) {
    try {
      if (installDefaultConfig(configPath)) {
        ctx.logger.info(`image-describe: created default config at ${configPath}; please edit it to set your vision model`);
      }
    } catch (error) {
      ctx.logger.warn(`image-describe: failed to install default config (${String(error)})`);
    }
  }

  // API 的 session.prompt 在消息进入 inbox 前就会检查 inputModalities；安装准入
  // 兼容层后，再由下面的 llm/stream 监听器执行真正的图片标记替换。
  const installAdmission = (scope) => installImageAdmissionShim(scope, configPath, scope.get("llm"));
  if (typeof ctx.inject === "function") ctx.inject(["llm"], installAdmission);
  else installAdmission(ctx);

  // --- 1. 面向纯文本目标模型的确定性标记替换 --------------------------------
  // llm/stream 链路是惰性的（生成器包裹生成器），因此本监听器同步返回一个异步
  // 生成器；能力检查在首次迭代时执行。快速路径通过 yield* 原样转发原始调用。
  ctx.on("llm/stream", (options, next) => (async function* () {
    try {
      if (options == null || !Array.isArray(options.messages) || options.messages.length === 0) {
        yield* next();
        return;
      }
      let config = null;
      try {
        config = loadConfig(ctx, configPath);
      } catch {
        config = null;
      }
      if (config === null) {
        // 未配置前处于休眠状态：图片直达 adapter 并响亮失败。
        yield* next();
        return;
      }
      // 绝不拦截描述调用本身。
      if (options.provider === config.provider && options.model === config.model) {
        yield* next();
        return;
      }
      const images = collectImageBlocks(options.messages);
      if (images.length === 0) {
        yield* next();
        return;
      }
      let supportsImage = false;
      try {
        const llm = ctx.get("llm");
        const info = llm === void 0 ? void 0 : await llm.resolveModelInfo(options.provider, options.model, options.signal);
        supportsImage = supportsImageInput(info);
      } catch {
        // 能力未知：标记替换是安全的选择（纯文本模型会在 adapter 处拒绝图片）。
      }
      if (supportsImage) {
        yield* next();
        return;
      }
      const messages = rewriteMessages(options.messages, (block) => ({ type: "text", text: markerText(block) }));
      const llm = ctx.get("llm");
      if (llm === void 0) {
        yield* next();
        return;
      }
      ctx.logger.info(`image-describe: replaced ${images.length} image block(s) with ${TOOL_NAME} markers for the "${options.provider}/${options.model}" request`);
      yield* llm.stream({ ...options, messages });
    } catch (error) {
      ctx.logger.warn(`image-describe: interceptor failed (${String(error)}); forwarding the original request`);
      yield* next();
    }
  })());

  // --- 2. 按步骤过滤工具集 ---------------------------------------------------
  // describe_image 工具仅当会话模型未声明图片输入（且已配置视觉模型）时才展示给
  // 会话。system-prompt/assemble 瀑布在每次模型调用前执行，因此工具集会跟随会话
  // 当前模型；所用的路由是会话最近一次请求头，回退到 agent 创建选项（新选择的
  // 模型自下一次装配起生效）。
  const capabilityCache = /* @__PURE__ */ new Map();
  const hideTool = (assembly) => {
    if (!Array.isArray(assembly.tools) || !assembly.tools.some((tool) => tool?.name === TOOL_NAME)) return assembly;
    return { ...assembly, tools: assembly.tools.filter((tool) => tool?.name !== TOOL_NAME) };
  };
  ctx.on("system-prompt/assemble", async (assembly, context, next) => {
    const transformed = await next();
    try {
      const agent = context?.agent;
      const session = agent?.session;
      const header = typeof session?.requestHeader === "function" ? session.requestHeader() : void 0;
      const route = header?.config ?? {
        provider: agent?.options?.provider,
        model: agent?.options?.model
      };
      if (typeof route?.provider !== "string" || route.provider.length === 0 ||
          typeof route?.model !== "string" || route.model.length === 0) return transformed;
      let config = null;
      try {
        config = loadConfig(ctx, configPath);
      } catch {
        config = null;
      }
      if (config === null) return hideTool(transformed); // 休眠：没有可支撑该工具的视觉模型
      const key = `${route.provider}/${route.model}`;
      let supportsImage = capabilityCache.get(key);
      if (supportsImage === void 0) {
        try {
          const llm = ctx.get("llm");
          const info = llm === void 0 ? void 0 : await llm.resolveModelInfo(route.provider, route.model, context.signal);
          supportsImage = supportsImageInput(info);
        } catch {
          supportsImage = false; // 能力未知：保留工具（标记替换保持一致）
        }
        capabilityCache.set(key, supportsImage);
      }
      return supportsImage ? hideTool(transformed) : transformed;
    } catch (error) {
      ctx.logger.warn(`image-describe: toolset filtering skipped (${String(error)})`);
      return transformed;
    }
  });

  // --- 3. describe_image 工具（全局注册；可见性由上面的过滤控制）--------------
  // tools 服务由宿主注册表提供，可能在插件 apply 之后才可用：同步 ctx.get("tools")
  // 会拿到 undefined 并导致工具永远缺失（拦截器却已注册，标记替换照常发生）。
  // 因此这里通过 ctx.inject(["tools"]) 等待服务出现后再注册。
  const registerTool = (scope) => {
    const tools = scope.get("tools");
    if (tools === void 0) return;
    tools.register({
      name: TOOL_NAME,
      description: TOOL_DESCRIPTION,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          attachment: {
            type: "string",
            description: "Image attachmentId (sha256:...) from an image marker seen in the current or loaded sessions."
          },
          path: {
            type: "string",
            description: "Local image file path (absolute, or relative to the session cwd). Read through the host fs service; supports png/jpeg/webp/gif."
          },
          instruction: {
            type: "string",
            description: "Optional precise instruction naming what to extract from the image (values, verbatim text, layout, ...). Omitted: a default description prompt is used."
          }
        },
        anyOf: [
          { required: ["attachment"] },
          { required: ["path"] }
        ]
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            text: { type: "string" }
          },
          required: ["text"]
        },
        render: (_args, value) => [{ type: "text", text: value.text }]
      },
      async execute(args, exec) {
        const attachment = typeof args.attachment === "string" ? args.attachment.trim() : "";
        const path = typeof args.path === "string" ? args.path.trim() : "";
        if ((attachment.length === 0) === (path.length === 0)) {
          throw new Error("describe_image: provide exactly one of attachment (attachmentId) or path (local image file)");
        }
        const config = loadConfig(ctx, configPath);
        if (config === null) {
          throw new Error(`describe_image: no vision model is configured; edit "${configPath}" and set vision.provider / vision.model`);
        }
        const ref = attachment.length > 0
          ? resolveAttachmentRef(exec.agent, attachment, ctx.get("sessions"))
          : await attachmentFromFile(ctx, path, { cwd: exec.agent?.session?.header?.cwd, signal: exec.signal });
        const prompt = typeof args.instruction === "string" && args.instruction.trim().length > 0
          ? args.instruction.trim()
          : config.prompt;
        const description = await describeAttachment(ctx, config, ref, prompt, exec.signal);
        if (description.length === 0) throw new Error("describe_image: the vision model returned an empty description");
        ctx.logger.info(`image-describe: describe_image described "${ref.attachmentId}" with "${config.provider}/${config.model}" (${description.length} chars)`);
        return { text: description };
      }
    });
  };
  if (typeof ctx.inject === "function") ctx.inject(["tools"], registerTool);
  else registerTool(ctx);
}
