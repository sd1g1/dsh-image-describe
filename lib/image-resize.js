/**
 * pi-coding-agent 同款图片处理入口：优先在 worker 线程处理，worker 不可用时
 * 回退到当前进程；返回 null 表示无法处理（调用方应使用原图）。
 */

import { Worker } from "node:worker_threads";
import { resizeImageInProcess } from "./image-resize-core.js";

export { DEFAULT_IMAGE_RESIZE_OPTIONS, resizeImageInProcess } from "./image-resize-core.js";

function toTransferableBytes(input) {
  // 转移会 detach 原 buffer，因此复制一份交给 worker，调用方字节保持不变。
  return new Uint8Array(input);
}

function isResizeImageWorkerResponse(value) {
  return value !== null && typeof value === "object";
}

function createResizeWorker(workerSpecifier) {
  return new Worker(workerSpecifier);
}

async function resizeImageInWorker(workerSpecifier, inputBytes, mimeType, options) {
  const worker = createResizeWorker(workerSpecifier);
  try {
    const inputBytesForWorker = toTransferableBytes(inputBytes);
    return await new Promise((resolve, reject) => {
      let settled = false;
      const settle = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      worker.once("message", (message) => {
        if (!isResizeImageWorkerResponse(message)) {
          fail(new Error("Invalid image resize worker response"));
          return;
        }
        if (message.error) {
          fail(new Error(message.error));
          return;
        }
        settle(message.result ?? null);
      });
      worker.once("error", fail);
      worker.once("exit", (code) => {
        if (!settled) fail(new Error(`Image resize worker exited with code ${code}`));
      });
      worker.postMessage({ inputBytes: inputBytesForWorker, mimeType, options }, [inputBytesForWorker.buffer]);
    });
  } finally {
    void worker.terminate().catch(() => undefined);
  }
}

/**
 * 按 pi-coding-agent 的策略缩放/重压缩图片。
 * @param {Uint8Array} inputBytes 原始编码字节
 * @param {string} mimeType 原始媒体类型
 * @param {object} [options] 缩放选项；默认 2000x2000 / base64 4.5MB / JPEG q80
 * @returns {Promise<object|null>} 处理结果；不可用时返回 null
 */
export async function resizeImage(inputBytes, mimeType, options) {
  try {
    return await resizeImageInWorker(new URL("./image-resize-worker.js", import.meta.url), inputBytes, mimeType, options);
  } catch {
    return resizeImageInProcess(inputBytes, mimeType, options);
  }
}

/**
 * 缩放发生时给出坐标映射提示（与 pi-coding-agent 的文案一致），
 * 让模型描述像素坐标时仍能映射回原图。
 */
export function formatDimensionNote(result) {
  if (!result?.wasResized) return undefined;
  const scale = result.originalWidth / result.width;
  return `[Image: original ${result.originalWidth}x${result.originalHeight}, displayed at ${result.width}x${result.height}. Multiply coordinates by ${scale.toFixed(2)} to map to original image.]`;
}
