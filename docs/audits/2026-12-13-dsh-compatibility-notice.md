# DSH 兼容性说明审计（2026-12-13）

## 结论

插件增加非阻断的兼容性说明，不声明连续支持范围，不探测当前 DSH 版本，不改安装规则。

- 推荐版本：DSH `0.2.3-alpha.4`。
- 上游 `billion-context@0.1.219` 的市场公开 L5 运行验证通过记录：DSH `0.2.3-alpha.2`、`0.2.3-alpha.4`。
- 其他版本未列即未实测，不推定兼容或不兼容。
- 记录针对上游原版，不证明本定制构建也获官方验证。
- 我们插件没有 `engines.dsh` 或 DSH peer 限制；提示明确表示不会按 DSH 版本拦截安装。

证据来源：[dsh.so billion-context 市场页](https://www.dsh.so/zh/artifact/billion-context)，页面数据截至 2026-12-12 UTC；兼容矩阵和版本卡显示上述两项 `0.1.219` 验证。上游 `vendor/billion-context/package.json` 为 `0.1.219`，无 `engines.dsh` 与 `peerDependencies`。

## 实现与边界

`scripts/patch-bili-client.mjs` 在会话「上下文」页工具栏添加默认收起、键盘可展开的中英文说明和公开证据链接。提示只提供推荐和公开记录，不尝试读取或猜测当前宿主版本，也不通过把离散实测记录外推成范围来判定版本是否兼容。

根 `package.json` 只有 Node 版本范围 `^22.19.0 || >=24.0.0`。DSH 固定版本检查仍属于维护者 host 自动测试门禁，不进入产品安装或启动判定。

## 验证结果

- `node scripts/install.mjs --build`：候选生成成功。上游 `dsh-native-client.js` 保持干净，W8/W9 由构建补丁派生进生成客户端。
- `node scripts/check-upstream-ux.mjs`：通过；检查兼容文案、推荐/实测版本、未测与定制构建边界、非阻断说明、折叠与键盘展开、公开链接、残缺补丁拒绝及重复应用幂等。
- `node scripts/check-maintenance.mjs`：通过；60 个稳定条款 ID、50 份文档、193 个本地链接。
- `node scripts/check-all.mjs --offline`：20 个检查入口全部通过；Mock E2E 46 项通过、零跳过。
- 构建版本 `0.9.0`，`patchBuild.id` 为 `3aa2932a31d393da9771048b29d90c7710f443e5a40cdb741d5c8fc7de997ca7`。

离线门禁不含 DSH 客户端真实窗口、宿主模块兼容性、真实模型或网关验证。本次没有安装候选或重启 DSH，因此真实窗口里的按钮展开、链接打开及最终视觉尚未验收；不以自动检查替代这一步。

## 后续变更（2026-12-13）

本审计前文记录的是静态说明版本。按用户后续决定，当前实现已改为读取实际 DSH 内核版本，并以此页记录的上游精确实测点作为可不提示名单。实现、检查及本轮未安装边界见[自动兼容提示审计](2026-12-13-upstream-driven-compat-warning.md)；本文件前文作为此前实现的历史记录保留。
