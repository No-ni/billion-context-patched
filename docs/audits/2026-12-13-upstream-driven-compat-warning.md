# 按上游公开验证记录提示 DSH 版本（2026-12-13）

## 用户决定

用户明确要求：自动检查当前 DSH 版本；哪些版本上游已经验证通过，就直接以该记录作为提示判断依据。dsh.so 对 `billion-context@0.1.219` 的当前公开记录是 DSH `0.2.3-alpha.2` 与 `0.2.3-alpha.4`。系统不把两项离散实测外推为版本区间；未列或无法识别时提示“未列入/无法确认”，不宣称不兼容。

## 实现

- `scripts/patch-bili-agent.mjs` 给 0.1.219 的共享代理 chunk 增加只读 `GET /__bili/plugin/compatibility`。Node 端从实际 chunk 路径向上最多八层读取 `node_modules/@deepseek-ai/dsh/package.json`。这沿用上游 `dsh-native.js` 中 `walkUpNodeModuleVersion` 的同一包路径和步数，不读取桌面产品显示版本或 User-Agent。
- 响应为 `{ dshRuntimeVersion: string | null }`；跨源请求时返回请求 Origin 的 CORS 响应，供 DSH 客户端读取。未找到或清单损坏时为 `null`，不影响插件请求和会话数据。
- `scripts/patch-bili-client.mjs` 在上下文页加载和点“刷新”时读取该端点。精确命中 `0.2.3-alpha.2` 或 `0.2.3-alpha.4` 不提示；其他版本或未知版本显示可关闭的非阻断提示，仍可继续使用。按精确 DSH 版本和公开名单标识保存“我知道了”，切换 DSH 版本或更新名单会重新判定。原有默认收起的详细说明与 dsh.so 证据链接保留。
- 版本名单源自上游公开验证记录。本定制包因此按用户决定使用这些记录作为提示豁免条件，但未声称定制包本身经过相同的上游认证。

## 验证

- `node scripts/install.mjs --build`：成功生成仓库候选；未安装到用户 DSH，也未启动或重启 DSH。
- `node scripts/check-upstream-ux.mjs`：通过。临时 node_modules 目录验证从代理路径向上查找精确版本与坏清单降级；假响应验证版本 JSON 和 CORS；客户端检查精确匹配、未知输入、离散版本不扩展、按版本隔离确认状态、刷新重查和可关闭非阻断展示。
- `node scripts/check-all.mjs --offline`：20 个入口全部通过，Mock E2E 46 项通过，零跳过。
- `node scripts/check-maintenance.mjs`：稳定条款、文档和本地链接通过。
- 候选 package version `0.9.0`，构建标识 `6de806c97bcbe245b4dc0c39f07506be36933b940103fc97dc19c66e49dd5971`。

## 未覆盖

离线检查验证了检测算法与 UI 逻辑，但没有在真实 DSH 窗口确认 CORS、安装目录下的 `@deepseek-ai/dsh` 查找结果，或警示卡的最终视觉效果；没有执行 host 模块门禁、安装或重启。当前工作树已有其他未提交改动，本轮未清理、暂存、提交或推送。
