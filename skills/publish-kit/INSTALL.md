# 安装 publish-kit skill

本 skill 的**事实源在本仓库**（`skills/publish-kit/`），跟着仓库和 npm 包一起走。
装到你的 agent skills 目录后即可被调用。

---

## 方式 A：从仓库装（开发/贡献者，推荐）

```bash
git clone https://github.com/chenzhaoxuan0/publish-kit.git
cd publish-kit
npm install

# 把 skill 复制到你的 agent skills 目录（按所用工具二选一）
cp -r skills/publish-kit ~/.agents/skills/     # 通用 agent skills 目录
# 或
cp -r skills/publish-kit ~/.claude/skills/     # Claude Code skills 目录
```

**Windows（PowerShell）**：

```powershell
git clone https://github.com/chenzhaoxuan0/publish-kit.git
cd publish-kit
npm install
Copy-Item -Recurse skills\publish-kit "$env:USERPROFILE\.agents\skills\publish-kit"
```

---

## 方式 B：从 npm 装（使用者）

```bash
npm install -g publish-kit
npx publish-kit init      # 生成 config.yaml
npx publish-kit doctor    # 体检
```

skill 本体在 npm 包的 `skills/publish-kit/` 下：

```bash
npm root -g                       # 找到全局包目录
cp -r "$(npm root -g)/publish-kit/skills/publish-kit" ~/.agents/skills/
```

---

## 验证装好了

```bash
# 1. skill 在不在
ls ~/.agents/skills/publish-kit/
#   SKILL.md  INSTALL.md  references/commands.md  references/troubleshooting.md

# 2. 工具本体能不能跑
cd <publish-kit 目录>
node selftest.cjs                 # 228 项离线自检，不连浏览器、不写 ./logs
node bin/doctor.cjs --no-launch --json
```

---

## 目录约定

```
publish-kit/
├── skills/publish-kit/              ← skill 本体（事实源）
│   ├── SKILL.md                     单轮 --json 契约 + 红线 + 15 通道速查
│   ├── INSTALL.md                   本安装说明
│   └── references/
│       ├── commands.md              完整命令面（CLI/参数/退出码/硬限制）
│       └── troubleshooting.md       排障详表与实测 DOM 坑位
├── bin/
│   ├── publish.cjs                  统一入口（8 个子命令路由）
│   ├── doctor.cjs                   环境与双通道体检（支持 --no-launch --json）
│   ├── login.cjs                    开平台登录页（不代点登录）
│   ├── init.cjs                     交互式配置向导
│   ├── publish-all.cjs              扁平参数多平台并行填单
│   ├── publish-manifest.cjs         清单驱动 3 泳道编排（--resume / --strict / --json）
│   ├── channel-probe.cjs            双通道实时探针（nav / eval / shot）
│   ├── convert.cjs                  Markdown → 公众号 / 知乎 HTML 转换器
│   ├── ego-run.ps1                  ego 通道 PowerShell 备用启动器
│   └── ego-window-restore.ps1       Windows 下恢复最小化 ego lite 窗口
├── platforms/
│   ├── douyin.cjs / douyin-article.cjs
│   ├── weibo.cjs / weibo-image.cjs / weibo-article.cjs
│   ├── zhihu.cjs / zhihu-pin.cjs / zhihu-article.cjs
│   ├── bilibili.cjs / bilibili-opus.cjs
│   ├── shipinhao.cjs
│   ├── toutiao-article.cjs
│   └── wechat.cjs / wechat-article.cjs / wechat-article-browser.cjs
├── lib/
│   ├── driver.cjs / drivers/ego.cjs / ego-direct.cjs
│   ├── publish-all.cjs / manifest.cjs / platforms.cjs
│   ├── preflight.cjs / ledger.cjs / quota-guard.cjs / guard.cjs
│   ├── wait.cjs / log.cjs / shot.cjs / diagnose.cjs / result-file.cjs
│   ├── exit-codes.cjs / channel-probe.cjs / platform-urls.cjs
│   ├── longform.cjs / longform-channel.cjs / longform-browser.cjs / longform-images.cjs
│   ├── md-to-wechat-html.cjs / md-to-zhihu-html.cjs / paste-html.cjs / picgo-upload.cjs
│   ├── douyin-album.cjs / douyin-music.cjs / douyin-topics.cjs
│   ├── wechat-api.cjs / bigfile-upload.cjs / text.cjs / zhihu-upload-gate.cjs / config.cjs
├── docs/
│   ├── capability-matrix.md         能力矩阵与实战演进
│   └── manifest.example.yaml        发布清单模板（含图文/视频/长文）
├── selftest.cjs                     228 项离线自检
└── AGENTS.md                        给 AI agent 的完整操作说明
```

---

## 用起来是什么样

agent 拿到「把这期发到抖音和 B站」或「按 publish.yaml 发长文」这类需求时：

1. 读 `SKILL.md` → 了解 7 条红线、单轮 `--json` 与 `nextAction` 停止契约、非阻塞部分发布策略
2. 需要具体参数 → 读 `references/commands.md`
3. 填单遇坑或失败 → 读 `references/troubleshooting.md`
4. 执行完 → 解析 `exitCode` / `nextAction`，向用户汇报槽位结果并停在「发布」按钮前（绝不点击发布）

---

## 更新

skill 跟着仓库走：

```bash
cd <publish-kit 目录>
git pull
# 重新复制到 skills 目录（或改用软链，见下）
```

**软链（省得每次复制）**：

```bash
# macOS / Linux
ln -s "$(pwd)/skills/publish-kit" ~/.agents/skills/publish-kit

# Windows（需管理员或开发者模式）
New-Item -ItemType SymbolicLink -Path "$env:USERPROFILE\.agents\skills\publish-kit" -Target "$(Get-Location)\skills\publish-kit"
```

⚠️ **软链是同一个文件的两条路径** —— 改仓库里的 skill，软链那边立即生效；
但反过来**删仓库目录会连带软链失效**（不是删 skill 本身）。
