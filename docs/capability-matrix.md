# 全平台上传页能力矩阵（SSOT 自动生成）

> **自动生成文件，请勿手工编辑。**
> 单一事实源（SSOT）：`schemas/targets/*.json`（22 份活跃 Target）+ `schemas/planned-targets.json`（已探待建与候选拓展平台）。
> 重新生成：`node core/gen-capability-matrix.mjs`｜漂移与脱敏门禁：`node core/gen-capability-matrix.mjs --check`。
> 本表统计目标契约中的控件。验收轮次与备注记录历史观察，不能推断当前账号或 Chrome 实站成功率。
> 三阶段边界：离线预演（`doctor` / `validate` / `submit --dry-run`）≠ 真实回读（实站填单并读回表单状态）≠ 最终人工确认（本人核对并点击发布）；16 个浏览器目标通过离线预演不代表实站支持或通过。
> 实际分流请查看 `validate` 的 `targets`。默认浏览器为 `ego-lite`。Chrome 是可选的人工交接通道，须显式指定 `--mode review`，不支持 `--mode draft`，不会自动发布。

**状态图例**：
- `✅` `supported`：已支持（契约与驱动已实现，具体见备注验收轮次）
- `❌` `unsupported`：未支持（页面存在该控件，当前未实现）
- `⚠️` `partial`：部分/受限（部分枚举、仅只读、平台改版/回弹或受登录/账号门控）
- `🚫` `forbidden_write`：策略禁用/红线（发布/提交/群发、广告/付费/激励开关及小红书零自动化）
- `❓` `unprobed`：未全量探查（如空稿态条件渲染未展开区域，明确暴露缺口）

**覆盖率口径**：`可自动化覆盖率 = ✅ / (总 - 🚫)`；并列原始比 `✅ / 总`。

---

## 第 1 部分：平台总览表（Summary Table）

| Target ID | 通道类型 | 总控件 | `✅` 已支持 | `❌` 未支持 | `⚠️` 部分/受限 | `🚫` 策略红线 | `❓` 未全探 | 可自动化覆盖率 (`✅/(总-🚫)`)｜原始比 |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `bilibili.article`（B站专栏文章） | 默认 EgoLite | 14 | 11 | 0 | 2 | 1 | 0 | **84.6%** (11/13)｜11/14 |
| `bilibili.video`（B站） | 默认 EgoLite | 28 | 17 | 4 | 3 | 4 | 0 | **70.8%** (17/24)｜17/28 |
| `douyin.article`（抖音长文） | 默认 EgoLite | 12 | 10 | 1 | 0 | 1 | 0 | **90.9%** (10/11)｜10/12 |
| `douyin.image`（抖音） | 默认 EgoLite | 18 | 12 | 0 | 2 | 4 | 0 | **85.7%** (12/14)｜12/18 |
| `douyin.video`（抖音） | 默认 EgoLite | 19 | 13 | 0 | 2 | 4 | 0 | **86.7%** (13/15)｜13/19 |
| `shipinhao.video`（视频号） | 默认 EgoLite | 15 | 12 | 1 | 0 | 2 | 0 | **92.3%** (12/13)｜12/15 |
| `toutiao.article`（今日头条长文） | 默认 EgoLite | 12 | 8 | 0 | 1 | 3 | 0 | **88.9%** (8/9)｜8/12 |
| `toutiao.post`（头条微头条） | 默认 EgoLite | 10 | 6 | 2 | 0 | 2 | 0 | **75.0%** (6/8)｜6/10 |
| `toutiao.video`（头条视频） | 默认 EgoLite | 12 | 9 | 1 | 0 | 2 | 0 | **90.0%** (9/10)｜9/12 |
| `wechat.article`（公众号长文） | 默认官方 API，按稿件选择网页 | 23 | 14 | 3 | 2 | 4 | 0 | **73.7%** (14/19)｜14/23 |
| `wechat.newspic`（公众号） | 官方 API（可选 EgoLite 补项） | 11 | 7 | 2 | 1 | 1 | 0 | **70.0%** (7/10)｜7/11 |
| `weibo.article`（微博长文） | 默认 EgoLite | 11 | 8 | 2 | 0 | 1 | 0 | **80.0%** (8/10)｜8/11 |
| `weibo.post`（微博） | 默认 EgoLite | 9 | 7 | 1 | 0 | 1 | 0 | **87.5%** (7/8)｜7/9 |
| `weibo.video`（微博） | 默认 EgoLite | 15 | 12 | 1 | 1 | 1 | 0 | **85.7%** (12/14)｜12/15 |
| `x.post`（X） | 默认 EgoLite，可选 X API | 8 | 7 | 0 | 0 | 1 | 0 | **100.0%** (7/7)｜7/8 |
| `youtube.video`（YouTube） | 官方 API | 14 | 14 | 0 | 0 | 0 | 0 | **100.0%** (14/14)｜14/14 |
| `zhihu.article`（知乎专栏文章） | 默认 EgoLite | 17 | 9 | 5 | 2 | 1 | 0 | **56.3%** (9/16)｜9/17 |
| `zhihu.pin`（知乎） | 默认 EgoLite | 11 | 6 | 4 | 0 | 1 | 0 | **60.0%** (6/10)｜6/11 |
| `zhihu.video`（知乎） | 默认 EgoLite | 12 | 8 | 2 | 1 | 1 | 0 | **72.7%** (8/11)｜8/12 |
| **小计 A：19 个自动化 Target** | **`automation=auto`** | **271** | **190** | **29** | **17** | **35** | **0** | **80.5%** (190/236)｜190/271 |
| `xiaohongshu.card_pack`（小红书卡片） | 人工备料（零自动化/零 HTTP） | 5 | 0 | 0 | 0 | 5 | 0 | **N/A**（策略全禁）｜0/5 |
| `xiaohongshu.note`（小红书） | 人工备料（零自动化/零 HTTP） | 11 | 0 | 0 | 0 | 11 | 0 | **N/A**（策略全禁）｜0/11 |
| `xiaohongshu.video`（小红书） | 人工备料（零自动化/零 HTTP） | 11 | 0 | 0 | 0 | 11 | 0 | **N/A**（策略全禁）｜0/11 |
| **总计（22 个已纳管/已探查入口）** | **19 自动 + 0 已探 + 3 人工** | **298** | **190** | **29** | **17** | **62** | **0** | **80.5%** (190/236)｜190/298 |

---

## 第 2 部分：分平台 `✅/❌/⚠️/🚫/❓` 全量明细表

### 2.1 `bilibili.article`（B站专栏文章）

> 驱动：`platforms/bilibili-opus.mjs`｜入口：`https://member.bilibili.com/platform/upload/text/new-article`｜统计：总 14｜✅ 11｜❌ 0｜⚠️ 2｜🚫 1｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `title` | 标题 | textarea (≤50字) | 编辑器顶部 | `fields.title` | ✅ | —（必填） | R11 | 已 live 验收（R7/R9/R11） |
| `body` | 正文（TipTap 两段式） | TipTap ProseMirror (≤100k) | 编辑器主区 | `fields.body_file` | ✅ | —（必填） | R11 | 已 live 验收；无 iframe |
| `inline_images` | 正文插图（本地文件两段式） | 剪贴板 File 粘贴 + 图床回读 | 编辑器主区 | `assets.inline_images` | ⚠️ | ✅ 零触碰 | R11 | PNG/JPG 已 live（R7）；GIF 存在 30s 滞留/读属性失败（RT-D15） |
| `cover` | 自定义封面（开关+上传+裁剪） | switch + dialog 上传 | 底部「发布设置」面板 | `assets.cover` | ✅ | ✅ 零触碰 | R7 | 已 live 验收（.cover-image img 回读） |
| `original` | 原创声明 | checkbox (vui_checkbox) | 「发布设置」面板 | `fields.original` | ✅ | ✅ 零触碰 | R7 | 已 live 验收 |
| `ai_generated` | AI 辅助创作声明 | checkbox (vui_checkbox) | 「发布设置」面板 | `fields.ai_generated` | ✅ | ✅ 零触碰 | R9 | 已 live 验收（R7/R9） |
| `visibility` | 可见范围（所有人/仅自己） | radio (vui_radio) | 「发布设置」面板 | `fields.visibility` | ✅ | ✅ 零触碰 | R9 | 已 live 验收（round1/R9） |
| `comment_enabled` | 评论开关 | switch (vui_switch) | 「发布设置」面板 | `fields.comment_enabled` | ✅ | ✅ 零触碰 | R9 | 已 live 验收（round1/R9） |
| `featured_comment` | 精选评论 | switch (vui_switch) | 「发布设置」面板 | `fields.featured_comment` | ✅ | ✅ 零触碰 | R9 | 已 live 验收（round1/R9；按固定序避开互斥） |
| `schedule_at` | 定时发布（开关+时间面板） | switch + date-time-picker | 「发布设置」（+2h~7d） | `fields.schedule_at` | ⚠️ | ✅ 零触碰 | R9 | 仅支持只读校验面板展开，不设未来时间 |
| `doc_import` | 文档导入（.docx/.md） | shadowRoot file input | 工具条 <eva3-toolbar-import> | — | ✅ | ✅ 零触碰 | synthetic-fill | 已 live 验收（form-controls 独立支持）；未映射至 publish.json |
| `topics` | 添加话题 | button.vui_button.topic-button + .topic-dialog | 「发布设置」面板 | `fields.topics` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-1 offline implemented: 搜索 + .topic-item-name 选中 + 点空白区关闭（Escape 无效）；待 r20-04 live 验收 |
| `anthology` | 选择文集 | button.vui_button.collection-button + .collection-dialog | 「发布设置」面板 | `fields.anthology` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-1 offline implemented: 仅匹配现有文集，绝不自动新建（未命中诚实报 anthology_not_found 并点 .vui_dialog--close）；待 r20-04 live 验收 |
| `publish_btn` | 发布 / 保存为草稿按钮 | action button | 底部栏 | — | 🚫 | — | R11 | 红线#1 永不点击发布 |

### 2.2 `bilibili.video`（B站）

> 驱动：`platforms/bilibili.mjs`｜入口：`https://member.bilibili.com/platform/upload/video/frame`｜统计：总 28｜✅ 17｜❌ 4｜⚠️ 3｜🚫 4｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `video_upload` | 视频文件上传 | file input (chooser) | 入口页（上传后渲染表单） | `assets.video` | ✅ | —（必填） | R15 | 已 live 验收（R7/R12/R14/R15）；mp4/mov/mkv |
| `title` | 稿件标题 | input (≤80字) | 基本设置（媒体门控） | `fields.title` | ✅ | ✅ 零触碰 | R15 | 已 live 验收；逐字输入+回读 |
| `body` | 简介 | contenteditable (≤2000字) | 基本设置（媒体门控） | `fields.body_file` | ✅ | —（必填） | R15 | 已 live 验收 |
| `cover` | 双比例封面（4:3 + 16:9） | 弹窗双槽上传+裁剪 | 基本设置（媒体门控） | `assets.cover_4x3 / cover_16x9 / cover` | ✅ | —（驱动必填 requiresCover） | R15 | 已 live 验收；P0 已加免重开终验优化（双槽 bgChanged 时跳过重开） |
| `category` | 分区（二级级联） | cascade picker | 基本设置（系统默认推荐） | `fields.category` | ✅ | ✅ 零触碰 | R11 | 已 live 验收（R7）；R11 后不猜不走 config 兜底 |
| `tags` | 标签（≤10 个） | chip input + 热词预检 | 基本设置（媒体门控） | `fields.tags` | ✅ | ✅ 零触碰 | R15 | 已 live 验收；放填单最后防重绘冲 chip |
| `collection` | 加入合集 | select picker | 基本设置（需账号 Lv2 权益） | `fields.collection` | ⚠️ | ✅ 零触碰 | R11 | 驱动已实现 setBilibiliCollectionExact；账号未达 Lv2 未 live 验收 |
| `source_type` | 类型（自制/转载）与转载来源 | radio + url input | 基本设置（R9/R15 实测平台无该行） | `fields.source_type / source_url` | ⚠️ | ✅ 零触碰 | R15 | D-13a：R9×2 + R15 三次实证页面无入口，如实报 type_option_missing |
| `ai_generated` | 创作声明（AI 辅助创作，legacy） | select dropdown | 基本设置（或折叠区内） | `fields.ai_generated` | ✅ | ✅ 严格 skip-unset（OP_STATELESS=1 cfg.declareAi 禁用） | R15 | legacy 兼容；优先使用 content_declaration |
| `content_declaration` | 创作声明（R18 安全 5 枚举） | .statement-main .bcc-select + li.bcc-option | 基本设置 | `fields.content_declaration` | ✅ | ✅ 严格 skip-unset | R18 | Wave 4L-3 live-verified (r19-02 29/29 PASS, 68.1s); none/ai/fiction/personal_view/reprint |
| `content_declaration_forbidden_options` | 创作声明禁止项（内容含营销信息 / 内容为自制：未经作者允许，禁止转载） | select option（只读禁止） | 基本设置 | — | 🚫 | —（只读禁止） | R18 | 红线 forbidden_write：schema enum 排除、validator 拒收、driver 硬阻断 |
| `schedule_at` | 定时发布（只读校验） | .time-container .switch-container + .time-picker | 基本设置（≥5min~≤15天） | `fields.schedule_at` | ✅ | ✅ 严格 skip-unset | R18 | Wave 4L-3 live-verified (r19-02 29/29 PASS, 68.1s); cancel-only verify via toggle ON then OFF, never confirm |
| `commercial_promotion` | 商业推广（增加商业推广信息） | checkbox | 基本设置 | `fields.commercial_promotion` | 🚫 | —（只读告警） | R10 | 红线 forbidden_write；驱动只读检测意外勾选 |
| `watermark` | 更多设置·添加水印 | checkbox（默认开） | 折叠区「更多设置」 | `fields.watermark` | ✅ | ✅ 全未填时零展开短路（P0） | R15 | 已 live 验收（R12b/R14-A/R15）；先读后点，true 免点 |
| `video_visibility` | 更多设置·可见范围（公开/仅自己） | radio (check-radio-v2) | 折叠区「更多设置」 | `fields.video_visibility` | ✅ | ✅ 全未填时零展开短路（P0） | R15 | 已 live 验收（R15 box-checked 稳定可读 + self 真点） |
| `recreate_allowed` | 更多设置·允许二创 | checkbox（默认开） | 折叠区「更多设置」 | `fields.recreate_allowed` | ✅ | ✅ 全未填时零展开短路（P0） | R15 | 已 live 验收（R12b/R14-A/R15）；先读后点 |
| `close_danmaku` | 更多设置·关闭弹幕 | checkbox（默认关） | 折叠区「更多设置」 | `fields.close_danmaku` | ✅ | ✅ 全未填时零展开短路（P0） | R15 | 已 live 验收（R12b/R14-A/R15） |
| `comment_enabled` | 更多设置·关闭评论 | checkbox（默认关） | 折叠区「更多设置」 | `fields.comment_enabled` | ✅ | ✅ 全未填时零展开短路（P0） | R15 | 已 live 验收（R12b/R14-A/R15） |
| `featured_comment` | 更多设置·开启精选评论 | checkbox（与关评论互斥） | 折叠区「更多设置」 | `fields.featured_comment` | ⚠️ | ✅ 全未填时零展开短路（P0） | P0 | 单独可勾；P0 已落地 R12B-2 关评论时自动 skip+warn 避免点置灰控件 |
| `hide_in_space` | 更多设置·在个人空间投稿中隐藏 | switch（默认关） | 折叠区「更多设置」 | `fields.hide_in_space` | ✅ | ✅ 全未填时零展开短路（P0） | R15 | 已 live 验收（R14-A/R15 switch-container-active 闭环） |
| `fans_dynamic` | 更多设置·粉丝动态 | .archive-info-editor[editor_id="dynamic_at_editor"] .ql-editor (≤233字) | 折叠区「更多设置」 | `fields.fans_dynamic` | ✅ | ✅ 严格 skip-unset（全未填零展开短路） | R18 | Wave 4L-3 live-verified (r19-02 29/29 PASS, 68.1s); clears prefill + insertText, max 233 |
| `subtitles` | 更多设置·上传字幕 | button + .bcc-dialog + 文件上传 (.srt) | 折叠区「更多设置·视频元素」 | `fields.subtitles` | ✅ | ✅ 严格 skip-unset（全未填零展开短路） | R18 | Wave 4L-3 live-verified (r19-02 29/29 PASS, 68.1s); 中文语言步骤 + 上传文件 + 确认 |
| `card_config` | 更多设置·卡片配置（个性化卡片） | button + 二级弹窗 | 折叠区「更多设置·视频元素」 | — | ❌ | — | R12 | R10/R12 探明按钮，二级弹窗未探 |
| `chapters` | 更多设置·章节管理（编辑章节） | button（≥1min 视频可用） | 折叠区「更多设置·视频元素」 | — | ❌ | — | R12 | 4s 探针被平台 disabled（需 ≥60s 合成视频） |
| `dolby` | 更多设置·杜比音效 | checkbox | 折叠区「更多设置·高级设置」 | — | ❌ | — | R12 | R12 实测仅只读扫描 |
| `hires` | 更多设置·Hi-Res 无损音质 | checkbox | 折叠区「更多设置·高级设置」 | — | ❌ | — | R12 | R12 实测仅只读扫描 |
| `boost_promotion` | 更多设置·必火推广 | button（去推广） | 折叠区「更多设置」 | `fields.boost_promotion` | 🚫 | — | R10 | 红线 forbidden_write（商业推广） |
| `publish_btn` | 立即投稿 / 存草稿按钮 | action button | 页面底部 | — | 🚫 | — | R15 | 红线#1 永不点击投稿 |

### 2.3 `douyin.article`（抖音长文）

> 驱动：`platforms/douyin-article.mjs`｜入口：`https://creator.douyin.com/creator-micro/content/post/article?enter_from=publish_page&media_type=article&type=new`｜统计：总 12｜✅ 10｜❌ 1｜⚠️ 0｜🚫 1｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `title` | 文章标题 | input (0/30) | 顶部 | `fields.title` | ✅ | —（必填） | R11 | 已 live 验收（R7/R9/R11） |
| `digest` | 文章摘要 | input (0/30) | 标题下方 | `fields.digest` | ✅ | ✅ 零触碰 | R11 | 已 live 验收（超 30 不填） |
| `body` | 正文（TipTap ≤20000字） | TipTap ProseMirror | 主区 | `fields.body_file` | ✅ | —（必填） | R11 | 已 live 验收（超限不切片） |
| `inline_images` | 正文插图（data-URI 内联） | 剪贴板粘贴 | 主区 | `assets.inline_images` | ✅ | ✅ 零触碰 | R11 | 已 live 验收（GIF 被平台转静帧 JPEG） |
| `cover` | 封面设置（竖版 3:4 + 裁剪完成） | upload + 裁剪弹窗 | 表单区 | `assets.cover` | ✅ | ✅ 零触碰 | R7 | 已 live 验收 |
| `music` | 选择配乐（含垃圾桶撤销） | side-sheet 抽屉 | 表单区 | `fields.music` | ✅ | ⚠️ 未填仍 detectBusinessField 告警 | R9 | 已 live 验收（round1/R9/synthetic-fill） |
| `visibility` | 谁可以看（公开/好友/仅自己） | radio (label.radio-d4zkru) | 发布设置区 | `fields.visibility` | ✅ | ✅ 零触碰 | R9 | 已 live 验收 |
| `schedule_at` | 发布时间（立即/定时，cancel-only 校验） | label.radio-d4zkru + input[placeholder="日期和时间"] | 发布设置区（+2h~14d） | `fields.schedule_at` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-1 收口至统一 cancel-only verifyDouyinArticleSchedule 契约（review 模式必恢复「立即发布」）；待 r20-03 live 验收 |
| `ai_generated` | 自主声明（AI 声明） | 弹窗/内联复选 | 发布设置区 | `fields.ai_generated` | ❌ | ❌ 驱动仍调 cfg.declareAi() 探测 | R7 | R7 实测抖音长文页无 AI 声明入口，驱动探测后跳过交人工 |
| `header_image` | 文章头图（有头图/无头图+上传） | label.headCoverRadio-mYC0dF + .uploadButton-B4xMQ2 (filechooser) | 顶部头图区 | `fields.has_header_image / header_image` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-1 offline implemented: 有文章头图/无文章头图 radio 回读 semi-radio-checked，可选 filechooser 上传；待 r20-03 live 验收 |
| `topics` | 添加话题（0/5） | .topicSelector-MJsOhh + .semi-modal (.closeIcon-P7ZKlp) | 表单区 | `fields.topics` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-1 offline implemented: 搜索 + 选中 + confirmButton-Q09IWd + .topicCount-rp3vA2 回读（Escape 无效，点 .closeIcon-P7ZKlp 关）；待 r20-03 live 验收 |
| `publish_btn` | 发布 / 暂存离开按钮 | action button | 底部栏 | — | 🚫 | — | R11 | 红线#1 永不点击发布 |

### 2.4 `douyin.image`（抖音）

> 驱动：`platforms/douyin.mjs`｜入口：`https://creator.douyin.com/creator-micro/content/upload`｜统计：总 18｜✅ 12｜❌ 0｜⚠️ 2｜🚫 4｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `images` | 图片上传（≤35张，禁 GIF） | file input（逐张+双轮防重置） | 入口页（后进表单） | `assets.images` | ✅ | —（必填） | R11 | 已 live 验收（R4/R9/R11）；明确拒 GIF |
| `title` | 作品标题/描述（≤20字） | input (0/20) | 表单顶部 | `fields.title` | ✅ | ✅ 零触碰 | R11 | 已 live 验收 |
| `body` | 作品简介（≤900/1000字） | contenteditable | 表单主区 | `fields.body_file` | ✅ | —（必填） | R11 | 已 live 验收 |
| `tags` | 话题（≤5 个） | chip 联想选择 | 简介区 | `fields.tags` | ✅ | ✅ 零触碰 | R11 | 已 live 验收（精确匹配+浏览量>0） |
| `collection` | 合集 | Semi Select | 扩展区 | `fields.collection` | ✅ | ✅ 零触碰 | R11 | 已 live 验收（R9 三规则兜底；R11 关 config 兜底） |
| `music` | 选择配乐 | side-sheet 抽屉（收藏+搜索） | 扩展信息 | `fields.music` | ✅ | ✅ 零触碰 | R11 | 已 live 验收；R11 关 config 兜底 |
| `ai_generated` | 自主声明（AI 生成） | modal radio + 确定 | 声明区 | `fields.ai_generated` | ✅ | ❌ 常规模式 config 兜底（OP_STATELESS=1 已禁用） | R11 | 已 live 验收 |
| `visibility` | 谁可以看（公开/好友/仅自己） | radio (label.radio-d4zkru) | 发布设置区 | `fields.visibility` | ✅ | ✅ needRadioScan 门控（P0） | R17 | 已 live 验收（r17-02 21/21，visibility=friends applied） |
| `allow_download` | 保存权限（允许/不允许） | radio (label.radio-d4zkru) | 发布设置区 | `fields.allow_download` | ✅ | ✅ needRadioScan 门控（P0） | R17 | 已 live 验收（r17-02 21/21，allow_download=false applied） |
| `location` | 添加位置（POI 搜索） | Semi Select (semi-input) | 扩展信息 | `fields.location` | ✅ | ✅ 零触碰 | R17 | 已 live 验收（r17-02 21/21，复用 setDouyinLocationSelect，filled_one_of unverified 分支通过） |
| `same_publish` | 同时发布（关闭误开） | radio / switch | 发布设置区 | `fields.same_publish` | ⚠️ | ⚠️ 无条件防误开兜底（安全协议） | P0 | RT-D14：回弹时 P0 已升 blocker 风险（cleanForAuto=false） |
| `sync_platforms` | 同步目标平台选择 | sub-picker | 发布设置区 | `fields.sync_platforms` | ⚠️ | — | R10 | 未实现写值 |
| `cover` | 封面设置（编辑图文封面 · 独立路由） | .mycard-info-text-span-Z8KqXI + /publish/poster/ + .cover-cutter-PjZ5Ul | 表单区 | `fields.cover` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-1 offline implemented: confirm/cancel/readonly_verify 均回检 /post/image 且 grid>=1；待 r20-02 live 验收 |
| `schedule_at` | 发布时间（定时发布，cancel-only 校验） | label.radio-d4zkru + .date-picker-ioPchj + .semi-datepicker | 发布设置区 | `fields.schedule_at` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-1 offline implemented: readonly_verify 走共享 verifyDouyinSchedule 恢复立即发布；真实未来时间戳仍按 WP0 阻断；待 r20-02 live 验收 |
| `official_activity` | 官方活动 / 活动报名 | tag list | 活动区 | `fields.official_activity / activity` | 🚫 | — | R10 | 红线 forbidden_write（活动报名） |
| `hotspot` | 关联热点 | search picker | 扩展信息 | `fields.hotspot` | 🚫 | — | R10 | 红线 forbidden_write |
| `paid_switch` | 付费开关 | checkbox | 发布设置区 | `fields.paid_switch` | 🚫 | — | R10 | 红线 forbidden_write |
| `publish_btn` | 发布 / 暂存离开按钮 | action button | 底部栏 | — | 🚫 | — | R11 | 红线#1 永不点击发布 |

### 2.5 `douyin.video`（抖音）

> 驱动：`platforms/douyin-video.mjs`｜入口：`https://creator.douyin.com/creator-micro/content/upload`｜统计：总 19｜✅ 13｜❌ 0｜⚠️ 2｜🚫 4｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `video_upload` | 视频文件上传 | file input (chooser) | 上传入口（后进表单） | `assets.video` | ✅ | —（必填） | R16 | 已 live 验收（R6/R7/R11/R14/R16）；≤1h ≤16G |
| `title` | 作品标题 | input (≤30字) | 表单顶部 | `fields.title` | ✅ | ✅ 零触碰 | R16 | 已 live 验收 |
| `body` | 作品简介 | contenteditable (≤1000字) | 表单主区 | `fields.body_file` | ✅ | —（必填） | R16 | 已 live 验收 |
| `tags` | 话题（#添加话题 ≤5） | chip 联想选择 | 简介区 | `fields.tags` | ✅ | ✅ 零触碰 | R14-A | 已 live 验收（3/3 chip 落位） |
| `cover` | 双封面（竖 3:4 + 横 4:3） | 双模式裁剪+质检读回 | 封面区 | `assets.cover_3x4 / cover_4x3 / cover` | ✅ | ✅ 零触碰 | R8 | 已 live 验收（R7/R8 质检读回 warn） |
| `collection` | 添加合集 | Semi Select | 扩展/基础区 | `fields.collection` | ✅ | ✅ 零触碰 | R11 | 已 live 验收（R8 三规则兜底+回读；R11 关 config 兜底） |
| `ai_generated` | 自主声明（内容由AI生成） | modal radio + 确定 | 声明区 | `fields.ai_generated` | ✅ | ❌ 常规模式 config 兜底（OP_STATELESS=1 已禁用） | R14 | 已 live 验收（R6/R7/R14）；仅 AI 一项 |
| `auto_chapters` | 智能章节（AI 生成章节） | button + 弹窗「知道了」 | 扩展信息（≥30-60s 长视频显现） | `fields.auto_chapters` | ✅ | ✅ 零触碰 | R7 | 已 live 验收（长视频通过；短视频安全跳过） |
| `location` | 位置（POI 搜索） | Semi Select (filterable) | 扩展信息 | `fields.location` | ✅ | ✅ 零触碰 | R16 | 已 live 验收（R15 D2 + R16 D6 row_anchor + D7 filterable） |
| `allow_download` | 保存权限（允许/不允许） | radio (label.radio-d4zkru) | 发布设置区 | `fields.allow_download` | ✅ | ✅ needSettingsScan 门控（P0） | R14-A | 已 live 验收（false 真点翻关） |
| `visibility` | 谁可以看（公开/好友/仅自己） | radio (label.radio-d4zkru) | 发布设置区 | `fields.visibility` | ✅ | ✅ needSettingsScan 门控（P0） | R17 | 已 live 验收（r17-01 18/18，visibility=friends clicked_and_verified） |
| `same_publish` | 同时发布（不同时发布兜底） | radio (不同时发布/同时发布到) | 发布设置区 | `fields.same_publish` | ✅ | ⚠️ 无条件防误开兜底（安全协议） | R15 | 已 live 验收（false 保持/关掉误开；sync_platforms 目标未支持） |
| `trial` | 试看（无试看/有试看） | radio（未开通付费时 display:none） | 发布设置区（门控隐藏） | `fields.trial` | ⚠️ | ✅ needSettingsScan 门控（P0） | P0 | R16-A 实锤未开通账号整块 display:none；P0 已加 hidden_gated_block 只读探测 |
| `sync_platforms` | 同步目标平台选择 | sub-picker（展开「同时发布到」） | 发布设置区 | `fields.sync_platforms` | ⚠️ | — | R10 | 与 same_publish=true 联动，未支持写值 |
| `schedule_at` | 定时发布（立即/定时，cancel-only 校验） | label.radio-d4zkru + .date-picker-ioPchj + .semi-datepicker | 发布设置区 | `fields.schedule_at` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-1 offline implemented: verifyDouyinSchedule 只读校验并恢复「立即发布」；待 r20-01 live 验收 |
| `paid_switch` | 付费开关 | checkbox (semi-switch) | 发布设置区（门控隐藏） | `fields.paid_switch` | 🚫 | —（只读告警） | R16-A | 红线 forbidden_write（付费开关绝不开启） |
| `hotspot` | 关联热点 | search picker | 扩展信息 | `fields.hotspot` | 🚫 | — | R10 | 红线 forbidden_write（业务/营销关联） |
| `official_activity` | 官方活动报名 | tag list | 活动区 | `fields.official_activity` | 🚫 | — | R10 | 红线 forbidden_write（活动报名） |
| `publish_btn` | 发布 / 暂存离开按钮 | action button | 底部栏 | — | 🚫 | — | R16 | 红线#1 永不点击发布 |

### 2.6 `shipinhao.video`（视频号）

> 驱动：`platforms/shipinhao.mjs`｜入口：`https://channels.weixin.qq.com/platform/home`｜统计：总 15｜✅ 12｜❌ 1｜⚠️ 0｜🚫 2｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `video_upload` | 视频文件上传 | shadowDOM .ant-upload chooser | 发表动态页（wujie 微前端） | `assets.video` | ✅ | —（必填） | R11 | 已 live 验收（≤8h ≤20GB） |
| `body` | 视频描述 | shadowDOM contenteditable (≤1000字) | 主区 | `fields.body_file` | ✅ | —（必填） | R11 | 已 live 验收（R7/R11） |
| `short_title` | 短标题（≤16字 + 符号白名单） | input | 主区 | `fields.short_title / title` | ✅ | ✅ 零触碰 | R11 | 已 live 验收（超限硬拦防发表被拒） |
| `cover` | 封面（3:4 个人主页 / 4:3 分享） | 弹窗上传+确认 | 封面预览区 | `assets.cover_3x4 / cover` | ✅ | ✅ 零触碰 | R11 | 已 live 验收（R7/R11） |
| `collection` | 添加到合集（选择已有合集） | picker | 设置区 | `fields.collection` | ✅ | ✅ 零触碰 | R11 | 已 live 验收（R11 关 config 兜底；新建合集未覆盖） |
| `original` | 声明原创（含协议确认弹窗） | checkbox + dialog | 设置区（需视频 ≥5s） | `fields.original` | ✅ | ✅ 零触碰 | R7 | 已 live 验收（4s 探针被平台 disabled，需 ≥5s 视频） |
| `ai_generated` | 视频标注（含 AI 生成内容） | .mark-tag-select | 设置区 | `fields.ai_generated` | ✅ | ❌ 常规模式 cfg.declareAi() 兜底（OP_STATELESS=1 已禁用） | R15 | Wave 2E-4 live 验收通过：r15-05-shipinhao-ai-generated PASS 16/16 (52.1s, 登录已恢复)；short_title 为显式 source=target，derived_from_title 回退路径由单测覆盖 |
| `hide_location` | 位置（不显示位置 / 真实位置搜索） | .post-position-wrap + input[placeholder="搜索附近位置"] | 设置区 | `fields.hide_location / fields.location` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-2: 保留 hide_location=true 并新增显式 fields.location 搜索回读（关闭点空白描述区，禁二次点触发器）；待 r20-05 live 验收 |
| `link` | 链接（选择链接） | .post-link-wrap + .link-list-options | 设置区 | `fields.link` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-2: 先关位置浮层再选 公众号文章/红包封面/表情，回读 .choosen-link-wrap；待 r20-05 live 验收 |
| `activity` | 活动（参与平台活动） | .post-activity-wrap + input[placeholder="搜索活动"] | 设置区 | `fields.activity` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-2: 显式搜索匹配，未命中诚实报 activity_not_found 并点空白描述区关闭 |
| `schedule_at` | 定时发表（不定时/定时，cancel-only 校验） | .post-time-wrap label.weui-desktop-form__check-label | 设置区 | `fields.schedule_at` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-2: verifyShipinhaoSchedule 只读校验并切回「不定时」（Escape 无效）；待 r20-05 live 验收 |
| `topics_mentions` | #话题 / @视频号 | .post-desc-box div.input-editor + span.hl.topic | 描述区下方 | `fields.tags` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-2: 插入 #<tag> 并回读 span.hl.topic[data-type=topic] chip；待 r20-05 live 验收 |
| `reprint_auth` | 转载设置（授权可转载/不可转载） | 隐藏 dialog radio (auth-settings-dialog) | 设置区 | — | ❌ | — | Wave 4P-3 | Wave 4P-3 实测：未上传态表单无转载授权控件（仅 CSS 残留 .auth-settings-dialog-content）；视频标注「内容为转载」非同一功能 |
| `commerce_ext` | 关联扩展（带货/小游戏/小程序等 7 项） | search ×7 | 扩展区 | — | 🚫 | — | R10 | 商业/带货类，策略排除 |
| `publish_btn` | 发表 / 保存草稿按钮 | action button | 底部栏 | — | 🚫 | — | R11 | 红线#1 永不点击发表 |

### 2.7 `toutiao.article`（今日头条长文）

> 驱动：`platforms/toutiao-article.mjs`｜入口：`https://mp.toutiao.com/profile_v4/graphic/publish`｜统计：总 12｜✅ 8｜❌ 0｜⚠️ 1｜🚫 3｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `title` | 标题 | textarea (2~30字) | 顶部 | `fields.title` | ✅ | —（必填） | R15 | 已 live 验收（R7/R11/R15） |
| `body` | 正文 | ProseMirror | 主区 | `fields.body_file` | ✅ | —（必填） | R15 | 已 live 验收（自动落草稿） |
| `inline_images` | 正文插图（data-URI 内联） | 剪贴板粘贴 + CDN 回读 | 主区 | `assets.inline_images` | ✅ | ✅ 零触碰 | R15 | 已 live 验收（GIF 保留动画 + R15 异图 2/2 闭环） |
| `cover_mode` | 展示封面（单图/三图/无封面）+ 上传 | byte-radio + 3 × .article-cover-add / 封面抽屉 | 封面区 | `fields.cover_mode / assets.cover / assets.covers` | ✅ | ✅ 零触碰 | Wave 4P-4 | Wave 5B: 补齐 triple 三图（byte-radio「三图」→ 3 × .article-cover-add，保留 single R15 20/20 与 none）；待 r21-02 live 验收 |
| `location` | 添加位置（城市下拉） | byte-select | 发文设置区 | `fields.location` | ✅ | ✅ 零触碰 | R9 | 已 live 验收（round1/R9） |
| `crosspost_weitoutiao` | 同步发微头条（联动） | checkbox | 发文设置区 | `fields.crosspost_weitoutiao` | ✅ | ✅ 零触碰（默认保关） | R9 | 已 live 验收（默认关闭防越权联发） |
| `declarations` | 作品声明（7 项全枚举） | span.byte-checkbox-group.group ×7 | 发文设置区 | `fields.declarations / ai_generated` | ✅ | ✅ 显式值优先（OP_STATELESS=1 禁用隐式 AI 兜底） | R17 | 已 live 验收（r17-06 20/20）；7/7 全枚举（含 引用AI(3)，共享 setToutiaoDeclarations，精确 input[value]: 4/1/5/3/6/7/8 + byte-checkbox-checked 回读） |
| `schedule_at` | 定时发布（面板只读校验） | button + .common-timing-picker | 底部按钮旁 | `fields.schedule_at` | ⚠️ | ✅ 零触碰 | R9 | 仅支持只读校验，不设未来时间 |
| `collection` | 添加至合集 | button (.collection-form-item .collection-b) + .byte-modal-wrapper | 发文设置区（滚到底部懒挂载） | `fields.collection` | ✅ | ✅ 严格 skip-unset | Wave 4P-4 | Wave 5B: 滚底触发懒挂载 → 弹窗匹配已有合集；未命中诚实报 collection_not_found 并取消关窗；待 r21-02 live 验收 |
| `original_first` | 声明首发（头条首发） | checkbox (.exclusive-checkbox-wraper) | 发文设置区 | `fields.original_first` | 🚫 | —（只读不改） | R17-B | 红线 forbidden_write（72h 激励承诺声明） |
| `ad_enabled` | 投放广告（投放/不投放） | radio | 发文设置区 | `fields.ad_enabled` | 🚫 | —（只读不改） | R17-B | 红线 forbidden_write（商业广告开关） |
| `publish_btn` | 预览并发布按钮 | action button | 底部栏 | — | 🚫 | — | R15 | 红线#1 永不点击发布 |

### 2.8 `toutiao.post`（头条微头条）

> 驱动：`platforms/toutiao-post.mjs`｜入口：`https://mp.toutiao.com/profile_v4/weitoutiao/publish`｜统计：总 10｜✅ 6｜❌ 2｜⚠️ 0｜🚫 2｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `body` | 正文 | ProseMirror (.syl-editor .ProseMirror) | 写作主区（含旧草稿恢复提示） | `fields.body_file` | ✅ | —（必填） | R17 | 已 live 验收（r17-04 20/20，R17-D2 SPA 水合等待闭环；insertText + 回读排除占位文本） |
| `images` | 图片上传（两步式面板） | 工具条「图片」→ upload-image-panel 内 file input | 两步挂载 | `assets.images` | ✅ | ✅ 零触碰 | R17 | 已 live 验收（r17-04 20/20，两步打开 upload-image-panel 后 setInputFiles） |
| `location` | 添加位置（先关引导 popover） | .position-select.byte-select → .byte-select-popup li.byte-select-option | 设置区 | `fields.location` | ✅ | ✅ 严格 skip-unset | Wave 4P-4 | Wave 5B: 先关「我知道了」引导再选 .byte-select-option（Wave 4P-4 实测当前微头条工具条暂未挂载位置入口，缺席时诚实 fallback/报 unverified）；待 r21-03 live 验收 |
| `declarations` | 作品声明（7 项全枚举） | span.byte-checkbox-group.group ×7（input[value] 4/1/5/3/6/7/8） | 设置区 | `fields.declarations / ai_generated` | ✅ | ✅ 零触碰 | R17 | 已 live 验收（r17-04 20/20，精确 input[value] 与 byte-checkbox-checked 回读） |
| `topics` | 话题（工具条 .tweet / 内联 #<topic>#） | .syl-toolbar-tool.tweet → .byte-tabs / ProseMirror | 工具条 | `fields.topics` | ✅ | ✅ 严格 skip-unset | Wave 4P-4 | Wave 5B: 支持点 .byte-tabs（「最近使用」/「热门话题」）或内联插入 #<topic># 并回读；待 r21-03 live 验收 |
| `doc_import` | 文档导入（.txt/.doc/.docx/.pdf） | .syl-toolbar-tool.weitoutiao-import-plugin → file input / chooser | 工具条 | `assets.document_file` | ✅ | ✅ 严格 skip-unset | Wave 4P-4 | Wave 5B: 支持 filechooser 兜底与 accept*=pdf,.doc,.docx 挂载上传 |
| `emoji` | 表情 | 工具条「表情」picker | 工具条 | — | ❌ | — | R12 | R10/R12 探明；低优先级 |
| `save_draft_btn` | 存草稿按钮 | byte-btn-default | 底部栏 | — | ❌ | — | R12 | R12 探明；handoff 模式下不点击 |
| `original_first` | 声明首发（头条首发） | checkbox | 设置区 | `fields.original_first` | 🚫 | — | R12 | 激励类承诺性声明，策略禁止写入 |
| `publish_btn` | 发布 / 发布微头条按钮 | byte-btn-primary | 底部栏 | — | 🚫 | — | R12 | 红线#1 永不点击发布 |

### 2.9 `toutiao.video`（头条视频）

> 驱动：`platforms/toutiao-video.mjs`｜入口：`https://mp.toutiao.com/profile_v4/xigua/upload-video`｜统计：总 12｜✅ 9｜❌ 1｜⚠️ 0｜🚫 2｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `video_upload` | 视频文件上传 | 隐藏 file input (setInputFiles) | 入口页（≤32G ≤3h） | `assets.video` | ✅ | —（必填） | R14-B | 已 live 验收（R12c/R14-B，4s 就绪） |
| `title` | 标题（覆盖文件名预填） | input (1~30字) | 基本信息 | `fields.title` | ✅ | —（必填） | R14-B | 已 live 验收（覆盖并回读全等） |
| `body` | 视频简介 | textarea (≤400字) | 基本信息 | `fields.body_file` | ✅ | ✅ 零触碰 | R14-B | 已 live 验收 |
| `cover` | 封面上传（16:9 弹层四点击） | m-poster-upgrade + 二级确认 | 基本信息（页面带 *） | `assets.cover / fields.cover` | ✅ | ✅ 零触碰 | R14-B | 已 live 验收（r14-05 24/24 PASS，bg_applied 回读） |
| `declarations` | 作品声明（7 项全枚举） | byte-checkbox-group ×7 | 作品声明区 | `fields.declarations` | ✅ | ✅ 零触碰 | R12d | 已 live 验收（r12-03 38/38 包裹层多声明闭环） |
| `visibility` | 谁可以看（公开/粉丝/仅我） | byte-radio-group ×3 | 底部发布设置 | `fields.visibility` | ✅ | ✅ 零触碰 | R12d | 已 live 验收（public 免点 + followers/self 闭环） |
| `tags` | 话题（上限 10） | arco-input-tag (hash-tag-editor) | 基本信息 | `fields.tags` | ✅ | ✅ 严格 skip-unset | R18 | Wave 4L-3 live-verified (r19-03 22/22 PASS, 30.1s); insertText + Enter with readback |
| `collection` | 合集 | .video-form-item.form-item-collection（「选择合集」） | 高级设置 | `fields.collection` | ✅ | ✅ 严格 skip-unset | Wave 4P-4 | Wave 5B: 显式匹配已有合集，未命中诚实报 collection_not_found 并取消关窗 |
| `expand_link` | 扩展链接 | link picker | 扩展链接区 | `fields.expand_link` | ❌ | — | R12 | R12 探明入口；未实现 |
| `schedule_at` | 定时发布（只读取消校验） | .action-footer-btn.timer + .byte-modal.common-timing-picker.video-publish-timer-picker | 底部栏 | `fields.schedule_at` | ✅ | ✅ 严格 skip-unset | R18 | Wave 4L-3 live-verified (r19-03 22/22 PASS, 30.1s); opens picker, verifies controls, clicks 取消 only, never confirm |
| `generate_article` | 视频生成图文 | checkbox (label.byte-checkbox) | 视频生成图文区 | `fields.generate_article` | 🚫 | —（只读告警） | R12 | 红线 forbidden_write（激励类，只读防意外勾选） |
| `publish_btn` | 存草稿 / 发布按钮 | action button | 底部栏 | — | 🚫 | — | R14-B | 红线#1 永不点击发布 |

### 2.10 `wechat.article`（公众号长文）

> 驱动：`platforms/wechat-article.mjs`｜入口：`https://mp.weixin.qq.com`｜统计：总 23｜✅ 14｜❌ 3｜⚠️ 2｜🚫 4｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `title` | 标题 | API title / #title (≤64字) | 编辑器顶部 | `fields.title` | ✅ | —（必填） | R11 | 已 live 验收（API + 网页双通道） |
| `author` | 作者 | API author / input#author (≤8字) | 标题下方 | `fields.author` | ✅ | ✅ 零触碰 | R11 | 已 live 验收（r11-02 转正闭环） |
| `body` | 正文（≤20k API / >20k 网页粘贴） | API content / clipboard | 主区 | `fields.body_file` | ✅ | —（必填） | R7 | 已 live 验收（R7 36,878 字网页直传） |
| `inline_images` | 正文插图（mmbiz 转存） | API uploadimg / 网页转存 | 主区 | `assets.inline_images` | ✅ | ✅ 零触碰 | R11 | 已 live 验收（API ≤1MB 硬限，网页 GIF 替换末帧） |
| `cover` | 封面（3.35:1 双区裁剪） | API add_material / 网页 Jcrop | 封面区 | `assets.cover` | ✅ | ✅ 零触碰 | R7 | 已 live 验收（双区 2.35:1+1:1 裁剪落地） |
| `digest` | 摘要 | API digest / #js_description (≤120字) | 文章设置面板 | `fields.digest` | ✅ | ✅ 零触碰 | R11 | 已 live 验收 |
| `source_url` | 原文链接 | API content_source_url / 网页表单 | 文章设置面板 | `fields.source_url` | ✅ | ✅ 零触碰 | R7 | 已 live 验收（S04/R7） |
| `open_comment` | 留言开关（所有人档） | API need_open_comment / 网页弹窗 | 文章设置面板 | `fields.open_comment` | ✅ | ✅ 零触碰 | R7 | 已 live 验收（强制「所有人」+置灰取消闭环） |
| `collection` | 合集 | 网页下拉选择器 | 文章设置面板（触发网页通道） | `fields.collection` | ✅ | ✅ 零触碰 | R7 | 已 live 验收（投递单显式传值时） |
| `save_draft` | 保存为草稿（API 写入 / 网页保存） | API draft/add / 网页保存按钮 | 底部栏 | — | ✅ | — | R11 | 已 live 验收（安全终点，不群发） |
| `claim_source` | 创作来源（含 AI 生成内容） | .claim_source_label_wrapper + payload | 文章设置面板（需 mp 登录） | `fields.claim_source / ai_generated` | ✅ | ✅ 零触碰 | R15 | Wave 2E-4 live 验收通过：r15-06-wechat-claim-source PASS 17/17 (32.4s, mp 登录已恢复, risks=[]) |
| `original` | 原创声明（入口触发） | #js_original + 协议弹窗 | 文章设置面板 | `fields.original` | ⚠️ | ✅ 零触碰 | R7 | 仅触发入口交人工核对类型/白名单/协议；未穷举子类型 |
| `recommend_enabled` | 平台推荐（默认已开启） | input.js_not_recommend + #not_recomment_1/0 (反转 ID) | 更多设置面板 | `fields.recommend_enabled` | ✅ | ✅ 严格 skip-unset | R20-06 | Wave 5L-3 live 验收通过：r20-06 PASS 21/21（按 value+文案双重匹配避开反转 ID 陷阱，value=0=开启, value=1=不开启） |
| `reward_enabled` | 赞赏开关 | switch（需声明原创+赞赏账户） | 更多设置面板 | `fields.reward_enabled` | ⚠️ | — | R10 | 账号未授权赞赏不可开启，只读 |
| `only_fans_comment` | 仅关注可留言（Draft API 单草稿） | API only_fans_can_comment (0\|1) | Draft API / 留言弹层守卫 | `fields.only_fans_comment` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-2: 走官方 Draft API 单草稿参数 only_fans_can_comment；浏览器账号级留言弹窗严守红线（绝不点「确定」） |
| `hot_highlight` | 展示热门划线 | checkbox input.js_open_underline (#js_open_underline_area) | 更多设置面板（当前账号 display:none） | `fields.hot_highlight` | ❌ | — | Wave 4P-3 | Wave 4P-3 实测：DOM 为 input.js_open_underline，#js_open_underline 不存在；#js_open_underline_area 为 display:none（账号门控隐藏，不可达） |
| `love_icon` | 「推荐」图标样式（常规/严肃） | radio input.js_love_icon (#js_love_icon_area) | 更多设置面板（当前账号 display:none） | — | ❌ | — | Wave 4P-3 | Wave 4P-3 实测：#js_love_icon_area 为 display:none（账号门控隐藏，不可达） |
| `topics_w13` | # 话题标签 | 正文 ProseMirror + a.wx_topic_link | 编辑器主区 | `fields.topics` | ✅ | ✅ 严格 skip-unset | R20-06 | Wave 5L-3 live 验收通过：r20-06 PASS 21/21（区分正文与标题 ProseMirror，插入 #<topic> 并回读 a.wx_topic_link） |
| `schedule_at` | 定时发表 | button + 时间选择（位于 #js_send 发表流程内） | 发表流程内（红线后） | — | ❌ | — | Wave 4P-3 | Wave 4P-3 实测：位于 #js_send 发表流程内（红线禁止点击发表），保持未探测/不支持 |
| `forward_shipinhao` | 发表后转为视频号视频 | radio #import_finder_1/0 | 更多设置面板 | `fields.forward_shipinhao` | 🚫 | —（只读告警） | R10 | 红线 forbidden_write（自动发视频号） |
| `video_dot_patch` | 视频贴片 | checkbox #video_dot_checkbox | 更多设置面板 | `fields.video_dot_patch` | 🚫 | —（只读） | R10 | 红线 forbidden_write（商业/贴片类） |
| `ad_back_transition` | 视频后贴广告过渡 | checkbox #js_ad_back | 更多设置面板 | `fields.ad_back_transition` | 🚫 | —（只读） | R10 | 红线 forbidden_write（广告类） |
| `publish_btn` | 群发 / 发表按钮 | action button | 底部栏 | — | 🚫 | — | R11 | 红线#1 永不点击群发/发表 |

### 2.11 `wechat.newspic`（公众号）

> 驱动：`platforms/wechat.mjs`｜入口：`https://mp.weixin.qq.com`｜统计：总 11｜✅ 7｜❌ 2｜⚠️ 1｜🚫 1｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `title` | 标题 | API title (≤20字) | 草稿箱 API | `fields.title` | ✅ | —（必填） | R9 | 已 live 验收 |
| `body` | 正文（纯文本 ≤1265字） | API content | 草稿箱 API | `fields.body_file` | ✅ | —（必填） | R9 | 已 live 验收（硬限防 45166） |
| `images` | 图片列表（≤20张，首图即封面） | API add_material (PNG/JPG) | 草稿箱 API | `assets.images` | ✅ | —（必填） | R9 | 已 live 验收（7–9 图混格） |
| `open_comment` | 留言开关（所有人档） | API need_open_comment + 网页确认 | API / 网页补项 | `fields.open_comment` | ✅ | ✅ 零触碰 | R9 | 已 live 验收（R6/R9） |
| `collection` | 合集 | 网页下拉补填 | 网页编辑器补项（需 mp 登录） | `fields.collection` | ✅ | ✅ 零触碰 | R9 | 已 live 验收（依赖 mp 登录） |
| `claim_source` | 创作来源（含 AI 生成内容） | 网页补项 wechat-draft-settings | 网页编辑器补项（需 mp 登录） | `fields.claim_source / ai_generated` | ⚠️ | ✅ 零触碰 | R9 | R6/R9 已通；当前受 mp 浏览器登录过期影响 |
| `only_fans_comment` | 仅关注可留言（Draft API 单草稿） | API only_fans_can_comment (0\|1) | 草稿箱 API | `fields.only_fans_comment` | ✅ | ✅ 严格 skip-unset | Wave 4P-3 | Wave 5A-2: 走官方 Draft API 单草稿参数 only_fans_can_comment（默认 0，无全局副作用） |
| `location` | 添加位置 | 编辑器位置选择 | 网页贴图编辑器 | `fields.location` | ❌ | — | Wave 4P-4 | Wave 4P-4 实测：当前贴图编辑器 DOM 全扫无位置/添加位置元素（absent） |
| `reward_enabled` | 赞赏开关 | .setting-group__switch.js_reward_open | 网页贴图编辑器补项 | `fields.reward_enabled` | ✅ | ✅ 严格 skip-unset | Wave 4P-4 | Wave 5B: 浏览器后置补项读先行切换（不开启 / 已开启），严禁点发表/群发 |
| `extended_link` | 扩展链接 | link picker | 网页贴图编辑器 | `fields.extended_link` | ❌ | — | Wave 4P-4 | Wave 4P-4 实测：当前贴图编辑器 DOM 全扫无扩展链接/原文链接/阅读原文元素（absent） |
| `publish_btn` | 群发 / 发表按钮 | action button | 网页后台 | — | 🚫 | — | R9 | 红线#1 仅推草稿箱，永不群发 |

### 2.12 `weibo.article`（微博长文）

> 驱动：`platforms/weibo-article.mjs`｜入口：`https://card.weibo.com/article/v5/editor#/draft`｜统计：总 11｜✅ 8｜❌ 2｜⚠️ 0｜🚫 1｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `title` | 标题 | input (0/32) | 顶部 | `fields.title` | ✅ | —（必填） | R15 | 已 live 验收（R7/R15） |
| `lead` | 导语 | input (0/44) | 标题下方 | `fields.lead / digest` | ✅ | ✅ 零触碰 | R15 | 已 live 验收（超 44 字硬拒不截断） |
| `body` | 正文 | 富文本编辑器 | 主区 | `fields.body_file` | ✅ | —（必填） | R15 | 已 live 验收（R15 10,681 字） |
| `inline_images` | 正文插图（data-URI → sinaimg CDN） | 剪贴板粘贴 + CDN 回读 | 主区 | `assets.inline_images` | ✅ | ✅ 零触碰 | R15 | 已 live 验收（R15 2/2 转 sinaimg 直链闭环） |
| `cover` | 设置封面（16:9 双弹窗裁剪） | div.cover-preview + 双弹窗（无 file input） | 发布设置区 | `assets.cover` | ✅ | ✅ 零触碰 | R17-B | 已 live 验收（R7/R15）；R17-B 确认全页无 input[type=file]，须 waitForFileChooser |
| `ai_generated` | AI 声明（编辑器阶段已下线） | 无入口（平台改版） | 发布设置区（O-1 核实无此项） | `fields.ai_generated` | ❌ | ❌ 驱动仍探测 cfg.declareAi()（待去兜底告警跳过） | R17-B | O-1 定论：R17-B 全量关键词扫描确认编辑器与发布设置区已无任何声明入口（下一步页因红线#1 未探）；平台下线 |
| `column` | 加入专栏 | div.column-add + div.n-dialog（div.n-checkbox[aria-checked]） | 发布设置区 | `fields.column` | ✅ | ✅ 零触碰 | R17-B | Wave 4A offline implemented, pending live verify; 仅显式专栏名触发，缺失则点取消并如实 unverified |
| `fans_only_read` | 仅粉丝阅读全文 | div.n-checkbox[role="checkbox"][aria-checked] | 发布设置区·其他设置 | `fields.fans_only_read` | ✅ | ✅ 零触碰 | R17-B | Wave 4A offline implemented, pending live verify; read-first 校验 aria-checked（一致零点击，非认证限 1 篇/日） |
| `recommend_article` | 设置推荐文章 | div.cursor-pointer.mb-5 + div.n-dialog | 发布设置区·其他设置 | `fields.recommend_article` | ✅ | ✅ 零触碰 | R17-B | Wave 4A offline implemented, pending live verify; 弹窗开启/关闭切换与回读 |
| `linked_weibo_text` | 同步微博导流文案 | 下一步页输入框 | 点「下一步」后 | `fields.linked_weibo_text` | ❌ | — | R10 | 未实现 |
| `publish_btn` | 下一步 / 发布按钮 | button.n-button--primary-type | 底部栏 | — | 🚫 | — | R17-B | 红线#1 停「下一步」前永不发布 |

### 2.13 `weibo.post`（微博）

> 驱动：`platforms/weibo.mjs`｜入口：`https://weibo.com/upload/channel`｜统计：总 9｜✅ 7｜❌ 1｜⚠️ 0｜🚫 1｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `body` | 正文 | textarea._input_1rz8r_8 | 首页写作框 | `fields.body_file` | ✅ | —（必填） | R17-B | 已 live 验收（R4/R9/R11）；R17-B 核实精确选择器与计数器 ._count_1rz8r_37 |
| `images` | 图片上传（九宫格，含 GIF） | file input (multiple, input._file_hqmwy_20) | 工具条「图片」 | `assets.images` | ✅ | —（必填） | R17-B | 已 live 验收（GIF 闭环）；accept 含 image/* 与 video/* |
| `content_declaration` | 内容声明（5 枚举下拉） | popover (div._popContent_1rz8r_130, button._btn_hs3mk_22) | 工具条「内容声明」 | `fields.content_declaration / ai_generated` | ✅ | ✅ 显式值优先（OP_STATELESS=1 禁用隐式 AI 兜底） | Wave 2B | Wave 2B 扩至 5/5 全枚举（none/original/reprint/ai/fiction），回读 _btnActive_hs3mk_23 + 触发器 div._text_1rz8r_117；待 live 复验 |
| `visibility` | 可见范围（5 枚举） | popover (div.woo-pop-main._pop2_1oo0f_31) | 发送按钮旁 (div._limits_1oo0f_2) | `fields.visibility` | ✅ | ✅ 零触碰 | Wave 2B | Wave 2B 实现 5/5 全枚举（public/followers/friends/self/group），回读 woo-pop-item-cur + div._text_1oo0f_5；待 live 复验 |
| `topics` | 话题（#<topic># 内联联想） | textarea._input_1rz8r_8 + _item_tmqhb_19 | 首页写作框 | `fields.topics` | ✅ | ✅ 严格 skip-unset | Wave 4P-4 | Wave 5B: 键入 #<topic> 触发 _title_tmqhb_18/_item_tmqhb_19 联想并回读 #<topic>#；待 r21-01 live 验收 |
| `location` | 地点（更多菜单 → POI 搜索） | woo-pop-item-main「地点」→ div.woo-pop-main.woo-pop-down.woo-pop-start | 工具条「更多」 | `fields.location` | ✅ | ✅ 严格 skip-unset | Wave 4P-4 | Wave 5B: 搜 POI 或诚实报 location_not_found 并干净关闭；待 r21-01 live 验收 |
| `more_menu` | 超话（更多菜单 → 全屏弹窗 .woo-modal-wrap） | woo-pop-item-main「超话」→ .woo-modal-wrap (z=9999) | 工具条「更多」 | `fields.super_topic` | ✅ | ✅ 严格 skip-unset | Wave 4P-5 | Wave 5B: 全 body 扫 .woo-modal-wrap（非 .woo-pop-main），搜索超话 + 勾 woo-checkbox-input + 点「完成」（绝不点「发送」）；待 r21-01 live 验收 |
| `schedule_at` | 定时微博（VIP 门控） | icon (div._timer_2z30i_3 div[title="定时微博"]) | 工具条 | `fields.schedule_at` | ❌ | — | R17-B | R17-B 确认存在 VIP 皇冠门控入口（普通账号不可用，未点击） |
| `publish_btn` | 发送按钮 | button._btn_2z30i_68 | 右下角 | — | 🚫 | — | R17-B | 红线#1 永不点击发送（安全距离 >40px 护栏） |

### 2.14 `weibo.video`（微博）

> 驱动：`platforms/weibo-video.mjs`｜入口：`https://weibo.com/upload/channel`｜统计：总 15｜✅ 12｜❌ 1｜⚠️ 1｜🚫 1｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `video_upload` | 视频文件上传 | file input | 入口页（上传后进表单） | `assets.video` | ✅ | —（必填） | R15 | 已 live 验收（R7/R11/R14/R15） |
| `title` | 标题 | input (0~30字) | 表单区 | `fields.title` | ✅ | ✅ 零触碰 | R15 | 已 live 验收 |
| `body` | 微博正文/简介 | textarea | 设置微博内容区 | `fields.body_file` | ✅ | —（必填） | R15 | 已 live 验收 |
| `cover` | 封面（3:4 竖版上传+裁剪） | upload + crop | 封面区 | `assets.cover_3x4 / cover` | ✅ | ✅ 零触碰 | R15 | 已 live 验收 |
| `category` | 分类 / 子频道 | wbpro-select 级联 | 频道区 | `fields.category / sub` | ✅ | ✅ 零触碰 | R11 | 已 live 验收（R11 关 config 兜底） |
| `source_type` | 类型 *（原创 / 二创） | radio（页面必填，默认均未选） | 基本信息 | `fields.source_type` | ✅ | ✅ 零触碰 | R14-A | 已 live 验收（original + recreate 严格回读） |
| `content_declaration` | 内容声明 *（6 枚举全支持） | 新 UI 声明面板 radio（必填） | 内容声明区 | `fields.content_declaration / ai_generated` | ✅ | ❌ 常规模式 cfg.declareAi() 兜底（OP_STATELESS=1 已禁用） | R15 | 已 live 验收：6/6 全枚举闭环（none/fiction/reprint/personal_view/ai/marketing） |
| `reprint_source` | 转载来源（选 reprint 时必填） | 面板内 input | 声明面板（选转载时显现） | `fields.reprint_source` | ✅ | ✅ 零触碰 | R11 | 已 live 验收（r11-01d 闭环） |
| `ai_highlight` | 开启 AI 高光片段（全域分发） | switch + 确认弹窗 | 高级区 | `fields.ai_highlight` | ⚠️ | ✅ 零触碰 | R7 | R7 已通；授权衍生发布默认未填不碰，待 owner 确认策略 |
| `allow_clip` | 允许剪辑 / 关联原视频 | label.woo-switch-main > input.woo-switch-input ×2 | 设置区 | `fields.allow_clip / related_original` | ✅ | ✅ 严格 skip-unset | R18 | Wave 4L-5 live-verified (r19-04 25/25 PASS, 52.0s); read-first default allow_clip=on (false clicks 仍要关闭), related_original=off |
| `visibility` | 可见范围（公开/粉丝/好友圈/仅自己/群） | ._limits_1oo0f_2 ._text_1oo0f_5 + .woo-pop-main .woo-pop-item-main | 微博内容区 | `fields.visibility` | ✅ | ✅ 严格 skip-unset | R18 | Wave 4L-5 live-verified (r19-04 25/25 PASS, 52.0s); popover closed by re-clicking trigger |
| `collection` | 合集 | switch + inline picker div._gap1_hqe7u_163 | 设置区 | `fields.collection` | ✅ | ✅ 严格 skip-unset | R18 | Wave 4L-5 live-verified (r19-04 25/25 PASS, 52.0s); missing option toggles OFF cleanly and reports collection_not_found |
| `subtitles` | 上传字幕 | 上传字幕 + .woo-modal-main input#uploadsrt[type=file][accept=".srt"] | 已上传视频区 | `fields.subtitles` | ✅ | ✅ 严格 skip-unset | R18 | Wave 4L-5 live-verified (r19-04 25/25 PASS, 52.0s); lazy input then setInputFiles + 确认 |
| `highlights` | 划重点（给视频添加重点） | button（短视频 disabled） | 设置区 | — | ❌ | — | R10 | R10 探明；未实现 |
| `publish_btn` | 发布按钮 | action button | 底部栏 | — | 🚫 | — | R15 | 红线#1 永不点击发布 |

### 2.15 `x.post`（X）

> 驱动：`platforms/x-post-browser.mjs`｜入口：`https://x.com/compose/post`｜统计：总 8｜✅ 7｜❌ 0｜⚠️ 0｜🚫 1｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `body` | Post Text (<=280 weighted chars) | Draft.js composer (browser default) / API POST /2/tweets | x.com/compose/post（可选 X API v2） | `fields.body_file / fields.body` | ✅ | —（必填） | Wave 8X-5/8X-6 | 浏览器默认零 API 成本填单（CJK×2 加权 280 校验，15s 水合等待），停在 tweetButton 前交人点（3/3 HANDOFF_READY，enabled=true 未点击）；可选 API v2 在 review 默认仅输出 API_DRY_RUN_READY 请求计划 |
| `media_upload` | Images (<=4) / Video (<=1) | dialog-scoped fileInput (browser) / API media upload | x.com/compose/post（可选 X API v2） | `assets.images / assets.video` | ✅ | ✅ 严格 skip-unset | Wave 8X-5/8X-6 | 支持最多 4 张图片或 1 个视频；浏览器通道严格限定 [role=dialog] input[data-testid=fileInput] 避开页面孪生节点，waitForXMediaReady 等至 tweetButton enabled（真机实证） |
| `alt_texts` | Media Alt Texts | altTextWrapper (browser) / API media metadata | x.com/compose/post（可选 X API v2） | `fields.alt_texts` | ✅ | ✅ 严格 skip-unset | Wave 8X-5/8X-6 | 浏览器通道经 a[data-testid=altTextWrapper] 异步轮询可见 [role=dialog][aria-modal=true] textarea[data-testid=altTextInput]，点 endEditingButton 保存，finally 经 button[data-testid=app-bar-back] 强制退出（禁 Escape）；真机 alt_readback_ok & modalExited=true |
| `thread` | Chained Thread Replies | API POST /2/tweets (in_reply_to_tweet_id) | X API v2（可选付费） | `fields.thread` | ✅ | ✅ 严格 skip-unset | Wave 6A | 可选 X API v2 逐条串联回复构建 thread |
| `reply_settings` | Reply Settings (4 enums) | radiogroup portal (browser) / API reply_settings | x.com/compose/post（可选 X API v2） | `fields.reply_settings` | ✅ | ✅ 严格 skip-unset | Wave 8X-6 | 浏览器通道异步轮询 [role=radiogroup]（无 r-b88u0q 依赖），点击后最长 2000ms 轮询 radio.checked / svg>=2 / .r-1ck5maq svg 或 HoverCard 自动收起后的中英双语 trigger pill 回读（真机 mode=pill_autoclosed）；仍打开时外点关闭（禁 Escape），失配输出结构化诊断 |
| `poll` | Poll (2..4 options, 5..10080m) | createPollButton (browser) / API poll | x.com/compose/post（可选 X API v2） | `fields.poll` | ✅ | ✅ 严格 skip-unset | Wave 8X-5 | 校验选项数与分钟范围，React 原生 setter + _valueTracker + 冒泡 input/change（真机 0d1h0m 通过）；异常/取消经 removePollButton 清理 |
| `quote_and_reply` | Quote / Reply / Community / Subscribers | API quote_tweet_id / reply / community_id / for_super_followers_only | X API v2（可选付费） | `fields.quote_tweet_id / fields.in_reply_to_tweet_id / fields.community_id / fields.for_super_followers_only` | ✅ | ✅ 严格 skip-unset | Wave 6A | 可选官方 API v2 全量字段透传 |
| `native_draft_and_schedule` | Native Draft Box & Scheduled Tweets | Schedule cancel-only (browser) / Not available in X API v2 | x.com/compose/post/schedule（可选 X API v2） | — | 🚫 | —（绝不自动点确认发帖/排期） | Wave 8X-5/8X-6 | 浏览器默认严格限定 dialog 触发安排表并以 button[data-testid=app-bar-close] 安全取消关闭（真机 scheduleCancelled=true，绝不点 scheduledConfirmationPrimaryAction / tweetButton）；X API v2 无原生草稿箱与定时端点，review 硬拦并输出 API_DRY_RUN_READY 计划 |

### 2.16 `youtube.video`（YouTube）

> 驱动：`platforms/youtube-video.mjs`｜入口：`https://studio.youtube.com`｜统计：总 14｜✅ 14｜❌ 0｜⚠️ 0｜🚫 0｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `video_upload` | Resumable Video Upload | API POST/PUT videos?uploadType=resumable | YouTube Data API v3 | `assets.video` | ✅ | —（必填） | Wave 9Y-1 | 官方 Data API v3 分片续传；真机私密上传冒烟 8.4s 通过（AUTH_OK + HANDOFF_READY，零浏览器） |
| `title` | Title (<=100) | API snippet.title | YouTube Data API v3 | `fields.title` | ✅ | —（必填） | Wave 9Y-1 | 官方 API 直写并回读（真机冒烟 applied 含 title） |
| `description` | Description (<=5000) | API snippet.description | YouTube Data API v3 | `fields.body_file / fields.body` | ✅ | ✅ 严格 skip-unset | Wave 9Y-1 | 使用 fields.body（或 body_file），非 description 字段名；真机冒烟通过 |
| `tags` | Tags | API snippet.tags | YouTube Data API v3 | `fields.tags` | ✅ | ✅ 严格 skip-unset | Wave 9Y-1 | 未提供时不写 snippet.tags；真机冒烟透传通过 |
| `category_id` | Category ID | API snippet.categoryId | YouTube Data API v3 | `fields.category_id` | ✅ | ✅ 严格 skip-unset | Wave 6A | 业务字段，未指定时不猜 |
| `privacy_status` | Privacy Status (review forces private) | API status.privacyStatus | YouTube Data API v3 | `fields.privacy_status` | ✅ | ✅ 严格 skip-unset | Wave 9Y-1 | review 默认强制 private（绝不公开；真机冒烟 forcedPrivate=true）；auto 模式才透传 public/unlisted |
| `publish_at` | Scheduled Publish (ISO-8601) | API status.publishAt | YouTube Data API v3 | `fields.publish_at` | ✅ | ✅ 严格 skip-unset | Wave 6A | 设定 publishAt 时自动要求 privacyStatus=private |
| `made_for_kids` | Made for Kids | API status.selfDeclaredMadeForKids | YouTube Data API v3 | `fields.made_for_kids` | ✅ | ✅ 严格 skip-unset | Wave 6A | 严格布尔透传 |
| `ai_generated` | Altered / Synthetic Content | API status.containsSyntheticMedia | YouTube Data API v3 | `fields.ai_generated` | ✅ | ✅ 严格 skip-unset | Wave 6A | 严格布尔透传 containsSyntheticMedia |
| `languages` | Default & Audio Language | API snippet.defaultLanguage / defaultAudioLanguage | YouTube Data API v3 | `fields.default_language / fields.default_audio_language` | ✅ | ✅ 严格 skip-unset | Wave 6A | BCP-47 语言码直传 |
| `license_and_flags` | License / Embeddable / Stats / Notify | API status.license / embeddable / publicStatsViewable / notifySubscribers | YouTube Data API v3 | `fields.license / fields.embeddable / fields.public_stats_viewable / fields.notify_subscribers` | ✅ | ✅ 严格 skip-unset | Wave 6A | 4 项官方开关全覆盖 |
| `thumbnail` | Custom Thumbnail (<=2MB 16:9) | API thumbnails.set | YouTube Data API v3 | `assets.cover` | ✅ | ✅ 严格 skip-unset | Wave 9Y-1 | 传完视频后调用 thumbnails.set（真机冒烟 applied 含 cover，零 unverified） |
| `subtitles` | Captions / Subtitles (.srt/.vtt/.sbv) | API captions.insert | YouTube Data API v3 | `assets.subtitles` | ✅ | ✅ 严格 skip-unset | Wave 9Y-1 | 传完视频后按 subtitles_language / subtitles_name 以 RFC 2387 multipart/related 调用 captions.insert（真机冒烟 applied 含 subtitles，零 unverified） |
| `playlist` | Add to Playlist | API playlistItems.insert | YouTube Data API v3 | `fields.playlist_id` | ✅ | ✅ 严格 skip-unset | Wave 6A | 指定 playlist_id 时加入播放列表（不猜业务列表） |

### 2.17 `zhihu.article`（知乎专栏文章）

> 驱动：`platforms/zhihu-article.mjs`｜入口：`https://www.zhihu.com/creator`｜统计：总 17｜✅ 9｜❌ 5｜⚠️ 2｜🚫 1｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `title` | 标题 | textarea (≤100字) | 顶部 | `fields.title` | ✅ | —（必填） | R11 | 已 live 验收 |
| `body` | 正文（Draft.js 真实剪贴板粘贴） | Draft.js 编辑器 | 主区 | `fields.body_file` | ✅ | —（必填） | R7 | 已 live 验收（R7 36,878 字） |
| `inline_images` | 正文插图（原生预传取址→整篇粘贴） | input[type=file][accept*="image/webp"][multiple] | 主区（含 GIF/WebP/PNG/JPG） | `assets.inline_images` | ✅ | ✅ 零触碰 | R17-B | 已 live 验收（R7 6/6 + R11 GIF 保留动画）；R17-B 核实完整 accept 列表 |
| `cover` | 封面（16:9 横版，仅 JPG/PNG） | input.UploadPicture-input[accept=".jpeg, .jpg, .png"] | 内联「发布设置」区 | `assets.cover` | ✅ | ✅ 零触碰 | R17-B | 已 live 验收（16:9 硬把关，拒 webp/gif）；R17-B 核实精确选择器 |
| `ai_generated` | 创作声明（AI 辅助创作，legacy） | 下拉选择器（空稿条件渲染） | 发布设置面板 | `fields.ai_generated` | ✅ | ✅ 严格 skip-unset（OP_STATELESS=1 cfg.declareAi 禁用） | R7 | R7 已 live 验收；legacy 兼容，优先使用 content_declaration |
| `content_declaration` | 创作声明（R18 6 枚举） | button[role=combobox] + div.Select-list[role=listbox] button.Select-option | 发布设置面板（带内容稿态） | `fields.content_declaration` | ✅ | ✅ 严格 skip-unset | R18 | Wave 4L-5 live-verified (r19-01 content_declaration PASS); spoiler/medical/fiction/finance/ai/none |
| `reward_setting` | 送礼物设置 | input#PublishPanel-RewardSetting-0 / -1 + .RewardForm-rewardModal | 发布设置面板（带内容稿态） | `fields.reward_setting` | ✅ | ✅ 严格 skip-unset | Wave 4L-6 | Wave 4L-6 live-verified (r19-01 22/24 PASS): 先读默认关；开启确认 .RewardForm-rewardModal 的 button.RewardForm-rewardSubmit，关闭直翻 |
| `content_source` | 内容来源（含自行拍摄） | select + div.Modal 添加内容来源（portal combobox + Calendar） | 发布设置面板（带内容稿态） | `fields.content_source / fields.self_shot / fields.self_shot_date / fields.self_shot_province / fields.self_shot_city` | ✅ | ✅ 严格 skip-unset | R18 | Wave 4C-5 offline fixed (Wave 4P-2 probed): official/news/tv/print + optional self_shot；self_shot=true 依次填 选择拍摄时间*/省份*/城市*（缺项不造假、取消添加退出）且确认前校零 '*'；待 r19-01 live 复核 |
| `question_submit` | 投稿至问题 | dynamic picker | 发布设置面板（带内容稿态） | `fields.question_submit` | ⚠️ | ✅ 严格 skip-unset | R18 | R18 实测动态推荐问题，未自动化；显式给值只报 unverified |
| `topics` | 文章话题 | dynamic picker | 发布设置面板（带内容稿态） | `fields.topics` | ⚠️ | ✅ 严格 skip-unset | R18 | R18 实测动态话题搜索，未自动化；显式给值只报 unverified |
| `toolbar_23` | 工具条 23 按钮（排版/媒体/导入/草稿备份/创作助手） | button.ToolbarButton[aria-label="…"] ×23 | 编辑器顶栏 | — | ❌ | — | R17-B | R17-B 全量枚举：撤销/重做/清除格式/标题/加粗/斜体/列表/目录/引用/分割线/代码块/注释/图片/视频/表情/链接/公式/表格/附件/导入(MD/Doc+公众号链接)/更多/草稿备份/创作助手 |
| `doc_import_input` | 文档导入与附件隐藏 file input | input[type=file][accept*=".pdf"][multiple] | 页面级（共 3 个 file input） | — | ❌ | — | R17-B | R17-B 核实完整 accept：.pdf,.md,.txt,.ppt,.pptx,.xlsx,.xls,.docx,.doc,.webp,.png,.jpg,.mobi,.epub,.csv,.azw3,.html,.htm；另外 2 个为正文插图与封面 |
| `schedule_at` | 定时发布（30m~48h 只读校验弹窗） | div.css-1c0wm40 label.css-cebez9 > input.css-1i5t6yb + div.Modal-wrapper | 内联「发布设置」区 | `fields.schedule_at` | ✅ | ✅ 零触碰 | R17-B | Wave 4L-5 live-verified (r19-01 schedule_at PASS; r18-02 18/18 PASS); 复用共享 verifySchedule 只读校验（必点取消 button.css-e7n7wj，绝不点确认 button.css-14y7lrs） |
| `column` | 专栏投稿（收录到专栏） | picker（R18 实测不存在） | 发布设置面板 | `fields.column` | ❌ | ✅ 严格 skip-unset | R18 | R18 带内容稿态全页（含隐藏节点）0 命中，平台已无该控件 |
| `reprint_policy` | 转载规范（禁止转载/允许规范转载） | radio / select（R18 实测不存在） | 发布设置面板 | `fields.reprint_policy` | ❌ | ✅ 严格 skip-unset | R18 | R18 带内容稿态全页（含隐藏节点）0 命中，平台已无该控件 |
| `comment_policy` | 评论权限 | radio / select（R18 实测不存在） | 发布设置面板 | `fields.comment_policy` | ❌ | ✅ 严格 skip-unset | R18 | R18 带内容稿态全页（含隐藏节点）0 命中，平台已无该控件 |
| `publish_btn` | 发布按钮 | button.css-d0uhtl | 底栏 | — | 🚫 | — | R17-B | 红线#1 永不点击发布 |

### 2.18 `zhihu.pin`（知乎）

> 驱动：`platforms/zhihu.mjs`｜入口：`https://www.zhihu.com/creator`｜统计：总 11｜✅ 6｜❌ 4｜⚠️ 0｜🚫 1｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `title` | 想法标题 | textarea[name="title"][placeholder="标题"] | 想法编辑区顶部 | `fields.title` | ✅ | ✅ 零触碰 | R17-B | 已 live 验收（R9）；R17-B 确认精确选择器与可选非必填 |
| `body` | 正文 | div.public-DraftEditor-content[contenteditable="true"] | 想法主区 | `fields.body_file` | ✅ | —（必填） | R17-B | 已 live 验收（R6 2282 字）；须 keyboard.insertText 避开 # 触发联想 |
| `images` | 图片上传（双 file input + 双计数门禁） | 页面级 input[accept*="image/webp"][multiple] & Modal input.css-1hyfx7x[accept="image/*"] | 工具栏「图片」→ 上传图片 Modal | `assets.images` | ✅ | —（必填） | R17-B | 已 live 验收（R6 7/7 图）；R17-B 补全两处 file input 与 Modal 关闭 button.Modal-closeButton |
| `toolbar_hash` | 工具栏·话题（# 按钮） | button:has(> svg.ZDI--Hash24) | 想法工具栏第 1 个图标 | `fields.topics` | ❌ | — | R17-B | R17-B 定位图标按钮；联想面板点击会向正文插入 #，受零输入红线未展开采集 |
| `toolbar_emoji` | 工具栏·表情（63 个） | button:has(> svg.ZDI--EmoHappy24) → EmoticonPopover | 想法工具栏第 2 个图标 | — | ❌ | — | R17-B | R17-B 枚举 63 个 img.css-9uy14h；低优未实现 |
| `toolbar_video` | 工具栏·导入视频 Modal | button:has(> svg.ZDI--VideoCamera24) → input.VideoUploadButton-fileInput | 想法工具栏第 4 个图标 | — | ❌ | — | R17-B | R17-B 确认与视频页同款 VideoUploadButton-fileInput（需 >100KB） |
| `toolbar_vote` | 工具栏·投票（PK / 投票 2-5 项） | button:has(> svg.ZDI--Barchart24) → VoteTypeSelectorPopover | 想法工具栏第 5 个图标 | — | ❌ | — | R17-B | R17-B 枚举 PK（2 选项）与投票（2-5 选项）；未实现 |
| `comment_policy` | 发布设置·评论权限（5 枚举） | button[aria-label="发布设置"] → button.css-1qzaon3 / css-1w0tj8x ×5 | 发布设置弹层 | `fields.comment_policy` | ✅ | ✅ 零触碰 | R17-B | Wave 4L-3 live-verified (仅显示我筛选后的评论); 全 5 枚举（任何人都可以评论/仅显示我筛选后的评论/关注我3天及以上的人能评论/我关注的人能评论/不允许评论），SVGAnimatedString 安全校验 svg.ZDI--Check24 与 .css-1gtde9q 回读 |
| `schedule_at` | 发布设置·定时发布（30m~48h 只读校验弹窗） | div.css-1er8cjk label.css-cebez9 > input.css-1i5t6yb + div.Modal-wrapper | 发布设置弹层 | `fields.schedule_at` | ✅ | ✅ 零触碰 | R17-B | Wave 4L-4 live-verified (r18-01 20/20 PASS, 26.4s); 复用共享 verifySchedule 只读校验（必点取消 button.css-e7n7wj，绝不点确认 button.css-14y7lrs） |
| `circle` | 同步到圈子 | div.css-uvu9rq → div.RingSetting-submenuBox | 想法发布区 | `fields.circle` | ✅ | ✅ 零触碰 | R17-B | Wave 4A offline implemented, pending live verify; 仅显式圈名触发（搜索 input[placeholder="查找更多圈子"]，找不到如实 unverified） |
| `publish_btn` | 发布按钮 | button.Button--secondary.Button--blue | 想法底部栏 | — | 🚫 | — | R17-B | 红线#1（auto_publish 例外仅限受管源声明，--mode review 永不点） |

### 2.19 `zhihu.video`（知乎）

> 驱动：`platforms/zhihu-video.mjs`｜入口：`https://www.zhihu.com/upload-video`｜统计：总 12｜✅ 8｜❌ 2｜⚠️ 1｜🚫 1｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `video_upload` | 视频文件上传（硬门槛 ≥100KB ≤20GB ≤4h） | input.VideoUploadButton-fileInput[multiple] (setInputFiles 优先 / filechooser 兜底) | 入口页（.VideoUploadHint） | `assets.video` | ✅ | —（必填） | Wave 2B | R17 实证通道可用（需 ≥100KB）；Wave 2B 已补 min_bytes=102400 前置校验、setInputFiles 优先通道及 0-6s Notification Toast 早退 |
| `cover` | Item 0 · 封面（VideoCoverEditor 弹窗，横版 16:9） | img.VideoUploadForm-image + .VideoCoverEditor-Modal（选择封面帧/本地上传） | 上传后表单 Item 0 | `assets.cover_3x4 / cover` | ✅ | ✅ 零触碰 | R17E | Wave 2E-7 live 验收通过（r17-03 19/19 PASS，32.9s，0 hard/0 soft，--group r17 6/6；16:9 封面 thumb_updated → zhimg CDN）；仅横版 16:9（如 1280×720）正常挂载 ReactCrop/重新上传/确认选择（Button--primary），关闭延迟 >1.5s（驱动等待 >=6.5s）；竖版 3:4 卡死弹窗仅剩 ✕，已加 aspect=16:9 校验与 >=8s fail-fast cover_ratio_unsupported_by_modal |
| `title` | Item 1 · 标题 | textarea[placeholder="标题"][name="title"] | 上传后表单 Item 1 | `fields.title` | ✅ | ✅ 零触碰 | R17 | R17 实探默认取去扩展名原文件名（草稿恢复需先清空重填）；驱动支持回读复核 |
| `body` | Item 1 · 介绍正文（Draft.js） | div.public-DraftEditor-content[contenteditable="true"] | 上传后表单 Item 1 | `fields.body_file` | ✅ | —（必填） | R17 | R17 实探含话题/表情/投票图标与隐藏图片 input；主体 insertText + 话题精确匹配 |
| `comment_policy` | Item 1 · 评论权限（5 枚举） | .CommentSetting .css-1cm0pv2 → .CommentSetting-submenuBox | 上传后表单 Item 1 | `fields.comment_policy` | ✅ | ✅ 零触碰 | R17E | Wave 2E-7 live 验收通过（r17-03 19/19 PASS，32.9s；弹层脱离后开菜单，filtered 回读一致）；全 5 枚举（all/filtered/followers_3d/following/none） |
| `circle` | Item 1 · 同步到圈子 | .RingSetting → .RingSetting-submenuBox | 上传后表单 Item 1 | — | ❌ | — | R17 | R17 实探含「选择圈子」「仅圈子可见」与动态推荐圈子列表；业务字段未实现 |
| `video_mark` | Item 2 · 视频标记（6 枚举，必填） | button.VideoUploadForm-videoTypeSelectOverlay → .VideoUploadForm-videoTypeModal | 上传后表单 Item 2 | `fields.content_declaration / ai_generated` | ✅ | ✅ 显式值优先（OP_STATELESS=1 禁用隐式 AI 兜底） | R17E | Wave 2E-7 live 验收通过（r17-03 19/19 PASS，32.9s，0 hard/0 soft，--group r17 6/6；R17E-D1 四补丁闭环）：scoped .modalTrigger 定位 + 行左缘窄点击 + SVGAnimatedString 安全判据 + position:fixed 安全关窗 + 5000ms 双条件轮询；personal_view 回读一致 ✓ |
| `original` | Item 3 · 原创视频（默认 checked=true，必填） | label.css-m3qfri > input.css-1i5t6yb[type=checkbox]（.VideoUploadForm-typeContainer） | 上传后表单 Item 3 | `fields.original` | ✅ | ✅ 零触碰 | R17E | Wave 2E-7 live 验收通过（r17-03 original read-first already_matched 零点击，expected=true actual=true）；label 与父容器无文本，平台默认 checked=true，仅不一致时切换并回读 |
| `field` | Item 4 · 所属领域（33 枚举） | button.InputLike[role="combobox"] → Select-list | 上传后表单 Item 4 | `fields.field` | ✅ | ✅ 零触碰 | R17 | R17 实探 33 项与 GET api.zhihu.com/tagore/categories 一致；R7 曾通，待 ≥100KB live 复验 |
| `schedule_at` | Item 5 · 定时发布（30m~48h 只读校验弹窗） | label.css-cebez9 > input[type=checkbox] + .ScheduledPublishModal-timePicker | 上传后表单 Item 5 | `fields.schedule_at` | ⚠️ | ✅ 零触碰 | Wave 2B | Wave 2B 接线只读校验弹窗（验证日期/时/分控件存在后必点「取消」，绝不点「确认」） |
| `content_source` | Item 6 · 内容来源（4 类型 + 2 开关） | button「添加来源」→ Modal（4 枚举 + 2 Switch） | 上传后表单 Item 6 | — | ❌ | — | R17 | R17 全枚举：官方网站/新闻报道/电视媒体/纸质媒体（含 35 省市配置）+ 自行拍摄/AI 生成双开关；未实现 |
| `publish_btn` | 发布视频按钮（含取消发布/草稿状态） | button.VideoUploadForm-submitButton | 底部动作条 | — | 🚫 | — | Wave 4P-4 | 红线#1 永不点击发布；R17 + Wave 4P-4（上传 probe-8s.mp4 挂出 VideoUploadForm 全扫）实证收录专栏/合集/字幕/水印/可见范围不存在（absent），skip-unset 获实证支持 |

### 2.20 `xiaohongshu.card_pack`（小红书卡片）

> 入口：`https://creator.xiaohongshu.com`｜统计：总 5｜✅ 0｜❌ 0｜⚠️ 0｜🚫 5｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `cards` | 9:16 卡片组（cards/ + cards-xhs.json） | 仅备料打包 | 本地备料目录 | `assets.cards / cards_manifest` | 🚫 | — | policy | 红线#5 永久禁自动化；仅备料交人工 |
| `title` | 标题 | 仅备料 | 本地备料 | `fields.title` | 🚫 | — | policy | 红线#5 |
| `body` | 正文 | 仅备料 | 本地备料 | `fields.body_file` | 🚫 | — | policy | 红线#5 |
| `tags` | 话题 | 仅备料 | 本地备料 | `fields.tags` | 🚫 | — | policy | 红线#5 |
| `publish_btn` | 发布入口 | action button | 创作者中心 | — | 🚫 | — | policy | 红线#1 & #5 |

### 2.21 `xiaohongshu.note`（小红书）

> 入口：`https://creator.xiaohongshu.com/publish/publish?target=image`｜统计：总 11｜✅ 0｜❌ 0｜⚠️ 0｜🚫 11｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `images` | 图片上传（≤18张） | 网页上传（仅备料） | 创作者中心（未探活） | `assets.images` | 🚫 | — | policy | 红线#5 永久禁自动化；仅 manual-handoff 备料 |
| `title` | 标题（≤20字） | 文本（仅离线校验） | 创作者中心 | `fields.title` | 🚫 | — | policy | 红线#5 禁浏览器填单 |
| `body` | 正文（≤1000字，禁含网址） | 文本（仅离线校验） | 创作者中心 | `fields.body_file` | 🚫 | — | policy | 红线#5 禁浏览器填单 |
| `tags` | 话题（2~6个） | 标签（仅备料） | 创作者中心 | `fields.tags` | 🚫 | — | policy | 红线#5 |
| `ai_label` | AI 生成内容标识 | 声明开关 | 创作者中心 | — | 🚫 | — | policy | 红线#5；人工必勾 |
| `location` | 位置 | picker | 创作者中心 | — | 🚫 | — | policy | 红线#5 |
| `collection` | 合集 | picker | 创作者中心 | — | 🚫 | — | policy | 红线#5 |
| `mention` | @好友 | mention | 创作者中心 | — | 🚫 | — | policy | 红线#5 |
| `schedule_at` | 定时发布 | switch/time | 创作者中心 | — | 🚫 | — | policy | 红线#5 |
| `visibility_perms` | 可见范围 / 评论与下载权限 | radio/switch | 创作者中心 | — | 🚫 | — | policy | 红线#5 |
| `publish_btn` | 发布笔记按钮 | action button | 创作者中心 | — | 🚫 | — | policy | 红线#1 & #5 双重禁止 |

### 2.22 `xiaohongshu.video`（小红书）

> 入口：`https://creator.xiaohongshu.com/publish/publish?target=video`｜统计：总 11｜✅ 0｜❌ 0｜⚠️ 0｜🚫 11｜❓ 0

| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|---|---|
| `video_upload` | 视频上传 | 网页上传（仅备料） | 创作者中心 | `assets.video` | 🚫 | — | policy | 红线#5 永久禁自动化 |
| `cover` | 封面（3:4） | 网页上传（仅备料） | 创作者中心 | `assets.cover_3x4 / cover` | 🚫 | — | policy | 红线#5 |
| `title` | 标题（≤20字） | 文本（仅离线校验） | 创作者中心 | `fields.title` | 🚫 | — | policy | 红线#5 |
| `body` | 正文（≤1000字，禁含网址） | 文本（仅离线校验） | 创作者中心 | `fields.body_file` | 🚫 | — | policy | 红线#5 |
| `tags` | 话题 | 标签（仅备料） | 创作者中心 | `fields.tags` | 🚫 | — | policy | 红线#5 |
| `ai_label` | AI 生成内容标识 | 声明开关 | 创作者中心 | — | 🚫 | — | policy | 红线#5 |
| `location_collection` | 位置 / 合集 | picker | 创作者中心 | — | 🚫 | — | policy | 红线#5 |
| `mention` | @好友 | mention | 创作者中心 | — | 🚫 | — | policy | 红线#5 |
| `schedule_at` | 定时发布 | switch/time | 创作者中心 | — | 🚫 | — | policy | 红线#5 |
| `visibility_perms` | 可见范围 / 评论与下载权限 | radio/switch | 创作者中心 | — | 🚫 | — | policy | 红线#5 |
| `publish_btn` | 发布视频按钮 | action button | 创作者中心 | — | 🚫 | — | policy | 红线#1 & #5 双重禁止 |

---

## 第 3 部分：自动汇总 Backlog 与新平台拓展候选

### 3.1 `❌ 未支持` 与 `❓ 未全量探查` 清单（自动汇总）

| Target ID | 控件 ID | 控件名称 | 状态 | 契约字段 | 验证轮次 | 备注 |
|---|---|---|---|---|---|---|
| `bilibili.video` | `card_config` | 更多设置·卡片配置（个性化卡片） | ❌ | — | R12 | R10/R12 探明按钮，二级弹窗未探 |
| `bilibili.video` | `chapters` | 更多设置·章节管理（编辑章节） | ❌ | — | R12 | 4s 探针被平台 disabled（需 ≥60s 合成视频） |
| `bilibili.video` | `dolby` | 更多设置·杜比音效 | ❌ | — | R12 | R12 实测仅只读扫描 |
| `bilibili.video` | `hires` | 更多设置·Hi-Res 无损音质 | ❌ | — | R12 | R12 实测仅只读扫描 |
| `douyin.article` | `ai_generated` | 自主声明（AI 声明） | ❌ | `fields.ai_generated` | R7 | R7 实测抖音长文页无 AI 声明入口，驱动探测后跳过交人工 |
| `shipinhao.video` | `reprint_auth` | 转载设置（授权可转载/不可转载） | ❌ | — | Wave 4P-3 | Wave 4P-3 实测：未上传态表单无转载授权控件（仅 CSS 残留 .auth-settings-dialog-content）；视频标注「内容为转载」非同一功能 |
| `toutiao.post` | `emoji` | 表情 | ❌ | — | R12 | R10/R12 探明；低优先级 |
| `toutiao.post` | `save_draft_btn` | 存草稿按钮 | ❌ | — | R12 | R12 探明；handoff 模式下不点击 |
| `toutiao.video` | `expand_link` | 扩展链接 | ❌ | `fields.expand_link` | R12 | R12 探明入口；未实现 |
| `wechat.article` | `hot_highlight` | 展示热门划线 | ❌ | `fields.hot_highlight` | Wave 4P-3 | Wave 4P-3 实测：DOM 为 input.js_open_underline，#js_open_underline 不存在；#js_open_underline_area 为 display:none（账号门控隐藏，不可达） |
| `wechat.article` | `love_icon` | 「推荐」图标样式（常规/严肃） | ❌ | — | Wave 4P-3 | Wave 4P-3 实测：#js_love_icon_area 为 display:none（账号门控隐藏，不可达） |
| `wechat.article` | `schedule_at` | 定时发表 | ❌ | — | Wave 4P-3 | Wave 4P-3 实测：位于 #js_send 发表流程内（红线禁止点击发表），保持未探测/不支持 |
| `wechat.newspic` | `extended_link` | 扩展链接 | ❌ | `fields.extended_link` | Wave 4P-4 | Wave 4P-4 实测：当前贴图编辑器 DOM 全扫无扩展链接/原文链接/阅读原文元素（absent） |
| `wechat.newspic` | `location` | 添加位置 | ❌ | `fields.location` | Wave 4P-4 | Wave 4P-4 实测：当前贴图编辑器 DOM 全扫无位置/添加位置元素（absent） |
| `weibo.article` | `ai_generated` | AI 声明（编辑器阶段已下线） | ❌ | `fields.ai_generated` | R17-B | O-1 定论：R17-B 全量关键词扫描确认编辑器与发布设置区已无任何声明入口（下一步页因红线#1 未探）；平台下线 |
| `weibo.article` | `linked_weibo_text` | 同步微博导流文案 | ❌ | `fields.linked_weibo_text` | R10 | 未实现 |
| `weibo.post` | `schedule_at` | 定时微博（VIP 门控） | ❌ | `fields.schedule_at` | R17-B | R17-B 确认存在 VIP 皇冠门控入口（普通账号不可用，未点击） |
| `weibo.video` | `highlights` | 划重点（给视频添加重点） | ❌ | — | R10 | R10 探明；未实现 |
| `zhihu.article` | `column` | 专栏投稿（收录到专栏） | ❌ | `fields.column` | R18 | R18 带内容稿态全页（含隐藏节点）0 命中，平台已无该控件 |
| `zhihu.article` | `comment_policy` | 评论权限 | ❌ | `fields.comment_policy` | R18 | R18 带内容稿态全页（含隐藏节点）0 命中，平台已无该控件 |
| `zhihu.article` | `doc_import_input` | 文档导入与附件隐藏 file input | ❌ | — | R17-B | R17-B 核实完整 accept：.pdf,.md,.txt,.ppt,.pptx,.xlsx,.xls,.docx,.doc,.webp,.png,.jpg,.mobi,.epub,.csv,.azw3,.html,.htm；另外 2 个为正文插图与封面 |
| `zhihu.article` | `reprint_policy` | 转载规范（禁止转载/允许规范转载） | ❌ | `fields.reprint_policy` | R18 | R18 带内容稿态全页（含隐藏节点）0 命中，平台已无该控件 |
| `zhihu.article` | `toolbar_23` | 工具条 23 按钮（排版/媒体/导入/草稿备份/创作助手） | ❌ | — | R17-B | R17-B 全量枚举：撤销/重做/清除格式/标题/加粗/斜体/列表/目录/引用/分割线/代码块/注释/图片/视频/表情/链接/公式/表格/附件/导入(MD/Doc+公众号链接)/更多/草稿备份/创作助手 |
| `zhihu.pin` | `toolbar_emoji` | 工具栏·表情（63 个） | ❌ | — | R17-B | R17-B 枚举 63 个 img.css-9uy14h；低优未实现 |
| `zhihu.pin` | `toolbar_hash` | 工具栏·话题（# 按钮） | ❌ | `fields.topics` | R17-B | R17-B 定位图标按钮；联想面板点击会向正文插入 #，受零输入红线未展开采集 |
| `zhihu.pin` | `toolbar_video` | 工具栏·导入视频 Modal | ❌ | — | R17-B | R17-B 确认与视频页同款 VideoUploadButton-fileInput（需 >100KB） |
| `zhihu.pin` | `toolbar_vote` | 工具栏·投票（PK / 投票 2-5 项） | ❌ | — | R17-B | R17-B 枚举 PK（2 选项）与投票（2-5 选项）；未实现 |
| `zhihu.video` | `circle` | Item 1 · 同步到圈子 | ❌ | — | R17 | R17 实探含「选择圈子」「仅圈子可见」与动态推荐圈子列表；业务字段未实现 |
| `zhihu.video` | `content_source` | Item 6 · 内容来源（4 类型 + 2 开关） | ❌ | — | R17 | R17 全枚举：官方网站/新闻报道/电视媒体/纸质媒体（含 35 省市配置）+ 自行拍摄/AI 生成双开关；未实现 |

> 汇总：`❌` 未支持 **29** 项（活跃 19 自动 Target **29** 项 + 已探待建 **0** 项），`❓` 未全探 **0** 项。

### 3.2 新平台拓展候选（不混入现有 Target 分母）

| 候选平台 | 建议 Target ID | 目标内容形态 | 接入难度 | 批次 | 备注 |
|---|---|---|---|---|---|
| **掘金 (Juejin)** | `juejin.article` / `juejin.pin` | Markdown 长文 / 沸点 | 低 | 第 1 批（国内技术/图文） | 原生 Markdown 编辑器友好，国内开发者高频需求 |
| **CSDN** | `csdn.article` | Markdown 长文 | 低-中 | 第 1 批（国内技术/图文） | 支持 MD 导入，分类/标签/原创声明结构清晰 |
| **X (Twitter)** | `x.post` / `x.article` | 图文/视频贴、长文 | 中 | 第 2 批（国际通用分发） | 需注意海外登录态与风控，适合开源国际用户 |
| **YouTube** | `youtube.video` / `youtube.short` | 横屏/竖屏视频 | 中（优先 API / Studio） | 第 2 批（国际通用分发） | YouTube Data API v3 可优先走官方 API 通道 |
| **即刻** | `jike.post` | 短图文动态 | 低 | 社区共建 | 适合作为 publish-kit 社区 PR 示范平台 |
| **少数派 (sspai)** | `sspai.article` | 技术与效率长文 | 低 | 社区共建 | Markdown 友好，适合社区共建 |
| **博客园 / 思否** | `cnblogs.article` / `segmentfault.article` | 技术长文 | 低 | 社区共建 | 适合作为 publish-kit 社区 PR 示范平台 |
| **Medium** | `medium.article` | 英文长文 | 中 | 第 2 批（国际通用分发） | 面向海外开源分发闭环 |
| **LinkedIn** | `linkedin.post` | 职业动态 / 图文 | 中 | 第 2 批（国际通用分发） | 面向海外开源分发闭环 |

---

## 第 4 部分：上游备料与封面比例全景表（SSOT v2.6）

| Target ID | 形态 | 标题上限（单位） | 正文上限（单位） | 封面模式与比例 | 必填分级（Schema / 运行时 / 页面标星） |
|---|---|---|---|---|---|
| `bilibili.article` | `longform` | ≤50 (`code_points`) | ≤100000 (`code_points`) | `cover`: 16:9 (optional) [待核验] | `title`,`body_file` / — / — |
| `bilibili.video` | `video` | ≤80 (`code_points`) | ≤2000 (`code_points`) | `cover_4x3`: 4:3 (runtime) [待核验]；`cover_16x9`: 16:9 (optional) | `body_file`,`video` / `title`,`tags` / — |
| `douyin.article` | `longform` | ≤30 (`utf16_units`) | ≤20000 (`code_points`) | `cover`: 3:4 (page_form)；`header_image`: 16:9 (conditional) | `title`,`body_file` / — / — |
| `douyin.image` | `image` | ≤20 (`code_points`) | ≤900 (`code_points`) | `cover`: 3:4 (optional) [待核验] | `body_file`,`images` / — / — |
| `douyin.video` | `video` | ≤30 (`code_points`) | ≤1000 (`code_points`) | `cover_3x4`: 3:4 (optional) [待核验]；`cover_4x3`: 4:3 (optional) [待核验] | `body_file`,`video` / — / — |
| `shipinhao.video` | `video` | ≤16 (`code_points`) | ≤1000 (`code_points`) | `cover_3x4`: 3:4 (runtime) [待核验] | `body_file`,`video` / `short_title` / — |
| `toutiao.article` | `longform` | 2~30 (`code_points`) | 无上限 | `cover`: 16:9/4:3 (conditional) [待核验]；`covers`: 16:9/4:3 (conditional) [待核验] | `title`,`body_file` / — / — |
| `toutiao.post` | `image` | 无独立标题 | 无上限 | 无 | `body_file` / — / — |
| `toutiao.video` | `video` | ≤30 (`code_points`) | ≤400 (`code_points`) | `cover`: 16:9 (page_form) | `title`,`video` / — / — |
| `wechat.article` | `longform` | ≤64 (`code_points`) | 无上限 | `cover`: 3.35:1/2.35:1 (api:runtime,ego-lite:optional) | `title`,`body_file` / — / — |
| `wechat.newspic` | `image` | ≤20 (`code_points`) | ≤1265 (`code_points` / 参考≤2678B) | 随图集首图 | `title`,`body_file`,`images` / — / — |
| `weibo.article` | `longform` | ≤32 (`code_points`) | ≤90000 (`code_points`) | `cover`: 16:9 (optional) [待核验] | `title`,`body_file` / — / — |
| `weibo.post` | `image` | 无独立标题 | 无上限 | 随图集首图 | `body_file`,`images` / — / — |
| `weibo.video` | `video` | ≤30 (`code_points`) | 无上限 | `cover_3x4`: 3:4 (runtime) [待核验] | `body_file`,`video` / — / `source_type`,`content_declaration` |
| `x.post` | `image` | 无独立标题 | ≤280 (`x_weighted`) | 无 | — / — / — |
| `youtube.video` | `video` | ≤100 (`code_points`) | ≤5000 (`code_points`) | `cover`: 16:9 (optional) | `title`,`video` / — / — |
| `zhihu.article` | `longform` | ≤100 (`code_points`) | 无上限 | `cover`: 16:9 (optional) | `title`,`body_file` / — / — |
| `zhihu.pin` | `image` | 无上限 | ≤1800 (`code_points`) | 随图集首图 | `body_file`,`images` / — / — |
| `zhihu.video` | `video` | 无上限 | 无上限 | `cover`: 16:9 (runtime) | `body_file`,`video` / — / `content_declaration`,`original` |
| `xiaohongshu.card_pack` | `longform` | ≤20 (`code_points`) | ≤1000 (`code_points`) | `cards`: 9:16/3:4 (optional) | — / — / — |
| `xiaohongshu.note` | `image` | ≤20 (`code_points`) | ≤1000 (`code_points`) | `images`: 3:4 (optional) | `body_file`,`images` / — / — |
| `xiaohongshu.video` | `video` | ≤20 (`code_points`) | ≤1000 (`code_points`) | `cover_3x4`: 3:4 (optional) | `body_file`,`video` / — / — |

## 第 5 部分：待实机核验汇总表（`pending_live_verify`）

| Target ID | 核验位置 | 说明 |
|---|---|---|
| `bilibili.article` | `cover_spec.article_cover` | 实测回读 300×169（≈16:9）；待实机核验官方推荐比例及分辨率提示。 |
| `bilibili.article` | `media_behaviors.inline_images` | 两段式通路支持带 GIF 粘贴，但 CDN 转存后动画是否保留待实机复验。 |
| `bilibili.video` | `cover_spec.home_feed` | 驱动缺主封面硬抛。待实机核验 B站上传页当前是否新增/推荐 16:10 或竖版封面槽位。 |
| `douyin.image` | `cover_spec.poster_cover` | 默认取图集首图；独立编辑封面路由 /publish/poster/；建议宽高比 ≤1:2，待实机核验独立比例约束。 |
| `douyin.image` | `fields.title` | 图文线字段映射（R10 实测，勿与视频线混用）：title = 「作品描述 0/20」（输入框 placeholder 添加作品标题）；body_file = 「作品简介 0/1000」。视频线是 作品描述 0/30 + 作品简介 0/1000。 待实机核验：Schema 记 20 字，驱动 douyin.mjs 记 TITLE_MAX=30，需核验图文页真实计数器上限。 |
| `douyin.video` | `cover_spec.vertical_cover` | 待实机核验：部分页面横竖封面编辑模式切换失败，需复核最新 DOM 与尺寸提示。 |
| `douyin.video` | `cover_spec.horizontal_cover` | 待实机核验横竖封面编辑模式切换稳定性与官方建议尺寸。 |
| `shipinhao.video` | `cover_spec.profile_cover` | 驱动缺封面硬抛。待实机核验：是否存在独立的 4:3 分享卡片封面槽位及官方体积/分辨率限制。 |
| `toutiao.article` | `cover_spec.single_cover` | 待实机核验：驱动注释建议 1080×608（≈16:9），历史实测曾用 2880×2160（4:3）；拒 webp。 |
| `toutiao.article` | `cover_spec.triple_covers` | cover_mode="triple" 时必须提供恰好 3 张封面；比例待实机核验（16:9 vs 4:3）。 |
| `weibo.article` | `cover_spec.article_cover` | 待实机核验：驱动注释写 JPG/GIF/PNG ≤20MB 建议 16:9，Schema 当前列 png/jpg/jpeg/webp，需核验真实格式接收矩阵。 |
| `weibo.article` | `media_behaviors.inline_images` | 实测编辑器拒收 PNG+GIF 混排；正文与封面真实接收矩阵待实机核验。 |
| `weibo.video` | `cover_spec.video_cover` | 驱动缺封面硬抛，期望竖版 3:4；待实机核验横屏视频上传 16:9 封面时的兼容性与裁切行为。 |
| `youtube.video` | `fields.tags` | 待实机核验：YouTube tags 总字符数上限 500 chars。 |
| `zhihu.pin` | `media_behaviors.images` | 知乎重编码为 1440×1920（3:4）；GIF 动画留存待实机核验。 |

> 汇总：共 **15** 项待实机核验（离线阶段绝不猜测掩盖冲突，待集中只读上传页探针回填）。
