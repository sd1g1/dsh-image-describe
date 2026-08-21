/**
 * 独立 worker 入口：在 Node Worker 线程中执行 Photon 的同步 WASM 解码/缩放/编码，
 * 避免大图处理阻塞宿主事件循环（与 pi-coding-agent 的做法一致）。
 */

import { parentPort } from "node:worker_threads";
import { resizeImageInProcess } from "./image-resize-core.js";

function isResizeImageWorkerRequest(value) {
  if (value === null || typeof value !== "object") return false;
  const record = /** @type {Record<string, unknown>} */ (value);
  return record.inputBytes instanceof Uint8Array && typeof record.mimeType === "string";
}

const port = parentPort;
if (port === null) {
  throw new Error("image resize worker requires parentPort");
}
port.once("message", (message) => {
  void (async () => {
    try {
      if (!isResizeImageWorkerRequest(message)) throw new Error("Invalid image resize worker request");
      const result = await resizeImageInProcess(
        /** @type {Uint8Array} */ (message.inputBytes),
        /** @type {string} */ (message.mimeType),
        /** @type {object|undefined} */ (message.options)
      );
      port.postMessage({ result });
    } catch (error) {
      port.postMessage({ error: error instanceof Error ? error.message : String(error) });
    }
  })();
});
