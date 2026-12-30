# 上游备料参考（SSOT 自动生成）

> **自动生成文件，请勿手工编辑。**
> 单一事实源：`schemas/targets/*.json`（22 个活跃目标）。重新生成：`node core/gen-capability-matrix.mjs --update-prep skills/publish-kit/references/upstream-prep.md`。

## 1. 三类内容备料速查卡

### 图文 / 短帖（`image`）
- 通用母图集建议用 **PNG / JPG**、**禁用 GIF**（抖音图文拒收 GIF，公众号贴图拒 GIF/WebP）；需动效仅对支持平台单独派生。
- `wechat.newspic`：标题 ≤20 字，纯文本 ≤1265 `code_points`（字节参考线 2678 B）。
- `x.post`：正文按 **CJK×2 加权 ≤280**（`x_weighted`），图片（≤4）与视频（≤1）互斥。
- `weibo.post` 话题使用双井号 `#话题#`，其余平台使用单井号 `#话题`。

### 视频（`video`）
- 先跑 `publish-kit prep --targets <csv> --mode recommended` 求解最小封面集合，避免冗余出图。
- `shipinhao.video`：短标题 ≤16 字，禁含 `-` / `#` / `，` / `,`；正文 ≤1000 字。
- `zhihu.video`：**强制横版 16:9**（兼容旧键 `cover_3x4` 仍要求 16:9）；视频 ≥100KB。
- `bilibili.video` / `douyin.video`：标签避免含空格（防拆 chip / 丢标签）。
- `youtube.video`：缩略图 16:9 且 **≤2MB（2,097,152 B）**。

### 长文（`longform`）
- 通用母插图建议：**PNG / JPG**、宽 **≤1440px**、单张 API 硬上限 **≤1MB**（转码安全目标线 **900KB**），并按正文顺序附本地副本。
- `wechat.article`：API 草稿通道必填封面（3.35:1 拼图 = 左 1:1 + 右 2.35:1）；作者名 ≤8 字；拒静态 WebP。
- `zhihu.article`：封面强制横版 16:9（仅 PNG/JPG/JPEG）；正文含图须附同序等量本地图。
- `toutiao.article`：标题 `2~30` 字；`cover_mode="triple"` 时必须提供恰好 3 张封面。
- `weibo.article`：编辑器实测拒收 PNG+GIF 混排；导语 ≤44 字。

## 2. 全 22 目标封面比例与最小必填总表

| Target | 线别 | 通道 | 标题上限 | 正文上限 | 封面比例（模式/分级） | 最小必填 |
|---|---|---|---|---|---|---|
| `bilibili.article` | `longform` | `auto` | ≤50 (code_points) | ≤100000 (code_points) | cover:16:9(optional) | `title`, `body_file` |
| `bilibili.video` | `video` | `auto` | ≤80 (code_points) | ≤2000 (code_points) | cover_4x3:4:3(runtime); cover_16x9:16:9(optional) | `video`, `title`, `body_file`, `tags` |
| `douyin.article` | `longform` | `auto` | ≤30 (utf16_units) | ≤20000 (code_points) | cover:3:4(page_form); header_image:16:9(conditional) | `title`, `body_file` |
| `douyin.image` | `image` | `auto` | ≤20 (code_points) | ≤900 (code_points) | cover:3:4(optional) | `images`, `body_file` |
| `douyin.video` | `video` | `auto` | ≤30 (code_points) | ≤1000 (code_points) | cover_3x4:3:4(optional); cover_4x3:4:3(optional) | `video`, `body_file` |
| `shipinhao.video` | `video` | `auto` | ≤16 (code_points) | ≤1000 (code_points) | cover_3x4:3:4(runtime) | `video`, `short_title`, `body_file` |
| `toutiao.article` | `longform` | `auto` | 2~30 (code_points) | 无上限 | cover:16:9/4:3(conditional); covers:16:9/4:3(conditional) | `title`, `body_file` |
| `toutiao.post` | `image` | `auto` | 无 | 无上限 | 无 | `body_file` |
| `toutiao.video` | `video` | `auto` | ≤30 (code_points) | ≤400 (code_points) | cover:16:9(page_form) | `video`, `title` |
| `wechat.article` | `longform` | `auto` | ≤64 (code_points) | 无上限 | cover:3.35:1/2.35:1(optional) | `title`, `body_file` |
| `wechat.newspic` | `image` | `auto` | ≤20 (code_points) | ≤1265 (code_points) | 随图集首图 | `images`, `title`, `body_file` |
| `weibo.article` | `longform` | `auto` | ≤32 (code_points) | ≤90000 (code_points) | cover:16:9(optional) | `title`, `body_file` |
| `weibo.post` | `image` | `auto` | 无 | 无上限 | 随图集首图 | `images`, `body_file` |
| `weibo.video` | `video` | `auto` | ≤30 (code_points) | 无上限 | cover_3x4:3:4(runtime) | `video`, `body_file` |
| `x.post` | `image` | `auto` | 无 | ≤280 (x_weighted) | 无 | — |
| `xiaohongshu.card_pack` | `longform` | `manual` | ≤20 (code_points) | ≤1000 (code_points) | cards:9:16/3:4(optional) | — |
| `xiaohongshu.note` | `image` | `manual` | ≤20 (code_points) | ≤1000 (code_points) | images:3:4(optional) | `images`, `body_file` |
| `xiaohongshu.video` | `video` | `manual` | ≤20 (code_points) | ≤1000 (code_points) | cover_3x4:3:4(optional) | `video`, `body_file` |
| `youtube.video` | `video` | `auto` | ≤100 (code_points) | ≤5000 (code_points) | cover:16:9(optional) | `video`, `title` |
| `zhihu.article` | `longform` | `auto` | ≤100 (code_points) | 无上限 | cover:16:9(optional) | `title`, `body_file` |
| `zhihu.pin` | `image` | `auto` | 无上限 | ≤1800 (code_points) | 随图集首图 | `images`, `body_file` |
| `zhihu.video` | `video` | `auto` | 无上限 | 无上限 | cover:16:9(runtime) | `video`, `body_file` |

## 3. 高频踩坑 Top 6

1. **知乎视频封面强制 16:9**：历史键名 `cover_3x4` 与实际要求相反，竖版 3:4 会卡死弹窗；请改用 `assets.cover` 横版 16:9。
2. **公众号 API 封面 + ≤1MB + 禁静态 WebP**：`wechat.article` API 草稿必填封面；插图 API 硬限 1MB（安全转码目标 900KB）；拒收静态 WebP，动效请用 GIF。
3. **X 平台 CJK×2 加权计量**：中文字符按 2 计，141 个中文字符即超 280 上限（用 `publish-kit count --target x.post` 预检）。
4. **视频号短标题 ≤16 且禁标点**：禁止 `-`、`#`、`，`、`,`，超限或含禁用符号硬拦。
5. **抖音图文禁 GIF / 标签忌空格**：B站与抖音标签含空格易被拆分或丢失。
6. **小红书零自动化**：`xiaohongshu.*` 永久禁止浏览器自动化与 HTTP 探活，仅输出本地人工备料。

## 4. 通用内容项目 5 行对接片段

```bash
# 1. 生成多目标合并备料单与最小封面集合
publish-kit prep --targets bilibili.video,douyin.video,shipinhao.video --mode recommended --format md
# 2. 生成已挂载共享封面路径的 v2 publish.json 骨架
publish-kit prep --targets bilibili.video,douyin.video,shipinhao.video --emit-bundle publish.json --json
# 3. 精确校验文案长度与禁止字符
publish-kit count --target x.post --file copy/x.txt --json
```

## 5. 待实机核验清单（`pending_live_verify`）

- `bilibili.article`（`cover_spec.article_cover`）：实测回读 300×169（≈16:9）；待实机核验官方推荐比例及分辨率提示。
- `bilibili.article`（`media_behaviors.inline_images`）：两段式通路支持带 GIF 粘贴，但 CDN 转存后动画是否保留待实机复验。
- `bilibili.video`（`cover_spec.home_feed`）：驱动缺主封面硬抛。待实机核验 B站上传页当前是否新增/推荐 16:10 或竖版封面槽位。
- `douyin.image`（`cover_spec.poster_cover`）：默认取图集首图；独立编辑封面路由 /publish/poster/；建议宽高比 ≤1:2，待实机核验独立比例约束。
- `douyin.image`（`fields.title`）：图文线字段映射（R10 实测，勿与视频线混用）：title = 「作品描述 0/20」（输入框 placeholder 添加作品标题）；body_file = 「作品简介 0/1000」。视频线是 作品描述 0/30 + 作品简介 0/1000。 待实机核验：Schema 记 20 字，驱动 douyin.mjs 记 TITLE_MAX=30，需核验图文页真实计数器上限。
- `douyin.video`（`cover_spec.vertical_cover`）：待实机核验：部分页面横竖封面编辑模式切换失败，需复核最新 DOM 与尺寸提示。
- `douyin.video`（`cover_spec.horizontal_cover`）：待实机核验横竖封面编辑模式切换稳定性与官方建议尺寸。
- `shipinhao.video`（`cover_spec.profile_cover`）：驱动缺封面硬抛。待实机核验：是否存在独立的 4:3 分享卡片封面槽位及官方体积/分辨率限制。
- `toutiao.article`（`cover_spec.single_cover`）：待实机核验：驱动注释建议 1080×608（≈16:9），历史实测曾用 2880×2160（4:3）；拒 webp。
- `toutiao.article`（`cover_spec.triple_covers`）：cover_mode="triple" 时必须提供恰好 3 张封面；比例待实机核验（16:9 vs 4:3）。
- `weibo.article`（`cover_spec.article_cover`）：待实机核验：驱动注释写 JPG/GIF/PNG ≤20MB 建议 16:9，Schema 当前列 png/jpg/jpeg/webp，需核验真实格式接收矩阵。
- `weibo.article`（`media_behaviors.inline_images`）：实测编辑器拒收 PNG+GIF 混排；正文与封面真实接收矩阵待实机核验。
- `weibo.video`（`cover_spec.video_cover`）：驱动缺封面硬抛，期望竖版 3:4；待实机核验横屏视频上传 16:9 封面时的兼容性与裁切行为。
- `youtube.video`（`fields.tags`）：待实机核验：YouTube tags 总字符数上限 500 chars。
- `zhihu.pin`（`media_behaviors.images`）：知乎重编码为 1440×1920（3:4）；GIF 动画留存待实机核验。
