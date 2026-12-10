"use client";

import { useState } from "react";

/** 新的定位请求当帧展开；定位完成后保留展开状态，用户仍可手动收起。 */
export function useTaskDisclosure(revealToken: unknown) {
  const [state, setState] = useState({ opened: revealToken !== undefined, revealToken });
  const reveal = revealToken !== undefined && revealToken !== state.revealToken;
  if (reveal) setState({ opened: true, revealToken });
  const expanded = state.opened || reveal;
  return { expanded, toggle: () => setState({ opened: !expanded, revealToken }) };
}
