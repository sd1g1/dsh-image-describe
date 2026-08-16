# dsh-image-describe

DeepSeek Harness 宿主插件：让不支持图片输入（纯文本）的主模型也能通过 `describe_image` 工具“看图”。

## 安装

```bash
npx @deepseek-ai/dsh plugin --profile web add github:sd1g1/dsh-image-describe
```

## 配置

首次启动会自动创建 `~/.dsh/image-describe.json`（路径遵循 `$DSH_HOME`）。模板把 `vision.provider` / `vision.model` 留空，此时插件休眠，不影响正常请求；填写视觉模型后保存即热生效，无需重启：

```json
{
  "vision": { "provider": "my-vision-provider", "model": "vision-model" },
  "prompt": "请详细描述这张图片的内容",
  "maxTokens": 1500
}
```

- `vision.provider` / `vision.model`：必填；留空 = 休眠
- `prompt`：可选，默认兜底指令
- `maxTokens`：可选，默认 1500

## 验证

给纯文本模型发送一张图片：请求会被替换为 `attachmentId` 标记，模型可调用 `describe_image` 获取图片描述。也可以直接编辑配置为不存在的模型，观察日志/工具错误来确认插件已挂载。

## 卸载

```bash
npx @deepseek-ai/dsh plugin --profile web remove @local/dsh-image-describe
```
