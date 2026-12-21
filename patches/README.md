# patches/

行为要求见 [SPEC.md](../docs/SPEC.md)，当前差异与升级流程以 [MAINTENANCE.md](../docs/MAINTENANCE.md) 为准，实现历史见 [PATCHES.md](../docs/PATCHES.md)。下列命令在仓库根目录运行。

- `outbound-encoding.block.js`：B1，请求体 gzip/br、指令头与回执接口。
- `view-safety.block.js`：B10，完整前缀、摘要有效性与跳过块的尾部覆盖校验。
- `client-fold.block.js`：B29，HTTP 快照锚定失败时，在折叠对账后按块的实际覆盖 ID 重建客户端视图。步骤 9c 将助手放在 `legacyFor` 与 `parseRow` 之间。
- `fold-trace.block.js`：B30，调试模式下逐条记录覆盖匹配、消息视图及最终逻辑出站体的指纹。
- `fold-archive.block.js`：B30，按请求编号归档本地请求正文，独立处理过期、容量淘汰和头字段遮盖。
- `openai-reasoning-replay.block.js`：B32，OpenAI 全量重发移除旧推理时逐项核对有序历史，渲染、覆盖对账与边界判断共用核验证据；快速路径续轮同样执行核验，重放的宿主 ID 以引用别名保留。
- `fork-wire-comparability.block.js`：B33，延迟解析的大历史按原始消息跨度核验，证明版本更新同哈希旧判定；`scripts/patch-fork-wire.mjs` 由 proxy/native 两个补丁器共用。
- `fork-timestamps.block.js`：B7，实际继承前缀、子消息首次出现及低于父高水位的可见时间证明；克隆和持久化入口由步骤 7 修改。
- `host-image-retirement.block.js` / `host-image-retirement-view.block.js`：B28/B29/B32，证明当前宿主退役投影并保持 core/ref 与原块覆盖，不恢复像素；工具 run 联合核对独立载体和 PI 固定纯文本过渡消息，用户/工具共用完整原生说明、占位与 JSON 名称/路径解析。由 `scripts/patch-host-image-retirement.mjs` 统一修改四协议 prepare、当前行渲染与内部空行过滤，并保留 Responses 拆段/出站文本中的附加字段；普通助手、非原生后缀和未知 Responses 侧车仍拒绝特殊复用，生成 occurrence 超出安全整数时有界拒绝。
- `upload-limit.block.js`：IMG-13，保留上传超限的有界压缩重试；IMG-12 还原及缓存已按 2026-12-20 用户要求删除。
- `image-card.*.block.js`：B17，配置页里的 DSH 原生图片预算卡（仅五项数字；B12–B15 已于 0.7.5 删除）。
- `stream-errors.block.js`：B21，真实流、循环与 WebSocket sink 的中文错误及独立诊断详情。
- `native-ws-headers.block.js`：native agent 的 WS 权威会话请求头，以 case-insensitive set 覆盖旧标记；由 `patch-bili-agent.mjs` 解析完整 factory 后施加。
- `preflight.block.js`：B22 的有界快照恢复，以及 B19/B21 的预检错误输出；步骤 22 支持按哨兵替换已有块。
- B2–B9、B11、B18、B19、B21 在 `scripts/patch-bili-build.mjs` 定点修改原函数；B20 是客户端 bundle 的改动，在 `scripts/patch-bili-client.mjs`，由 `install.mjs` 合并时施加（幂等）。B4/B8 的最终函数体由 B10 替换。按 B1–B33 完整核对，不能只抄旧版本的某一段。
- B24（流写入轨迹，只写日志）在 `scripts/patch-bili-build.mjs` 步骤 23 内联，不单独成块。
- B25（客户端关闭按终止事件分类）在步骤 24 与步骤 26 内联：catch 先看 `sawTerminal`，OpenAI 的 `finish_reason` 帧与 Google 一样建立终止证据；上游状态见 [SELF-FIXES.md](../docs/SELF-FIXES.md) 的 SF-01。
- B26（失败 arm 估算按 token 计）在步骤 25 内联：字符上界以 `Math.ceil(chars/3)` 换算成 token 后再比较；见 SF-02。
- `accelerator-ledger.block.js` 与 `accelerator-ledger.legacy.js`：加速器账本兼容补丁及精确旧片段，由 `scripts/patch-accelerator.mjs` 应用；用 `check-ledger-runtime.mjs` 验证资源生命周期。

对选定上游的新构建执行：

```sh
node scripts/patch-bili-build.mjs /path/to/new-bili/dist/index.js
node scripts/patch-bili-agent.mjs /path/to/new-bili/dist/agent/dsh-native.js
node --check /path/to/new-bili/dist/index.js
node scripts/check-views.mjs /path/to/new-bili/dist/index.js
node scripts/check-fork-wire.mjs /path/to/new-bili/dist/index.js /path/to/new-bili/dist/agent/dsh-native.js
node scripts/check-e2e-mock.mjs --bili /path/to/new-bili --fork-only
node scripts/check-image-card.mjs /path/to/new-bili/dist/index.js
node scripts/check-host-image-retirement.mjs /path/to/new-bili/dist/index.js
node scripts/check-e2e-mock.mjs --bili /path/to/new-bili --images-only
node scripts/check-image-budget.mjs
node scripts/check-upstream-ux.mjs /path/to/new-bili/dist/index.js
node scripts/check-preflight.mjs /path/to/new-bili/dist/index.js
node scripts/smoke.mjs /path/to/new-bili/dist/index.js
node scripts/check-outbound-encoding.mjs /path/to/new-bili/dist/index.js
node scripts/check-e2e-mock.mjs --bili /path/to/new-bili
```

脚本重复运行支持跳过已有标记；这不等于会同步块文件的后续修改。修改块文件后须从干净上游重打，或写识别旧版的迁移，再检查最终 dist。步骤 6/7 缺锚点直接失败，B1 和 fork helper 会拒绝与源块不一致的已打补丁文件；必须验证最终行为和二次字节幂等。

`install.mjs` 在临时副本中应用补丁、运行检查，通过后才替换构建。完整维护使用 `node scripts/check-all.mjs --offline`，宿主检查显式提供 `--host --host-modules <目录>`；两个来源版本、SPEC 全部条款与未覆盖的 DSH 真机行为仍须核对。发布入口见 [RELEASING.md](../docs/RELEASING.md)。
