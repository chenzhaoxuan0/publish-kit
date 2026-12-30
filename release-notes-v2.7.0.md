# publish-kit v2.7.0

本版把「定时发布」从**只读校验**升级为**真填写（填入 + 回读）**：review 模式下按 `fields.schedule_at` 的未来时刻切到平台的定时控件、写入时刻、回读核对，**停在最终提交前**交本人点。默认语义不变（`false` / 缺省 = 跳过不动）；新增统一契约层与离线窗口校验，13 个目标真填写（12 个 live 实测通过；YouTube 走 API 参数 `status.publishAt`，按约定不真上传）。默认浏览器仍为 `ego-lite`，可选 Chrome 159 人工交接通道保持不变。

## Highlights（新增与改进）

- **统一契约层 `schedule_window` / `schedule_support`**：目标 schema 的 `fields.schedule_at` 里写平台窗口（`min_ahead_minutes` / `max_ahead_minutes` / `step_minutes` / `evidence` / `note`），无定时能力的目标写 `schedule_support`（`unsupported` / `absent` / `forbidden` / `unprobed` + 原因）。纯函数落在 `core/lib/schedule-window.mjs`，validator 与驱动共用同一份。
- **离线快速失败**：`validate` / `doctor` / `submit --dry-run` 注入 `now` 做窗口判断 —— 格式错 `SCHEDULE_FORMAT_INVALID`、太早 `SCHEDULE_TOO_SOON`、太晚 `SCHEDULE_TOO_FAR`、目标不支持 `SCHEDULE_UNSUPPORTED`（消息写明该平台窗口与原因）。
- **回执语义修正**：旧版 cancel-only 只读校验**不再记 `applied`**（此前 `applied(…,'verified_readonly')` 会被误读成「已定时」），改为独立的 `verified_readonly` 桶（`schedule_set: false`）；真填写成功才是 `applied` + `schedule_set: true`（`actual` 是页面回读到的真实值）；失败是 `failed` + `scheduleFailed: true`（**不降级为立即发布**）。
- **13 个目标真填写（12 个 live 实测通过；YouTube 走 API 参数 `status.publishAt`，按约定不真上传）**：抖音图文 / 视频 / 文章、头条视频 / 文章、视频号视频、B站视频 / 专栏、知乎想法 / 专栏 / 视频、X（浏览器安排表）、YouTube（`schedule_at` 作为 `publish_at` 的别名，API 仍发 `status.publishAt`）。所有目标都停在最终提交前交人工点：抖音停在「定时发布」按钮前、头条停在弹窗确认按钮前、视频号停在「发表」前、B站留在定时态、知乎「发布设置」浮层保持勾选并显示所选时刻、X composer 按钮变「Schedule」但绝不点它。
- **平台实测窗口（13 个真填写目标）**：

  | 目标 | 最小提前 | 最大提前 | 粒度 | 依据 |
  |---|---:|---:|---|---|
  | `douyin.article` / `douyin.video` / `douyin.image` | 2 小时 | 14 天 | 1 分钟 | page_copy「支持2小时后及14天内的定时发布」 |
  | `toutiao.video` / `toutiao.article` | 2 小时 | 7 天 | 1 分钟 | page_copy「请选择当前时间后 2小时 至 7天 进行定时发布」 |
  | `shipinhao.video` | 1 小时 | 30 天 | 1 分钟 | probed（无页面文案：日历禁过去时刻 + 只能往后翻一个月） |
  | `bilibili.video` | 5 分钟 | 15 天 | **5 分钟** | page_copy（分钟列只有 00/05/…/55 五档，非 5 整倍吸附并告警） |
  | `bilibili.article` | 2 小时 | 7 天 | 1 分钟 | page_copy（须在 `visibility=self` 之前） |
  | `zhihu.article` / `zhihu.pin` / `zhihu.video` | 30 分钟 | 48 小时 | 1 分钟 | page_copy |
  | `x.post`（浏览器） | 5 分钟 | 1 年 | 1 分钟 | docs |
  | `youtube.video` | 15 分钟 | 1 年 | 1 分钟 | docs（API 别名，不真上传） |

## 只读探查结论（任务 C）

- `wechat.article` → `unsupported`：定时发表位于 `#js_send` 发表流程内（红线后，不探不点）。
- `weibo.post` → `unsupported`：定时微博是 VIP 皇冠门控（普通账号不可用）。
- `toutiao.post` / `weibo.article` / `weibo.video` → `absent`：入口页 / 编辑器可见 DOM 无定时控件。
- `wechat.newspic` → `absent`（2026-12-31 补探定案）：进入公众号「新的创作→贴图」编辑器（`appmsg_edit_v2?type=77&createType=8`）全页无任何定时控件或文案 → 图片消息只能立即发表。
- `xiaohongshu.*` → `forbidden`：红线——零自动化、零 HTTP 探活。

## 实站证据与修复

- **W1（抖音×3 / 视频号 / 头条×2，6/6 PASS）**：抖音三线停在「定时发布」按钮前；头条弹窗主按钮（「定时发布」/「预览并定时发布」）按红线**不点**，留在弹窗交人工点；视频号停在「发表」前。证据在 `release-tests/2026-12-31-schedule-fill/w1/`。
- **W2（B站×2 / 知乎×3 / X，5/5 真填写 PASS）**：
  - B站专栏：真实 DOM 是 `div.date-input` + `div.calendar-popup`（日格 `div.date-cell`）+ 两列时分面板 + `button.confirm-button`「确定」；上一轮「原生 input setter」路径已证伪删除。
  - 知乎三线（article / pin / video）：弹窗「确认」后「发布设置」浮层整体卸载 → 成功判据改为**重开浮层后读真实状态**（`input.checked` 或页面所选时刻文本），弱证据 `modal_pickers` 已删。
  - B站视频：定时开关在视口下方需先 `scrollIntoView`；时刻面板是两列 `span.time-picker-panel-select-item`（24 时 / 12 分 = **5 分钟粒度**）→ 驱动按 x 坐标聚类分列点选并向下吸附 + 告警。
  - 证据在 `release-tests/2026-12-31-schedule-fill/w2/`（含 w1/w2 汇总与 NOTE）。
- `schedule_at` 兼容三种值：具体时刻字符串（ISO-8601 带显式时区，或 `YYYY-MM-DD HH:MM` / `YYYY-MM-DDTHH:MM` 按 Asia/Shanghai 解释）→ 真填写；`true` / `readonly_verify` / `verified_readonly` → 旧版只读校验；`false` / 缺省 → 跳过。
- 能力矩阵 `schedule_at` 行如实标注：真填写 ✅（备注「fill+readback，停在确认前」）/ 仅校验 ⚠️ / 不可 ❌（写原因）。

## 质量门禁

- 能力矩阵：`--check`（22 活跃 + 0 待建；auto 194/237 = 81.9%；grand 299 控件；❌=29 ❓=0）、`--check-readme README.md`、`--check-prep upstream-prep.md`（22 目标、待核验 1）全绿。
- 脱敏：`node core/lib/secret-scanner.mjs --dir .` 0 命中。
- 离线测试：`npm test`（`node tests/run-all.mjs`）**16/16 套件通过，0 失败**；语法检查 113/113。
- 外层 operation 集成套件（含 W1 6 套 + W2 8 套定时用例）：**82/82 套件通过，0 失败**（445s）。
- 脱敏复核：204 文件 0 命中。
- `node bin/publish-kit.mjs --version` 输出 `publish-kit v2.7.0`。

## 安装方式

- **方式一（从仓库安装）**：
  ```bash
  git clone https://github.com/chenzhaoxuan0/publish-kit.git
  cd publish-kit
  # 仅默认 EgoLite / 官方 API：
  npm ci --omit=optional --ignore-scripts
  # 启用可选 Chrome 159 通道（Node 20+）：
  npm ci --include=optional --ignore-scripts
  ```
- **方式二（从本页 Release 附件安装）**：下载附件 `publish-kit-2.7.0.tgz` 后执行 `npm install -g ./publish-kit-2.7.0.tgz`（或局部 `--prefix` 安装），运行 `publish-kit --version` 应输出 `publish-kit v2.7.0`。
