# 2026-12-11 大历史 fork 的延迟解析误判（B33）

## 范围与事故证据

本次修复针对 0.8.8 中合法大历史被误判为不可比较、使 fork 无法继承压缩状态的问题；候选版本为 0.8.9。固定上游仍为 `191af1927399009846e0741730f30ef7659ea901`（manifest 0.1.216，kernel 0.0.214），未升级第二来源。

只读核对的事故日志显示：

| 阶段 | input token | cached token | 请求体与行为 |
| --- | ---: | ---: | --- |
| 父最后请求 | 67,406 | 65,408 | 已有压缩状态，约 97% 缓存命中 |
| fork 首轮 | 657,115 | 20,480 | 863 条消息，入出站均 2.2 MiB |
| fork 第二轮 | 663,380 | 657,024 | 865 条消息，入出站仍 2.2 MiB |
| 子重新压缩后 | 45,833 | 28,672 | 下一请求出站 177.6 KiB |

这是实际输入上下文重新展开，不是 UI 单独误报；第二轮高缓存命中也不等于已经压缩。事故时模型窗口为 1,000,000，没有证据表明当时实际撞穿窗口。

父子关系已写入宿主记录；已安装 0.8.8 的 proxy/native/血缘文件与仓库构建一致，旧 fork 父关系补丁确实生效。继承前置 public snapshot 却返回 `409 SNAPSHOT_UNAVAILABLE (multimodal or opaque content cannot be compared by text)`，后续完整块、引用与 pin 继承被拦住。备用前缀识别虽找到 271 条字节相同消息，却没有可对接的完整块或引用，不能凭相似前缀恢复压缩状态。

完整宿主记录未发现图片、音频或文件附件，父消息媒体表也为空。事故原始 HTTP 请求体未在本地归档中找到：以下回归是实际函数与合成事故形状复现，不冒充逐字节事故回放；用户会话标识、绝对机器路径和正文不作为仓库测试夹具。

## 根因与纠正

大于等于 1 MiB 的 OpenAI 插件全量重发启用延迟解析：`synthesizeTopLevel` 解析外围字段，并故意将 `messages` 置为 null。入口在完整历史物化前调用 `preparePluginWireMetadata`，旧实现检查 `messages ?? input ?? contents`，得到 undefined 并将 `textComparable=false` 写入父会话。

`rememberPluginMessages` 只在请求哈希变化时重算，同一份请求的旧 false 可持续保留。父 fork 前已多次命中大历史快速路径，与此执行路径一致。

排查中的「真实图片导致拒绝」和「纯推理编码缺字段」不是本次确证根因，不能据错误文案或局部格式探针把它们写成事故结论。确定的函数级对照是：同一份大于 1 MiB、仅含文本/推理/工具的请求，完整解析为 true，延迟解析为 false，wire hash 相同；旧 proxy/native 都能复现。

## 实现与稳定条款

| 条款 | 本次处理 |
| --- | --- |
| B33 | 新增 `fork-wire-comparability.block.js` 与共享 `patch-fork-wire.mjs`。物化历史沿用原校验；内部延迟占位从 raw wire 扫描全部消息跨度，逐条解析并调用原 `comparableHistory`，不常驻第二份全量历史 |
| B33 旧状态 | `publicSnapshotComparabilityVersion=1` 使同哈希旧判定在下一份真实历史到达时重新核验并持久化。不是无条件将旧 false 改 true，不清 blocks/refs/user history |
| B3/B4/B6/B7/B10、W5 | 不取消原继承完整性门；修正前置证明后复用已有父快照、压缩块、引用、时间与缓存身份路径。子续聊/重启/孙 fork 验证继承，父块不被子会话修改 |
| B27/B28/B31/B32 | 不修改折叠尾巴数据源、引用正文、watermark 分段身份或推理重放算法；既有回归保留在完整离线门禁 |
| B1、B11、B12–B26、B29/B30、W1–W4/W6/W7、I1–I5、IMG/PCK | 无默认值、模型/渠道、图片处理、更新源、安装或协议范围变更；完整候选门禁核对原行为 |

proxy/native 两补丁器共用同一实现，完整函数边界替换并适配 minifier 的哈希别名。已有块缺失/重复/内容不一致直接拒绝，不用 `already patched` 掩盖未更新。installer 在替换正式生成物前检查两份候选。

真实图片、音频、未知内容和解析失败仍 fail closed。分叉点截断摘要覆盖区间时，按原规则只展开实际继承片段；不能使用包含父会话未来内容的整块摘要，因此不承诺这种分叉与父末轮一样小。父旧错误判定要等下一份真实历史进入后更新，修复本身不直接改写用户已有 SQLite。

## 永久回归流程

```sh
node scripts/install.mjs --build
node scripts/check-fork-wire.mjs
node scripts/check-e2e-mock.mjs --fork-only
node scripts/check-all.mjs --offline
node scripts/check-all.mjs --host --host-modules /path/to/host/node_modules
# 从 Git 保存的旧 0.8.8 两产物应复现，而不能对已修复构建要求旧故障：
node scripts/check-fork-wire.mjs /path/to/old/index.js /path/to/old/dsh-native.js --expect-regressed
```

`check-fork-wire.mjs` 对最终 proxy/native 执行 38 组断言：大历史两解析策略一致、nullable/空正文与多工具、转义/Unicode、文本数组、早/晚附件与音频/未知拒绝、坏 JSON、Responses/Anthropic/Google 原路径、同哈希旧 false 更新、raw Buffer 更新、旧 true 附件拒绝与持久化信号，以及补丁字节幂等。

`check-e2e-mock.mjs` 的完整入口与 `--fork-only` 共用以下八组，使用隔离 HOME/XDG/真实 SQLite、完整候选代理与回环网关：

1. 大历史文本/推理/工具压缩后，实际 watermark HIT 与 MISS 都保留可继承证明和摘要。
2. 完整 native 的实际收养路径在首个模型发送前发布子会话压缩块。完整历史 1,388,828 B，首发 21,214 B（约减少 98.5%）；两摘要各一份，覆盖原文不出站，未压缩工具调用/结果配对保留，只发送一次。
3. 子续聊、代理冷重启、孙 fork 保持继承摘要，父活动块不变。
4. 测试库中制造同哈希旧 false/无版本，冷重启先拒绝；父真实请求更新后可继承，最终落盘 true/version 1，不清块。
5. 中间分叉只继承完整较早块，不携带父后续摘要或尾巴。
6. 切进块内部只展开继承片段，不带未来原文/摘要。
7. 大历史的早/晚真实图片与未知部分仍 409，冷重启后仍拒绝，持久化 false/version 1。
8. 过期父 revision、改写前缀、冲突 fork 发布仍拒绝，父摘要不变。

## 实际验证记录

- 候选 `install.mjs --build`：通过，替换前含 views 37、fork-wire 38、image-budget 27、preflight 21、storage 23、smoke 3、outbound-encoding 47（116 次回环发送）及 native 语法/UX 检查。
- `check-e2e-mock.mjs --fork-only`：8/8，skipped 0，gateway HTTP 17；候选子进程退出、回环 sockets 关闭、隔离文件删除。
- 旧 HEAD 0.8.8 两产物保存到任务临时目录：均复现延迟纯文本拒绝。重打后与仓库候选逐字节一致，再打字节不变；候选函数检查 38 组通过，临时目录删除。
- host 初次使用桌面源码已有依赖被版本门拒绝（期望 0.2.2-rc.5，实际 0.2.1-rc.4），未运行而不是通过。
- 改用已安装 DSH NEXT ASAR 中有限的 15 个宿主依赖（1,269 文件，8,944,530 B，另取 dsh package manifest）：0.2.2-rc.5 校验通过，runtime 与 ledger-runtime 两入口通过。未启动或修改应用；这些检查仍使用脚本明确列出的模型/存储/路由替身，不等于真实模型验收。
- `check-all.mjs --offline`：20/20 入口通过；完整 mock E2E 46/46，skipped 0，gateway HTTP 114 / WS 5；fold matrix 8/8。包括本次八组 fork 与原有摘要、推理重放、引用、图片、预检、重启和包装包回归。
- 最终文档链接/条款检查通过（58 个 B/W/I/IMG 稳定 ID，47 文档，189 本地链接）；0.8.9 release metadata 与 `git diff --check` 通过。
- 第二次完整 build 通过，package metadata、proxy/native、合并 client、upstream 与组合层均逐字节不变。proxy SHA-256 `ecb18d9a3a04e04bcd3898806eaf2cea7863c5b8cb0b29146ee1b6c1cc75cb0b`；native SHA-256 `348ec529b6413744609d87c3180ae221f5ef0fda6cf36df6c6615de400416bfc`；patchBuild `e59447555331718e047fc654b5388562cbd0ebb435a9a6faa757972b52870c1c`。
- 本任务启动的离线、宿主与旧构建对照命令全部退出；测试代理、网关、隔离数据库和安装候选由脚本清理。宿主有限提取目录及提取脚本已删除，未清理用户原有文件或服务。

测试开发时的失败均先诊断再修正：installer 新门禁的 stagedAgent 变量原局部不可见，改为外层声明；HIT 夹具原来无新增进度只走 no-progress，改为实际追加；native mock 的 tools-ready 注册在 apply 后恢复；大请求体改写临时文件避免 stdout 截断；图片夹具提供必需 RGB 参数。没有放宽产品安全门或跳过失败检查。

## 交付与未覆盖

未安装/重启用户插件，未修改用户数据库、配置或原会话，未提交、推送、打标签、发布。0.8.9 是本地候选版本。

没有真实 DSH UI fork、真实模型或线上网关缓存验证；回环字节缩小不能冒充真实 tokenizer 用量或缓存命中保证。没有将不支持的多模态、跨块分叉、旧父状态尚未接收真实历史或真实历史冲突改成无条件继承。
