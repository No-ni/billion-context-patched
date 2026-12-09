# 2026-12-09 切换供应商后的快速路径续轮（B32 补充）

## 事故

会话 `session-9ce87fd7-3c8d-40b2-a0a7-dd4983e8138d` 在 13:33:04 从 `test/deepseek-v4.1-flash` 切到 `ylinkimi/deepseek-v4.1-flash`（同一模型、不同供应商），已有活动块 `b1`、`b2`。

| 时间 | 请求 | 关键日志 |
| --- | --- | --- |
| 13:12:33（切换前） | 557 条，入站 1.8 MiB / 出站 684.8 KiB | b1/b2 coverage 256/256、282/282 |
| 13:33:10（切换后首轮） | 561 条，入站 1.1 MiB / 出站 488.1 KiB | `watermark fastpath miss (head-drift)`；`resent history drifted: 538 covered id(s) missing — reanchored 361 (361 positional), 177 unmatched re-enter the wire unfolded`；`full replay removed 269 historical reasoning core(s)` |
| 13:33:21（续轮） | 563 条，入站 1.1 MiB / 出站 490.8 KiB | `fastpath HIT T=563`；`177 covered reasoning core(s) dropped by the host ... tolerated`；138 ms 后 `unannounced client history rewrite detected (199/563 ...)`；`native compaction boundary: archived 0 pre-compaction block(s); pruned ref maps to 563 live raw id(s); 827 ref(s) dropped, covering block(s) b1, b2` |
| 13:33:37 | 缓存 0% 命中 | `suspected mid-history prefix break`，无 fold/switch/restart 归因 |

切换后 coverage 降为 172/256、189/282；b1/b2 仍 active；`compactionBoundary.archivedBlocks=[]`。13:56:19 上下文 200,685 tokens，`pendingT1=131768/150000`，仍是 `nudge idle`。

不是第二个压缩插件，也不是宿主原生压缩。宿主切换供应商时重放了历史：正文与工具内容连续，旧推理被丢弃，核心 ID 被重新生成。

## 根因

1. **reconcile 的 reasoning-only 结论没有进入边界判断。** `reconcileFoldCoverage` 已经算出 `reasoningOnlyDrop` 并记「fold substrate healthy」，但 outcome 仍是 `kind:"unmatched", unmatched:177`；`detectUnannouncedHistoryRewrite` 的 `churnExplained` 只接受 `reanchored/resend && unmatched===0`，于是同一轮又报 `unannounced-rewrite`。
2. **B32 的逐项证据只在全量解析轮生成。** 首轮 `head-drift` 没有 `wpHit`，`__biliOpenaiReasoningReplay` 运行并抑制了边界；续轮 `fastpath HIT` 因补丁里的 `wpHit===void 0` 跳过证据，只剩切换前的 1026 个旧 ID 参与命中率判断（199/563）。
3. **重锚后的新宿主 ID 没有进入引用映射。** 首轮把 361 个旧 ID 重锚到新 ID，但 `messageRefs.byRaw` 里没有这些新 ID；续轮快速路径继续拿旧 ID 计算 `knownIncoming`。
4. **误报后的裁剪与块状态不一致。** `applyCompactionArchive` 在 `deactivated.length===0` 时仍调用 `pruneRefsToLiveIds`，出现「archived 0」而 b1/b2 仍 active、827 个引用被删除的半清理状态。
5. **cache-seam 没有供应商切换归因。** 同一模型名、不同供应商，原来的 switch 账本没有把 0% 命中记到模型切换上。

## 修复

- `reconcileFoldCoverage` 新增 `reasoningOnlyResidual`：repair 模式下剩余未匹配项全部是 reasoning core 时为真。`detectUnannouncedHistoryRewrite` 接受它为 explained，同时保留 `reasoningReplay` 的直接证据路径；真正的正文/工具缺失或身份变化仍为 false。
- 去掉快速路径对 B32 证据的硬性跳过。续轮命中 watermark 时仍用同一份 `__biliOpenaiReasoningReplay` 逐项核验已存历史与当前入站；核验通过才抑制边界，`warn` 模式不因 reasoning-only 豁免放宽 repair 之外的路径。
- 新增 `__biliAdoptOpenaiReplayRefs`：把稳定 ID 的引用以别名形式挂到重放出的宿主 ID 上，下一轮 `knownRefsBefore` 能识别宿主 ID；`byRef` 仍指向稳定 ID，出站前缀和块种子不变。
- `patch-bili-build.mjs` 把 0.8.7 的快速路径注入作为整体替换：重建时清除旧的 `if(rawDetected&&reasoningReplay)` 返回与重复的 `reasoningReplay` 选项，避免新的分类字段被旧返回短路成死代码，也避免重复参数。从提交的 0.8.7 vendor 重新应用补丁器，产物与仓库候选逐字节一致。
- 重放命中的宿主消息继承稳定消息的 `ts`；`headCoreContentDiffers` 比较线上内容时忽略 bili 自己的 `ts`/`ledgerSeq` 记账字段。否则续轮会把时间标签变化误判为 head-prefix-drift，或发出不同的 `time=` 字节。
- `applyCompactionArchive` 把 active 块的有效/直接消息 ID 并入保留集合，只裁剪不再被任何 active 块锚定的引用；裁剪后若仍有 active 块的所有有效 ID 都不在引用表中，记 warn。
- 冲突账本仍使用 `id-churn-adoption`，但文案区分「reasoning-only replay verified」与「full re-anchor」；`formatConflictSection` 把该事件显示为已处理的模型/供应商切换，不再给出「疑似第二压缩器」建议。

## 验证

```sh
node scripts/install.mjs --build
node scripts/check-fold-seam.mjs --reasoning-replay
node scripts/check-all.mjs --offline
# 旧构建对照：从 Git 取出对应版本的 vendor 产物，例如
#   mkdir -p /tmp/bili-087/dist && git show 4ad2257:vendor/billion-context/dist/index.js > /tmp/bili-087/dist/index.js
node scripts/check-fold-seam.mjs --reasoning-replay --bili /tmp/bili-087 --expect regressed-087
# 0.8.6 的旧形态（5efb57d）仍用 --expect regressed
```

合成回归在既有 B32 事故形状上增加宿主 ID 篡改：首轮切换重锚大部分核心 ID、保留少量旧 ID，所有旧推理被省略；续轮强制命中 `fastpath HIT` 并追加两条消息。当前构建结果：

```json
{"firstOldReasoning":0,"secondOldReasoning":0,"oldRefs":147,"newRefs":246,"removedRefs":0,"nativeBoundary":false,"fastpathHit":true}
```

保存的 0.8.7 构建在同一夹具上：

```json
{"firstOldReasoning":0,"secondOldReasoning":0,"oldRefs":147,"newRefs":12,"removedRefs":143,"nativeBoundary":true,"fastpathHit":true}
```

即 0.8.7 在续轮写入错误边界并裁掉 143 个原有引用；候选保留 246 个引用（含重放别名）、无边界、无 `unannounced`、前缀逐字节一致。

候选还追加一轮再次重分配全部历史核心 ID（`switch2`）的请求：首轮别名不再命中，快速路径证据仍通过重放建立 99 个新别名，续轮无边界、引用不缩减、第三轮出站前缀逐字节一致。该用例同时确认旧返回行被清除后，新的分类字段不会成为死代码。

负向用例（候选均通过）：

- 覆盖范围内的工具结果 `tool_call_id` 被改写 → 仍 `unannounced client history rewrite detected` 并持久化边界；边界后没有 active 块的有效 ID 全部丢失引用。
- 删除一条覆盖范围内的工具结果正文 → 仍报警并持久化边界。
- 整段历史替换为无关转录 → 仍报警并持久化边界。
- B10/B29 的摘要位置、工具配对、重启后续轮、archive 容量/过期/失败隔离由默认 `check-fold-seam.mjs` 继续覆盖。

`node scripts/check-all.mjs --offline` 通过全部 19 个脚本（含 `check-e2e-mock.mjs`）；`git diff --check` 通过。从提交的 0.8.7 vendor 构建重新应用补丁器，产物与仓库候选逐字节一致（SHA-256 `e29c9ddcac447e316684a11ae7e34b203768d394bd35fd3120dc720184884bf1`），再次应用哈希不变。0.8.6 的旧形态用 `--expect regressed` 仍可复现（`firstOldReasoning:1`、`nativeBoundary:true`、`removedRefs:143`）。host 模块检查本次未提供 `--host-modules`，不能算通过。

负向用例触发真实边界后，bili 自身的 storage 校验会记录一次 `DIGEST DRIFT ... fields: ts`（重放视图带稳定 `ts`，旧索引行不带），随后清除 ingest watermark 重灌。本轮没有改动 bili 的 storage 校验，未在真实长会话中确认该告警是否收敛；它不参与边界判断，也不删会话内容。

## 未覆盖项

- 没有真实 DSH 切换供应商、真实供应商缓存命中或真实模型网关验证；回环网关不证明线上缓存前缀。
- `check-fold-seam.mjs` 的合成夹具模拟了首轮大部分核心换 ID、续轮快速路径以及再次整体换 ID 三种形态，但不是事故 563 条消息的逐字节回放。
- 工具结果正文被改写但 ID 保留的情况仍由 B28 的正文哈希/引用完整性路径负责；本条只保证 ID 重分配时的逐项核验不会把正文缺失当成 reasoning-only。
- 验证期间使用的 0.8.7/0.8.6 临时构建副本位于 `/tmp`，不属于仓库交付物，收尾时删除。
