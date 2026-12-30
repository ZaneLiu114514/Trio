<h1 align="center"><img src="./docs/images/trio.svg" width="40" alt=""> Trio 三重奏</h1>

<p align="center">
  <strong>说一次需求，让多个 AI 分工写代码。</strong><br>
  在画布上安排协作，合不合并你来定。
</p>

<p align="center">
  <a href="https://github.com/ZaneLiu114514/Trio/releases/latest"><img src="https://img.shields.io/github/v/release/ZaneLiu114514/Trio?style=flat-square&color=777ff5" alt="最新版本"></a>
  <a href="https://github.com/ZaneLiu114514/Trio/stargazers"><img src="https://img.shields.io/github/stars/ZaneLiu114514/Trio?style=flat-square&color=e7bd72" alt="GitHub Stars"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/ZaneLiu114514/Trio?style=flat-square&color=848da5" alt="许可证 AGPL-3.0-only"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-848da5?style=flat-square" alt="支持 Windows、macOS 和 Linux">
  <a href="https://github.com/ZaneLiu114514/Trio/actions/workflows/desktop.yml"><img src="https://img.shields.io/github/actions/workflow/status/ZaneLiu114514/Trio/desktop.yml?branch=main&label=build&style=flat-square" alt="构建状态"></a>
</p>

<p align="center">
  <a href="https://github.com/ZaneLiu114514/Trio/releases/latest"><strong>下载最新版 ↗</strong></a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#功能一览">功能一览</a> ·
  <a href="./docs/workflows/README.md">工作流与投稿</a> ·
  <a href="#反馈问题">反馈问题</a> ·
  <a href="./README.en.md">English</a>
</p>

<p align="center">
  <a href="./docs/images/canvas.png"><img src="./docs/images/parallel.png" width="820" alt="项目列表协作画布局部。Carbon 将接口和页面分给 Astra 与 Opus，两路改动汇入同一个校验节点"></a>
  <br>
  <sub>桌面端演练 · 点击查看完整画布 · <a href="./docs/examples/project-list.trio.json">导入这套工作流</a></sub>
</p>

**Trio 三重奏** 是一个桌面 AI 编程工作台。你可以直接发需求，也可以拖动节点，把规划、前端、后端和复核交给不同的模型。

比如给项目列表加搜索，接口写好了，切换关键词后页面却还停在第六页。选中前端节点重跑，后端改动原样保留，两端的配合会再检查一遍。

> **[v1.7.0 正式版](./docs/releases/v1.7.0.md)**　在首页批量接入模型，给同一个模型设置备用来源。在工作流里插入人类节点，让任务等你补充需求或确认方案后再继续。

## 下载与安装

| 系统 | 推荐下载 | 便携下载 |
| --- | --- | --- |
| Windows x64 | [EXE 安装程序](https://github.com/ZaneLiu114514/Trio/releases/download/v1.7.0/Trio-v1.7.0-windows-x64-setup.exe) | [ZIP 便携版](https://github.com/ZaneLiu114514/Trio/releases/download/v1.7.0/Trio-v1.7.0-windows-x64.zip) |
| macOS Apple Silicon | [DMG](https://github.com/ZaneLiu114514/Trio/releases/download/v1.7.0/Trio-v1.7.0-macos-arm64.dmg) | [ZIP](https://github.com/ZaneLiu114514/Trio/releases/download/v1.7.0/Trio-v1.7.0-macos-arm64.zip) |
| Linux x64 | [DEB](https://github.com/ZaneLiu114514/Trio/releases/download/v1.7.0/Trio-v1.7.0-linux-x64.deb) | [AppImage](https://github.com/ZaneLiu114514/Trio/releases/download/v1.7.0/Trio-v1.7.0-linux-x64.AppImage) |

桌面应用自带运行环境。执行 Skill 脚本时需另备对应的解释器和依赖。下载后请核对 [SHA256SUMS.txt](https://github.com/ZaneLiu114514/Trio/releases/download/v1.7.0/SHA256SUMS.txt) 和 [v1.7.0 发布页](https://github.com/ZaneLiu114514/Trio/releases/tag/v1.7.0) 的升级提示。Windows 版未做代码签名，macOS 版未做 Developer ID 签名和公证。

## 功能一览

| 场景 | 以前需要自己做 | 在 Trio 里 |
| --- | --- | --- |
| 交代需求 | 在几个窗口反复补上下文 | 发一次需求，自动安排分工，或固定自己的流程 |
| 前后端一起改 | 分别开分支、转述接口变化 | 两路在独立目录开发，合流后统一检查 |
| 检查交付 | 从聊天记录里找“已完成”背后的证据 | 对照实际改动、原始要求和命令输出 |
| 一处没做好 | 重新整理上下文再发给模型 | 点选节点重跑，保留没受影响的工作 |
| 同类任务又来了 | 翻历史记录找提示词和易错点 | 保存步骤与检查点，在同一项目按需复用 |

<details>
<summary><strong>展开查看内置模板</strong></summary>

<p align="center"><img src="./docs/images/templates.png" width="760" alt="从界面设计、回归修复、前后端协作等七种场景中选择模板"></p>

</details>

<p align="center">
  <a href="./docs/media/trio-demo.mp4"><img src="./docs/images/guide.png" width="900" alt="Trio 88 秒桌面端演示视频封面"></a>
  <br>
  <sub><a href="./docs/media/trio-demo.mp4"><strong>观看 88 秒桌面端演示</strong></a> · 中文配音与字幕 · 源码版录制</sub><br>
  <sub>视频用模拟模型演示工作流。界面以当前应用为准。</sub>
</p>

## 快速上手

### 先体验一次，无需密钥

装好 Git，打开源码版，点 **立即体验**。Trio 会创建单独的练习项目，带你修复空列表显示 NaN 的问题。打开 **查看文件差异**，找到提前返回 0 的改动，再到对话中选择 **确认符合条件**。

<p align="center"><img src="./docs/images/welcome.png" width="490" alt="新手体验提供免密练习、连接我的 AI、打开已有项目和跳过四个入口"></p>

练习中模型回答是模拟的，文件改动、Git 差异和命令输出来自本机。命令检查指定代码是否存在，业务行为仍由你核对。跳过后可以从新对话里的 **新手体验** 再次进入。

### 用自己的项目做一次前后端协作

1. 在 **设置 → 通道与凭据** 接入已有工具。每个模型只配一次。比如给 Neon 排好 **CLI → API 1 → API 2**，后面用到它的地方都会按这个顺序尝试。
2. 打开一个已提交的 Git 项目，新建对话，选择 **自动安排**。默认由 Neon 在发送时选择工作流。登录支持的 CLI 就能用，也能指定本机模型。
3. 输入需求。有现成测试时，展开 **验收条件**，填入可信的本地命令。完成后检查差异和结果，再决定是否合并。


~~~text
给项目列表增加搜索和分页，前后端分别实现。切换关键词时回到第一页，空结果要有清晰提示，并补充接口和界面测试。
~~~

<p align="center"><img src="./docs/images/route.png" width="700" alt="以演练通道输入搜索和分页需求，显示离线预案和验收条件入口"></p>

想看具体分工，可以下载 [项目列表工作流](./docs/examples/project-list.trio.json) 并在 **工作流 → 导入工作流** 打开。确认方案后，Carbon 分派任务，Astra 负责接口，Opus 负责页面，Neon 与 Fable 复核。示例使用模拟通道，终端命令和自动合并均关闭。请先在练习仓库中熟悉操作。

### 只重跑需要改的部分

在待合并的任务中打开画布，选择 **Opus 前端**，展开重跑清单。这个例子共 13 个节点，重新执行 6 个，复用 7 个。后端无需再写一次，接口和页面仍会一起复核。

<p align="center"><img src="./docs/images/replay.png" width="365" alt="画布列出将重跑的六个节点，并提供从此节点重跑按钮"></p>

### 让下次任务记住这次的经验

验收通过后点 **提炼为 SOP**，只保留有用的步骤和检查点，例如“切换关键词要回到第一页”。授权后，同一项目的相似任务可以复用这些步骤。下次仍需重新验收，也可以单次取消复用。

### 给一个节点添加技能和工具

在画布中点击审查节点，打开「编辑节点详细参数... → Skill 与 MCP」。绑定自己的回归检查清单和接口约定，再从文档服务中只勾选要用的查询工具。也可以导入带脚本的 Skill 目录，安装依赖，在本机试运行后逐个授权。保存后可以把这个节点放进自己的节点库。

<p align="center"><img src="./docs/images/skill-runtime.png" width="364" alt="审查节点已安装技能依赖，在本机试运行 scripts/verify.js 并查看输出"></p>

指定工具后仍按模型配置的优先级使用 CLI、SDK 或 API。Trio 会把 CLI 和 SDK 的工具请求转给已授权的服务，再把结果交还模型。每轮回传可能增加模型费用。[查看操作步骤和使用范围](./WORKFLOWS.md#给节点绑定-skill-和-mcp)

### 工作流索引与社区投稿

**[浏览工作流索引](./docs/workflows/README.md) · [提交工作流](./docs/workflows/README.md#社区投稿) · [给工具读取的 JSON](./docs/workflows/index.json)**

我们接收社区投稿。欢迎分享一套你用顺手的分工，附一条输入、预期结果和验证方法。可以直接发 PR，也可以先在 [Issues](https://github.com/ZaneLiu114514/Trio/issues/new) 介绍使用场景。

打开「工作流 → 设计 / 编辑节点工作流」，可以拖节点、拉线、编辑单节点提示词、绑定本地模型、导入节点或保存到「我的工作流」。点击「一键导出分享」可复制分享码或导出 `.trio.json`。

<p align="center"><img src="./docs/images/import.png" width="520" alt="导入以 TRIO1 开头的工作流分享码或选择本地工作流文件"></p>

工作流和单节点都可通过分享码或 JSON 文件携带 Skill、依赖清单及 MCP 配置。接收方可以只导入结构，也可以预览源码后勾选信任，一次恢复节点权限并安装依赖。脚本和本地服务以当前用户权限运行。需要私人凭据、专用命令路径或本地模型时，请在接收端配置。

<p align="center"><img src="./docs/images/share-import.png" width="395" alt="导入前展开节点权限，核对附带的三个 Skill、一个脚本和一项 MCP 工具"></p>

分享前请检查提示词、技能文件、服务地址、路径和命令中的私人信息。分享码可直接解码。

---

## 给 AI 和开发者

以下按当前源码说明。协作前确认安装包版本或 Git 提交，再读取对应的 [工作流手册](./WORKFLOWS.md) 和 [可导入示例索引](./docs/workflows/index.json)。

### 当前默认分工

| 需求 | 典型工作流，最终以模型分类或手动选择为准 |
| --- | --- |
| 局部文案、颜色、样式 | Neon 直接修改，人工检查差异 |
| 新增后端接口、数据或算法 | Astra 编写，Carbon 与 Fable 复核 |
| 新增界面与交互 | Opus 编写，Carbon 与 Astra 复核 |
| 跨模块或多轮任务 | Carbon 检查依赖、拆单并跟进；Neon 对照原始需求、接口和测试结果查漏 |
| 前后端协作 | Carbon 分派；Astra 后端、Opus 前端，使用独立 Git 工作树；Neon 和 Fable 分开检查 |
| 支付、权限等高风险改动 | 保留三方审查和 Fable 终审，缺少验证时暂停交付 |

- **路由**　`electron/core/workflowRouter.ts` 默认请 Gemini Neon 分类。分类和节点执行共用 `electron/core/routingModels.ts` 的通道顺序，每次尝试计入调用预算。分类只发送遮蔽凭据后的任务、允许共享的文字条件及文件和图片数量。可改用本机模型或关闭模型分类。
- **约束**　模型从候选图里返回 ID、风险和置信度。高风险保留三方全审。未配置、超时、无效结果和预算不足时有离线预案。手动固定图、新手练习和模拟通道不发分类请求。Carbon 负责多步拆解，Neon 负责分类与部分复核。
- **验收**　可将文字条件仅留给自己。预设命令只在隔离工作树运行，回归对照会在原始提交额外运行一次。原有测试或关键配置被改动时会暂停。仅模型自拟检查或工作流命令通过不足以自动合并。请检查完整输出，工作树无法隔离命令的外部副作用。
- **重跑**　同一任务的最近一轮缓存绑定工作流、模型设置、输入、节点输出和交付提交。仅限未合并、已通过且工作树干净的任务。增量执行保留已有改动，沿用剩余预算，清空旧验收，不跨项目共享缓存。详见 [节点重跑规则](./WORKFLOWS.md#节点缓存与局部重跑)。
- **SOP**　只有已授权、唯一匹配且流程适用的执行节点会读取步骤。可在输入区取消本次复用。分享码不传递授权或私有剧本。历史结论不能替代本次验收。
- **通知**　新配置默认关闭 QQ 手机推送与双向控制，保留桌面通知。升级保留已保存的选择。开启推送前请检查目标和可能发送的内容。

### 给编程助手的任务模板

~~~text
请先确认我用的是 Trio 安装版还是源码版，读取相同版本的 README.md 和 WORKFLOWS.md。
我的目标：______。允许修改：______。验收条件：______。调用上限：______。
先给出最简单可行的流程，标明谁负责修改、谁独立检查、需要哪些工具、哪些步骤可能产生费用。
不要索取或输出密钥。未经确认不调用付费模型，不运行外来命令，不自动合并或推送。
完成后分别列出实际改动、执行过的验证与结果、未验证项。
模拟输出、待合并、人工放行都不是测试通过。
~~~

### 模型与本地服务

打开 **设置 → 通道与凭据 → 模型通道优先级**，选一个模型，添加或移除通道，按上下箭头排序后保存。每次调用从第一项开始，成功即停止。独立 API 可以分别填写地址、密钥、协议和上游模型名。智能路由、执行、复核及 SOP 都会使用这份顺序。[查看 Neon 配置示例](./WORKFLOWS.md#每个模型只配一次)

| 方式 | 设置入口 | 准备工作 |
| --- | --- | --- |
| 本地 CLI / SDK | 设置 → 通道与凭据 | 安装并登录对应工具，确认 Trio 能找到它。 |
| 默认或独立 API | 设置 → 通道与凭据 | 默认 API 读取已有配置。新增接口单独填写密钥，只向可信地址发送任务。 |
| 本地模型 | 设置 → 系统与自定义模型 → 本地模型 | 启动 Ollama、LM Studio 或兼容 `/v1/models` 和 `/v1/chat/completions` 的服务，再绑定目标节点。 |

本地模型只影响绑定它的节点。其他节点、终审、工具、命令和通知仍可能联网；Trio 不下载模型权重。负责写文件的节点需要支持工具调用，纯文本模型可以用于只读复核。完整步骤见 [WORKFLOWS.md 的本地模型章节](./WORKFLOWS.md#给节点绑定本地模型)。

### 模型交付失败

同一模型的通道全部失败后，执行任务默认会询问你。可以选择暂停、重试或自动判断，首次决定时还可勾选「设为本项目默认选项」。项目菜单可随时改回「每次询问」。检测到写入或有副作用的工具调用时会阻止自动重放。

### 测试通道

在「模型通道优先级」点 **测试此模型**，按当前顺序发送短句，首个通道返回完整 `TRIO_OK` 后停止。结果会列出尝试过的通道。下方「通道测试」还可逐项检查内置服务商及 CLI。测试可能消耗额度，不会自动保存配置或运行项目任务。

### DeepSeek Harness 与 Antigravity

- **DeepSeek Harness** 会先从 PATH 查找 `dsh`，再检查常见安装目录。Windows 默认安装无需手选 `dsh.cmd`。Trio 通过标准输入发送任务。已填 DeepSeek Key 且未自定义参数时，Trio 用 `headless --patch` 临时指定节点选择的 `deepseek-*` 型号，调用结束即清理。独立登录的 Harness 和自定义参数模板沿用各自的模型配置。
- **Antigravity** 在 Windows x64 可从应用内安装 Google CLI，核对 SHA-512 和签名后放入 Trio 工具目录，不修改系统 PATH。macOS 和 Linux 需要先自行安装官方 `agy`。自动模式优先使用 CLI。单独使用 Python SDK 时，请选择已安装 `google-antigravity` 的 Python 解释器。实测 SDK 0.1.24 需要在启动 Trio 的环境中配置 `GEMINI_API_KEY`，登录 CLI 后仍需独立配置 SDK。

### 常见问题

<details>
<summary><strong>为什么显示「待合并」，测试却是「未执行」？</strong></summary>

「待合并」表示有改动等你检查。只有命令实际运行且返回成功，终端验证才显示「通过」；空命令、未确认信任的导入命令和模拟输出都不算通过。合并前请查看差异和测试输出。

</details>

<details>
<summary><strong>更新会不会把便携版变成安装版？</strong></summary>

Windows 安装版和便携版都通过设置中的更新入口下载并校验更新；便携版保持便携模式，不创建快捷方式和卸载项。macOS 和 Linux 下载校验后需要你退出应用并手动安装或替换。

</details>

<details>
<summary><strong>为什么再次打开 Trio 没有新窗口？</strong></summary>

Trio 默认只运行一个桌面实例。再次启动时会唤起现有窗口；请从托盘完全退出后再重新打开。

</details>

## 从源码运行

准备 Git、Node.js 24 和 npm。首次启动或打包时需要下载与当前系统和 CPU 架构匹配的 Electron 运行时。

~~~sh
git clone https://github.com/ZaneLiu114514/Trio.git
cd Trio
npm ci
npm start
~~~

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动 Vite 和 Electron 开发环境 |
| `npx tsc --noEmit` | 检查应用和测试的类型 |
| `npm test` | 运行更新器和编排器测试，包含模拟模型与本机回环测试 |
| `npm run test:routing` | 模拟 CLI、多 API 回退、离线路由、独立练习、对照验收和节点重跑 |
| `npm run test:workflows` | 校验社区索引、示例导入和演练设置 |
| `npm run test:updater` | 检查版本筛选、偏好、下载校验和安装保护 |
| `npm run test:antigravity` | 检查 CLI 选择、权限、流式协议及下载校验，不调用云端模型 |
| `npm run test:instance` | 隔离验证单实例行为 |
| `npm run test:platform` | 验证终端选择、中文目录和命令失败时停止执行 |
| `npm run test:smoke` | 构建后在隔离配置中启动应用，验证节点编辑、分享和工作流演练 |
| `npm run build` | 构建前端、Electron 主进程和预加载脚本 |
| `npm run build:release` | 在目标系统上生成对应安装包 |

项目结构：[界面](./src/) · [工作流引擎与模型驱动](./electron/core/) · [自动化测试](./tests/) · [构建脚本](./scripts/) · [桥接资源](./resources/)

## 开源许可

Trio 采用 [GNU AGPL 第 3 版](./LICENSE)（`AGPL-3.0-only`），允许商业使用。分发程序时须遵守相应的源码提供义务；支持远程网络交互的修改版本还须向交互用户显著提供免费获取对应源码的途径。第三方组件按各自许可使用。

## 反馈问题

欢迎在 [GitHub Issues](https://github.com/ZaneLiu114514/Trio/issues) 分享工作流或报告问题。请附上 Trio 版本、操作系统、CPU 架构、使用的执行通道和复现步骤。提交前请移除密钥、私人对话、仓库路径和私有代码。

## 跨平台构建

| 系统 | 目标架构 | 文件 | 更新方式 |
| --- | --- | --- | --- |
| Windows | x64 | 安装 EXE、便携 ZIP | 下载校验后，确认退出并原地更新 |
| Linux | x64 | AppImage、DEB | 下载校验后定位文件，退出并手动安装或替换 |
| macOS | Apple Silicon | DMG、ZIP | 下载校验后定位 DMG，退出并手动安装 |

- 工作流验收与自定义 CLI 在 Windows 下使用 PowerShell，在 macOS 和 Linux 下使用 `/bin/sh`。导入其他平台的工作流时，先检查命令是否兼容，再决定是否信任。
- Windows x64 可在应用内安装 Antigravity CLI。其他系统请自行安装官方 `agy`，确保可在 PATH 中找到，或在设置中填写绝对路径。
- 桌面 QQ 自动化只支持 Windows。其他系统可以使用 OneBot、Webhook 和系统通知。

发布工作流会在三个系统上检查类型、运行测试、打包并启动应用。查看[构建步骤](./.github/workflows/desktop.yml)和各版发布记录 [v1.7.0](./docs/releases/v1.7.0.md) · [v1.6.0](./docs/releases/v1.6.0.md) · [v1.5.0](./docs/releases/v1.5.0.md) · [v1.4.0](./docs/releases/v1.4.0.md)。
