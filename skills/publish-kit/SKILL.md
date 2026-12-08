---
name: publish-kit
description: |
  多平台「自动填单」工具（publish-kit）。把备好的图文/视频/长文填进发布表单，
  停在「发布」按钮前交人点击；15 条自动通道（Playwright CDP + ego lite）+ 小红书人工。
---

# publish-kit

> 只填到「发布」按钮前，**绝不点击发布**。一律用 `--json` 单轮执行，按 `exitCode` 与 `nextAction` 立即收工。

## 7 条发布铁律

1. **绝不点击发布**：浏览器停在发布按钮前（`ego` 末步 `--handoff 1`），公众号仅推草稿箱。
2. **绝不自动登录 / 过验证码 / 2FA**：遇登录失效报 `ASK_USER_LOGIN`，由用户扫码。
3. **绝不猜业务字段**：合集/频道/领域/分区/配乐留空即跳过并告警，不编造默认值。
4. **绝不重复发布 / 绝不重试 `sent_unconfirmed`**：`ALREADY_TOUCHED` 5 态拦重填；`sent_unconfirmed` 即使传 `--allow-repeat` 也硬阻断。
5. **长文不分期不切片**：6 条长文线整篇直出，禁分期后缀 `(1/2)` 或截断；公众号 >20k 自动转网页通道。
6. **小红书零自动化且零 HTTP**：仅 `via: manual` 备料，禁浏览器操作与任何 GET/HEAD 探活。
7. **单轮 `--json` 即停**：禁轮询、禁盲目重跑、禁翻 `screenshots/`，按 `nextAction` 汇报后停止。

## 单轮 `--json` 与 `nextAction`

```bash
node bin/doctor.cjs --no-launch --json
node bin/channel-probe.cjs --json
node bin/publish-manifest.cjs <manifest.yaml> --check-only --json
node bin/publish-manifest.cjs <manifest.yaml> --json          # 推荐；同物料可用 publish-all --json
```

| `exitCode` | `nextAction` | 处置 |
|---|---|---|
| `0` | `REPORT_AND_STOP` | 成功（含 `partial: true`），汇报 `results` / `failedSlots` / `manual` 后停止 |
| `2` | `FIX_ARGUMENTS` | CLI 参数错误，按提示修正 |
| `10` | `FIX_CONTENT_OR_MANIFEST` | 体检或清单失败（`--strict` 或全槽位失败），报出缺失物料 |
| `11` | `ASK_USER_LOGIN` | 登录失效或公众号凭证/白名单问题，请用户人工扫码 |
| `12` | `SKIP_OR_CONFIRM_REPEAT` | 台账防重或配额拦截（`sent_unconfirmed` 禁重试） |
| `20` | `REPAIR_CHANNEL` | CDP/ego 通道不可用，先跑 `doctor` 修通道 |
| `30` | `INSPECT_LOGS_AND_RETRY` | 运行期或部分槽位失败，汇报 `failedStep` 与日志路径 |

## 非阻塞部分发布（Unbound-Gate）

- **默认 `--strict` 关闭**：单槽位物料/台账/配额失败仅隔离该槽位（`partial: true`、`failedSlots`、`resumeSkipped`、`quotaSkipped`），其余槽位照常执行；加 `--strict` 全量拦截。
- **可选资源降 WARN**：缺可选封面（`cover`/`vertical`/`horizontal`/`cover16x9`）或长文 `mediaDir` 仅 WARN 并清空。
- **`bodyFallback`**：分稿不存在时回退兜底稿并 WARN。
- **外链口径**：长文默认允许外链（`allowUrls: true`）；短图文/视频默认仅 WARN，调用 `lib/preflight.cjs` 传 `forbidUrls: true` / `forbidContacts: true` / `strict: true` 才 FAIL（CLI `--strict` 用于编排级清单/台账/配额全量阻断）。
- **3 泳道并发=6**：默认浏览器并发 **6**（`KIT_BROWSER_CONCURRENCY` 覆盖）；`api` 泳道（公众号）独立并行；`exclusive` 槽位串行。

## 15 条自动通道 + 人工小红书

- **视频 (5)**：`douyin.cjs --kind video` · `bilibili.cjs` · `zhihu.cjs` · `weibo.cjs` · `shipinhao.cjs`
- **图文 (4)**：`douyin.cjs --kind image` · `weibo-image.cjs` · `zhihu-pin.cjs` · `wechat.cjs`（newspic API）
- **长文 (6)**：`wechat-article.cjs`（API ≤2万字）/ `wechat-article-browser.cjs`（>2万字）· `zhihu-article.cjs` · `weibo-article.cjs` · `toutiao-article.cjs` · `bilibili-opus.cjs` · `douyin-article.cjs`
- **人工 (1)**：`xiaohongshu`（`via: manual`，零自动化 & 零 HTTP）
- **双驱动**：`playwright`（CDP Chrome）vs `ego`（`lib/ego-direct.cjs` 直调，无 PowerShell 冷启动；Windows 有浏览器槽位时 `bin/ego-window-restore.ps1` 自动恢复窗口）。
- **辅助**：`node bin/convert.cjs wechat|zhihu --in <md> --out <html> --json` · `node bin/login.cjs <平台> --json`。

## 平台上限与软线（以代码为准）

| 平台 | 图文（`image`） | 视频（`video`） | 长文（`longform`） |
|---|---|---|---|
| **公众号** | 标题 ≤20，正文建议 ≤1265 字（>2200 UTF-8 字节本地预警，超限由微信服务端报 `45166`），≤20 图（首=封面） | — | 标题 ≤64，API ≤20000 字（超限转网页） |
| **抖音** | 标题 ≤30，正文软线 1000（建议 ≤900），≤35 图 | 标题 ≤30，正文软线 1000（建议 ≤900） | 标题 ≤30，正文 ≤20000 |
| **视频号** | — | **短标题 ≤16（硬闸）**，正文软线 1000 | — |
| **B站** | — | 标题 ≤80，**`--tags` 必填** | 标题 ≤50，正文 ≤100000（免 tags） |
| **知乎** | 正文软线，默认填标题框（加 `--title-in-body` 时并入首行） | 标题 ≤100 | 标题 ≤100 |
| **微博** | 正文软线 2000（建议 900），`#tag#` | — | 标题 ≤32，正文 ≤90000 |
| **头条** | — | — | 标题 ≤30 |

详参 `references/commands.md` 与 `references/troubleshooting.md`。
