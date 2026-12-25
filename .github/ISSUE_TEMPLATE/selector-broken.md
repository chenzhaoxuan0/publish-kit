---
name: 平台改版 / 选择器失效反馈
about: 上报某平台创作者后台改版导致的填单失败或选择器失效
title: "[platform] 简要描述现象"
labels: platform-selector
---

### 基本信息
- **平台与形态**：（例如：`douyin / video`、`zhihu / longform`）
- **运行通道**：`playwright` / `ego` / `api`
- **操作系统与 Node 版本**：（例如：Windows 11 / Node 20）

### `doctor` 与命令输出
请脱敏（去掉路径里的用户名或凭证）后贴出以下输出：
```bash
node bin/doctor.cjs --no-launch --json
```

### 复现步骤与日志末尾
1. 执行的命令（如 `node bin/publish-manifest.cjs ... --json`）：
2. 返回的 `exitCode` / `failedStep`：
3. 对应 `logs/` 日志最后 30 行（请先脱敏）：

### 页面变化说明（如有）
- 创作者后台页面 URL 或按钮文字/弹层交互是否有新改版：
