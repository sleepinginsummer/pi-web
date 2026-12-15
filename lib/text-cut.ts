/**
 * 按 UTF-16 码元预算（调用方计入的 `String.length`）截取展示文本，且绝不拆开代理对：
 * 截到 emoji 中间会显示为孤立的半个字符（U+FFFD）。浏览器端可安全导入。
 */

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * `text.slice(start, end)`：任一端落在代理对中间时向内收窄一个码元，
 * 切点处的字符整个丢弃，结果绝不比普通 slice 更长。负数 `start` 仍按从开头算。
 */
export function sliceText(text: string, start: number, end = text.length): string {
  let from = Math.max(0, start);
  let to = Math.min(text.length, end);
  if (from > 0 && from < text.length && isLowSurrogate(text.charCodeAt(from)) && isHighSurrogate(text.charCodeAt(from - 1))) from += 1;
  if (to > 0 && to < text.length && isHighSurrogate(text.charCodeAt(to - 1)) && isLowSurrogate(text.charCodeAt(to))) to -= 1;
  return from < to ? text.slice(from, to) : "";
}

/** 把 `text` 缩短到最多 `max` 个码元；发生截断时末位为省略号。 */
export function shortenText(text: string, max: number): string {
  return text.length <= max ? text : `${sliceText(text, 0, max - 1)}…`;
}
