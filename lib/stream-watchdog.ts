/**
 * 会话事件流的存活判定。
 *
 * 服务端每条长连接都按 `AGENT_EVENT_HEARTBEAT_MS`（30 秒）发心跳帧，所以「页面以为还连着、
 * 实际早就没有数据」是唯一能发现半开连接（休眠、掉过的 NAT 表项、被代理悄悄丢掉的那条）
 * 的信号：这类断流不会触发 onerror，`readyState` 一直是 OPEN。判定本身是纯函数，
 * 便于把每种状态单独钉住；重建动作留在 hooks/useAgentSession.ts 里（它要碰 React ref）。
 */

import { STREAM_CLOSED, STREAM_OPEN } from "./sse-broker-client";

/** 静默这么久就当这条流已经死了：2.5 个心跳，与文件监听的超时口径一致。 */
export const EVENT_STREAM_STALE_MS = 75_000;
/** 巡检间隔：发现静默与重试失败的重新建连都靠它。 */
export const EVENT_STREAM_STALE_CHECK_MS = 15_000;

export type StreamWatchdogVerdict =
  /** 断开重连。 */
  | "repair"
  /** 正在握手（或等 broker 额度），由握手期限与 broker 自己收敛，看门狗不插手。 */
  | "wait"
  /** 什么都不做。 */
  | "none";

export interface StreamWatchdogInput {
  /** 当前时间（ms），只在判断静默时长时用。 */
  now: number;
  /** 当前 source 的就绪状态；没有 source 时为 null。 */
  readyState: number | null;
  /** 当前 source 最后一次活动的时刻（就绪帧、数据与心跳都算）。 */
  lastActivityAt: number;
  /** 上一次重建还没成功（页面的 streamRepairRef）。 */
  repairing: boolean;
  /** 页面是否在前台：后台标签页冻结时不该重建。 */
  visible: boolean;
  /** 是否在线；离线时重连没有意义。 */
  online: boolean;
}

export function streamWatchdogVerdict(input: StreamWatchdogInput): StreamWatchdogVerdict {
  if (!input.visible || !input.online) return "none";
  if (input.readyState === null || input.readyState === STREAM_CLOSED) {
    // 没有流：只接自己没修完的那次重建。空闲时的正常关闭（prompt_done 后的宽限期）
    // 不能被巡检重新拉起来，否则会一直空转。
    return input.repairing ? "repair" : "none";
  }
  // 握手中、等额度：`connectEvents` 的握手期限与 broker 的重连各自有结论，这里只旁观。
  // 重建后卡在 CONNECTING 的那条由握手期限收尾：超时结果会把 source 释放掉，
  // 下一轮巡检因此重新落回上面的 "没有流 + repairing" 分支。
  if (input.readyState !== STREAM_OPEN) return "wait";
  return input.now - input.lastActivityAt > EVENT_STREAM_STALE_MS ? "repair" : "none";
}
