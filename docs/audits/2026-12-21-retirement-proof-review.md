# 2026-12-21：退役证明继续复核

用户再次要求检查图片退役与压缩块衔接的剩余 bug，并修复确认的问题。本轮继续基于未发布的本地 0.9.4 候选；[上一轮边界记录](2026-12-21-retirement-edge-review.md)保留其当时结果，不作为本轮候选的验收。

## 1. 本轮确认与修复

**旧图片说明只检查开头。** `__biliRetirementImageIdentity` 只匹配 `Image …; request preview …px.`，没有验证剩余说明。原 handle 中带普通文字而当前请求删除该文字时，旧候选仍返回 `verified=true`，可能借旧摘要隐藏真实编辑。真实代理负向在旧候选上失败，并记录 `[image-retirement] accepted 1`；最终补丁要求完整原生说明和完整当前占位，任何额外或改写说明均拒绝特殊复用。工具正文的其他文本须精确保留。

**附件名称内的 SHA 被误计数。** 旧实现要求身份中的 SHA 字符串只出现一次；原生名称是 JSON 字符串，名称本身也可以包含 SHA 或类似 preview 的文本。新增正向在旧候选上以 `actual=false / expected=true` 失败。改为明确解析完整 SHA，或规范 JSON 名称和括号内末尾附件 SHA，不按名称内容猜测身份。与上一项共用原生身份和说明解析，路径中的括号/引号/反斜线正向保留。

**Responses 附加字段被忽略。** 旧 `PlainCore` 只检查 `role`、文本 type 和 text 值；未知 item 字段、文本 annotations 或其他附加字段都可能进入证明，但在构造 canonical 文本行时丢失。旧函数的原历史和当前请求两种侧车均返回 `verified=true`。新增真实代理负向在旧候选上以 `the actual Responses sidecar must remain on the wire` 失败，并记录接受退役；实际当前侧车被旧摘要隐藏。最终核对完整支持的 item/part 字段，未知字段与非图片附件拒绝特殊复用，不丢弃后冒充证明。图片 core 和工具载体也检查不受支持的 opaque 侧车。

**异常 occurrence 可使分配不前进。** 同 ID 追加需要新编号时，超出 JavaScript 安全整数的 suffix 在 `+1` 后可能不再变化。旧 helper 在 `_9007199254740992` 的冲突案例触发 200 ms VM 执行超时；巨大 suffix 也可能生成 Infinity。最终在每次分配前检查安全整数，溢出立即返回当前请求及未证明结果，引用表不变。正常宿主 occurrence 受历史大小限制，此异常不是原事故日志中的已知情况。

以上均是 SF-31 本地衔接实现的遗漏，不改 DSH 事件、数据库 schema、块 payload、引用 ownership 或 B28 诊断。图片还原继续删除；拒绝证明不等于直接放行，仍交回原有严格对账。

## 2. 永久回归与来源

- `patches/host-image-retirement.block.js`：完整原说明/身份与共用 normalized access 解析、Responses 字段证明、工具载体 opaque 拒绝与 occurrence 安全整数检查。
- `scripts/check-host-image-retirement.mjs`：从 28 扩到 32 组，覆盖普通说明文字删除、规范 JSON 名称内 SHA/preview 文本、Responses item/part 侧车、旧/当前请求、opaque 图片侧车和异常整数；原四协议、分批、固定桥接、冷恢复、引用不变及迁移/幂等保留。
- `scripts/check-e2e-mock.mjs`：原说明文字删除与 Responses 文本侧车两项真实代理/SQLite 负向，成功时必须发当前正文/侧车且不能借旧摘要，或由原有契约以 409 拒绝；两项均须记录 continuity not proved，不接受退役。
- SPEC、维护映射、SF-31、AGENTS、CHANGELOG 和补丁目录同步，不另造功能编号。

来源固定 bili npm `0.1.219` / build `9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b`，离线 npm archive SHA-256 为 `0484cfbd9fbfcf8f376a813ba3b646b805f09135dbe0d09e8e767eb63b2f3196`。原 ZIP SHA-256 为 `2807a4127d5736de118045c0bcee011d81ebc099159286a95616b83b907b1fe5`，4457 个事件、22 次退役/220 个目标 occurrence、208 份附件。有限提取实际 DSH NEXT ASAR 的 15 个模块，仅用于结构回放，不运行应用或日志内工具代码。

## 3. 最终候选验证

- 从已核对 SHA 的干净 npm 包运行 `node scripts/install.mjs --build --bili <干净来源>`，替换前检查通过，29.62 秒；只写本仓库生成物。
- 本轮 `patchBuild.id`：`5e99509637f62e8dd2d7b1cdb8d3ca5013e22b36e14a6bc8dcecf6cafb601bdc`，创建时间 `2026-12-21T01:40:39.027Z`。
- 本轮 `readBiliBuild(..., "utf8")` 代理 SHA-256：`1bd9edf012eae601cb808bb3d3105f59dc423cca9ce0cbea7176d9c04c630c54`。

| 检查 | 本轮实际结果 |
| --- | --- |
| 最终产物 `check-host-image-retirement.mjs` | 32 组全部通过；原 28 组保留 |
| 最终产物完整 offline | 24 项脚本全部通过；完整 E2E 53 场景 / HTTP 149 / WS 5 / skipped 0，293.54 秒；新增两个真实代理负向均通过 |
| 原事故完整结构回放 | 22 个独立点 / 220 个目标 occurrence，22 个同会话连续回放点全部通过，229.87 秒；原块/ref、当前图片子集、正文状态、完整追加前缀保持，无新增漂移/缺行。seq 766 / 4154 完成冷恢复及再次压缩，最终源 seq 4444 后的追加与冷恢复完整前缀稳定 |
| 完整旧 0.9.3 迁移 | 全新 Git HEAD vendor 的迁移与 52 个最终 dist 文件逐字节一致，再次应用不变；10.82 秒，成功退出 |
| 文档/条款 | 完整 offline 与最终补写后的 maintenance 均通过：61 个 B/W/I/IMG ID、62 份文档、280 个本地链接；`git diff --check` 通过。最终候选 ID/SHA 与原 ZIP SHA 保持不变 |

完整原日志回放前后的候选 SHA 为本节的 `1bd9edf0…`。只有 seq 2889 的独立案例首次摘要前缀变化：摘要前未覆盖的工具图片与载体实际退役，摘要本身和 block/ref 保持，随后追加/冷恢复前缀稳定；连续回放的原块前缀保持。没有复原像素、补造历史引用或修改 SQLite 诊断来获得通过。

旧候选的新增负向失败和名称正向失败是回归证据，不算最终通过。临时迁移比对脚本首次误把 patcher 的返回对象当作文本，已改为其 `text` 字段；最终从全新旧 vendor 重跑完整管线，不能以失败或半成品验收。

## 4. 条款、边界与交付

本轮增量仅影响 B28/B29/B32 的退役证明；B1–B27、B30–B31、B33、W1–W10、I1–I5、IMG-01–IMG-13 没有其他运行行为变化，IMG-12 继续删除。R1、PCK-01–PCK-05 默认值和接线保持；共 61 个 B/W/I/IMG ID，R1/PCK 另核对。

本轮四处已确认的问题均已修复，最终候选的定向检查、完整 offline、原事故回放及完整迁移/幂等全部取得成功退出结果。

原日志没有原 bili 数据库、完整八个摘要或逐次真实出站体，结构回放不能证明恢复历史 DEAD ref 或保证真实网关缓存命中。未覆盖图片首次真实退役允许一次合理前缀变化，随后追加及冷恢复要求完整前缀稳定。本轮没有升级上游、安装/重启用户插件、修改用户 profile/数据库、提交、推送、打标签或发布。

全部执行会话已收取最终退出状态，模拟代理、回环网关、socket、隔离数据库与仅用于检查的 `caffeinate` 已退出。任务准备目录（干净来源、原数据副本、旧候选、迁移副本和临时报告）已删除，按精确 pack 命令/任务路径确认的本任务 npm debug log 已删除；npm 缓存与用户原有进程/文件保持。检查产生的 image-config、install、check-install、log-proxy、parse-check、e2e-mock 临时项均为零，无残留本任务进程。工作保留在本地 `fix/follow-host-image-offload` 分支的 0.9.4 候选。
