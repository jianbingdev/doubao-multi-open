<div align="center">

# 豆包多开管理器

> **一个窗口，管住所有豆包账号。**
> 每个账号一条独立会话、一条常驻页面，切号只是把页面显示出来 —— 毫秒级、不重载、不丢对话。

[![version](https://img.shields.io/badge/version-4.3.0-blue?style=flat-square)](../../releases)
[![platform](https://img.shields.io/badge/platform-Windows-lightgrey?style=flat-square)](#下载即用)
[![license](https://img.shields.io/badge/license-MIT-green?style=flat-square)](LICENSE)
![search](https://img.shields.io/badge/聚合搜索-✓-blue?style=flat-square)
![cache](https://img.shields.io/badge/本地缓存-✓-blue?style=flat-square)

[功能](#功能) · [聚合搜索](#聚合搜索一次搜所有账号的消息) · [下载即用](#下载即用) · [快捷键](#快捷键) · [原理](#原理) · [自动更新](#自动更新)

<img src="docs/screenshot.png" width="720" alt="豆包多开管理器主界面" />

<sub>截图里的账号和消息都是演示数据</sub>

</div>

---

本工具基于 [niulaizhineng/doubao-multi-open](https://github.com/niulaizhineng/doubao-multi-open)（MIT）修改优化，
原作者 [牛来智能](https://github.com/niulaizhineng)，原版版权声明按 MIT 要求保留在 [LICENSE](LICENSE)。

<div align="center">

### [第一次安装：下载 4.3 完整安装包（143 MB）](https://github.com/jianbingdev/doubao-multi-open/releases/download/v4.3.0/DoubaoMultiOpen-v4.3.0-windows-portable.zip)

**这一版只有几百 KB 的核心包，不能直接当首次安装包用。**
第一次装请先下完整包；已经装过旧版的，在软件里点版本号更新即可，不用下载。

</div>

---

## 为什么需要它

同一个浏览器开两个豆包标签页，第二个会把第一个的登录顶掉。
多开浏览器或无痕窗口能用，但切来切去麻烦，窗口一关状态就没了。

| 做法 | 多账号同时在线 | 切号成本 | 状态保持 |
|---|---|---|---|
| 同一浏览器多标签 | ✗ 互相顶掉登录态 | —— | —— |
| 多个浏览器 / 无痕窗口 | ✓ | 找窗口、切窗口 | 窗口一关就没了 |
| **本工具** | ✓ | 点一下侧栏（毫秒级） | 页面常驻，不重载 |

<a id="功能"></a>

## 功能

<a id="聚合搜索一次搜所有账号的消息"></a>

### 聚合搜索：一次搜所有账号的消息

<img src="docs/feature-search.png" width="720">

输入一个词，所有账号同时搜，结果按账号分组列出。点某一条直接切到那个账号、
打开那条消息并高亮。深处的消息也不用一页页翻：找不到时自动换几个更精确的词浅试，
还不行就回原词深翻，翻到为止。

输入法还在选拼音时不会触发搜索；按回车会立即搜索并记入「最近」。
自动搜索要等结果回来、并且你停下来不再输入，才会写进最近搜索，半截词不会留在下面。

搜过的词可以存在本地（开关默认关）。再搜同一个词时先把缓存结果摆出来、每条标「缓存」，
实时搜索继续在后台跑，新消息照样补进来 —— 历史秒出，新消息不漏。支持按时间筛选（近 1 个月 / 近 3 个月 / 自选）。

### 多账号同屏，状态一眼看清

<img src="docs/feature-accounts.png" width="300">

侧栏一列账号，名字后面就是它此刻的状态：

- **在线 / 待登录 / 掉线** —— 头像上的小圆点同步变色
- **套餐标识** —— 名字旁显示套餐名，鼠标悬停查看到期时间
- **新回复** —— 你在 A 账号发完指令切去 B，A 跑完会在这里亮起并弹提示
- **生成中** —— 视频这类长任务在后台跑时，头像外圈转蓝色进度环
- **当前账号** —— 蓝底描边，切走再切回，对话原样还在

点「⟳ 检测」可以全量刷新状态；点某个账号的状态徽标可以单独检测它。

### 批量发送：一段话发给多个账号

勾选账号 → 写内容 → 设间隔 → 逐个切到前台发送，全程有进度、可随时停止。

**两种模式**（弹窗顶部页签切换）：

- **纯文本** —— 同一段话发给所有勾选的账号
- **生成视频** —— 多三个参数：画面比例（7 档）、时长（4-30 秒滑轨）、清晰度（720p / 1080p），
  发送时自动拼成 `生成视频：你的提示词 / 9:16，15s，720p`

**图片最多 10 张**（豆包单次上传上限）：可以点「选择图片…」，也可以直接把图片**拖进窗口**；
缩略图能拖动调整顺序 —— 豆包是照顺序理解「图1 / 图2」的，顺序错了生成的画面就错。
超过 10 张会提示并忽略多余的。

> 多个账号短时间内发相同内容，有被平台判定为机器行为的风险。建议一次只发 2-3 个、间隔拉长。

### 图片多选复制 / 批量下载

鼠标移到豆包页面里的任意图片上，右上角出现复选框。勾选多张之后：

- `Ctrl+C` —— 一次复制所有**原图**（不是截图，是豆包返回的原始文件）
- 「批量下载」—— 存到 `下载目录\图片-时间戳\`

自己粘贴进对话的图也能选。懒加载的图加载完会自动补上复选框，缩略图大于 30px 也能勾。

### 检查更新，一键升级

<img src="docs/feature-update.png" width="375"> <img src="docs/feature-download.png" width="375">

点侧栏顶部的版本号（或侧栏「☰」菜单 → 帮助 → 检查更新，快捷键 `Ctrl+U`）：
比对版本 → 显示更新说明和体积 → 下载带进度 → 下完点「重启并更新」，
软件自己关掉、自己重开，已经是新版。

下载期间可以把弹窗关掉继续干活，进度转到侧栏版本号徽标上，下完变红提示「可更新」。
更新、设置弹窗只认右上角的 ×，点外面、按 Esc 都不会误关。

**增量更新**：升级只下载**核心包（几百 KB）**，只替换 `resources\app\` 里的程序文件，
不碰 Electron 运行时，几秒钟完成。`userdata\`（登录态）、`downloads\`、`profiles\` 一律不动 ——
升级完不用重新扫码，生成的视频图片都还在。

**手动更新包**：更新弹窗里也可以点「选择…」，直接选一个已经下载好的 `zip`（核心包或完整包）。
程序会先检查包内 `package.json` 的版本和包类型，再显示 SHA-256；版本低于当前版本时需要主动勾选
「允许降级安装」。安装前会把当前 `resources\app\` 备份到 `userdata\_update\backup\`，替换失败会自动恢复。
只建议安装来自本项目 Release 或可信来源的包。

### 双击就地改名

<img src="docs/feature-rename.png" width="320">

双击账号名直接变成输入框，`Enter` 保存、`Esc` 取消，不用弹窗。
登录后会自动读取官方接口的昵称填进去，但**只改默认名，不会覆盖你手动改过的名字**。

### 添加账号 = 直接在右侧扫码

点「＋ 添加账号」，右侧立刻开出一个独立的豆包页面，扫码或验证码登录后自动转正成正式账号，
不用跳转、不用复制 Cookie。

### 账号右键菜单

右键任意账号：

| 菜单项 | 作用 |
|---|---|
| **刷新页面** | 重载当前页面，对话和滚动位置保留 |
| **刷新账号** | 重建整个视图，回到首页（登录态不动） |
| **删除账号** | 二次确认后清理该账号的登录态。取消按钮特意做得更宽，删除是红底 |

**检测账号**（在批量发送弹窗里）：新建对话发一句「你好豆包」，用来提前发现"这个号是不是要输验证码"，
不用等到真正要干活时才发现。

### 其他

- **一键切号**：侧栏点击 / 托盘菜单 / `Ctrl+1~9`
- **视频生成后台等待**：视频任务转入后台持续跟进，真正生成完成才提示，不会提前报「已完成」
- **下载自动归类**：生成的视频图片存到可自定义的下载目录（默认用系统「下载」文件夹），落地即弹提示
- **下载改名（可选，多种格式）**：设置里勾选后，可从 5 种预设里挑命名格式，也能用占位符自定义，弹窗里带实时预览；
  默认关闭，关闭时完全保留原文件名
- **更新日志**：侧栏「☰」菜单 → 帮助 → 更新日志，能翻 4.0 以来每版改了什么
- **内存回收**：总占用超过 3 GB 时自动清一次 HTTP 缓存；也可以从「帮助 → 清理缓存」手动触发
- **托盘常驻**：关闭按钮默认最小化到托盘，托盘右键可切号
- **稳定性**：渲染进程崩溃自动重建视图、页面加载失败自动重试、单实例锁、记住窗口位置、内置 GPU 沙箱兼容参数

## 快捷键

| 快捷键 | 功能 |
|---|---|
| `Ctrl+N` | 添加账号 |
| `Ctrl+1~9` | 切换到第 N 个账号 |
| `Ctrl+R` | 重新加载当前页 |
| `Ctrl+= / Ctrl+- / Ctrl+0` | 页面放大 / 缩小 / 实际大小 |
| `Ctrl+Shift+F` | 聚合搜索 |
| `Ctrl+U` | 检查更新 |
| `Ctrl+Shift+Q` | 退出程序 |

## 下载即用

不想装环境，直接去 [Releases](../../releases) 下载 **`DoubaoMultiOpen-vX.X-windows-portable.zip`**，
解压到任意目录（**别放 `C:\Program Files`**），双击文件夹里的 `启动豆包多开.bat` 就能用。

> **怎么认对文件**：能跑的包约 **143 MB**，里面是 `DoubaoMultiOpen.exe` + `resources\`。
> Release 页最下面的 `Source code (zip)` 只有 200 KB 左右，那是 GitHub 自动生成的源码包，
> **没有 exe，双击跑不起来**。

- **无需安装 Node.js**，无需联网装依赖，Electron 运行时已内置
- 数据全在程序目录下（`userdata\`），整个文件夹可以随意搬迁、备份
- 体积基本都来自 Electron 运行时（Chromium + Node），程序代码本身约 300 KB
- 换电脑后需重新扫码登录：登录态用本机密钥加密，拷过去解不开（账号列表和套餐信息会保留）
- 浏览器提示「检测到病毒」是误报（未签名程序 + 新发布无信誉），下载列表里点「保留」即可

只想用的话到这里就够了，下面是原理和开发者内容。

## 原理

- Electron 单窗口 + `WebContentsView` 常驻视图池：每个账号一条视图，切号只改显示与位置
- 每个账号绑定一个 `persist:<id>` 分区会话 → Cookie、LocalStorage、缓存完全隔离
- 不修改豆包官方任何文件；页面直接加载 `www.doubao.com`，官方改版自动兼容

## 从源码运行

1. 安装 [Node.js](https://nodejs.org) ≥ 18
2. 双击 `启动豆包多开.bat`（首次会自动 `npm install`，已配国内镜像）
3. 或手动 `npm install && npm start`

> 依赖装在项目内 `node_modules\`，npm 缓存位置可用 `npm_config_cache` / `ELECTRON_CACHE` 自定义，做到 C 盘零占用。

<details>
<summary>首次运行报 <code>Windows cannot find ...electron.exe</code></summary>

`npm install` 在 `node_modules\electron` 已存在时会报 `up to date` 并跳过 postinstall，
导致 `dist\` 为空、`electron.exe` 补不上。启动脚本已内置兜底：检测到缺失会自动补跑 `node install.js`。
仍失败就手动执行：

```bash
cd node_modules/electron && node install.js
```
</details>

<details>
<summary>自动更新与发布（点开查看：更新源配置、核心包结构、维护者发版命令）</summary>

<a id="自动更新"></a>

## 自动更新

侧栏顶部的版本号徽标就是入口（侧栏「☰」菜单 → 帮助 → 检查更新，快捷键 `Ctrl+U` 同效）。

- **默认更新源**：本仓库的 GitHub Releases（`releases/latest`）。版本号取 Release 的 tag，
  更新说明取 Release 正文（会自动去掉 Markdown 记号，只显示「本次更新」小节）
- **挑哪个包**：Release 里同时挂 `*-core.zip`（核心包，几百 KB）和 `*-windows-portable.zip`（完整包，143 MB）。
  客户端优先挑 `core`，只覆盖 `resources\app\`；找不到核心包才退回完整包
- **自定义更新源**：更新弹窗左下「更新源」填自己的地址（留空恢复默认），格式：

```json
{
  "version": "4.3.0",
  "notes": "- 本次更新内容\n- 第二条",
  "core": {
    "url": "https://你的域名/app-4.3.0-core.zip",
    "size": 485732,
    "sha256": "可选，填了就校验，不匹配会中止"
  },
  "url": "https://你的域名/app-4.3.0-full.zip"
}
```

  有 `core` 就走增量，没有就下 `url` 走完整覆盖。

- **核心包长什么样**：内部固定是 `resources\app\main.js …` 这一层结构 ——
  新版据此下钻到 `resources\app` 覆盖；而 v4.0 及更早的客户端只会把整包铺到安装根目录，
  也正好落到同一位置，所以老用户升级同样只要几百 KB
- **替换规则**：核心包只覆盖 `resources\app\`；完整包才覆盖整个安装目录，
  且 `userdata\`、`downloads\`、`profiles\`、`node_modules\` 一律跳过
- **失败排查**：安装目录下的 `update.log` 记了脚本每一步（含 `mode=core` / `robocopy exit=`）

> 从源码目录（`npm start`）跑的时候不要点自动更新 —— 目标目录就是源码目录，
> 完整包会把 exe 和一堆 DLL 铺进去。只有便携版适合走自动更新。

### 发布新版本（维护者）

一条命令完成「改版本号 → 构建便携版 → 打包 → 推源码 → 建 Release → 上传资产 → 校验」：

```bat
set GH_TOKEN=ghp_xxx
node _release\release.js 4.3.0 --core-only --full-from 4.3.0
```

首次执行会生成 `_release\notes\v4.3.0.md`，填好更新说明后重跑即可。
加 `--dry-run` 只做本地构建和打包、不上传；`--skip-build` 复用上次构建产物。

> **tag 必须与版本号一致**（脚本已保证）；版本号必须递增，客户端只认「远端 > 本地」；
> 比较只看前三段数字，`v` 前缀会被忽略。

</details>

<details>
<summary>目录结构（点开查看）</summary>

```
doubao-multi-open\
├─ main.js               主进程(视图池/会话隔离/托盘/IPC/状态检测/自动更新)
├─ page-search.js        聚合搜索注入脚本(搜全部账号/跳转/高亮)
├─ search-cache.js       搜索本地缓存(纯函数,可单测)
├─ clip-store.js         剪贴板临时图片: 批次目录 + 保留策略清理(可单测)
├─ clip-clipboard.js     文件 + 文字混合写剪贴板(PowerShell 脚本,可单测)
├─ gen-state.js          生成状态文案判定: 后台任务/完成/失败(可单测)
├─ reclaim-plan.js       自动内存回收: 只挑长时间没用的账号(可单测)
├─ refresh-plan.js       定时刷新: 只刷到期且没人用的账号(可单测)
├─ template-store.js     输入框模板库: 数据清洗(可单测)
├─ template-picker-inject.js 豆包输入框旁的模板图标/面板
├─ download-name.js      下载自动命名(纯函数,可单测)
├─ account-order.js      账号排序(纯函数,可单测)
├─ preload.js            IPC 安全桥(主窗口)
├─ member-preload.js     注入豆包页面的桥(读昵称/套餐等官方接口)
├─ index.html            侧栏界面
├─ renderer.js           界面逻辑
├─ package.json          依赖声明(electron)
├─ 启动豆包多开.bat      Windows 启动入口(缺依赖时自动安装)
├─ app.ico               应用图标
├─ docs\                 界面截图与配图
└─ README.md             本文件
```

运行时生成（已被 `.gitignore` 排除）：

```
├─ userdata\      各账号分区会话(含登录态,勿外传)
├─ downloads\     下载目录（默认用系统「下载」文件夹）
└─ *.log          运行日志、更新日志
```

</details>

## 风险须知

工具使用 Chromium 分区会话隔离各账号，行为等同「多人共用一台电脑的浏览器」，
正常使用风险很低；但**没有任何方案能保证官方不可检测多账号**。
请勿用于批量注册、自动化群控等违反官方协议的行为。

## 致谢与许可

架构与主体代码来自 [niulaizhineng/doubao-multi-open](https://github.com/niulaizhineng/doubao-multi-open)，
原作者 **牛来智能**，MIT 许可。在此基础上的修改优化包括：

- 新增聚合搜索（一次搜所有账号、跳转回原消息、历史本地缓存）
- 新增套餐识别、跨账号完成提醒、视频生成后台等待
- 新增自动更新（检查版本 → 下载 → 重启就地替换，保留账号数据）
- 重做在线状态检测（强凭证 Cookie + 手动全量刷新 + 单账号检测）
- 顶栏菜单精简为侧栏「☰」入口，默认隐藏原生菜单行
- 移除原版的赞赏/收款码模块
- 内置 GPU 沙箱兼容参数，提供便携版与一键发版脚本

原版版权声明按 MIT 许可要求原样保留，见 [LICENSE](LICENSE)：

```
Copyright (c) 2026 牛来智能 (niulaizhineng)
```

本项目同样以 [MIT](LICENSE) 许可发布。
