/**
 * 图片缩放/重压缩核心：移植自 @earendil-works/pi-coding-agent 的图片处理方法
 * （image-resize-core / exif-orientation / photon 加载逻辑），按本插件只保留
 * Node.js 运行所需的必要部分。
 *
 * The MIT License (MIT)
 * Copyright (c) 2025 Mario Zechner
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

let photonPromise;

/** 懒加载 Photon WASM；不可用时返回 null，由调用方回退原图。 */
export function loadPhoton() {
  photonPromise ??= import("@silvia-odwyer/photon-node").catch(() => null);
  return photonPromise;
}

/** pi-coding-agent 的默认预算：base64 后 4.5MB，给 Anthropic 5MB 上限留余量。 */
const DEFAULT_MAX_BYTES = 4.5 * 1024 * 1024;

export const DEFAULT_IMAGE_RESIZE_OPTIONS = /* @__PURE__ */ Object.freeze({
  maxWidth: 2000,
  maxHeight: 2000,
  maxBytes: DEFAULT_MAX_BYTES,
  jpegQuality: 80
});

function encodeCandidate(buffer, mimeType) {
  const data = Buffer.from(buffer).toString("base64");
  return { data, encodedSize: Buffer.byteLength(data, "utf-8"), mimeType };
}

/** 在 PNG 与所有 JPEG 质量档中选 base64 字节数最小者。 */
function pickSmallest(candidates) {
  return candidates.reduce((best, candidate) => candidate.encodedSize < best.encodedSize ? candidate : best);
}

// --- EXIF 方向处理（与 pi-coding-agent 相同，先摆正再缩放） -------------------

function readOrientationFromTiff(bytes, tiffStart) {
  if (tiffStart + 8 > bytes.length) return 1;
  const byteOrder = (bytes[tiffStart] << 8) | bytes[tiffStart + 1];
  const le = byteOrder === 0x4949;
  const read16 = (pos) => {
    if (le) return bytes[pos] | (bytes[pos + 1] << 8);
    return (bytes[pos] << 8) | bytes[pos + 1];
  };
  const read32 = (pos) => {
    if (le) return bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 24);
    return ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
  };
  const ifdOffset = read32(tiffStart + 4);
  const ifdStart = tiffStart + ifdOffset;
  if (ifdStart + 2 > bytes.length) return 1;
  const entryCount = read16(ifdStart);
  for (let i = 0; i < entryCount; i++) {
    const entryPos = ifdStart + 2 + i * 12;
    if (entryPos + 12 > bytes.length) return 1;
    if (read16(entryPos) === 0x0112) {
      const value = read16(entryPos + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

function hasExifHeader(bytes, offset) {
  return bytes[offset] === 0x45 && bytes[offset + 1] === 0x78 && bytes[offset + 2] === 0x69 &&
    bytes[offset + 3] === 0x66 && bytes[offset + 4] === 0x00 && bytes[offset + 5] === 0x00;
}

function findJpegTiffOffset(bytes) {
  let offset = 2;
  while (offset < bytes.length - 1) {
    if (bytes[offset] !== 0xff) return -1;
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset++;
      continue;
    }
    if (marker === 0xe1) {
      if (offset + 4 >= bytes.length) return -1;
      const segmentStart = offset + 4;
      if (segmentStart + 6 > bytes.length) return -1;
      if (!hasExifHeader(bytes, segmentStart)) return -1;
      return segmentStart + 6;
    }
    if (offset + 4 > bytes.length) return -1;
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    offset += 2 + length;
  }
  return -1;
}

function findWebpTiffOffset(bytes) {
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkId = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
    const chunkSize = bytes[offset + 4] | (bytes[offset + 5] << 8) | (bytes[offset + 6] << 16) | (bytes[offset + 7] << 24);
    const dataStart = offset + 8;
    if (chunkId === "EXIF") {
      if (dataStart + chunkSize > bytes.length) return -1;
      const tiffStart = chunkSize >= 6 && hasExifHeader(bytes, dataStart) ? dataStart + 6 : dataStart;
      return tiffStart;
    }
    offset = dataStart + chunkSize + (chunkSize % 2);
  }
  return -1;
}

function getExifOrientation(bytes) {
  let tiffOffset = -1;
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    tiffOffset = findJpegTiffOffset(bytes);
  } else if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    tiffOffset = findWebpTiffOffset(bytes);
  }
  if (tiffOffset === -1) return 1;
  return readOrientationFromTiff(bytes, tiffOffset);
}

function rotate90(photon, image, dstIndex) {
  const w = image.get_width();
  const h = image.get_height();
  const src = image.get_raw_pixels();
  const dst = new Uint8Array(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const srcIdx = (y * w + x) * 4;
      const dstIdx = dstIndex(x, y, w, h) * 4;
      dst[dstIdx] = src[srcIdx];
      dst[dstIdx + 1] = src[srcIdx + 1];
      dst[dstIdx + 2] = src[srcIdx + 2];
      dst[dstIdx + 3] = src[srcIdx + 3];
    }
  }
  return new photon.PhotonImage(dst, h, w);
}

function applyExifOrientation(photon, image, originalBytes) {
  const orientation = getExifOrientation(originalBytes);
  if (orientation === 1) return image;
  switch (orientation) {
    case 2:
      photon.fliph(image);
      return image;
    case 3:
      photon.fliph(image);
      photon.flipv(image);
      return image;
    case 4:
      photon.flipv(image);
      return image;
    case 5: {
      const rotated = rotate90(photon, image, (x, y, _w, h) => x * h + (h - 1 - y));
      photon.fliph(rotated);
      return rotated;
    }
    case 6:
      return rotate90(photon, image, (x, y, _w, h) => x * h + (h - 1 - y));
    case 7: {
      const rotated = rotate90(photon, image, (x, y, w, h) => (w - 1 - x) * h + y);
      photon.fliph(rotated);
      return rotated;
    }
    case 8:
      return rotate90(photon, image, (x, y, w, h) => (w - 1 - x) * h + y);
    default:
      return image;
  }
}

// --- 与 pi-coding-agent 相同的缩放策略 ---------------------------------------
// 1. 已在尺寸与字节预算内：直接返回原图。
// 2. 缩到 maxWidth/maxHeight，PNG 与多档 JPEG 都编码，取最小者。
// 3. 仍超预算：按质量阶梯（jpegQuality, 85, 70, 55, 40）继续压。
// 4. 仍超预算：每次边长乘 0.75 缩小，并重复质量阶梯，直到 1x1。
// 5. 始终压不到预算内：返回 null，由调用方回退原图。

/**
 * @param {Uint8Array} inputBytes 原始编码字节
 * @param {string} mimeType 原始媒体类型（image/png、image/jpeg、image/webp、image/gif）
 * @param {object} [options] pi 兼容的缩放选项
 * @returns {Promise<object|null>} 处理结果；无法处理或压不到预算内时返回 null
 */
export async function resizeImageInProcess(inputBytes, mimeType, options) {
  const opts = { ...DEFAULT_IMAGE_RESIZE_OPTIONS, ...options };
  const inputBase64Size = Math.ceil(inputBytes.byteLength / 3) * 4;
  const photon = await loadPhoton();
  if (photon === null) return null;
  let image;
  try {
    const rawImage = photon.PhotonImage.new_from_byteslice(inputBytes);
    image = applyExifOrientation(photon, rawImage, inputBytes);
    if (image !== rawImage) rawImage.free();
    const originalWidth = image.get_width();
    const originalHeight = image.get_height();
    const format = mimeType.split("/")[1] ?? "png";

    if (originalWidth <= opts.maxWidth && originalHeight <= opts.maxHeight && inputBase64Size < opts.maxBytes) {
      return {
        data: Buffer.from(inputBytes).toString("base64"),
        mimeType: mimeType || `image/${format}`,
        originalWidth,
        originalHeight,
        width: originalWidth,
        height: originalHeight,
        wasResized: false
      };
    }

    let targetWidth = originalWidth;
    let targetHeight = originalHeight;
    if (targetWidth > opts.maxWidth) {
      targetHeight = Math.round((targetHeight * opts.maxWidth) / targetWidth);
      targetWidth = opts.maxWidth;
    }
    if (targetHeight > opts.maxHeight) {
      targetWidth = Math.round((targetWidth * opts.maxHeight) / targetHeight);
      targetHeight = opts.maxHeight;
    }

    function tryEncodings(width, height, jpegQualities) {
      const resized = photon.resize(image, width, height, photon.SamplingFilter.Lanczos3);
      try {
        const candidates = [encodeCandidate(resized.get_bytes(), "image/png")];
        for (const quality of jpegQualities) {
          candidates.push(encodeCandidate(resized.get_bytes_jpeg(quality), "image/jpeg"));
        }
        return candidates;
      } finally {
        resized.free();
      }
    }

    const qualitySteps = Array.from(new Set([opts.jpegQuality, 85, 70, 55, 40]));
    let currentWidth = targetWidth;
    let currentHeight = targetHeight;
    while (true) {
      const candidate = pickSmallest(tryEncodings(currentWidth, currentHeight, qualitySteps));
      if (candidate.encodedSize < opts.maxBytes) {
        return {
          data: candidate.data,
          mimeType: candidate.mimeType,
          originalWidth,
          originalHeight,
          width: currentWidth,
          height: currentHeight,
          wasResized: true
        };
      }
      if (currentWidth === 1 && currentHeight === 1) break;
      const nextWidth = currentWidth === 1 ? 1 : Math.max(1, Math.floor(currentWidth * 0.75));
      const nextHeight = currentHeight === 1 ? 1 : Math.max(1, Math.floor(currentHeight * 0.75));
      if (nextWidth === currentWidth && nextHeight === currentHeight) break;
      currentWidth = nextWidth;
      currentHeight = nextHeight;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (image) image.free();
  }
}
