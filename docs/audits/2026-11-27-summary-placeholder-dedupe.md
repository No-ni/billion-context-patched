# 折叠后同 ID 摘要占位去重（B10，2026-11-27）

## 现象

会话 `session-080550db-7a1b-40c3-baeb-198e02008388` 只压缩一次、生成 b1/b2 两个块。折叠后的第一条请求（#132）输入 47,985、缓存 21,376；第二条（#133）输入 49,234、缓存 29,696，折叠归因值 `cr` 为 18,289；第三条（#134）缓存 49,152。宿主侧 #132→#133 只追加 2 条消息（+3,899B），没有编辑旧消息，也没有换模型、key 或上游。

## 根因

会话库将 `acp_summary_b1/b2` 保存在尾部（seq 388/389）。当快照视图同时包含块锚点和这些存储行时，内核 `collectSummaryAnchors` 通过 `summaryIndexById` 取同 ID 摘要最后一次出现的位置。此时视图中的压缩调用已不可见，`rebuildMessages` 按这个位置渲染一份摘要，原先在折叠点的摘要被移到旧工具结果之后。旧版代理的本地出站对照复现了这条路径。

安装版对应 `dist/index.js:125` 的 `collectSummaryAnchors` 和 `:1792` 的 `loadTranscriptBase`、`assembleView`、`buildView`、`buildAnchoredView`。

## 历史请求证据

- 账本记录 #132→#133 的共同前缀长 120,221 字节。历史离线重放报告对上账本的 120,221 和 182,045 字节。
- 早期离线重放将 120,221 定位在 b1 对应消息内部，并显示 `m00376` 只随摘要次序改变而位移，两轮字节相同。重放中过滤尾部同 ID 摘要后，旧历史逐字节一致。本次基于原库的重放把首个变化落在 120,179，与 120,221 相差 42 字节，仍在 b1 内，不影响“摘要从折叠点移到旧工具结果之后”的定位。
- system 87,192 字节与三个 BLOCKED durable 消息 31,196 字节（agents-md 27,830、runtime-context 1,074、skill-catalog 2,292）合计 118,388 字节。加上 wire 框架可粗估 b1 所在位置。`m00207` 在 #132 排在 b1 后面。

## 修法（步骤 10b）

`assembleView` 先为本轮生成锚点的每个活动块建立摘要 ID 集合；合并数据库行和客户端尾部时跳过同 ID 消息，只在块锚点保留一个合成占位。`tailStart` 在过滤后的尾部追加前记录，由 `buildView` 与 `buildAnchoredView` 共用，避免删掉一条尾部摘要后边界早一条。

内核的配对安全移动不改：拼接层只放锚点，最终位置仍由 `pairSafeAnchorIndex` 调整；工具调用/结果配对由内核保证。退役块不进入集合，其存储摘要保留。

## 验证

- `node scripts/check-fold-seam.mjs` 在隔离会话中通过一次显式压缩创建一个活动块。第一轮实际出站后，将同 ID 摘要和下一轮追加的助手回复写入 SQLite 尾部，再启动代理处理第二轮。回复作为拼接匹配行，使前面的存储摘要进入快照的数据库行范围。
- 同一用例在 0.8.2 上因摘要位置断言失败。两轮各有一份摘要，位置从第 3 条变为第 8 条，越过保留的旧工具结果。第一轮消息前缀发生变化。候选版的摘要保持在第 3 条，旧工具调用与结果保持相邻且 ID 匹配。按回环网关收到的 JSON 比较，第二轮保留了第一轮所有消息的序列化字节，只在尾部追加两条消息。
- 原 B27 用例仍通过候选版，0.8.1 对照仍记录 2 次 `block-unanchored`、1 次 `legacy fallback`。
- `node scripts/check-views.mjs`：37 项通过。新增用例覆盖同 ID 摘要位于锚点前、锚点后与客户端尾部时只保留锚点一份，`tailStart` 指向过滤后的第一条尾部消息，连续两轮视图前缀字节一致，以及「存储摘要行排在旧工具调用/结果之后」时摘要仍留在锚点、工具对顺序不变；原有 B8/B10 的签名、摘要生命周期、尾部覆盖与 sticky 用例全部保留。
- `node scripts/install.mjs --build`：构建、smoke、outbound-encoding 通过。
- `node scripts/check-all.mjs --offline`：退出码 0，17 个脚本全部通过（`views: 37 checks passed`、`fold matrix: 8 passed, 0 failed`、`e2e mock checks passed (35)`；candidate sha256 `76518018…` 与仓库 vendor 一致）。
- 补丁脚本二次运行字节不变（sha256 `76518018…`）；`vendor/billion-context/dist/index.js` 仅由 `scripts/patch-bili-build.mjs` 修改。

### 一比一事故重放（本机数据，2026-11-27）

新增 `scripts/check-incident-replay.mjs`，直接用原会话的插件库与宿主 JSONL 重建事故三次请求，不依赖历史请求体：

- 从 `messages.content` 的 `wireIndex` 还原 274 条 wire 消息；system 取宿主 `system/message`（72,264 字符 / 87,192 字节）。
- 按三次请求的落库边界删除 `seq > limit` 的 messages 和 `ord > limit` 的 refs（limit 389/395/398），保留 `tail_json` 中仍在范围内的 `tailSeqs`。
- 用真实代理和回环 mock 网关，请求头带 `x-bili-plugin-conversation`、`model`、`context-window: 700000`、`x-accel-compress: off`，捕获实际 `body.messages`。
- 候选版：三轮摘要索引均 `[4,6]`，A→B→C 序列化逐字节前缀，出站 29/31/33 条，178107/182004/183731 字节。
- `HEAD` 的 0.8.2 产物：A `[4,6]`，B/C `[25,26]`，A 不是 B 的前缀；首个不同字节 120,179（消息索引 4，之前 120,138 字节），与账本 120,221 相差 42 字节。精确复现“只追加两条消息却前缀掉点”的形状。
- 用法：`node scripts/check-incident-replay.mjs [--bili <包目录或 dist/index.js>] [--expect folded|regressed] [--session <id>]`。脚本需要本机原 DB 与宿主会话，属于本地核验，不加入离线 `check-all`。

### 折叠边界矩阵（本机临时环境，2026-11-27）

`scripts/check-fold-matrix.mjs` 在临时家目录起真实候选代理和回环 mock 网关，按客户端方式每轮重发完整 transcript，覆盖 8 个场景：

- 折叠后两轮，且库尾存在 `acp_summary_bN` 行；
- fold 后立即 fastpath 与落库后再请求；
- fork 父会话带折叠块和存储摘要，子会话压缩不得移动父锚点；
- 流式中断后重发；
- 代理重启后两轮；
- 重复摘要位于锚点前 / 旧工具对之后；
- 一次压缩两个块后再压缩剩余范围并退役首块；
- 纯追加、客户端编辑/删除历史。

候选版 8/8 通过，单块场景摘要索引全程 2，多块场景摘要份数为 2/3/4，前缀逐字节一致；0.8.2 为 5/8，失败项为 stored-summary-two-rounds（两轮前缀）、fork-inherits-fold-anchor（子压缩后父摘要索引 7≠2）、duplicate-position-matrix（前缀）。该脚本已加入 `check-all.mjs --offline`。客户端尾部同 ID 摘要因 `acp_summary_` 是插件保留前缀，无法经公开 HTTP 通道构造，仍由 `check-views.mjs` 覆盖；真实网关缓存命中率不可观测。

## 边界

- #132 和 #133 的完整原始请求仍未找到。120,221 与本次 1:1 重放得到的 120,179 都是重建定位，相差 42 字节。
- 本地对照覆盖已持久化摘要行进入快照后的 OpenAI Chat 出站链路；一比一重放使用原库的真实落库结果，但未现场触发新的折叠。真实网关缓存命中仍待真机核对。
- 去重范围为本轮实际生成锚点的活动块。上游若改动 `assembleView` 的签名或返回结构，补丁脚本会因锚点不匹配而失败。
