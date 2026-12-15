# dsh-chrome-debug

DSH（DeepSeek Harness）插件：**把 Chrome 的调试能力接成工具，并且自己会启动调试模式的 Chrome。**

装好之后，Agent 直接就能列标签页、导航、跑 JS、截图、发任意 CDP 命令——不用你手动开 Chrome，也不用记端口。

> **要求**：DSH `^0.3.0-rc.1`、Node `^24.22.3 || >=26.13.1`（见 `package.json.engines`）。

## 零第三方依赖

只用 Node 内置能力，所以没有原生模块、没有构建步骤、装完即用：

| 用途 | 用什么 |
| --- | --- |
| 控制端点 `/json/version`、`/json/list`、`/json/new` | 全局 `fetch` |
| CDP 命令（`Page.navigate`、`Runtime.evaluate`、`Page.captureScreenshot`…） | 全局 `WebSocket`（Node ≥22 自带 WHATWG WebSocket） |
| 启动 Chrome | `node:child_process` |

**为什么走 Node 的 WebSocket 很关键**：Chrome 会拒绝带 `Origin` 头的 WebSocket 升级（除非加 `--remote-allow-origins`）。浏览器里跑的调试工具因此必须放开那个参数；Node 的 WebSocket **不发 Origin**，所以插件不需要给 Chrome 加任何放宽参数。

## 工具

| 工具 | 用途 |
| --- | --- |
| `chrome_status` | 探活：端点是否在线、Chrome 版本、页面列表（**不启动** Chrome） |
| `chrome_launch` | **确保调试模式 Chrome 在跑**：在线就复用，不在线则按配置启动并等端点就绪 |
| `chrome_tabs` | 列出可调试页面（id / 标题 / URL） |
| `chrome_tab` | 管理标签页：`new` / `close` / `activate` |
| `chrome_navigate` | 导航到 URL，默认等 `document.readyState === 'complete'` |
| `chrome_eval` | 页面里执行 JS（`awaitPromise` + `returnByValue`）—— 驱动页面的主力 |
| `chrome_screenshot` | 截图存 PNG（可整页），落盘后可用 `read_image` 查看 |
| `chrome_cdp` | **任意 CDP 命令**（逃生口）；`browser: true` 发到浏览器级端点 |
| `chrome_stop` | 关闭这个调试实例（`Browser.close`），不影响你日常的 Chrome |
| `chrome_imagine_generate` | 在 Gemini / Grok 的图片生成页批量生图：每个提示词新开一个标签页，图片先落到插件暂存目录 |
| `chrome_imagine_commit` | 触发 DSH 原生确认卡；用户允许后把暂存图写入**调用会话的工作区** |
| `chrome_imagine_discard` | 丢弃某个生图任务的暂存图 |
| `chrome_config` | 读/改本插件配置（`chromePath` / `userDataDir` / `screenshotDir` / `imageOutputSubdir`），走官方 `settings.update()` 写回 profile 覆盖层，**即时生效** |

`chrome_status` / `chrome_tabs` 是只读的，允许并发；其余工具**有意串行**（`isConcurrencySafe=false`）：同一个页面上的导航/求值/截图并发会互相打架。

> **生图三件套默认不注册**：`imageEnabled=false`（默认）时 `chrome_imagine_generate` / `chrome_imagine_commit` / `chrome_imagine_discard` 根本不会注册到工具表 —— Agent（包括 QQ 机器人会话）看不到、也调不了。在「设置 → 插件 → dsh-chrome-debug」勾选开关后才会注册。

## 配置

**默认值全部是可移植的，不写死任何本机路径**：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `chromePath` | 自动探测 | 顺序：本字段 → `CHROME_PATH` 环境变量 → 各标准安装位置（`%ProgramFiles%`、`%ProgramFiles(x86)%`、`%LOCALAPPDATA%` 下的 `Google\Chrome\Application\chrome.exe`） |
| `port` | `9222` | 调试端口 |
| `userDataDir` | `<DSH_HOME>/chrome-debug/profile` | 调试专用 profile（**Chrome 缓存、Cookie、登录态目录**）。`DSH_HOME` 默认 `~/.dsh`。**不要指向你日常的 profile** |
| `screenshotDir` | `<DSH_HOME>/chrome-debug/shots` | 截图落盘目录 |
| `extraArgs` | `[]` | 追加启动参数，如 `["--remote-allow-origins=*"]`。**插件掌管的开关不能出现在这里**：`--remote-debugging-port` / `--user-data-dir` / `--headless` / `--no-first-run` / `--no-default-browser-check` 会被拒绝（Chrome 对重复开关的取舍按开关而异，见下），`--remote-debugging-address` 被直接禁止（它会把调试端口暴露到局域网） |
| `headless` | `false` | `true` 则加 `--headless=new` |
| `startTimeoutMs` | `20000` | 启动后等端点就绪的上限 |
| `timeoutMs` | `15000` | 单条 CDP 命令超时 |
| `maxTextChars` | `8000` | 工具返回文本截断上限 |
| `imageEnabled` | `false` | **生图开关**：默认关闭；关闭时 `chrome_imagine_*` 三个工具不注册（Agent 在工具列表里看不到）。打开后才注册；设置卡片上有一个复选框 |
| `imageOutputSubdir` | `chrome-images` | 生图输出子目录（相对调用会话的工作区），commit 时写入 `<工作区>/<该目录>/<jobId>/` |
| `imageGenerateTimeoutMs` | `180000` | 单个提示词等待生成完成的上限 |
| `imageConcurrency` | `2` | 批量生图并发标签页数（1-4） |
| `imageGrokCount` | `4` | Grok 每个提示词生成张数（2/4/8/12） |

### 在 GUI 里改（推荐）

**设置 → 插件 → `dsh-chrome-debug`** 的页面里有一张配置卡片（位于描述与行列表之间），含一个开关和四个输入框：
**启用 Gemini / Grok 生图**（复选框，默认不勾 = `imageEnabled: false`，关闭时 `chrome_imagine_*` 不注册）；
还有 **Chrome 可执行文件路径**、**Chrome 缓存 / 登录态目录（--user-data-dir）**、**截图落盘目录**、**生图输出子目录**，外加「保存」与「清空（改用默认值）」，
下方回显**当前生效值**（解析后的真实路径与端口）。保存后**立即生效，无需重启**。

留空即走下面的可移植默认值 —— "自动探测 Chrome"和"profile 落在 DSH 数据根下"都是默认行为。
其余旋钮（`port` / `headless` / `extraArgs` / 两个超时 / `maxTextChars`）也已在 schema 中声明，
可用 `chrome_config` 工具或插件行 `config` 设置。

> **改代码时的硬性要求（两条）**：
> ① 表单字段必须标 **`.volatile()`**。按官方 cookbook [实践指南：即时配置表单](https://deepseek-harness.github.io/deepseek-harness/reference/cookbook/adding-a-settings-card)，
> **普通字段不进入设置 schema** —— 漏标的表现就是"插件详情页里一个输入框都没有"（宿主侧 `Config` 状态会停在 `absent`）。
> ② **DSH 不会给第三方 bundle 自动生成表单** —— 必须自带客户端半侧（`lib/client.js`）注册进
> `plugins.bundle.config`（key = 包名）。官方插件靠"伴生客户端包"注册进 `plugins.item`（设置页里那些官方插件卡片就是这条路），
> 第三方就像本插件这样自带一张卡 —— 已装的 `dsh-session-manager` 用的是同一种做法。
>
> 运行时 volatile 字段是 `Volatile<T>` 包装（用 `.get()` 取值）：本插件在每个工具调用前重新快照，
> 并在 `loader/volatile-update` 时刷新，所以**界面改完即时生效、无需重启**。
> `node scripts/check-config.mjs` 会检查 schema 与 volatile 标记这两点。

### 在配置文件里改

也可以写插件行 `config`（`cordis.patch.yml`）：

```yaml
config:
  chromePath: '<chrome.exe 路径>'          # 留空 = 自动探测
  userDataDir: '<调试专用 profile 目录>'   # 留空 = <DSH_HOME>/chrome-debug/profile
  screenshotDir: '<截图目录>'              # 留空 = <DSH_HOME>/chrome-debug/shots
```

配置改动**不需要重启**：volatile 字段会发出 `loader/volatile-update`，插件随即重新快照（见 `lib/index.js` 的 `snapshot()`）。
**改代码才需要重启**（宿主插件走 ESM 模块缓存）；改客户端半侧可 disable + enable 插件，或重启后刷新页面。

### 自检（不依赖 DSH、不启动 Chrome）

```powershell
node scripts/check-config.mjs
```

验证宿主模块能否加载（语法/依赖问题会在这里暴露），并打印表单会渲染的字段清单。退出码 `0` = 通过。

## 安装（desktop profile）

```powershell
dsh plugin --profile desktop add <本仓库路径>\dsh-chrome-debug
```

或在 GUI：设置 → 插件 → 安装，填本地路径。新增宿主插件需要重启 DSH 才加载。

## 验证顺序

1. `chrome_status` → 端点在线吗？（不在线是正常的，下一步负责起）
2. `chrome_launch` → 启动或复用；返回版本、启动参数、页面列表
3. `chrome_tab action=new url=https://example.com` → 新建页面
4. `chrome_eval expression="document.title"` → 拿到标题
5. `chrome_screenshot` → 落盘 PNG，再用 `read_image` 看
6. `chrome_stop` → 关闭调试实例

## 图片生成（Gemini / Grok）

> ⚠️ **默认关闭**。生图三件套 `chrome_imagine_*` 只在 `imageEnabled=true` 时才注册；默认状态下 Agent（包括 QQ 机器人会话）在工具列表里看不到它们，`chrome_imagine_commit` 也会被 `tools/pre-execute` 闸门直接拒绝。需要时去「设置 → 插件 → dsh-chrome-debug」勾选 **启用 Gemini / Grok 生图**，用完再关掉。

在**已登录**的调试 profile 里批量生图：

1. `chrome_launch` 确保调试 Chrome 在跑；
2. `chrome_imagine_generate`：传 `site`（`gemini` / `grok`）和 `prompts`（每个提示词新开一个标签页），可传 `count`（Grok 2/4/8/12，默认 4）与 `concurrency`（默认 2）。图片先写到 `<DSH_HOME>/chrome-debug/staging/<jobId>/`，**不写工作区**；
3. 你在浏览器里确认生成结果（工具会返回每个标签页的 tabId 与暂存路径）；
4. `chrome_imagine_commit`：DSH 弹出**原生确认卡**，显示张数与目标目录；你点允许（Enter）后才把图片复制到 **调用会话的工作区** `<cwd>/<imageOutputSubdir>/<jobId>/`，拒绝则保留暂存；
5. 不打算要了就用 `chrome_imagine_discard`。

约定与限制：

- **确认是 DSH 原生审批卡**（`tools/pre-execute` 返回 `ask`），Agent 不能自己批准；审批策略为 `never` 时 commit 会被拒绝（fail closed）。
- 暂存目录在插件启动时自动清理 **24 小时**前的任务；commit 成功后也会删除暂存。
- **Gemini**：v1 保存页面内可见分辨率（实测 1376×768，canvas 转 PNG）；「下载完整尺寸」实测是 3.9 MB JPEG，但 CDP 的下载目录重定向在本机 Chrome 158 上不生效，会落到用户 Downloads，因此 v1 不走全尺寸。
- **Grok**：生成图通常是 `data:image/jpeg;base64,...`，直接解码保存；「自动模式」可能一次生成很多张，默认显式选 ×4。
- 站点 DOM/文案会变；当前适配器用结构化选择器 + Enter 兜底。未登录、Cloudflare、配额/审核/超时都会逐标签报错，失败时尽量保留页面信息与截图。
- 多标签并发受站点限流影响；默认并发 2，可降到 1 串行。
- 需要登录：Google / Grok 的登录态保存在 `userDataDir` 指向的调试 profile 里；过期后在该窗口手动登录一次即可。

## 已知边界与坑

- **同一个 `user-data-dir` 已有一个"没开调试端口"的 Chrome 在跑** → Chrome 会把新命令转交给既有实例，端口永远不开。插件的处理是：轮询超时后**明确报错**并给出提示（附当前 `chrome.exe` 进程数），让你先关掉那个实例或换目录。
- 端口只绑 `127.0.0.1`（插件不传 `--remote-debugging-address`，并且该开关被**明令禁止**出现在 `extraArgs` 里）。调试端口等于浏览器完全控制权，**不要对外暴露**。
- **配置路由是鉴权的**：`/chrome-debug/api` 注册时声明 `auth: "required"`（DSH 0.3 的 WebServer 路由准入；不写也是默认值），由 Connection 统一做 Host/Origin 校验与浏览器会话鉴权。**绝不能改成 `anonymous`**：任何能访问本端口的页面都能盲发 POST 改写 `chromePath` / `userDataDir`，下一次 `chrome_launch` 就会用攻击者指定的可执行文件或浏览器 profile 启动。未准入的请求在 handler 之前就被拒（401/403/503），不会发生任何写入（`scripts/check-route-auth.mjs` 检查了这条声明与 handler 行为）。
- `extraArgs` 里**不能出现插件掌管的开关**：Chrome 对重复开关的取舍按开关而异（实测 Chromium 155：端口取**后者**、`--user-data-dir` 取**前者**），所以靠调换顺序无法保证生效值，插件改为在 spawn 之前直接拒绝（错误码 `INVALID_EXTRA_ARGS`，不会留下半启动进程）。
- `userDataDir` 默认落在 DSH 数据根下、而不是你日常的 Chrome profile —— 这是刻意的：把主 profile 交给调试端口等于交出所有登录态。
- `chrome_eval` 能执行任意 JS（包括读该 profile 的 cookie / localStorage）——这是调试能力的本质，所以务必用**独立的调试 profile**。
- **生图开关（imageEnabled）**：DSH 里所有会话（包括 QQ 机器人插件建的会话）共用同一套工具注册表，单靠审批卡拦不住「调用 generate 本身」。所以生图三件套默认关闭、关闭时**不注册**；需要时在设置卡片勾选开关，用完再关掉。
- 返回值必须可 JSON 序列化；DOM 节点这类只能拿到 `description`。要更细的能力（`DOM.*`、`Input.*`、`Network.*`、`Emulation.*`）走 `chrome_cdp`。
- 截图只写 `screenshotDir` 下，文件名由插件生成（`fileName` 参数会被消毒，不允许路径穿越）。

## 许可

MIT
