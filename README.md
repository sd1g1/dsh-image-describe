# dsh-image-describe

[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

DeepSeek Harness 宿主插件：让**不支持图片输入（纯文本）的主模型也能"看图"**。
视觉能力是一个主模型**显式调用的工具**（`describe_image`），而不是偷偷改写请求的隐藏管道。

> 本插件按**源码分发**，不发布到 npm：它以 DSH 扩展目录（`~/.dsh/extensions/`）的方式
> 安装使用，需要运行在 [DeepSeek Harness](https://github.com/deepseek-ai) 宿主中
> （依赖宿主提供的 `llm`、`attachments`、`tools`、`session` 等服务）。

## 工作原理

1. **图片准入与标记替换**（确定性、零 LLM 调用）：宿主会在消息进入 agent
   inbox 之前检查目标模型是否明确不支持 image 输入；配置视觉回退后，插件只
   在准入副本中移除这个明确的负能力，不伪造模型支持图片。随后的模型调用中，
   每个图片块被替换成一段简短文本标记，标明图片的 `attachmentId` 并提示使用
   `describe_image` 工具。不做这个替换，adapter 会直接拒绝请求。

2. **`describe_image` 工具，按需加载**：工具全局注册（执行机制始终可用），但
   `system-prompt/assemble` 瀑布（每次模型调用前都会执行）会在**当前会话模型
   声明了 image 输入时把它从工具集中移除**。因此：
   - 支持图片的模型看不到它（直接用原生 `read_image` 即可）；
   - 纯文本模型能看到它，并由主模型自己决定何时调用：`attachment` 传标记里的
     attachmentId，`instruction` 由主模型自己写——它自己最清楚需要从图中提取
     什么（具体数值、原文文字、关键对象、布局等）；
   - 工具校验图片字节后，把"指令 + 图片"发给配置的视觉模型，返回描述文本，
     作为普通工具结果进入对话，主模型照常阅读并继续推理。

这与官方 `read_image` 天然互补：`read_image` 要求模型支持图片输入（纯文本路由
上会被门禁拒绝），`describe_image` 返回文本，专为这类路由而生。

工具集过滤使用的路由是**会话最近一次请求头**（`session.requestHeader()?.config`，
首次请求前回退到 agent 创建选项），所以会话中切换模型后，工具集会从下一个装配
步骤起跟随新模型。能力查询按 `provider/model` 缓存，每步装配只查一次。子代理
同样适用（根作用域监听，按子代理自己的模型判断）。

### 透明性说明

- 为使宿主准入预检放行可回退的请求，插件会**包裹宿主 `llm.resolveModelInfo`**：
  仅在配置了视觉回退、且目标模型明确声明不支持 image 时，从返回副本中移除这个
  负能力；不伪造 image 能力，也不改变 adapter 的真实元数据，休眠时完全不介入。
- 重写后的请求是全新的手建调用，循环的只读可重建性不变量照常只校验原始循环请求；
  工具内部的视觉调用指向配置的视觉模型，永远不会被拦截器再次处理。

## 前置条件

- [DeepSeek Harness](https://github.com/deepseek-ai) 宿主（Cordis 运行时）。
- 一个**支持图片输入**的视觉模型（任意 provider，如自建或第三方服务），用于执行
  描述任务。

## 安装（作为 dsh bundle）

本插件是 **dsh profile bundle**：包内 `cordis.patch.yml` 声明自己的运行时行，
由 profile 的 `dsh.profile.bundles` 列表作为补丁层加载（与官方
`@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app` 同构）。

```bash
# 1. 克隆到 DSH 扩展目录（目录名即插件名）
git clone https://github.com/sd1g1/dsh-image-describe.git \
  ~/.dsh/extensions/dsh-image-describe
```

```bash
# 2. 在 profile manifest（~/.dsh/profiles/<name>/package.json）中挂载：
#    dependencies 加一行（link 到扩展目录，@local 是 DSH 本地 link 命名空间）：
#      "@local/dsh-image-describe": "link:/home/<user>/.dsh/extensions/dsh-image-describe"
#    dsh.profile.bundles 加一项：
#      "@local/dsh-image-describe"
```

```bash
# 3. 在 profile 目录安装依赖并重启宿主
cd ~/.dsh/profiles/<name> && pnpm install
```

插件默认处于**休眠**状态，直到你创建了配置文件（见下），因此未配置时不影响
任何请求。

## 配置

插件使用**独立配置文件**（唯一配置来源，不回退 settings.yaml），模板见仓库内的
[`image-describe.example.json`](image-describe.example.json)。复制为
`~/.dsh/image-describe.json` 并填入你自己的视觉模型即可启用：

```bash
cp image-describe.example.json ~/.dsh/image-describe.json
# 然后编辑 ~/.dsh/image-describe.json，把 provider/model 换成你的视觉模型
```

```json
{
  "vision": { "provider": "my-vision-provider", "model": "vision-model" },
  "prompt": "请详细描述这张图片的内容",
  "maxTokens": 1500
}
```

- `vision.provider` / `vision.model` —— 负责描述图片的视觉模型（必填；缺失时
  视为未配置，插件休眠）。请换成你环境中**确实支持图片输入**的模型。
- `prompt` —— 可选。主模型调用工具时未提供 `instruction` 参数时的兜底描述指令
  （默认有一条通用中文提示词）。
- `maxTokens` —— 可选。每次描述调用的输出上限（默认 1500）。

配置文件为**纯 JSON**（无需注释；插件也容忍 JSONC 注释，但编辑器可能在 .json
文件上标错，建议保持纯 JSON）。

文件按 mtime 缓存读取：**保存即热生效，无需重启**；文件存在 = 启用，删除 =
休眠。配置文件损坏或不可读时警告一次并保持休眠，修复后自动恢复。也可在插件行
上用 `config: { configPath: "..." }` 指向其他位置（注意：配置文件**不要提交进
git 仓库**，它包含你的个人模型路由）。

### 隐私提示

启用后，凡是主模型决定调用 `describe_image` 的图片，其**原始字节会发送给你配置
的视觉模型**（可能是第三方服务）。请确保你使用该插件时上传的图片允许发送给该
模型。官方 `read_image` 路径不受影响。

## 失败行为

- 附件在当前会话中找不到（太旧，或属于其他会话）→ 工具报错并说明原因，主模型
  能看到错误文本。
- 视觉模型未配置 / 不可解析 / 调用失败 → 工具报错，主模型看到错误文本后自行
  决定下一步。
- 标记替换本身失败 → 原请求原样转发，绝不中断。

## 说明

- 标记替换按请求、确定性执行：同一轮内每一步都从同一批图片块重新生成标记，
  无额外成本。
- 描述文本（工具结果）和其他工具结果一样留在对话里，可被压缩保留、在历史中
  可见。

## 开发

插件除 Node 内置模块外**零第三方依赖**：其余一切（`llm`、`attachments`、
`tools`、`session`）均通过 Cordis 服务读取。

```bash
npm test          # 运行 node --test 单元测试（零第三方依赖）
```

- `lib/index.js` —— 插件与纯函数（`markerText`、`collectImageBlocks`、
  `rewriteMessages`、`parseConfigSection`、`stripJsonComments`、`loadConfig`、
  `resolveAttachmentRef`、`describeAttachment`、`streamText`，均导出供测试）
- `cordis.patch.yml` —— dsh bundle 补丁层（`dsh.bundle.patch` 声明，安装
  `image-describe` 运行时行）
- `test/image-describe.test.js` —— `node --test` 单元测试
- `image-describe.example.json` —— 配置模板（纯 JSON）

## 许可证

[MIT](LICENSE)
