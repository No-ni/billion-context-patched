# 折叠后渲染退回原文（B29）

- 日期：2026-11-30
- 反例会话：`session-384e9aab-cfd4-40c6-8094-7b8fe90ffcca`（cwd `/Users/senno/Project/aliyun`，deepseek-v4.1-flash，154 步、4 轮）
- 结论：块 id 是内容哈希；宿主重渲染历史后存储行仍是上一轮的哈希，块匹配不到行，`loadTranscriptBase` 判 `block-unanchored`，`legacyFor` 把客户端整段原始历史发出去。折叠视图与全量原文每两次请求互换一次，上下文读数因此锯齿。

## 1. 现象

从 00:25:11 起严格两步周期交替，直到会话结束（00:33:12）：

| 时间 | 出站 body | 上游计费 context | 判定 |
| --- | --- | --- | --- |
| 00:25:11 | 165.0 KiB | 43,411 | fold（刚提交） |
| 00:26:30 | 136.5 KiB | 35,707 | fold |
| 00:26:35 | **793.0 KiB** | **233,384** | `legacy fallback (block-unanchored)` ×2 |
| 00:26:44 | 179.1 KiB | 47,488 | fold |
| 00:26:55 | **810.2 KiB** | **238,194** | legacy |
| 00:27:08 → 00:33:12 | 199.4 → **869.8 KiB** | 52,913 → **254,107** | 一直交替到结束 |

触发点是 agent 在 00:25:11 自己调用的一次 `compress`，范围 `m00001–m00286`、`m00288–m00395`：

```
[acp-compress-obs] shrink 92% this-fold (~150471/164438 tok) · foldPoint=m00001 blocks=2 anchor≈1161 tok postCtx≈13881
[warn: degenerate-fold] covers 92% of the live context … the whole prefix rewrites and the prefix cache restarts from scratch
```

会话统计（`~/.local/share/billion-context/sessions/index.db`）：requests 154、inputTokens 21,029,245、cachedTokens 20,414,720、**tokensSaved 0**、lastInputTokens 254,107。

## 2. 根因

1. `loadTranscriptBase()` 的行集合是 `unifiedMessageIdRows ∩ unifiedTailSeqs`，逐块用 `block.effectiveMessageIds` 匹配 `rows[i].msgId`；匹配 0 行即 `return {reason:"block-unanchored"}`。
2. 消息 id 是内容哈希（`h_<16hex>`）。宿主每轮重渲染历史（本次是 `<acp …>` 包装与尾部重建），存储行保留上一轮的哈希，块 id 与行 id 不再相等；日志每轮都记 `[fold-reconcile] resent history drifted: 391 covered id(s) missing — reanchored 391 (391 positional, 0 by toolCallId, 0 by normalized identity)`。
3. `legacyFor(session,deps,clientMsgs,reason)` 在 sticky 复用不可用后直接 `return clientMsgs`——插件道的客户端消息就是整段原始历史，于是折叠结果被整体丢弃。

折叠标记无法兜住这条路：`snapshotMessages()` 无条件写 `lastMessagesFolded=false`，只有 `wpHit !== undefined` 时才置回 `true`；本次 `watermark fastpath miss (seed-stale)` 未命中，落库的 `tail_json` 是 `{tailSeqs: 456 条（[417..424]+[8..411]+[414..465]，缺 0–7、412、413）, tailFolded:false}`，而块是 `b1(8–424)`、`b2(291–397)`（b2 嵌套在 b1 内）。B27 的「尾巴被裁剪」判据 `tailSeqs.length*2 < 行数` 是 912 > 466，同样不成立。

## 3. 归属

`git log -S` 对 `vendor/billion-context/dist/index.js` 溯源：

| 字符串 | 首现提交 | 归属 |
| --- | --- | --- |
| `block-unanchored`、`legacy fallback`、`fold-reconcile`、`watermark fastpath`、`seed-stale`、`snapshotMessages`、`foldResidentTail` | `27a52de`（上游 0.3.0 导入） | 上游 |
| `snapshot-recovery`、`re-prepared once` | `0a8c8c9`（B22） | 本仓库 |
| `sticky view`、`__biliPinViewRecord`、`__biliSkippedCoverage` | `7e75f81`（B10） | 本仓库 |

即：**退回原文这条路径是上游的**；本仓库的 B10 sticky 复用要求前缀摘要逐字节相等（内容哈希每轮漂移则永不命中，全量日志里 `sticky view` 810 次、本会话 0 次），B22 只重试一次便记 `rendered=false` 发出未渲染 body，0.8.2 又删掉了按区间锚定的第二判据（[SPEC.md:229](../SPEC.md)）。

## 4. 修复

初稿直接从引用区间推算覆盖，存在三处缺口。运行时边界可以是 `mNNNNN` 字符串，引用重分配会改变旧区间内的消息，范围内也可能有压缩内核排除的消息。事故库只读查询确认，两个块各有 285 和 107 个实际覆盖 ID 已落到旧命名范围之外。

B29 步骤 9c 在四个 HTTP 入口已有的折叠对账之后按 `effectiveMessageIds` 精确重建客户端视图。未覆盖消息保留原顺序，同 ID 的已存时间戳沿用。活动块须有非空摘要，按最后一条覆盖消息的位置插入标准摘要占位，随后由内核填充。成功时记录 `client-fold fallback` 并标记渲染尾部，出站用新视图估算。此前已成功的 sticky 仍优先，证据不足时继续原降级。

## 5. 验证

- `check-client-fold.mjs` 共 12 项，涵盖真实形状、数值与字符串边界、引用重分配、未编号的完整重锚、冲突拒绝、活动状态及四个 HTTP 入口的执行顺序。
- `check-fold-seam.mjs` 在模拟网关前运行候选代理。替换 SQLite 里覆盖行的 ID 并重启后，续轮仍出站一份摘要，旧工具调用和结果相邻，续轮已发历史前缀逐字节一致，原始覆盖文本不再出站。
- 只读回放用事故库当前的 `refs` 和活动块实际覆盖 ID。以引用号重建的 882 条记录含两个旧摘要占位。移除 394 条实际覆盖消息，视图含 488 条记录及两份重建占位，`m00287` 保留。

## 6. 未覆盖

- 事故当时的客户端请求体未保存。回放使用当前数据库的引用顺序和合成正文。
- 增量 WS 锚定路径沿用上游行为。真实客户端续聊、真实模型请求和远端缓存命中未测。

## 7. 门禁结果

```
$ node scripts/check-all.mjs --offline
> check-maintenance … maintenance: 54 B/W/I/IMG stable IDs, 42 documents, 163 local links OK
> check-views        … views: 37 checks passed
> check-fold-seam    … fold seam checks passed
> check-fold-matrix  … fold matrix: 8 passed, 0 failed（候选全绿）
> check-client-fold  … client-fold: 12 checks passed
> check-preflight    … preflight checks passed (21)
…（其余 13 个脚本同样通过）
offline checks passed (19 scripts)
host checks passed (2 scripts)
```

宿主门禁使用本机 DSH NEXT 的 ASAR 中临时提取的 `@deepseek-ai/dsh@0.2.2-rc.5` 及依赖，检查完成后已清理。

## 8. 复核命令

```sh
# 补丁是否在位、是否幂等
node scripts/patch-bili-build.mjs && node scripts/patch-bili-build.mjs
grep -c 'function __biliClientFoldView(' vendor/billion-context/dist/index.js   # 2（定义 + 调用点）

# 行为回归
node scripts/check-client-fold.mjs

# 归一化：折叠预览与未折叠原文的字节差（本会话修复前为 5×）
```
