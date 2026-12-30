"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 轮询一个只读 JSON 接口（标签页可见时才发请求）。
 *
 * 底栏三处轮询（开发服务、定时任务、后台命令）共用这一份：
 *
 * - **引用稳定**：内容没变时把上一个对象原样返回。以前每 4~6 秒 `setData(新对象)`，
 *   下游组件即使一行都没变也会重渲染。
 * - **不重复请求**：回到前台与定时器撞在一起时共用同一次 in-flight 请求。
 * - **旧响应不覆盖新状态**：每次请求带序号，慢响应晚到时丢弃。
 */
const MAX_POLLED_CACHE_ENTRIES = 32;

interface PolledCacheEntry {
  data: object;
  etag?: string;
  fetchedAt: number;
  /** 跨实例单调递增的请求序号：旧请求的迟到响应绝不能覆盖新请求写入的缓存。 */
  seq: number;
}

const polledJsonCache = new Map<string, PolledCacheEntry>();
const polledUrlSeq = new Map<string, number>();

function nextPolledUrlSeq(url: string): number {
  const next = (polledUrlSeq.get(url) ?? 0) + 1;
  polledUrlSeq.set(url, next);
  return next;
}

function readPolledCache<T extends object>(url: string | null): { data: T; fetchedAt: number; etag?: string } | null {
  if (!url) return null;
  const entry = polledJsonCache.get(url);
  return entry ? { data: entry.data as T, fetchedAt: entry.fetchedAt, etag: entry.etag } : null;
}

function writePolledCache(url: string, data: object, seq: number, etag?: string): void {
  const existing = polledJsonCache.get(url);
  if (existing && seq < existing.seq) return;
  const stableData = existing && sameJson(existing.data, data) ? existing.data : data;
  polledJsonCache.delete(url);
  polledJsonCache.set(url, { data: stableData, fetchedAt: Date.now(), seq, etag });
  while (polledJsonCache.size > MAX_POLLED_CACHE_ENTRIES) {
    const oldest = polledJsonCache.keys().next().value;
    if (oldest === undefined) break;
    polledJsonCache.delete(oldest);
  }
}

/** 供测试清理跨用例残留的模块级轮询缓存。 */
export function resetPolledJsonCacheForTests(): void {
  polledJsonCache.clear();
  polledUrlSeq.clear();
}

export function usePolledJson<T extends object>(url: string | null, intervalMs: number | ((data: T | null) => number), autoPoll = true) {
  const [data, setData] = useState<T | null>(() => readPolledCache<T>(url)?.data ?? null);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);
  const mountedRef = useRef(true);
  const abortControllerRef = useRef<AbortController | null>(null);
  // 当前接口地址：换项目会换 URL，旧请求（含操作后的那次 refresh）回来时必须认得出。
  const urlRef = useRef(url);
  urlRef.current = url;
  // 间隔可以按当前状态算（有服务正在启动/命令还在跑时快一些）：放进 ref 读最新值，
  // 免得每次改快慢都重启轮询、连带多发一次请求。
  const delayRef = useRef(intervalMs);
  delayRef.current = intervalMs;
  const nextDelay = useCallback(() => {
    const value = delayRef.current;
    return typeof value === "function" ? value(readPolledCache<T>(urlRef.current)?.data ?? null) : value;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    // 已经换了项目/接口或组件已卸载：旧请求直接放弃，不发请求也不写缓存。
    if (!url || urlRef.current !== url || !mountedRef.current) return;
    const requestedUrl = url;
    const request = ++requestRef.current;
    const urlSeq = nextPolledUrlSeq(requestedUrl);
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const isCurrent = () => (
      mountedRef.current
      && !controller.signal.aborted
      && request === requestRef.current
      && urlRef.current === requestedUrl
    );
    try {
      const cached = readPolledCache<T>(requestedUrl);
      const response = await fetch(requestedUrl, {
        cache: "no-store",
        signal: controller.signal,
        ...(cached?.etag ? { headers: { "If-None-Match": cached.etag } } : {}),
      });
      // 304 没有 JSON 正文，必须复用发起请求时对应的缓存，不能把它当成读取失败。
      const next = response.status === 304 && cached
        ? cached.data as T & { error?: string }
        : await response.json() as T & { error?: string };
      if (!isCurrent()) return;
      if ((response.status !== 304 && !response.ok) || next.error) throw new Error(next.error ?? `HTTP ${response.status}`);
      writePolledCache(requestedUrl, next, urlSeq, response.status === 304 ? cached?.etag : response.headers?.get("ETag") ?? undefined);
      setData((current) => (sameJson(current, next) ? current : next));
      setError(null);
    } catch (cause) {
      // 请求序号、挂载状态与当前 URL 都要对得上：已卸载或换 URL 的迟到异常一律忽略。
      if (isCurrent()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (abortControllerRef.current === controller) abortControllerRef.current = null;
    }
  }, [url]);

  useEffect(() => {
    setData(readPolledCache<T>(url)?.data ?? null);
    setError(null);
    // 换接口后，旧请求的结果已经没有意义，立即中止并推进序号。
    requestRef.current += 1;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
  }, [url]);

  useEffect(() => {
    // 只延后自动轮询，保留缓存和工具完成、用户操作触发的显式 refresh。
    if (!url || !autoPoll) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    let inFlight: Promise<void> | null = null;
    const load = (): Promise<void> => {
      // 回前台与定时器可能同时到点：等这一次的结果，不再多发一个请求。
      if (inFlight) return inFlight;
      if (abortControllerRef.current) return Promise.resolve();
      inFlight = refresh().finally(() => { inFlight = null; });
      return inFlight;
    };
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState === "visible") await load();
      if (!stopped) timer = setTimeout(tick, nextDelay());
    };
    // 同项目切换会话重挂载时，若当前周期内刚拉取过则沿用缓存，等剩余间隔后再轮询，
    // 避免切换瞬间与 /context 争抢连接。
    const cached = readPolledCache<T>(url);
    const initialDelay = cached ? Math.max(0, nextDelay() - (Date.now() - cached.fetchedAt)) : 0;
    if (cached && initialDelay > 0) {
      // 延后启动期间，另一面板可能刚为同一个项目取到了新快照。
      setData(cached.data);
      timer = setTimeout(tick, initialDelay);
    } else {
      void tick();
    }
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [autoPoll, nextDelay, refresh, url]);

  return { data, error, refresh, setData, setError };
}

/** 结构与内容都没变时让调用方继续用旧对象：轮询拿到的多是重复快照。 */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    // 循环结构之类没法比较的内容，保守当作有变化。
    return false;
  }
}
