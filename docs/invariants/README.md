# 历史缺陷和性质验证

## 从提交查到测试

在项目根目录运行以下命令。清单从本地 Git 和工作树实时生成，不下载历史，不执行历史版本的代码。

```sh
node scripts/regression-inventory.mjs
node scripts/regression-inventory.mjs --json
node scripts/regression-inventory.mjs --pending
NODE_ENV=test node --test lib/*.property.test.mjs
```

`--json` 包含所有可达提交，按当前 HEAD、仅在上游 v0.26.1 可达、仅在其余本地引用可达的顺序去重归类。标题中的修复词只用来初筛。合并提交可能没有文件明细，压缩合并可能包含多项修复，撤销、样式调整和测试改动可能误入。未带关键词的修复仍在完整清单中。没有拉取的分支和已丢失的提交无法统计。

- `testsChanged` 记录同一提交中的测试文件和 E2E 线索。
- `sameNameTests` 表示历史补丁新增的单行 test 或 it 标题，仍在同一路径中出现。改名、参数化或跨行调用可能漏报，同名也不代表原断言仍在。
- `properties` 来自性质测试标题中明确标出的短提交号。某个提交可以涉及多条规则，同一规则也可能经历多次修复。这里的关联不等于完整覆盖，更不等于对历史修复前的版本执行过测试。
- `--pending` 列出没有显式关联的候选。对已有部分关联的提交仍需逐项审查。

当前基线共 2,379 条提交，1,147 条标题命中初筛，885 条同时修改过测试，581 条仍有同路径同名测试。历史关联会随 Git 引用和工作树变化，以脚本输出为准。候选中也有已移除的功能、未合入分支、界面布局和发布流程，需逐条核查。

## 判定规则

1. 对完整的有限输入域逐项验证，可以得出该域内的结论。生成样本、随机序列和小规模穷举不能外推到任意输入。
2. [20 个反例的原始输入和边界](current-findings.md) 记录修复前的观察。反例只推翻带有相应前提的命题。例如人为构造父链自环不代表正常会话会出现损坏数据。
3. 回归测试应断言期望结果。修复前先确认原输入能使测试失败，修复后用同一输入核对结果。只检查源码、跳过或标为 TODO 均不能证明行为正确。
4. 历史测试和新增测试都使用仓库现有测试入口。完整检查用 `NODE_ENV=test PI_WEB_TEST_CONCURRENCY=3 npm test`。独立浏览器验证按仓库约定在 syynas 进行。

## 子系统

| 说明 | 测试文件 |
| --- | --- |
| [流式输出、终端、命令与恢复](runtime.md) | `lib/{stream-lifecycle,command-boundaries,restart-recovery}.property.test.mjs` |
| [文本截断、通知和中断键](runtime.md#文本预算通知和中断键) | `lib/display-boundaries.property.test.mjs` |
| [历史窗口](history-window.md) | `lib/history-window.property.test.mjs` |
| [草稿和队列](draft-queue.md) | `lib/draft-queue.property.test.mjs` |
| [侧栏](sidebar.md) | `lib/sidebar.property.test.mjs` |
| [工作树和文件路径](worktree-path.md) | `lib/worktree-path.property.test.mjs` |
| [Markdown](markdown-stream.md) | `lib/markdown-stream.property.test.mjs` |
| [模型和用量](model-usage.md) | `lib/model-usage.property.test.mjs` |

新增性质时将短提交号写在单行测试标题里，说明输入域、状态初值、动作、期望结果和不能推断的范围。涉及状态转换时，优先独立实现一个较小的参考模型，避免照抄待测函数的判断。
