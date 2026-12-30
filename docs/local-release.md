# Fork 本地发布与排障记录

本 fork 的预构建 GitHub Release 可以在 macOS/Linux 本机构建，不经过 GitHub Actions 发布工作流。CI 和 e2e 仍在 GitHub 上验证；正式运行服务不会被脚本安装、更新或重启。

## 使用

要求 Node.js >=22.19.0，以及已登录的 `gh`、可推送的 `git` 和 `npm`。先同步 `package.json`、`package-lock.json` 的 merge 版本，提交并推送 `main`，准备发布说明文件。

```bash
git push fork main

# 只等待 CI、构建、打包和验证，不改远端发布状态
node scripts/release-local.mjs --commit HEAD

# 完整本地发布；只有 --publish 才会推送版本标签并发布 Release
node scripts/release-local.mjs \
  --commit HEAD \
  --notes /tmp/pi-web-release-notes.md \
  --work-root /Volumes/syy2t/project \
  --publish
```

`--remote` 默认 `fork`，仓库从 remote 的 GitHub 地址解析；指定 `--repo owner/repo` 时必须与该 remote 一致，避免把 fork 的包推到上游。`--commit` 可以是完整提交号，脚本一开始就把它解析为固定 SHA，后续分支前进不影响这次构建。它不替用户提交工作区或推送 main。

双平台发布时，使用不带 `--publish` 的本地脚本构建并验证 macOS 包，并在 Windows x64 上选择与用户主目录同盘的独立目录（默认用户临时目录即可）对同一个 SHA 执行 `npm ci`、生产构建、`npm pack` 和 `scripts/verify-release.mjs`。Windows 校验通过当前 Node 执行 `npm-cli.js`，避免直接启动 `npm.cmd` 的 `EINVAL`。两个包都完成后，沿用下文的 CI 校验、临时暂停标签发布工作流、草稿上传与 SHA-256 核对，最后统一公开 Release 并恢复工作流；macOS 包保留既有文件名，Windows 包使用 `agegr-pi-web-<版本>-win32-x64.tgz`。

Windows 的 Next 文件追踪器遇到跨盘路径时可能把用户目录当作待遍历资源，导致构建 OOM；本次通过同盘构建规避，未修改 Next 依赖或应用构建配置。PTY 校验在独立子进程中执行，断言后退出，确保 Windows 原生句柄及 DLL 锁释放，再由父进程清理验证目录。

本机只更新、不重启时，安装到新的 `releases/<版本>`，验证后原子切换 `current`，不调用服务的 `start`、`stop` 或 `restart`。既有 `run.sh` 固定的是启动时的真实包路径，当前进程继续运行原版本；下一次明确重启时需用新安装包的服务脚本重新注册入口。

## 固定执行顺序

1. 从指定提交读取包与锁文件，核对三处版本一致且格式为 `x.y.z-merge.n`。
2. 查找该完整 SHA 的 `ci.yml` 运行；未结束就等待，最后复查 `checks`、完整 `e2e` 及所有 job 都成功。其它提交的绿灯不能代替。
3. 新建独立工作目录，从 `git archive <SHA>` 导出源码，再执行 `npm ci` 和 `npm run build`。不在正在开发的检出中构建，也不复制其 `.next`、`node_modules`、未提交文件或被忽略的 `.env.local`。
4. 构建环境清除 `TURBOPACK`、`PI_WEB_E2E_ENGLISH_FIXTURE` 与旧运行包路径，固定生产模式和独立 `PI_CODING_AGENT_DIR`。普通代理变量保留，环境变量的值不写入日志。
5. `npm pack` 后核对版本、服务端构建产物、启动入口与 SDK 补丁；拒绝开发缓存、环境文件及本机依赖进入包。
6. 运行 `scripts/verify-release.mjs`：在另一独立目录安装生产依赖，检查原生 PTY、登录、生产页面和 SDK API。失败即停止。
7. `--publish` 模式下拒绝覆盖已有 Release，核对本地版本标签；读取并记录两个发布工作流的原状态，只临时禁用原本开启的工作流。
8. 明确推送这一个版本标签，创建带安装包的草稿预发布；先由 `gh release view --json apiUrl` 取得稳定 Release ID，按 ID 核对上传资源的 SHA-256 与本机一致后，再取消草稿状态。
9. 无论发布成功、失败，还是禁用请求应答丢失，都尝试恢复所有原本开启的工作流。原本关闭的保持关闭。恢复失败明确报错，不能假装完成。

工作目录下保留 `release.log`、`artifacts/release.json`、npm 包；发布时还保存 `artifacts/workflow-state.json`。日志和中间产物不自动删除，排查或清理后由使用者决定。

Ctrl+C / SIGTERM 会停止本次子进程并进入收尾。SIGKILL、断电无法执行任何程序的 `finally`，此时按 `workflow-state.json` 核对原状态；只对原本开启的工作流恢复：

```bash
gh workflow enable release-package.yml --repo sleepinginsummer/pi-web
gh workflow enable publish.yml --repo sleepinginsummer/pi-web
```

若 Release 已发布但恢复工作流失败，`release.json` 会记录已发布状态。不要再次推同一版本包，应先检查远端 Release 和工作流。

## 这次实际踩过的坑

### 本机构建继承了开发环境

从运行中的 pi-web 会话执行构建，可能继承 `TURBOPACK=auto`。发布脚本使用 `next build --webpack`，Next 会立即报 `Multiple bundler flags set`。只对构建子进程清除变量即可，不需要修改产品脚本或重启 dev。

CI 和正式发布都使用中文构建。仅手动运行历史英文套件时才在独立测试目录设置 `PI_WEB_E2E_ENGLISH_FIXTURE=1`。

### 单个浏览器上下文不是完整隔离

相同后端会广播其它会话的完成、等待输入通知。直接并发多个页面时，通知可能遮住另一组的设置按钮；先调用 `.all()` 得到的 `nth` 定位还会在关闭首条通知后失效。

最终使用独立后端进程分片，各自拥有端口、临时 agentDir、模型服务、浏览器和产物目录。生产模式默认并发 2；开发模式共享 `.next/dev/lock`，保留单进程。详见 [客户端平台说明](agents/client-platform.md#响应式-e2e-并发)。

### 旧测试定位落后于产品

- 移动端设置已收进侧栏“更多”菜单，不能继续找独立设置按钮。入口统一使用 `e2e/sidebar-actions.mjs`。
- 耗时时间条也有 Thinking 按钮；检查正文思考卡片时要限定 `[data-thinking-block]`，继续核对延迟正文请求。
- 会话悬停提示包含时间、消息数等元信息，不能再用完整 `title` 等于标题定位会话；使用 `data-session-id`。

### 正常文本重排不是流式漂移

320px 下，键入草稿会换行，运行结束后按钮减少又可能少换一行。两者都会正常改变输入卡片高度。测试应固定底边，保留草稿、焦点和选区断言，并以同一输入宽度和文本状态检查流式更新的几何稳定性，不能只放宽像素阈值或要求一切状态高度都相同。

### Windows 模块路径与传输

测试夹具通过相对路径导入语言 Provider，而组件通过 `@/` 别名导入时，Windows 上曾生成两份上下文。将夹具统一到相同别名入口后恢复正常。

SSH 上传曾出现“成功但后半段全零”的情况，传输源码后必须比对 SHA-256。大文件优先经局域网 HTTP 传输，HTTP 服务只暴露本次临时传输目录，用后停止。

### SSH 会话退出不等于构建退出

出现“会话异常终止（无退出状态）”时，远端构建进程可能还在运行。先按独立测试目录核对准确的进程和产物，不要直接重跑，否则会同时构建同一份 `.next`。本次后续核对已无遗留构建或测试进程。

### 草稿已经上传，按标签查询却返回 404

本次 `gh release create --draft` 成功后，`GET /releases/tags/<tag>` 返回了 404；列表接口和 `gh release view` 能看到完整草稿及已上传的安装包。不能把这个 404 当成“上传丢失”，也不能直接重复创建。

脚本先用 `gh release view <tag> --json apiUrl` 获取稳定的 `.../releases/<id>`，再按 ID 读取草稿资产并检查哈希。检查是否已存在同名发布时，使用包含草稿的分页列表。草稿下载地址中的 `untagged-...` 会在正式发布后变化，不要用它推导最终安装地址。

## 脚本验证

```bash
node --test scripts/release-local.test.mjs
node scripts/release-local.mjs --help
```

用例覆盖固定 SHA 的 CI 关卡、环境隔离、包内容、版本和仓库校验、上传哈希，以及发布失败、部分禁用、恢复失败时的状态收尾。
