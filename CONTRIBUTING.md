# Contributing to publish-kit

感谢关注和贡献 `publish-kit`！在提交 PR 或修改脚本前，请务必阅读以下约定。

---

## 核心贡献红线（不可打破）

1. **绝不点击「发布 / 发表 / 发送 / 提交投稿」**：所有浏览器自动化终点一律停在发布按钮前（`ego` 末步 `--handoff 1`），公众号仅推/存草稿箱。
2. **绝不绕过登录、验证码或 2FA**：遇登录失效或风控，返回 `LOGIN_REQUIRED` 让人工处理。
3. **小红书零自动化且零 HTTP**：严禁添加任何小红书浏览器填单脚本或域名请求逻辑。
4. **不提交隐私与运行态文件**：不要提交 `config.yaml`、`wechat-ip.json`、`logs/`、`screenshots/`、`publish-ledger.yaml` 或任何包含真实账号/内部路径的文件。

---

## 修复平台选择器（Probe-First 原则）

各平台网页端会不定期改版。出现「逻辑看着对但结果恒空 / 点击无效」时：

1. **先读目标文件头部的坑位注释**以及 [`skills/publish-kit/references/troubleshooting.md`](skills/publish-kit/references/troubleshooting.md)。
2. **用真实页面状态验证**：写一次性探针脚本检查真实 DOM / 坐标 / `shadowRoot` / 弹层遮罩，**不要靠盲猜加 `sleep` 或改超时**。
3. **补充可观测性与防御判据**：如回读控件值、检查弹窗是否真正关闭、使用 `clickVerified` 做坐标校验。

---

## 新增平台适配器清单

如果要支持新平台或新形态：

1. 在 `schemas/targets/<platform>.<format>.json` 定义 target schema 与 `page_controls`（`script` 指向 `platforms/<name>.mjs`）。
2. 在 `platforms/<name>.mjs` 实现 ESM 驱动（支持 `driver-contract.mjs`、`__OP_NO_AUTORUN` 守卫、`clickVerified`、strict skip-unset、绝不点击发布）。
3. 在 `core/lib/registry.mjs` 与 `lib/platforms.mjs` 注册元信息。
4. 运行 `npm run check:matrix`、`npm run check:secrets` 与 `npm test`。

---

## 本地校验

提交前请确保以下检查全部通过：

```bash
# 1. 语法检查
node --check platforms/<file>.mjs

# 2. SSOT 能力矩阵与脱敏检查
npm run check:matrix
npm run check:secrets

# 3. 运行全量离线测试（Node 18/20/22 跨平台）
npm test

# 4. 预览 npm 打包清单，确认无多余运行文件混入
npm pack --dry-run
```
