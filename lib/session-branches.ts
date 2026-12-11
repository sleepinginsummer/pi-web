/**
 * 这棵树有没有任何分支？
 *
 * 顶栏每次渲染都要拿它决定是否渲染分支导航，所以它不能住在
 * `components/BranchNavigator.tsx` 里：从组件文件导出会把整个组件（连同它的
 * 下拉面板、预览渲染）重新拉回首屏 chunk，按需加载的拆分就白做了。
 *
 * 迭代而不是递归：线性长链没有分支，递归会爆栈。
 * 侧栏会话树（`{ session, children }`）与分支树（`{ entry, children }`）都走这里。
 */
export function hasSessionBranches<T extends { children: readonly T[] }>(nodes: readonly T[]): boolean {
  // 从第一条消息就分出来的会话有多个根节点。
  if (nodes.length > 1) return true;
  const stack: T[] = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.children.length > 1) return true;
    for (const child of node.children) stack.push(child);
  }
  return false;
}
