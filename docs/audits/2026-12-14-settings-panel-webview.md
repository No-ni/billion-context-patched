# bili 设置页和 bundle config 白屏修复（0.9.1）

## 问题与根因

用户反馈 `bili-context-patch` 0.9.0 的 DSH 设置页面中，bili 设置页仍无法显示。检查固定的 0.1.219 合并客户端发现，0.9.0 的 W8 只修复了会话「上下文」页；共享的 `panel` 组件仍以普通 loopback iframe 加载 `/__bili/?embed=1`。这个组件既用于 `settings.section` 的 bili 设置页，也用于 `plugins.bundle.config` 的插件配置页。DSH NEXT 2.0.25 拦截该本地代理地址的普通子框架导航，所以内容区域为空白。

这是客户端嵌入方式遗漏，不是设置页注册缺失、代理启动失败或 bili 的 config 页面数据问题。加速器自身的模型请求设置由原生组件渲染，不含相同 iframe 路径；合并 bili 客户端中被扫描到的唯一普通 UI iframe 就是这个共享 panel，另一处官方详情页面已使用 W8 的 lease webview。

## 修复与回归

- `scripts/patch-bili-client.mjs` 将完整 iframe 表达式换为 `ContextWebview`，通过 DSH `dshDesktop.browser` lease 加载相同官方路由；不修改上游 vendor 文件或宿主授权策略。
- `settings.section` 与 `plugins.bundle.config` 分别使用 `bili-context-patch:settings` 和 `bili-context-patch:bundle-config` workspace key，隔离各自页面状态；保留官方六个 tab、主题/语言、标题差异、“打开 Web UI”及加载失败提示。
- `scripts/check-upstream-ux.mjs` 直接执行生成客户端中的共享 panel，分别渲染两个 slot、点选 config 并检查 URL、标题、失败提示、外部入口和隔离 key；全局断言合并客户端不再创建普通 iframe。测试也验证 lease 组件申请、释放、失败和挂载样式。
- 负向测试检查两个 lease key 和 webview helper 的部分缺失。审计时发现旧 `partialGuest` 检查的 `.replace()` 定位字串已过期、实际没有改动候选；现在测试显式断言 fixture 确实不同于原客户端，再运行拒绝断言。

## 条款核对

本轮不改代理协议、存储、压缩/快照、fork、配置默认值、图像预算、加速器服务端、DSH 安全策略或上游基线。B1–B33、I1–I5、IMG-01–IMG-13 与 PCK-01–PCK-05 行为未变；详细稳定 ID 映射仍以 [SPEC](../SPEC.md) 和 [MAINTENANCE](../MAINTENANCE.md) 为准。W8 会话详情页保持现状；W10 新增两个设置 slot 的 lease 要求。维护条款总数为 61 个功能 ID（33 B、10 W、5 I、13 IMG）。

## 验证、安装与边界

最终结果补记：

- `node scripts/install.mjs --build`：通过；生成可安装构建，`patchBuild.id` 为 `fb4f5480f58ac013a406aca73a232bc42197a37881f7a7f01bb38127269187b0`。
- `node scripts/check-upstream-ux.mjs`：通过，包括两类设置 slot 的实际 panel 渲染、W8 会话页回归、lease 生命周期及部分补丁拒绝。
- `node scripts/check-all.mjs --offline`：20 个检查入口全部通过；mock E2E 46 项通过、0 跳过。检查明确不包含宿主模块/真实 DSH 窗口、真实模型或网关验证。
- GitHub Actions host 门禁与本地核验基线更新为精确的 `@deepseek-ai/dsh@0.2.3-alpha.4` / Cordis `4.2.0`（声明范围 `~4.2.0-alpha.3`）；npm dist-tag 的浮动版本不作为测试目标。以 Node `24.22.3` 全新安装该 DSH 包后，`node scripts/check-all.mjs --host --host-modules <隔离目录>/node_modules` 的 runtime 与 ledger-runtime 两项均通过。该 host 检查验证真实运行时模块，不等同于 DSH Electron UI、模型或网关验收。
- `npm run check:release`：通过，release metadata `0.9.1`。
- `node scripts/check-maintenance.mjs`：通过，核对 61 个稳定 ID、52 份文档和 200 个本地链接。
- `git diff --check`：通过。
- 本地 desktop profile 安装：`node scripts/install.mjs --profile /Users/senno/.dsh/profiles/desktop` 成功，安装过程自带构建冒烟测试与 upstream UX 检查通过。安装目录版本为 `0.9.1`，`patchBuild.id` 与候选一致；安装的 `lib/client.js` SHA-256 为 `2a3783d157d760a6c95dae9c2f96fb3718bbc6d769afb2b171ac1738157d24eb`，与候选逐字节一致；共享代理客户端及 bundle patch 文件也与候选哈希一致。profile 安装器按设计增加 `patchRepo` 和 `meta.upstream` 元数据，因此安装包 `package.json` 不与仓库 manifest 整文件相同。对安装目录的 `check-upstream-ux.mjs` 三产物复检通过；合并客户端确认无普通 iframe，并包含两个独立 lease key。

离线的生成客户端渲染检查不等于实际 DSH Electron 窗口视觉验证。安装器不会重启正在运行的 DSH；安装后需完整退出并重新打开应用，再分别检查 bili 设置页和 `plugins.bundle.config` 是否加载完整，并在设置页切换/保存官方配置进行人工确认。

以上是安装阶段的核验记录，当时未提交、推送、打标签或发布。后续用户明确授权发布 0.9.1，已提交并推送候选 `972c145`；后续发布门禁补强见下文。没有改动用户配置、数据库、会话数据，亦未重启 DSH；真实视觉检查尚未完成。

## 发布前门禁补强

Node 24.22.3 下重复运行完整检查时，编码测试在同步执行补丁迁移后复用本地 HTTP 空闲连接，遇到 `ECONNRESET`。测试服务现在关闭空闲 keep-alive 超时，连接统一由 finally 清理，保留全部请求与回执断言。此次调整仅作用于测试接收端。

## 发布前 CI 与生命周期追加复核

首次候选 `972c145` 的 GitHub 检查 `49251947786`：Ubuntu Node 22/24、macOS Node 24 和固定 DSH host 门禁通过，Windows Node 24 失败。原因是拆分补丁器按 `/` 取 chunk 名，Windows `\` 路径使已有相对 import 未被识别，重复注入 `__biliFoldTraceContext` 等绑定。两个接线点统一规范化路径；wrapper 回归直接执行真实接线函数，验证 POSIX/Windows 字节一致、复用已有 import、幂等，旧逻辑确实在同样 Windows 输入重复注入。

独立只读审查还发现共用 WebView 的迟到 lease/事件和 ready 后导航失败清理遗漏。已修复失败状态保护、迟到 lease 立即释放、主框架后续失败回退；保留 subframe/取消导航例外。生成客户端运行测试覆盖超时/卸载前后申请完成、迟到 dom-ready、ready 后失败、单次释放与订阅清理；精确旧 helper 整体迁移、未知残缺拒绝也通过。

合入范围为 `v0.9.0` 后的本仓库提交，不引入新 vendor/上游来源。全部条款核对：R1 默认与显式覆盖保留；B1–B33 保留（含 B12–B15 已删除行为），代理协议/存储/快照/压缩/fork/诊断默认未变；W1–W7、W9 保留，W8 失败清理补强，W10 新增设置入口 lease；I1 的跨平台构建接线修复，I2–I5 保留；IMG-01–IMG-09/IMG-11 保持删除，IMG-10/IMG-10a/IMG-12/IMG-13 保留。PCK-01 默认/优先级、PCK-02 显式选择、PCK-03 设置默认、PCK-04 重打幂等、PCK-05 产物回归均保留。不放宽历史故障的拒绝条件或跳过测试；真实 DSH UI/模型/网关仍不由自动门禁证明。

修复后 Node `24.22.3` 的构建、UX 和 wrapper 定向回归通过；完整 offline 20 个入口通过，mock E2E 46 项通过、0 跳过；固定 `0.2.3-alpha.4` host 两项通过。发布元数据、61 个条款/52 份文档/200 个链接和 `git diff --check` 通过。重复构建验证 package、client、upstream、组合层和代理入口逐字节不变；最终 `patchBuild.id` 为 `b2f2cc787a735d255fb3b6129c7815c09bfc0a52a48db573a9aa8c2eebea4b90`，客户端 SHA-256 为 `16cd4b9c54329f1689ceafea3f681e623aa7a423101adea200095ade17c0b51a`。安装阶段记录的构建 ID 属于较早候选；本次发布准备不重装或重启用户插件。新 GitHub 四平台检查及公开 Release 附件须等工作流最终结果核验，未完成前不宣称发布成功。
