// dsh-image-describe —— 为纯文本模型提供图片描述（DeepSeek Harness 宿主插件）。
//
// 设计思路：视觉能力是主模型**显式调用**的一个工具，而不是悄悄改写请求的隐藏管道。
//
// 1. 标记替换（确定性、零 LLM 调用）：当请求的目标模型不支持图片输入、且消息中
//    带有图片块时，每个图片块被替换成一段简短文本标记，标记中带有图片的
//    attachmentId，并提示使用 describe_image 工具。不做这个替换，adapter 会直接
//    拒绝请求。
// 2. describe_image 工具，仅在需要时加载：全局注册，但 system-prompt/assemble
//    瀑布会在会话模型声明支持图片输入时，把该工具从会话的工具集中移除。主模型
//    以 `attachment`（标记中的 id）和它自己的 `instruction` 调用该工具——由模型
//    自己决定需要从图片中获取哪些信息，并写出精确的指令。工具把"图片 + 指令"
//    流式发送给配置的视觉模型，返回纯文本描述，作为普通工具结果供主模型阅读。
//
// 这是官方 read_image 工具的自然互补：read_image 拒绝在纯文本路由上运行（图片
// 输入门禁），describe_image 正是为这类路由而生，返回文本而非图片块。
//
// 配置——插件拥有独立配置文件，通过 mtime 缓存热重载（保存后下一次步骤/工具
// 调用即生效）。推荐使用纯 JSON（JSONC 注释也可容忍，但编辑器可能会在 .json
// 文件中标错注释）：
//
//   $DSH_HOME/image-describe.json
//   {
//     "vision": { "provider": "my-vision-provider", "model": "vision-model" },
//     "prompt": "...",
//     "maxTokens": 1500
//   }
//
// 文件不存在时插件处于休眠状态（不做标记替换、工具隐藏，调用时报出清晰错误）。
// 组合行可通过 `config: { configPath: "..." }` 指向其他文件。
//
// 除本包与 Node 内置模块外不引入任何依赖：其余一切均通过 Cordis 服务读取。

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const name = "image-describe";

export const DEFAULT_MAX_TOKENS = 1500;

/** 默认专用配置文件：`<harness home>/image-describe.json`。 */
export const DEFAULT_CONFIG_PATH = join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "image-describe.json");

/** 专用配置文件按路径的 mtime 缓存。 */
const fileCache = /* @__PURE__ */ new Map();

const DEFAULT_PROMPT = "请详细描述这张图片的内容：包括其中的文字（请原文引用）、主要对象、布局、颜色与氛围，以及任何可能对后续问题有用的细节。如果图片中有代码、表格或公式，请完整准确地转录。";

const TOOL_NAME = "describe_image";

const TOOL_DESCRIPTION = "通过配置的视觉模型描述一张图片的内容，以文本形式返回。适用于当前模型不支持图片输入的情况（read_image 在纯文本模型上不可用）。attachment: 图片的 attachmentId（形如 sha256:...，来自消息中的图片标记）。instruction: 可选，请写明你需要从图片中提取哪些具体信息（例如具体数值、原文文字、关键对象、布局），描述将严格按此指令生成；不提供时使用默认描述指令。";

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
  const provider = vision?.["provider"];
  const model = vision?.["model"];
  if (typeof provider !== "string" || provider.length === 0) return null;
  if (typeof model !== "string" || model.length === 0) return null;
  const prompt = section["prompt"];
  const maxTokens = section["maxTokens"];
  return {
    provider,
    model,
    prompt: typeof prompt === "string" && prompt.length > 0 ? prompt : DEFAULT_PROMPT,
    maxTokens: Number.isSafeInteger(maxTokens) && maxTokens > 0 ? maxTokens : DEFAULT_MAX_TOKENS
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
 * 持久引用（含 readImage 所需的已验证元数据）在会话的派生消息中查找。
 * 完整的引用对象则原样接受。
 */
export function resolveAttachmentRef(agent, value) {
  if (value != null && typeof value === "object") {
    if (typeof value.attachmentId === "string" && value.attachmentId.length > 0) return value;
    throw new Error(`describe_image: invalid attachment reference: missing attachmentId`);
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`describe_image: attachment must be an attachmentId string (sha256:...) or a reference object`);
  }
  const session = agent?.session;
  const messages = typeof session?.deriveMessages === "function" ? session.deriveMessages() : [];
  for (const message of messages) {
    for (const block of collectImageBlocks([message])) {
      if (block.attachment?.attachmentId === value) return block.attachment;
    }
  }
  throw new Error(`describe_image: no image with attachmentId "${value}" was found in the current session; the image may be too old or belong to another session`);
}

/**
 * 读取附件字节，连同指令一起流式发送给配置的视觉模型；返回描述文本。
 */
export async function describeAttachment(ctx, config, ref, prompt, signal) {
  const attachments = ctx.get("attachments");
  if (attachments === void 0) throw new Error(`describe_image: no attachment service is mounted`);
  await attachments.readImage(ref, signal); // 先校验字节与元数据，再消耗一次模型调用
  const llm = ctx.get("llm");
  if (llm === void 0) throw new Error(`describe_image: llm service unavailable`);
  const messages = [{
    role: "user",
    content: [
      { type: "text", text: prompt },
      { type: "image", attachment: ref }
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
  const configPath = typeof options.configPath === "string" && options.configPath.length > 0
    ? options.configPath
    : DEFAULT_CONFIG_PATH;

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
            description: "Image attachmentId (sha256:...) from the image marker in the conversation."
          },
          instruction: {
            type: "string",
            description: "Optional precise instruction naming what to extract from the image (values, verbatim text, layout, ...). Omitted: a default description prompt is used."
          }
        },
        required: ["attachment"]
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
        if (typeof args.attachment !== "string" || args.attachment.trim().length === 0) {
          throw new Error("describe_image: attachment must be a non-empty attachmentId string");
        }
        const config = loadConfig(ctx, configPath);
        if (config === null) {
          throw new Error(`describe_image: no vision model is configured; create "${configPath}" (see ~/.dsh/image-describe.example.json)`);
        }
        const ref = resolveAttachmentRef(exec.agent, args.attachment);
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
