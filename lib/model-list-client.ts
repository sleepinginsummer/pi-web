import { parseModelsData, type ModelsDataParseResult } from "./model-data-schema";
import type { ModelEntry, SelectedModel } from "./model-types";

// 仅供选择器预览。创建会话、Fast 和思考档位都使用本次校验后的数据。
export interface ModelListPreview {
  names: Record<string, string>;
  list: ModelEntry[];
  defaultModel: SelectedModel | null;
  isScoped: boolean;
}

function projectCatalog(parsed: ModelsDataParseResult) {
  const { models: names, modelList: list, defaultModel, isScoped } = parsed.data;
  const displayModel = list.find(m => m.provider === defaultModel?.provider && m.id === defaultModel.modelId) ?? list[0];
  const preview: ModelListPreview = {
    names, list, isScoped: isScoped === true,
    defaultModel: displayModel ? { provider: displayModel.provider, modelId: displayModel.id } : null,
  };
  return { parsed, displayModel, preview };
}

const previews = new Map<string, { value: ModelListPreview; expires: number }>();
const pending = new Map<string, {
  controller: AbortController;
  promise: Promise<ReturnType<typeof projectCatalog>>;
  consumers: number;
}>();

export function transientModelFailure(error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  return status === undefined || status >= 500 || status === 408 || status === 429;
}

export function requestModelList(
  cwd: string, refreshKey: number, force: boolean, signal: AbortSignal | undefined,
  fetchData: (cwd: string, signal: AbortSignal) => Promise<unknown>,
) {
  signal?.throwIfAborted();
  const key = JSON.stringify([refreshKey, cwd]);
  if (force) previews.delete(key);
  const cached = previews.get(key);
  const preview = cached && cached.expires > Date.now() ? cached.value : null;
  let request = force ? undefined : pending.get(key);
  if (!request) {
    const controller = new AbortController();
    const current = () => pending.get(key)?.controller === controller;
    const promise = fetchData(cwd, controller.signal).then(parseModelsData).then(parsed => {
      controller.signal.throwIfAborted();
      const catalog = projectCatalog(parsed);
      if (current() && typeof window !== "undefined") {
        previews.delete(key);
        if (!parsed.data.modelError) {
          previews.set(key, { value: catalog.preview, expires: Date.now() + 30_000 });
          if (previews.size > 16) previews.delete(previews.keys().next().value!);
        }
      }
      return catalog;
    }).catch(error => {
      if (current() && !transientModelFailure(error)) previews.delete(key);
      throw error;
    }).finally(() => {
      if (current()) pending.delete(key);
    });
    request = { controller, promise, consumers: 0 };
    pending.set(key, request);
  }
  const shared = request;
  shared.consumers++;
  const promise = new Promise<ReturnType<typeof projectCatalog>>((resolve, reject) => {
    const abort = () => {
      if (--shared.consumers === 0) {
        if (pending.get(key) === shared) pending.delete(key);
        shared.controller.abort();
      }
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    shared.promise.then(resolve, reject).finally(() => signal?.removeEventListener("abort", abort));
  });
  return { preview, promise };
}
