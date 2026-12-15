import { createHash } from "crypto";

/**
 * 在文件查看器内原地编辑一个已有文本文件（ADR 0009）。
 * 只有字节经过 textarea 字符串往返后仍能原样写回的文本文件才可编辑：
 * UTF-8（BOM 原样保留），且换行符只有一种；保存时按其原有 BOM 与换行写回。
 * 这里的逻辑保持纯函数，供读取路由与保存路由共用。
 */

/** 查看器展示完整文本文件但不提供编辑的原因。 */
export type TextEditBlockReason = "size" | "encoding" | "lineEndings" | "access";

export type TextEditInfo =
  | { editable: true; sha256: string }
  | { editable: false; reason: TextEditBlockReason };

/** 保存请求体的 JSON 字节上限。 */
export const MAX_TEXT_EDIT_REQUEST_BYTES = 4 * 1024 * 1024;

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function hasUtf8Bom(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

function hasUtf16Bom(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));
}

interface LineBreaks {
  crlf: number;
  lf: number;
  cr: number;
}

function countLineBreaks(bytes: Uint8Array): LineBreaks {
  const counts: LineBreaks = { crlf: 0, lf: 0, cr: 0 };
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index];
    if (byte === 0x0d) {
      if (bytes[index + 1] === 0x0a) {
        counts.crlf++;
        index++;
      } else {
        counts.cr++;
      }
    } else if (byte === 0x0a) {
      counts.lf++;
    }
  }
  return counts;
}

/**
 * 文件字节能否经编辑原样往返：合法 UTF-8，且换行全部为 LF 或全部为 CRLF
 * （textarea 的值始终用 LF，保存时只能写回一种风格）。孤立 CR 视为混用。
 */
export function textEditBlock(bytes: Uint8Array): "encoding" | "lineEndings" | null {
  if (hasUtf16Bom(bytes)) return "encoding";
  const body = hasUtf8Bom(bytes) ? bytes.subarray(3) : bytes;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return "encoding";
  }
  const breaks = countLineBreaks(body);
  if (breaks.cr > 0 || (breaks.crlf > 0 && breaks.lf > 0)) return "lineEndings";
  return null;
}

/** 完整文件读取返回给查看器的编辑信息。 */
export function textEditInfo(bytes: Uint8Array): TextEditInfo {
  const reason = textEditBlock(bytes);
  return reason ? { editable: false, reason } : { editable: true, sha256: sha256Hex(bytes) };
}

export class TextEditError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * 依据磁盘上的 `current` 字节把编辑后的 `text` 编码成待写字节；
 * 调用方已核对其哈希等于编辑器起始的 `base`。BOM 与换行风格由当前文件决定，
 * 因此编辑器内容不需要携带它们。
 */
export function encodeEditedText(text: string, current: Uint8Array): Buffer {
  if (text.includes("\r")) throw new TextEditError(400, "Text must use LF line breaks");
  const block = textEditBlock(current);
  if (block) throw new TextEditError(409, "The file can no longer be edited here");
  const body = hasUtf8Bom(current) ? current.subarray(3) : current;
  const crlf = countLineBreaks(body).crlf > 0;
  const encoded = Buffer.from(crlf ? text.replace(/\n/g, "\r\n") : text, "utf8");
  return hasUtf8Bom(current) ? Buffer.concat([UTF8_BOM, encoded]) : encoded;
}
