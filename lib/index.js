/**
 * dsh-chrome-debug — Host half.
 *
 * 把 Chrome 的调试能力（CDP）接成 DSH 工具：插件自己负责**启动/复用**调试模式的 Chrome，
 * 之后 Agent 就能列标签页、导航、跑 JS、截图、以及发任意 CDP 命令。
 *
 * 启动参数（端口与 profile 目录都可配置，默认 9222 与 <DSH_HOME>/chrome-debug/profile）：
 *   chrome.exe --remote-debugging-port=<port> --user-data-dir=<调试专用 profile 目录>
 *
 * 安全边界：
 *   - 只连 127.0.0.1；不设置 --remote-debugging-address，端口不对外。
 *   - 强制要求 user-data-dir（不复用你日常的 Chrome profile），避免把主 profile 暴露给调试端口。
 *   - 写文件只发生在 screenshotDir 下，文件名由插件生成。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Schema from "@deepseek-ai/schemastery";
import {
  DEFAULTS,
  cdpSend,
  debugBase,
  ensureChrome,
  httpJson,
  listTargets,
  newTab,
  resolveConfig,
  resolveTarget,
  sleep,
  versionOf,
} from "./cdp.js";

import {
  cleanupStaging,
  commitJob,
  discardJob,
  generateBatch,
  jobDir,
  readManifest,
  resolveOutputDir,
  summarizeJob,
} from "./imagine.js";

export const name = "dsh-chrome-debug";

/**
 * tools 注册工具；webServer 提供设置卡片用的配置读写路由；settings 写回 profile 覆盖层；
 * 路由本身声明 `auth: "required"`（DSH 0.2.2+ 的 WebServer 默认准入策略），
 * 由 Connection 统一做来源校验与浏览器鉴权 —— 不再需要自己调 requestRejection()。
 */
export const inject = ["tools", "webServer", "settings"];

/**
 * 配置 schema：导出后 DSH 会把它投影成「设置 → 插件 → dsh-chrome-debug」里的表单，
 * 于是 chrome 路径与 user-data-dir 可以直接在界面上改（写入本 profile 的覆盖层）。
 *
 * ⚠️ 每个字段都必须标 `.volatile()`：按官方 cookbook（实践指南：即时配置表单），
 * **只有 volatile 字段才会进入设置 schema**，普通字段会被忽略、表单里看不到。
 * 代价是运行时拿到的值是 Volatile 包装，需要用 .get() 取值（见下方 snapshot()）。
 */
export const Config = Schema.object({
  chromePath: Schema.string()
    .description("chrome.exe 路径。留空 = 自动探测：CHROME_PATH 环境变量 → %ProgramFiles% / %ProgramFiles(x86)% / %LOCALAPPDATA% 下的标准位置")
    .default("")
    .volatile(),
  userDataDir: Schema.string()
    .description("调试专用 profile 目录（--user-data-dir）—— Chrome 的缓存、Cookie 与登录态都写在这里。留空 = <DSH_HOME>/chrome-debug/profile。不要指向你日常使用的 Chrome profile")
    .default("")
    .volatile(),
  screenshotDir: Schema.string()
    .description("截图落盘目录。留空 = <DSH_HOME>/chrome-debug/shots")
    .default("")
    .volatile(),
  port: Schema.number()
    .description("调试端口（--remote-debugging-port）")
    .default(9222)
    .volatile(),
  headless: Schema.boolean()
    .description("以 --headless=new 启动（无窗口）")
    .default(false)
    .volatile(),
  extraArgs: Schema.array(Schema.string())
    .description("追加的 Chrome 启动参数，例如 --remote-allow-origins=*")
    .default([])
    .volatile(),
  startTimeoutMs: Schema.number()
    .description("启动后等待调试端点就绪的上限（毫秒）")
    .default(20000)
    .volatile(),
  timeoutMs: Schema.number()
    .description("单条 CDP 命令超时（毫秒）")
    .default(15000)
    .volatile(),
  maxTextChars: Schema.number()
    .description("工具返回文本的截断上限（字符）")
    .default(8000)
    .volatile(),
  imageEnabled: Schema.boolean()
    .description("启用 Gemini / Grok 生图（chrome_imagine_* 工具）。默认关闭；关闭时这些工具不会注册给 Agent（包括 QQ 机器人会话）")
    .default(false)
    .volatile(),
  imageOutputSubdir: Schema.string()
    .description("生图输出子目录（相对调用会话的工作区）。默认 chrome-images；commit 时会校验路径不能越界")
    .default("chrome-images")
    .volatile(),
  imageGenerateTimeoutMs: Schema.number()
    .description("单个提示词等待生成完成的上限（毫秒）")
    .default(180000)
    .volatile(),
  imageConcurrency: Schema.number()
    .description("批量生图并发标签页数（1-4）")
    .default(2)
    .volatile(),
  imageGrokCount: Schema.number()
    .description("Grok 每个提示词生成张数（2/4/8/12）")
    .default(4)
    .volatile(),
});

const READ_ONLY = new Set(["chrome_status", "chrome_tabs"]);

function truncate(text, limit) {
  if (typeof text !== "string") return text;
  return text.length > limit ? `${text.slice(0, limit)}…（已截断，共 ${text.length} 字符；可用 maxTextChars 调大）` : text;
}

function asText(value, limit) {
  if (typeof value === "string") return truncate(value, limit);
  try {
    return truncate(JSON.stringify(value, null, 2), limit);
  } catch {
    return truncate(String(value), limit);
  }
}

/** 截图目录里的时间戳文件名。 */
function shotName() {
  const now = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `chrome-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}.png`;
}

/** 轮询 readyState，等页面加载完（比订阅 Page.loadEventFired 简单且不怕导航竞态）。 */
async function waitForLoad(cfg, target, waitMs) {
  const deadline = Date.now() + waitMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const { result } = await cdpSend(
        target.webSocketDebuggerUrl,
        "Runtime.evaluate",
        { expression: "({ state: document.readyState, title: document.title, url: location.href })", returnByValue: true },
        Math.max(2000, Math.min(cfg.timeoutMs, 5000)),
      );
      last = result?.value;
      if (last && last.state === "complete") return last;
    } catch {
      // 导航中途会短暂失败，继续轮询
    }
    await sleep(200);
  }
  return last;
}

/** volatile 字段在运行时是 Volatile 包装（用 .get() 取值）；普通字段直接就是值。 */
function unwrapVolatile(value) {
  return value && typeof value.get === "function" ? value.get() : value;
}

export function apply(ctx, config) {
  /** 把当前配置快照成普通对象再解析（快照是纯函数，便于在 volatile 更新后重算）。 */
  const snapshot = () => {
    const raw = config && typeof config === "object" ? config : {};
    const plain = {};
    for (const [key, value] of Object.entries(raw)) plain[key] = unwrapVolatile(value);
    return resolveConfig(plain);
  };

  // 在界面上改配置**不会**重新 apply 插件，只会发这个事件：
  // 重新快照一次，后续工具调用就会用上新值（否则要重启才生效）。
  let cfg = snapshot();
  // 生图工具按 imageEnabled 开关动态注册/注销（见下方 syncImagineTools）。
  let syncImagineTools = () => {};
  ctx.on("loader/volatile-update", () => {
    cfg = snapshot();
    syncImagineTools();
  });

  // 启动时清理超过 24 小时的暂存任务；失败只告警，不影响插件加载。
  // 生图开关关闭时用不到暂存目录，连清理也不做。
  if (cfg.imageEnabled) {
    cleanupStaging().catch((error) => {
      console.warn(`[dsh-chrome-debug] 清理生图暂存失败：${error?.message ?? error}`);
    });
  }

  /** 取调用会话当前的工作区；workingDirectory 服务不可用时退回会话 header。 */
  const workspaceOf = (exec) => {
    const session = exec?.agent?.session;
    if (!session) return undefined;
    try {
      const current = ctx.workingDirectory?.get?.(session);
      if (typeof current === "string" && current.trim() !== "") return current;
    } catch (error) {
      console.warn(`[dsh-chrome-debug] 读取会话工作区失败：${error?.message ?? error}`);
    }
    return typeof session.header?.cwd === "string" ? session.header.cwd : undefined;
  };

  // 确认闸门：只拦 chrome_imagine_commit。DSH 的审批卡是 user-only 的，
  // Agent 无法自己批准；用户拒绝时工具根本不会执行，暂存保留。
  ctx.on("tools/pre-execute", async (exec, next) => {
    if (exec.name !== "chrome_imagine_commit") return next();
    if (cfg.imageEnabled !== true) {
      return { kind: "deny", reason: "生图功能未启用：请在「设置 → 插件 → dsh-chrome-debug」打开生图开关" };
    }
    try {
      const args = exec.arguments && typeof exec.arguments === "object" ? exec.arguments : {};
      const jobId = typeof args.jobId === "string" ? args.jobId : "";
      if (jobId === "") return { kind: "deny", reason: "chrome_imagine_commit 需要 jobId" };
      const job = await readManifest(jobId);
      const summary = summarizeJob(job);
      if (summary.totalImages === 0) {
        return { kind: "deny", reason: `任务 ${jobId} 没有可下载的图片（${summary.failedCount} 个失败 / ${summary.emptyCount} 个空结果）` };
      }
      const outputDir = resolveOutputDir(
        workspaceOf(exec),
        typeof args.subdir === "string" && args.subdir !== "" ? args.subdir : cfg.imageOutputSubdir,
        jobId,
      );
      const reason =
        `Chrome 生图确认：${summary.totalImages} 张（${summary.site}），将写入 ${outputDir}。` +
        "请先在浏览器确认生成结果，再允许下载；拒绝会保留暂存。";
      return {
        kind: "ask",
        reason,
        displayReason: {
          en: `Chrome image confirmation: ${summary.totalImages} image(s) from ${summary.site}. Check the browser, then allow writing them to ${outputDir}. Reject keeps the staging copy.`,
          zh: reason,
        },
      };
    } catch (error) {
      return { kind: "deny", reason: `不能确认该生图任务：${error?.message ?? error}` };
    }
  });

  const seenAt = () => new Date().toISOString();

  const output = {
    schema: { type: "object", additionalProperties: true },
    render(_args, value) {
      const text = value && typeof value === "object" && typeof value.text === "string"
        ? value.text
        : asText(value, cfg.maxTextChars);
      return [{ type: "text", text }];
    },
  };

  const define = (spec) => ctx.tools.register({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output,
    isConcurrencySafe: () => READ_ONLY.has(spec.name),
    timeoutMs: spec.timeoutMs ?? 120000,
    async execute(args, exec) {
      const value = await spec.execute(args ?? {}, exec);
      return { ...value, text: value.text ?? asText(value, cfg.maxTextChars) };
    },
  });

  // ---------------------------------------------------------------- status
  define({
    name: "chrome_status",
    description:
      "探活：调试端点（默认 127.0.0.1:9222）是否在线、Chrome 版本、当前可调试页面列表。" +
      "**不会**启动 Chrome。想确保 Chrome 在调试模式下运行请用 chrome_launch。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      const version = await versionOf(cfg, 3000);
      if (!version) {
        return {
          online: false,
          endpoint: debugBase(cfg),
          chromePath: cfg.chromePath,
          userDataDir: cfg.userDataDir,
          text: `调试端点不在线：${debugBase(cfg)}（chrome_launch 可以启动它）`,
        };
      }
      let tabs = [];
      let tabsError;
      try { tabs = await listTargets(cfg); } catch (error) { tabsError = error?.message ?? String(error); }
      return {
        online: true,
        endpoint: debugBase(cfg),
        browser: version.Browser ?? null,
        protocolVersion: version["Protocol-Version"] ?? null,
        userAgent: version["User-Agent"] ?? null,
        tabs: tabs.map(({ id, title, url }) => ({ id, title, url })),
        ...(tabsError ? { tabsError } : {}),
        text:
          `调试端点在线：${version.Browser ?? "Chrome"}（${debugBase(cfg)}）\n` +
          (tabsError
            ? `页面列表获取失败：${tabsError}`
            : `可调试页面 ${tabs.length} 个：\n` + (tabs.length === 0
              ? "（无；用 chrome_tab action=new 新建）"
              : tabs.map((t, i) => `${i + 1}. ${t.title || "(无标题)"} — ${t.url}\n   id=${t.id}`).join("\n"))),
      };
    },
  });

  // ---------------------------------------------------------------- launch
  define({
    name: "chrome_launch",
    description:
      "确保 Chrome 以**调试模式**在跑：端点已在线就直接复用（不会重复启动）；否则按 " +
      "`--remote-debugging-port=<port> --user-data-dir=<dir>` 启动并等端点就绪。" +
      "返回 Chrome 版本与页面列表。user-data-dir 已有一个未开调试端口的实例时，Chrome 会把新命令转交旧实例导致端口永远不开——" +
      "此时会明确报错并提示先关掉那个实例。",
    parameters: {
      type: "object",
      properties: {
        force: { type: "boolean", description: "端点已在线时也强行再启动一次（默认 false，通常不需要）" },
        url: { type: "string", description: "启动后顺带打开的网址（可选）" },
      },
      additionalProperties: false,
    },
    timeoutMs: 90000,
    async execute({ force = false, url }) {
      const result = await ensureChrome(cfg, { force: force === true });
      let opened;
      if (typeof url === "string" && url !== "") opened = await newTab(cfg, url);
      let tabs = [];
      try { tabs = await listTargets(cfg); } catch { /* ignore */ }
      return {
        launched: result.launched,
        reused: result.reused,
        pid: result.pid ?? null,
        endpoint: debugBase(cfg),
        browser: result.version?.Browser ?? null,
        userDataDir: cfg.userDataDir,
        args: result.args,
        tabs: tabs.map(({ id, title, url: tabUrl }) => ({ id, title, url: tabUrl })),
        ...(opened ? { opened } : {}),
        text:
          (result.reused
            ? `调试端点已在线，直接复用：${result.version?.Browser ?? "Chrome"} @ ${debugBase(cfg)}`
            : `已启动调试模式 Chrome：${result.version?.Browser ?? "Chrome"} @ ${debugBase(cfg)}（pid=${result.pid ?? "?"}）\n启动参数：${result.args.join(" ")}`) +
          `\nuser-data-dir：${cfg.userDataDir}` +
          (opened ? `\n已打开：${opened.url}（id=${opened.id}）` : "") +
          `\n可调试页面 ${tabs.length} 个` +
          (tabs.length > 0 ? "：\n" + tabs.map((t) => `- ${t.title || "(无标题)"} — ${t.url}\n  id=${t.id}`).join("\n") : ""),
      };
    },
  });

  // ---------------------------------------------------------------- tabs
  define({
    name: "chrome_tabs",
    description: "列出当前可调试的页面（标签页）及其 id / 标题 / URL。所有需要 tabId 的工具都用这里的 id。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      const tabs = await listTargets(cfg);
      return {
        count: tabs.length,
        tabs,
        text: tabs.length === 0
          ? "当前没有可调试页面（用 chrome_tab action=new 打开一个）"
          : `${tabs.length} 个页面：\n` + tabs.map((t, i) => `${i + 1}. ${t.title || "(无标题)"}\n   ${t.url}\n   id=${t.id}`).join("\n"),
      };
    },
  });

  define({
    name: "chrome_tab",
    description: "管理标签页：action=new 打开新标签页（可带 url）；action=close 关闭；action=activate 置前。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["new", "close", "activate"] },
        url: { type: "string", description: "action=new 时要打开的网址（默认 about:blank）" },
        tabId: { type: "string", description: "action=close / activate 的目标 tabId" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    timeoutMs: 60000,
    async execute({ action, url, tabId }) {
      if (action === "new") {
        const target = await newTab(cfg, typeof url === "string" && url !== "" ? url : "about:blank");
        return { action, ...target, text: `已新建标签页：${target.url}\nid=${target.id}` };
      }
      let id = tabId;
      if (typeof id !== "string" || id === "") {
        const resolved = await resolveTarget(cfg, {});
        id = resolved.target.id;
      }
      if (action === "close") {
        const result = await httpJson(`${debugBase(cfg)}/json/close/${encodeURIComponent(id)}`, { timeoutMs: cfg.timeoutMs });
        return { action, tabId: id, result, text: `已请求关闭 id=${id}（${asText(result, 200)}）` };
      }
      if (action === "activate") {
        const result = await httpJson(`${debugBase(cfg)}/json/activate/${encodeURIComponent(id)}`, { timeoutMs: cfg.timeoutMs });
        return { action, tabId: id, result, text: `已置前 id=${id}（${asText(result, 200)}）` };
      }
      throw new Error(`未知 action：${action}（可用 new / close / activate）`);
    },
  });

  // ---------------------------------------------------------------- navigate
  define({
    name: "chrome_navigate",
    description:
      "在指定标签页导航到 URL，并默认等页面加载完（document.readyState === 'complete'）。" +
      "不传 tabId 时用第一个非 devtools 页面。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        tabId: { type: "string" },
        urlIncludes: { type: "string", description: "按 URL 子串挑页面（tabId 的替代）" },
        waitMs: { type: "number", description: "等加载的上限毫秒数，默认 8000；0 表示只发起导航不等" },
      },
      required: ["url"],
      additionalProperties: false,
    },
    timeoutMs: 90000,
    async execute({ url, tabId, urlIncludes, waitMs }) {
      const { target } = await resolveTarget(cfg, { tabId, urlIncludes });
      const nav = await cdpSend(target.webSocketDebuggerUrl, "Page.navigate", { url }, cfg.timeoutMs);
      const budget = Number.isFinite(Number(waitMs)) ? Number(waitMs) : 8000;
      const state = budget > 0 ? await waitForLoad(cfg, target, budget) : undefined;
      return {
        tabId: target.id,
        requestedUrl: url,
        frameId: nav?.frameId ?? null,
        errorText: nav?.errorText ?? null,
        url: state?.url ?? url,
        title: state?.title ?? target.title,
        readyState: state?.state ?? null,
        text:
          `已在 id=${target.id} 导航到 ${url}` +
          (nav?.errorText ? `\n导航报错：${nav.errorText}` : "") +
          (state ? `\n当前：${state.title || "(无标题)"} — ${state.url}（readyState=${state.state}）` : "\n（未等待加载）"),
      };
    },
  });

  // ---------------------------------------------------------------- eval
  define({
    name: "chrome_eval",
    description:
      "在页面里执行 JavaScript 并取回结果（awaitPromise + returnByValue）。" +
      "这是驱动页面的主力工具：查 DOM、点击元素、填表单、读全局变量都靠它。" +
      "返回值为 JSON 可序列化的对象/原始值；不可序列化的只回 description。",
    parameters: {
      type: "object",
      properties: {
        expression: { type: "string", description: "要执行的 JS 表达式（支持 await / Promise）" },
        tabId: { type: "string" },
        urlIncludes: { type: "string" },
        awaitPromise: { type: "boolean", description: "默认 true：表达式返回 Promise 时等它 resolve" },
      },
      required: ["expression"],
      additionalProperties: false,
    },
    timeoutMs: 120000,
    async execute({ expression, tabId, urlIncludes, awaitPromise }) {
      const { target } = await resolveTarget(cfg, { tabId, urlIncludes });
      const { result, exceptionDetails } = await cdpSend(
        target.webSocketDebuggerUrl,
        "Runtime.evaluate",
        {
          expression,
          awaitPromise: awaitPromise !== false,
          returnByValue: true,
          userGesture: true,
        },
        cfg.timeoutMs,
      );
      if (exceptionDetails) {
        const detail = exceptionDetails.exception?.description ?? exceptionDetails.text ?? "unknown";
        throw new Error(`页面内 JS 抛异常：${truncate(detail, 2000)}`);
      }
      const value = result?.value;
      const description = result?.description;
      return {
        tabId: target.id,
        type: result?.type ?? null,
        value: value === undefined ? null : value,
        description: description ?? null,
        text: asText(value === undefined ? description ?? "(无返回值)" : value, cfg.maxTextChars),
      };
    },
  });

  // ---------------------------------------------------------------- screenshot
  define({
    name: "chrome_screenshot",
    description:
      "截图当前页面并保存为 PNG（默认写到配置的 screenshotDir），返回文件路径。" +
      "fullPage=true 时截取整页（captureBeyondViewport）。落盘后的 PNG 可以用 read_image 直接查看。",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        urlIncludes: { type: "string" },
        fullPage: { type: "boolean", description: "默认 false（只截视口）" },
        fileName: { type: "string", description: "自定义文件名（不含目录）；默认按时间戳生成" },
      },
      additionalProperties: false,
    },
    timeoutMs: 120000,
    async execute({ tabId, urlIncludes, fullPage, fileName }) {
      const { target } = await resolveTarget(cfg, { tabId, urlIncludes });
      const shot = await cdpSend(
        target.webSocketDebuggerUrl,
        "Page.captureScreenshot",
        { format: "png", ...(fullPage === true ? { captureBeyondViewport: true } : {}) },
        cfg.timeoutMs,
      );
      if (!shot?.data) throw new Error("截图失败：CDP 没有返回 data");
      const bytes = Buffer.from(shot.data, "base64");
      await mkdir(cfg.screenshotDir, { recursive: true });
      const safeName = typeof fileName === "string" && fileName !== ""
        ? fileName.replace(/[\\/:*?"<>|]/g, "_")
        : shotName();
      const path = join(cfg.screenshotDir, safeName.endsWith(".png") ? safeName : `${safeName}.png`);
      await writeFile(path, bytes);
      return {
        tabId: target.id,
        url: target.url,
        title: target.title,
        path,
        bytes: bytes.byteLength,
        fullPage: fullPage === true,
        capturedAt: seenAt(),
        text: `截图已保存：${path}（${bytes.byteLength} 字节，${fullPage === true ? "整页" : "视口"}）\n页面：${target.title || "(无标题)"} — ${target.url}\n可用 read_image 读取该文件查看。`,
      };
    },
  });

  // ---------------------------------------------------------------- raw CDP
  define({
    name: "chrome_cdp",
    description:
      "发送任意 CDP 命令（逃生口）。默认发到选中的页面 target；browser=true 时发到浏览器级端点" +
      "（Target.createTarget / Target.closeTarget / Browser.close 等）。" +
      "常用：DOM.getDocument、Input.dispatchMouseEvent、Network.enable、Emulation.setDeviceMetricsOverride、Performance.getMetrics。",
    parameters: {
      type: "object",
      properties: {
        method: { type: "string", description: "CDP 方法名，如 Page.reload" },
        params: { type: "object", description: "CDP 参数对象", additionalProperties: true },
        tabId: { type: "string" },
        urlIncludes: { type: "string" },
        browser: { type: "boolean", description: "true = 发到浏览器级端点而不是页面" },
      },
      required: ["method"],
      additionalProperties: false,
    },
    timeoutMs: 120000,
    async execute({ method, params, tabId, urlIncludes, browser }) {
      let wsUrl;
      let where;
      if (browser === true) {
        const version = await versionOf(cfg, 3000);
        if (!version?.webSocketDebuggerUrl) throw new Error(`浏览器级端点不可用（${debugBase(cfg)}/json/version 没有 webSocketDebuggerUrl）`);
        wsUrl = version.webSocketDebuggerUrl;
        where = "browser";
      } else {
        const { target } = await resolveTarget(cfg, { tabId, urlIncludes });
        wsUrl = target.webSocketDebuggerUrl;
        where = `tab:${target.id}`;
      }
      const result = await cdpSend(wsUrl, method, params ?? {}, cfg.timeoutMs);
      return {
        method,
        where,
        result,
        text: `CDP ${method} @ ${where} 完成：\n${asText(result, cfg.maxTextChars)}`,
      };
    },
  });

  // ---------------------------------------------------------------- stop
  define({
    name: "chrome_stop",
    description: "关闭调试模式下的 Chrome（浏览器级 Browser.close）。只影响这个调试实例，不动你日常的 Chrome。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    timeoutMs: 30000,
    async execute() {
      const version = await versionOf(cfg, 3000);
      if (!version?.webSocketDebuggerUrl) {
        return { stopped: false, text: `调试端点本来就不在线（${debugBase(cfg)}）` };
      }
      try {
        await cdpSend(version.webSocketDebuggerUrl, "Browser.close", {}, 8000);
      } catch (error) {
        // Browser.close 会让连接立刻断开，客户端侧报"提前关闭"是正常的
        const message = error?.message ?? String(error);
        if (!/提前关闭|超时/.test(message)) throw error;
      }
      for (let i = 0; i < 20; i += 1) {
        await sleep(250);
        if (!(await versionOf(cfg, 1000))) return { stopped: true, text: `已关闭调试实例（${debugBase(cfg)} 已下线）` };
      }
      return { stopped: false, text: `已发送 Browser.close，但端点仍在响应（${debugBase(cfg)}）` };
    },
  });

  // ---------------------------------------------------------------- image generation
  //
  // 生图功能由配置项 imageEnabled 控制，**默认关闭**：
  //   - 关闭时这三个工具根本不注册 —— Agent（包括 QQ 机器人会话）在工具列表里
  //     看不到它们，也就不会去打开浏览器生图；
  //   - 打开开关后由 syncImagineTools() 动态注册，关掉后立即注销
  //     （ctx.tools.register 返回注册 disposer）。
  // 另外 tools/pre-execute 闸门里还有一道 imageEnabled 检查，防止旧会话缓存了工具名。
  const defineImagineTools = () => [
    define({
      name: "chrome_imagine_generate",
      description:
        "在 Gemini 或 Grok 的图片生成页批量生图：每个提示词新开一个标签页，等待生成，把图片暂存到插件目录（**不写工作区**）。" +
        "生成后必须调用 chrome_imagine_commit 让用户确认并下载；用户确认前不要声称完成。",
      parameters: {
        type: "object",
        properties: {
          site: { type: "string", enum: ["gemini", "grok"], description: "生图站点" },
          prompts: { type: "array", items: { type: "string" }, description: "提示词列表；每个提示词一个标签页（最多 8 个）" },
          count: { type: "number", description: "Grok 每个提示词生成张数（2/4/8/12，默认取插件配置）；Gemini 忽略" },
          concurrency: { type: "number", description: "并发标签页数（1-4，默认取插件配置）" },
        },
        required: ["site", "prompts"],
        additionalProperties: false,
      },
      timeoutMs: 1800000,
      async execute(args, exec) {
        const job = await generateBatch(cfg, args, { cwd: workspaceOf(exec) });
        const summary = summarizeJob(job);
        const lines = [
          `Chrome 生图任务 ${job.jobId}（${job.label ?? job.site}）：${summary.okCount}/${summary.targetCount} 个提示词成功，共 ${summary.totalImages} 张，暂存于 ${jobDir(job.jobId)}`,
          ...summary.targets.map((target) =>
            `- #${target.index + 1} ${target.status}：${target.imageCount} 张` +
            `${target.error ? `；错误：${target.error}` : ""}` +
            `${target.warning ? `；提示：${target.warning}` : ""}\n  提示词：${target.prompt}`),
          summary.totalImages > 0
            ? `下一步：请在浏览器确认生成结果，然后调用 chrome_imagine_commit(jobId="${job.jobId}")。该工具会弹出 DSH 确认卡，用户允许后才写入会话工作区。`
            : "没有拿到任何图片；可查看失败截图或页面错误后重试。",
        ];
        return { ...summary, stagingDir: jobDir(job.jobId), text: lines.join("\n") };
      },
    }),

    define({
      name: "chrome_imagine_commit",
      description:
        "把 chrome_imagine_generate 暂存的图片写入调用会话的工作区。调用前会触发 DSH 原生确认卡：" +
        "用户必须在浏览器确认生成结果后允许；拒绝则保留暂存，不写任何文件。",
      parameters: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "chrome_imagine_generate 返回的 jobId" },
          subdir: { type: "string", description: "相对会话工作区的输出子目录；默认取插件配置（chrome-images）" },
        },
        required: ["jobId"],
        additionalProperties: false,
      },
      timeoutMs: 1800000,
      async execute({ jobId, subdir }, exec) {
        const result = await commitJob(cfg, { jobId, subdir, cwd: workspaceOf(exec) });
        const lines = [
          `已写入 ${result.outputDir}：${result.totalImages} 张`,
          ...result.files.map((file) => `- ${file.path}（${file.width ?? "?"}×${file.height ?? "?"}，${file.bytes} 字节）`),
          `manifest：${join(result.outputDir, "manifest.json")}`,
        ];
        return { ...result, text: lines.join("\n") };
      },
    }),

    define({
      name: "chrome_imagine_discard",
      description: "丢弃一个生图任务的暂存图片（不写工作区）。用户拒绝下载或任务作废时使用。",
      parameters: {
        type: "object",
        properties: { jobId: { type: "string", description: "要丢弃的 jobId" } },
        required: ["jobId"],
        additionalProperties: false,
      },
      timeoutMs: 30000,
      async execute({ jobId }) {
        const result = await discardJob(jobId);
        return {
          ...result,
          text: result.discarded ? `已丢弃暂存任务 ${jobId}` : `暂存任务 ${jobId} 不存在（可能已提交或清理）`,
        };
      },
    }),
  ];

  let imagineToolDisposers = [];
  /** 按 imageEnabled 注册/注销三个生图工具；关闭时它们不会出现在工具列表里。 */
  syncImagineTools = () => {
    const want = cfg.imageEnabled === true;
    if (want === (imagineToolDisposers.length > 0)) return;
    if (want) {
      imagineToolDisposers = defineImagineTools();
      return;
    }
    for (const dispose of imagineToolDisposers) {
      try { if (typeof dispose === "function") dispose(); } catch (error) {
        console.warn(`[dsh-chrome-debug] 注销生图工具失败：${error?.message ?? error}`);
      }
    }
    imagineToolDisposers = [];
  };
  syncImagineTools();

  // ------------------------------------------------ 配置 API（给「设置 → 插件」的卡片与 chrome_config 用）

  /** 当前配置：raw 值（界面输入框用）+ 生效值（解析后的真实路径，便于自检）。 */
  const currentConfig = () => {
    const raw = config && typeof config === "object" ? config : {};
    const values = {};
    for (const [key, value] of Object.entries(raw)) values[key] = unwrapVolatile(value);
    const resolved = snapshot();
    return {
      values,
      effective: {
        chromePath: resolved.chromePath,
        userDataDir: resolved.userDataDir,
        screenshotDir: resolved.screenshotDir,
        port: resolved.port,
        headless: resolved.headless,
        imageEnabled: resolved.imageEnabled,
        imageOutputSubdir: resolved.imageOutputSubdir,
        imageGenerateTimeoutMs: resolved.imageGenerateTimeoutMs,
        imageConcurrency: resolved.imageConcurrency,
        imageGrokCount: resolved.imageGrokCount,
      },
    };
  };

  /**
   * 写回配置：官方 `settings.update(ns, patch)` 把字段合并进 profile 覆盖层。
   * ns 是"profile 条目 id"——实测条目 id 形如 `include:<包名>`，裸包名作为兜底一起试。
   */
  const writeConfig = async (patch) => {
    const tried = [];
    for (const entryId of [`include:${name}`, name]) {
      try {
        await ctx.settings.update(entryId, patch);
        return entryId;
      } catch (error) {
        tried.push(`${entryId}: ${error?.message ?? String(error)}`);
      }
    }
    throw new Error(`写入配置失败（试过 ${tried.join("；")}）`);
  };

  const sendJson = (res, status, payload) => {
    let body = "";
    try { body = JSON.stringify(payload); } catch { body = JSON.stringify({ ok: false, error: "响应不可序列化" }); }
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(body);
  };

  /** 读 JSON 请求体：带"已被上游消费"与超时两道护栏，绝不无限期挂起。 */
  const readJson = (req) => new Promise((resolve, reject) => {
    if (req.readableEnded === true || req.complete === true) { resolve({}); return; }
    let raw = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("读取请求体超时"));
    }, 5000);
    req.on("data", (chunk) => {
      raw += chunk.toString("utf8");
      if (raw.length > 64 * 1024 && !settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error("请求体过大（>64KB）"));
      }
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (raw.trim() === "") { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch (error) { reject(new Error(`请求体不是合法 JSON：${error?.message ?? error}`)); }
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });

  // 路由必须由 ctx.effect 拥有：HMR / 插件管理器重载插件时，旧实例的
  // disposer 才会把这条前缀路由摘掉；否则重载后第二次 register 会报
  // "duplicate prefix route"（实测在 disable → enable 时踩到）。
  //
  // 鉴权：DSH 0.3 的 WebServer 路由默认就是 `auth: "required"`（必须有活着的 Peer），
  // 由 Connection 统一做 Host/Origin 白名单与浏览器会话鉴权。这里显式写出来，
  // 让"这是受保护路由"成为声明而不是隐含默认值；**绝不能**改成 `anonymous`，
  // 否则任何能访问本端口的页面都能盲发 POST 改写 chromePath / userDataDir。
  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: "/chrome-debug/api",
    auth: "required",
    handler: async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        const path = url.pathname.replace(/\/+$/, "");
        if (path !== "/chrome-debug/api/config") return sendJson(res, 404, { ok: false, error: "未知路由" });
        if (req.method === "GET") return sendJson(res, 200, { ok: true, result: currentConfig() });
        if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "只支持 GET / POST" });
        const body = await readJson(req);
        const patch = {};
        for (const key of ["chromePath", "userDataDir", "screenshotDir", "imageOutputSubdir"]) {
          if (typeof body?.[key] === "string") patch[key] = body[key];
        }
        // 生图开关（设置卡片上的 checkbox）：只接受布尔值。
        if (typeof body?.imageEnabled === "boolean") patch.imageEnabled = body.imageEnabled;
        if (Object.keys(patch).length === 0) {
          return sendJson(res, 400, { ok: false, error: "没有可写字段（chromePath / userDataDir / screenshotDir / imageOutputSubdir / imageEnabled）" });
        }
        const writtenTo = await writeConfig(patch);
        cfg = snapshot();   // 立即生效（volatile 更新事件随后还会再触发一次）
        syncImagineTools(); // 开关变化时立即注册/注销生图工具
        return sendJson(res, 200, { ok: true, result: { ...currentConfig(), writtenTo } });
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: error?.message ?? String(error) });
      }
    },
  }));

  define({
    name: "chrome_config",
    description:
      "读取或修改本插件的配置（chromePath / userDataDir / screenshotDir / imageOutputSubdir）。" +
      "修改走官方 settings.update() 写入本 profile 覆盖层，volatile 值即时更新，**无需重启**即生效；" +
      "字段传空串表示恢复默认行为（自动探测 / 默认目录）。" +
      "生图开关 imageEnabled 只能在「设置 → 插件」界面切换，不开放给工具调用。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "set"] },
        chromePath: { type: "string", description: "chrome.exe 路径；空串 = 自动探测" },
        userDataDir: { type: "string", description: "调试专用 profile（Chrome 缓存/登录态目录）；空串 = <DSH_HOME>/chrome-debug/profile" },
        screenshotDir: { type: "string", description: "截图落盘目录；空串 = <DSH_HOME>/chrome-debug/shots" },
        imageOutputSubdir: { type: "string", description: "生图输出子目录（相对会话工作区）；空串 = chrome-images" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    timeoutMs: 30000,
    async execute({ action, chromePath, userDataDir, screenshotDir, imageOutputSubdir }) {
      if (action === "get") {
        const current = currentConfig();
        return {
          ...current,
          text:
            `界面值：chromePath=${current.values.chromePath || "(空 → 自动探测)"} · userDataDir=${current.values.userDataDir || "(空 → 默认)"} · screenshotDir=${current.values.screenshotDir || "(空 → 默认)"} · imageOutputSubdir=${current.values.imageOutputSubdir || "(空 → chrome-images)"}\n` +
            `生效值：chrome=${current.effective.chromePath}\n` +
            `        profile（缓存/登录态）=${current.effective.userDataDir}\n` +
            `        截图=${current.effective.screenshotDir} · 端口=${current.effective.port}${current.effective.headless ? " · headless" : ""}\n` +
            `        生图开关=${current.effective.imageEnabled ? "已启用" : "已关闭（chrome_imagine_* 工具未注册）"}\n` +
            `        生图输出=${current.effective.imageOutputSubdir}（相对会话工作区）· 并发=${current.effective.imageConcurrency} · Grok 张数=${current.effective.imageGrokCount} · 超时=${current.effective.imageGenerateTimeoutMs}ms`,
        };
      }
      if (action !== "set") throw new Error(`未知 action：${action}（可用 get / set）`);
      const patch = {};
      for (const [key, value] of Object.entries({ chromePath, userDataDir, screenshotDir, imageOutputSubdir })) {
        if (typeof value === "string") patch[key] = value;
      }
      if (Object.keys(patch).length === 0) throw new Error("set 至少要给一个字段：chromePath / userDataDir / screenshotDir / imageOutputSubdir");
      const writtenTo = await writeConfig(patch);
      cfg = snapshot();
      const current = currentConfig();
      return {
        ...current,
        writtenTo,
        text: `已写入 ${writtenTo}，立即生效：\n  chrome=${current.effective.chromePath}\n  profile=${current.effective.userDataDir}\n  截图=${current.effective.screenshotDir}`,
      };
    },
  });
}

export { DEFAULTS };
