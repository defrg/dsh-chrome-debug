/**
 * dsh-chrome-debug — Gemini / Grok 图片生成适配层。
 *
 * 职责边界：
 *   1. 每个提示词新开一个标签页，交给对应站点的适配器提交与等待；
 *   2. 生成图只落到插件暂存目录（<DSH_HOME>/chrome-debug/staging/<jobId>），
 *      绝不在这里写会话工作区；
 *   3. `commitJob()` 才把暂存图复制到会话工作区；是否允许由宿主的
 *      `tools/pre-execute` 审批卡决定（见 lib/index.js）。
 *
 * 取图方式（2026-12-02 实测）：
 *   - Gemini：生成图是 `blob:` URL，页面内 canvas 转 PNG 后取 base64；
 *     显示分辨率 1376×768。全尺寸下载会在 Downloads 留文件，v1 不用。
 *   - Grok：生成图是 `data:image/jpeg;base64,...`，直接取 base64；
 *     也可以用页面内 fetch 取 `assets.grok.com/.../generated/...`。
 */
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { cdpSend, dshHome, listTargets, newTab, sleep } from "./cdp.js";

/** 图片生成相关默认值；其余运行时字段由 cdp.js 的 resolveConfig 合并。 */
export const IMAGE_DEFAULTS = {
  imageOutputSubdir: "chrome-images",
  imageGenerateTimeoutMs: 180000,
  imageConcurrency: 2,
  imageGrokCount: 4,
};

const MAX_PROMPTS = 8;
const MAX_IMAGES_PER_TARGET = 12;
const GROK_COUNTS = [2, 4, 8, 12];

const SITES = {
  gemini: {
    url: "https://gemini.google.com/app",
    label: "Gemini",
    composer: 'div.ql-editor[contenteditable="true"]',
    sendLabels: ["发送", "Send", "Submit"],
  },
  grok: {
    url: "https://grok.com/imagine",
    label: "Grok",
    composer: 'div[role="textbox"]',
    sendLabels: ["提交", "Submit", "Send"],
  },
};

/** 带错误码的生图异常；页面信息与失败截图挂在 error 上，便于工具结果回传。 */
export class ImagineError extends Error {
  constructor(message, code, page = null) {
    super(message);
    this.name = "ImagineError";
    this.code = code;
    this.page = page;
    this.screenshot = null;
  }
}

const positive = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
};
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** 合并生图相关配置（兼容 cdp.resolveConfig 已解析过的 cfg）。 */
export function resolveImageConfig(cfg = {}) {
  return {
    imageOutputSubdir: typeof cfg.imageOutputSubdir === "string" && cfg.imageOutputSubdir.trim() !== ""
      ? cfg.imageOutputSubdir
      : IMAGE_DEFAULTS.imageOutputSubdir,
    imageGenerateTimeoutMs: clamp(positive(cfg.imageGenerateTimeoutMs, IMAGE_DEFAULTS.imageGenerateTimeoutMs), 30000, 900000),
    imageConcurrency: clamp(positive(cfg.imageConcurrency, IMAGE_DEFAULTS.imageConcurrency), 1, 4),
    imageGrokCount: snapGrokCount(positive(cfg.imageGrokCount, IMAGE_DEFAULTS.imageGrokCount)),
  };
}

/** Grok 只提供 2/4/8/12，按“不小于请求值”向上取。 */
export function snapGrokCount(value) {
  const number = positive(value, IMAGE_DEFAULTS.imageGrokCount);
  return GROK_COUNTS.find((count) => number <= count) ?? GROK_COUNTS[GROK_COUNTS.length - 1];
}

/** 一次任务一个 id；只含 [A-Za-z0-9_-]，可安全当目录名。 */
export function createJobId(now = new Date()) {
  const pad = (number, width = 2) => String(number).padStart(width, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const random = Math.random().toString(36).slice(2, 6);
  return `${stamp}-${random}`;
}

/** 校验 jobId，拒绝路径穿越。 */
export function assertJobId(jobId) {
  if (typeof jobId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(jobId)) {
    throw new ImagineError(`非法 jobId：${JSON.stringify(jobId)}`, "IMAGINE_BAD_JOB");
  }
  return jobId;
}

export const stagingRoot = () => join(dshHome(), "chrome-debug", "staging");
export const jobDir = (jobId) => {
  assertJobId(jobId);
  return join(stagingRoot(), jobId);
};
export const manifestPath = (jobId) => join(jobDir(jobId), "manifest.json");

/** 输出子目录：只接受相对路径，拒绝绝对路径、盘符与 `..`。 */
export function sanitizeSubdir(value, fallback = IMAGE_DEFAULTS.imageOutputSubdir) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw === "") return fallback;
  if (raw.includes("\0") || isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith("/") || raw.startsWith("\\")) {
    throw new ImagineError(`输出子目录必须是相对路径：${JSON.stringify(value)}`, "IMAGINE_BAD_SUBDIR");
  }
  const parts = raw.split(/[\\/]+/).filter((part) => part !== "");
  if (parts.length === 0 || parts.some((part) => part === "." || part === "..")) {
    throw new ImagineError(`输出子目录不能包含 . / ..：${JSON.stringify(value)}`, "IMAGINE_BAD_SUBDIR");
  }
  return parts.join("/");
}

/** 把 job 输出目录解析到会话工作区内，并确认没有越界。 */
export function resolveOutputDir(cwd, subdir, jobId) {
  if (typeof cwd !== "string" || cwd.trim() === "") {
    throw new ImagineError("无法确定调用会话的工作区目录", "IMAGINE_NO_CWD");
  }
  assertJobId(jobId);
  const base = resolve(cwd);
  const target = resolve(base, sanitizeSubdir(subdir), jobId);
  const rel = relative(base, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new ImagineError(`输出目录越界：${target}`, "IMAGINE_BAD_OUTPUT");
  }
  return target;
}

/** 读暂存任务的 manifest；不存在或损坏时给出可操作的错误。 */
export async function readManifest(jobId) {
  assertJobId(jobId);
  const file = manifestPath(jobId);
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    throw new ImagineError(`找不到生图任务 ${jobId}（暂存可能已被清理）：${file}`, "IMAGINE_JOB_NOT_FOUND");
  }
  let job;
  try {
    job = JSON.parse(raw);
  } catch (error) {
    throw new ImagineError(`任务 manifest 不是合法 JSON：${file}`, "IMAGINE_BAD_MANIFEST");
  }
  if (!job || job.jobId !== jobId || !Array.isArray(job.targets)) {
    throw new ImagineError(`任务 manifest 内容不完整：${file}`, "IMAGINE_BAD_MANIFEST");
  }
  return job;
}

async function writeManifest(job) {
  const dir = jobDir(job.jobId);
  await mkdir(dir, { recursive: true });
  await writeFile(manifestPath(job.jobId), `${JSON.stringify(job, null, 2)}\n`, "utf8");
}

/** 插件启动时清理超过 maxAgeMs 的暂存任务；失败只告警，不阻塞插件加载。 */
export async function cleanupStaging(maxAgeMs = 24 * 60 * 60 * 1000) {
  const root = stagingRoot();
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    try {
      const info = await stat(dir);
      if (Date.now() - info.mtimeMs > maxAgeMs) {
        await rm(dir, { recursive: true, force: true });
        removed += 1;
      }
    } catch (error) {
      console.warn(`[dsh-chrome-debug] 清理暂存失败 ${dir}：${error?.message ?? error}`);
    }
  }
  return removed;
}

/** 给工具结果用的摘要；不包含 base64 / data URL。 */
export function summarizeJob(job) {
  const targets = Array.isArray(job?.targets) ? job.targets : [];
  const images = targets.flatMap((target) => (Array.isArray(target.images) ? target.images : []));
  return {
    jobId: job?.jobId ?? "",
    site: job?.site ?? "",
    targetCount: targets.length,
    okCount: targets.filter((target) => target.status === "ok").length,
    failedCount: targets.filter((target) => target.status === "failed").length,
    emptyCount: targets.filter((target) => target.status === "empty").length,
    totalImages: images.length,
    totalBytes: images.reduce((sum, image) => sum + (Number(image.bytes) || 0), 0),
    targets: targets.map((target) => ({
      index: target.index,
      prompt: target.prompt,
      status: target.status,
      tabId: target.tabId ?? null,
      error: target.error ?? null,
      warning: target.warning ?? null,
      imageCount: Array.isArray(target.images) ? target.images.length : 0,
      images: (Array.isArray(target.images) ? target.images : []).map((image) => ({
        file: image.file,
        mime: image.mime,
        width: image.width,
        height: image.height,
        bytes: image.bytes,
      })),
      screenshot: target.screenshot ?? null,
    })),
  };
}

// ---------------------------------------------------------------- 生成主流程

/**
 * 批量生成：每个 prompt 一个标签页，并发上限 concurrency。
 * 返回的 job 已写入 staging；图片文件也已落盘。
 */
export async function generateBatch(cfg, options = {}, context = {}) {
  const site = typeof options.site === "string" ? options.site.trim().toLowerCase() : "";
  const siteConfig = SITES[site];
  if (!siteConfig) throw new ImagineError(`未知生图站点：${site || "(空)"}（可用 gemini / grok）`, "IMAGINE_BAD_SITE");

  const prompts = Array.isArray(options.prompts)
    ? options.prompts.map((prompt) => String(prompt).trim()).filter((prompt) => prompt !== "")
    : [];
  if (prompts.length === 0) throw new ImagineError("prompts 不能为空", "IMAGINE_BAD_ARGS");
  if (prompts.length > MAX_PROMPTS) throw new ImagineError(`一次最多 ${MAX_PROMPTS} 个提示词（每个提示词一个标签页）`, "IMAGINE_BAD_ARGS");

  const imageCfg = resolveImageConfig(cfg);
  const requestedCount = site === "grok"
    ? snapGrokCount(options.count ?? imageCfg.imageGrokCount)
    : 1;
  const concurrency = clamp(positive(options.concurrency, imageCfg.imageConcurrency), 1, Math.min(4, prompts.length));
  const jobId = createJobId();
  await mkdir(jobDir(jobId), { recursive: true });

  const job = {
    version: 1,
    jobId,
    createdAt: new Date().toISOString(),
    site,
    label: siteConfig.label,
    cwd: context.cwd ?? null,
    status: "running",
    count: requestedCount,
    targets: prompts.map((prompt, index) => ({
      index,
      prompt,
      status: "pending",
      tabId: null,
      page: null,
      error: null,
      errorCode: null,
      screenshot: null,
      images: [],
    })),
  };
  await writeManifest(job);

  let writeChain = Promise.resolve();
  const persist = () => {
    writeChain = writeChain.then(() => writeManifest(job));
    return writeChain;
  };

  await mapLimit(job.targets, concurrency, async (target) => {
    try {
      const result = await runTarget(cfg, imageCfg, site, siteConfig, target, { count: requestedCount, jobId });
      target.tabId = result.tabId;
      target.page = result.page;
      target.images = result.images;
      target.status = result.images.length > 0 ? "ok" : "empty";
      if (result.warning) target.warning = result.warning;
    } catch (error) {
      target.status = "failed";
      target.error = error?.message ?? String(error);
      target.errorCode = error?.code ?? null;
      target.page = error?.page ?? null;
      target.screenshot = error?.screenshot ?? null;
    }
    await persist();
  });

  job.status = job.targets.some((target) => target.status === "ok") ? "ready" : "failed";
  await persist();
  return job;
}

async function mapLimit(items, limit, fn) {
  let nextIndex = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return items;
}

async function runTarget(cfg, imageCfg, site, siteConfig, target, { count, jobId }) {
  let tab = null;
  try {
    tab = await newTab(cfg, siteConfig.url);
    const ws = await waitForTargetWs(cfg, tab);
    const page = await waitForComposer(cfg, ws, siteConfig);
    if (!page.ready) {
      throw new ImagineError(
        page.login
          ? `${siteConfig.label} 尚未登录：请先在调试 Chrome 里登录，再重试`
          : page.cloudflare
            ? `${siteConfig.label} 被 Cloudflare 拦住：请先在浏览器里完成验证，再重试`
            : `${siteConfig.label} 页面没有等到输入框：${page.title || page.url}`,
        page.login ? "IMAGINE_LOGIN_REQUIRED" : page.cloudflare ? "IMAGINE_CLOUDFLARE" : "IMAGINE_NO_COMPOSER",
        page,
      );
    }

    let countSelection = null;
    if (site === "grok") countSelection = await selectGrokCount(cfg, ws, count);

    const baseline = await collectImageKeys(cfg, ws);
    await focusComposer(cfg, ws, siteConfig.composer);
    await cdpSend(ws, "Input.insertText", { text: target.prompt }, cfg.timeoutMs);
    await sleep(400);
    await assertComposerText(cfg, ws, siteConfig.composer, target.prompt);
    await submitPrompt(cfg, ws, siteConfig, target.prompt);
    await sleep(600);

    const result = site === "gemini"
      ? await waitGemini(cfg, ws, baseline, imageCfg, jobId, target.index)
      : await waitGrok(cfg, ws, baseline, imageCfg, jobId, target.index, count);

    const pageInfo = await getPageInfo(cfg, ws);
    return {
      tabId: tab.id,
      page: pageInfo,
      images: result.images,
      warning: result.warning ?? (countSelection && countSelection.ok === false
        ? `Grok 张数菜单没有选中（${countSelection.reason}），已按默认模式生成并只取前 ${count} 张`
        : null),
    };
  } catch (error) {
    if (tab?.id) {
      let ws = await safeWs(cfg, tab.id);
      if (ws) {
        const pageInfo = await getPageInfo(cfg, ws).catch((cause) => {
          console.warn(`[dsh-chrome-debug] 读取失败页面信息失败：${cause?.message ?? cause}`);
          return null;
        });
        if (pageInfo) error.page = error.page ?? pageInfo;
        const screenshot = await captureFailure(cfg, ws, jobId, target.index).catch((cause) => {
          console.warn(`[dsh-chrome-debug] 失败截图保存失败：${cause?.message ?? cause}`);
          return null;
        });
        if (screenshot) error.screenshot = screenshot;
      }
    }
    throw error;
  }
}

// ---------------------------------------------------------------- 站点适配器

async function waitForTargetWs(cfg, tab) {
  if (tab?.webSocketDebuggerUrl) return tab.webSocketDebuggerUrl;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const targets = await listTargets(cfg);
    const hit = targets.find((target) => target.id === tab?.id);
    if (hit?.webSocketDebuggerUrl) return hit.webSocketDebuggerUrl;
    await sleep(300);
  }
  throw new ImagineError(`标签页 ${tab?.id ?? "?"} 没有 webSocketDebuggerUrl`, "IMAGINE_TAB");
}

async function safeWs(cfg, tabId) {
  try {
    const targets = await listTargets(cfg);
    return targets.find((target) => target.id === tabId)?.webSocketDebuggerUrl ?? null;
  } catch (error) {
    console.warn(`[dsh-chrome-debug] 查找标签页失败：${error?.message ?? error}`);
    return null;
  }
}

async function waitForComposer(cfg, ws, siteConfig) {
  const expression = `(async () => {
    const editable = document.querySelector(${JSON.stringify(siteConfig.composer)});
    const text = document.body ? document.body.innerText : "";
    const title = document.title;
    const url = location.href;
    const login = /sign in|log in|登录/i.test(text) && !editable;
    const cloudflare = /Just a moment|Verify you are human|请稍候|请稍后/i.test(title + " " + text) && !editable;
    return { ready: !!editable, login, cloudflare, title, url };
  })()`;
  const deadline = Date.now() + 45000;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await evaluate(cfg, ws, expression, 10000);
      if (last?.ready || last?.login || last?.cloudflare) return last;
    } catch (error) {
      last = last ?? { ready: false, title: "", url: "" };
    }
    await sleep(600);
  }
  return last ?? { ready: false, login: false, cloudflare: false, title: "", url: "" };
}

async function focusComposer(cfg, ws, selector) {
  const focused = await evaluate(cfg, ws, `(() => {
    const editable = document.querySelector(${JSON.stringify(selector)});
    if (!editable) return false;
    editable.focus();
    return document.activeElement === editable || editable.contains(document.activeElement);
  })()`, 10000);
  if (!focused) throw new ImagineError(`输入框无法聚焦：${selector}`, "IMAGINE_NO_COMPOSER");
}

async function assertComposerText(cfg, ws, selector, prompt) {
  const text = await evaluate(cfg, ws, `(() => {
    const editable = document.querySelector(${JSON.stringify(selector)});
    return editable ? (editable.innerText || editable.textContent || "") : "";
  })()`, 10000);
  if (!String(text).includes(prompt)) {
    throw new ImagineError("提示词没有写进输入框（站点可能改了编辑器实现）", "IMAGINE_INPUT_FAILED");
  }
}

async function submitPrompt(cfg, ws, siteConfig, prompt) {
  const before = await readComposerState(cfg, ws, siteConfig.composer);
  const clicked = await clickSendWhenReady(cfg, ws, siteConfig.sendLabels);
  if (clicked) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await sleep(500);
      const state = await readComposerState(cfg, ws, siteConfig.composer);
      if (submitted(state, before, prompt)) return { via: "click" };
    }
  }
  await pressEnter(cfg, ws);
  await sleep(1600);
  const state = await readComposerState(cfg, ws, siteConfig.composer);
  if (submitted(state, before, prompt)) return { via: clicked ? "enter-after-click" : "enter" };
  throw new ImagineError(
    "提示词已写进输入框，但发送按钮和 Enter 都没能把消息发出去",
    "IMAGINE_SUBMIT_FAILED",
    { title: state.title, url: state.url, text: String(state.body ?? "").slice(-1200) },
  );
}

function submitted(state, before, prompt) {
  if (!state) return false;
  if (state.url !== before.url) return true;
  if (!String(state.text ?? "").includes(prompt)) return true;
  return /Creating your image|正在创建|生成中|停止生成|Stop generating/i.test(String(state.body ?? ""));
}

async function readComposerState(cfg, ws, selector) {
  return evaluate(cfg, ws, `(() => {
    const editable = document.querySelector(${JSON.stringify(selector)});
    return {
      title: document.title,
      url: location.href,
      text: editable ? (editable.innerText || editable.textContent || "") : "",
      body: document.body ? document.body.innerText : "",
    };
  })()`, 10000);
}

async function clickSendWhenReady(cfg, ws, labels) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await evaluate(cfg, ws, `(() => {
      const labels = ${JSON.stringify(labels)};
      const button = [...document.querySelectorAll('button, [role="button"]')]
        .find((candidate) => labels.includes(candidate.getAttribute("aria-label")));
      if (!button) return { found: false, clicked: false };
      const disabled = button.disabled === true || button.getAttribute("aria-disabled") === "true";
      if (disabled) return { found: true, clicked: false, disabled: true };
      button.click();
      return { found: true, clicked: true };
    })()`, 10000);
    if (result?.clicked) return true;
    await sleep(250);
  }
  return false;
}

async function pressEnter(cfg, ws) {
  const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await cdpSend(ws, "Input.dispatchKeyEvent", { type: "keyDown", ...key }, cfg.timeoutMs);
  await cdpSend(ws, "Input.dispatchKeyEvent", { type: "keyUp", ...key }, cfg.timeoutMs);
}

async function selectGrokCount(cfg, ws, count) {
  const label = `×${count}`;
  const result = await evaluate(cfg, ws, `(async () => {
    const labels = ["图像数量", "Image count", "Number of images"];
    const button = [...document.querySelectorAll("button")]
      .find((candidate) => labels.includes(candidate.getAttribute("aria-label")));
    if (!button) return { ok: false, reason: "找不到张数按钮" };
    button.click();
    const deadline = Date.now() + 3000;
    let option = null;
    while (Date.now() < deadline && !option) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      option = [...document.querySelectorAll('[role="menuitemradio"]')]
        .find((item) => (item.innerText || "").replace(/\\s+/g, "") === ${JSON.stringify(label)});
    }
    if (!option) {
      document.body.click();
      return { ok: false, reason: "菜单里没有 " + ${JSON.stringify(label)} };
    }
    option.click();
    return { ok: true };
  })()`, 10000);
  if (result?.ok) await sleep(400);
  return result ?? { ok: false, reason: "未知错误" };
}

async function collectImageKeys(cfg, ws) {
  return evaluate(cfg, ws, `(() => {
    const keyOf = (src) => src.startsWith("data:")
      ? "data:" + src.length + ":" + src.slice(0, 80) + ":" + src.slice(-32)
      : src;
    return [...document.images].map((image) => keyOf(image.src || "")).filter((key) => key !== "");
  })()`, 15000);
}

async function waitGemini(cfg, ws, baseline, imageCfg, jobId, index) {
  const deadline = Date.now() + imageCfg.imageGenerateTimeoutMs;
  let lastCount = 0;
  let stable = 0;
  let lastState = null;
  while (Date.now() < deadline) {
    await sleep(1200);
    const state = await evaluate(cfg, ws, `(() => {
      const baseline = new Set(${JSON.stringify(baseline)});
      const keyOf = (src) => src.startsWith("data:")
        ? "data:" + src.length + ":" + src.slice(0, 80) + ":" + src.slice(-32)
        : src;
      const count = [...document.images]
        .filter((image) => image.src.startsWith("blob:") && image.naturalWidth >= 512 && !baseline.has(keyOf(image.src)))
        .length;
      const text = document.body ? document.body.innerText : "";
      const busy = /Creating your image|正在创建|Generating image|生成中/i.test(text);
      const error = /(limit reached|quota|something went wrong|无法生成|出错了|try again later)/i.test(text)
        ? text.slice(-800)
        : null;
      return { count, busy, error, title: document.title, url: location.href };
    })()`, 15000);
    if (state?.error) {
      throw new ImagineError(`Gemini 页面报错：${state.error}`, "IMAGINE_PAGE_ERROR", state);
    }
    lastState = state;
    if (state && state.count > 0) {
      if (state.count === lastCount) stable += 1;
      else {
        stable = 0;
        lastCount = state.count;
      }
      if (stable >= 3) break;
    } else {
      stable = 0;
      lastCount = 0;
    }
  }
  if (lastCount === 0) {
    throw new ImagineError(
      `等待 Gemini 出图超时（${imageCfg.imageGenerateTimeoutMs}ms）${lastState?.title ? `；页面：${lastState.title}` : ""}`,
      "IMAGINE_TIMEOUT",
      lastState,
    );
  }
  const payloads = await evaluate(cfg, ws, `(async () => {
    const baseline = new Set(${JSON.stringify(baseline)});
    const keyOf = (src) => src.startsWith("data:")
      ? "data:" + src.length + ":" + src.slice(0, 80) + ":" + src.slice(-32)
      : src;
    const images = [...document.images]
      .filter((image) => image.src.startsWith("blob:") && image.naturalWidth >= 512 && !baseline.has(keyOf(image.src)))
      .slice(0, ${MAX_IMAGES_PER_TARGET});
    const out = [];
    for (const image of images) {
      try {
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        canvas.getContext("2d").drawImage(image, 0, 0);
        const dataUrl = canvas.toDataURL("image/png");
        const comma = dataUrl.indexOf(",");
        out.push({
          mime: "image/png",
          base64: dataUrl.slice(comma + 1),
          width: canvas.width,
          height: canvas.height,
          source: keyOf(image.src).slice(0, 160),
        });
      } catch (error) {
        out.push({ error: String(error), source: keyOf(image.src).slice(0, 160) });
      }
    }
    return out;
  })()`, 90000);
  const saved = await saveImages(payloads, jobId, index, "gemini");
  const warning = Date.now() >= deadline ? "等待稳定超时，已保存当前可见的图片" : null;
  return { images: saved.images, warning: warning ?? saved.warning };
}

async function waitGrok(cfg, ws, baseline, imageCfg, jobId, index, count) {
  const expected = Math.min(count, MAX_IMAGES_PER_TARGET);
  const deadline = Date.now() + imageCfg.imageGenerateTimeoutMs;
  let lastCount = 0;
  let stable = 0;
  let lastState = null;
  while (Date.now() < deadline) {
    await sleep(1200);
    const state = await evaluate(cfg, ws, `(() => {
      const baseline = new Set(${JSON.stringify(baseline)});
      const keyOf = (src) => src.startsWith("data:")
        ? "data:" + src.length + ":" + src.slice(0, 80) + ":" + src.slice(-32)
        : src;
      const count = [...document.images].filter((image) => {
        if (image.naturalWidth < 256) return false;
        const src = image.src || "";
        if (baseline.has(keyOf(src))) return false;
        return src.startsWith("data:image/") || src.includes("assets.grok.com");
      }).length;
      const text = document.body ? document.body.innerText : "";
      const busy = /生成中|Creating|Generating|排队|queue/i.test(text);
      const error = /(rate limit|limit reached|something went wrong|try again|无法生成|出错|内容政策|moderation|违反)/i.test(text)
        ? text.slice(-800)
        : null;
      return { count, busy, error, title: document.title, url: location.href };
    })()`, 15000);
    if (state?.error) {
      throw new ImagineError(`Grok 页面报错：${state.error}`, "IMAGINE_PAGE_ERROR", state);
    }
    lastState = state;
    if (state && state.count > 0) {
      if (state.count === lastCount) stable += 1;
      else {
        stable = 0;
        lastCount = state.count;
      }
      if ((lastCount >= expected && stable >= 2 && !state.busy) || stable >= 6) break;
    } else {
      stable = 0;
      lastCount = 0;
    }
  }
  if (lastCount === 0) {
    throw new ImagineError(
      `等待 Grok 出图超时（${imageCfg.imageGenerateTimeoutMs}ms）${lastState?.title ? `；页面：${lastState.title}` : ""}`,
      "IMAGINE_TIMEOUT",
      lastState,
    );
  }
  const payloads = await evaluate(cfg, ws, `(async () => {
    const baseline = new Set(${JSON.stringify(baseline)});
    const keyOf = (src) => src.startsWith("data:")
      ? "data:" + src.length + ":" + src.slice(0, 80) + ":" + src.slice(-32)
      : src;
    const candidates = [...document.images].filter((image) => {
      if (image.naturalWidth < 256) return false;
      const src = image.src || "";
      if (baseline.has(keyOf(src))) return false;
      return src.startsWith("data:image/") || src.includes("assets.grok.com");
    });
    // 生成结果优先取 data URL；assets.grok.com 可能是历史缩略图，只在没有 data URL 时兜底。
    const dataImages = candidates.filter((image) => image.src.startsWith("data:image/"));
    const images = (dataImages.length > 0 ? dataImages : candidates).slice(0, ${expected});
    const out = [];
    for (const image of images) {
      try {
        if (image.src.startsWith("data:")) {
          const match = image.src.match(/^data:([^;]+);base64,(.*)$/);
          if (!match) throw new Error("无法解析 data URL");
          out.push({ mime: match[1], base64: match[2], width: image.naturalWidth, height: image.naturalHeight, source: keyOf(image.src).slice(0, 160) });
          continue;
        }
        const response = await fetch(image.src, { credentials: "include" });
        if (!response.ok) throw new Error("HTTP " + response.status);
        const blob = await response.blob();
        const buffer = await blob.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        let binary = "";
        const chunk = 0x8000;
        for (let offset = 0; offset < bytes.length; offset += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunk));
        }
        out.push({ mime: blob.type || "image/jpeg", base64: btoa(binary), width: image.naturalWidth, height: image.naturalHeight, source: keyOf(image.src).slice(0, 160) });
      } catch (error) {
        try {
          await image.decode();
          const canvas = document.createElement("canvas");
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          canvas.getContext("2d").drawImage(image, 0, 0);
          const dataUrl = canvas.toDataURL("image/jpeg", 0.95);
          const comma = dataUrl.indexOf(",");
          out.push({ mime: "image/jpeg", base64: dataUrl.slice(comma + 1), width: canvas.width, height: canvas.height, source: keyOf(image.src).slice(0, 160) });
        } catch (fallbackError) {
          out.push({ error: String(error) + " / canvas: " + String(fallbackError), source: keyOf(image.src).slice(0, 160) });
        }
      }
    }
    return out;
  })()`, 90000);
  const saved = await saveImages(payloads, jobId, index, "grok");
  const shortfall = lastCount < expected ? `页面只出现 ${lastCount} 张（期望 ${expected} 张），已保存现有图片` : null;
  const timeout = Date.now() >= deadline ? "等待稳定超时，已保存当前可见的图片" : null;
  return { images: saved.images, warning: [shortfall, timeout, saved.warning].filter(Boolean).join("；") || null };
}

// ---------------------------------------------------------------- 文件落盘

function extensionOf(mime) {
  if (mime === "image/png") return "png";
  if (mime === "image/jpeg" || mime === "image/jpg") return "jpg";
  if (mime === "image/webp") return "webp";
  return "bin";
}

async function saveImages(payloads, jobId, targetIndex, site) {
  const images = [];
  const warnings = [];
  let ordinal = 0;
  for (const payload of Array.isArray(payloads) ? payloads : []) {
    if (!payload || payload.error || typeof payload.base64 !== "string" || payload.base64 === "") {
      warnings.push(payload?.error ? `取图失败：${payload.error}` : "取图失败：空数据");
      continue;
    }
    const bytes = Buffer.from(payload.base64, "base64");
    if (bytes.byteLength < 100) {
      warnings.push("取图失败：字节数过小");
      continue;
    }
    ordinal += 1;
    const file = `${site}-${String(targetIndex + 1).padStart(2, "0")}-${ordinal}.${extensionOf(payload.mime)}`;
    await writeFile(join(jobDir(jobId), file), bytes);
    images.push({
      file,
      mime: payload.mime || "image/png",
      width: payload.width ?? null,
      height: payload.height ?? null,
      bytes: bytes.byteLength,
      source: payload.source ?? null,
    });
  }
  return { images, warning: warnings.length > 0 ? warnings.join("；") : null };
}

async function getPageInfo(cfg, ws) {
  return evaluate(cfg, ws, `({
    title: document.title,
    url: location.href,
    text: (document.body ? document.body.innerText : "").slice(-1200),
  })`, 10000);
}

async function captureFailure(cfg, ws, jobId, index) {
  const shot = await cdpSend(ws, "Page.captureScreenshot", { format: "png" }, 15000);
  if (!shot?.data) return null;
  const file = `failure-${String(index + 1).padStart(2, "0")}.png`;
  await writeFile(join(jobDir(jobId), file), Buffer.from(shot.data, "base64"));
  return file;
}

// ---------------------------------------------------------------- commit / discard

/** 把暂存任务复制到会话工作区；成功后删除暂存，失败时保留暂存便于重试。 */
export async function commitJob(cfg, { jobId, subdir, cwd } = {}) {
  const job = await readManifest(jobId);
  const imageCfg = resolveImageConfig(cfg);
  const outputDir = resolveOutputDir(cwd, subdir ?? imageCfg.imageOutputSubdir, jobId);
  const pairs = job.targets.flatMap((target) => (Array.isArray(target.images) ? target.images.map((image) => ({ target, image })) : []));
  if (pairs.length === 0) {
    throw new ImagineError(`任务 ${jobId} 没有可下载的图片`, "IMAGINE_NO_IMAGE");
  }
  await mkdir(outputDir, { recursive: true });
  const files = [];
  for (const { target, image } of pairs) {
    if (typeof image.file !== "string" || !/^[A-Za-z0-9._-]+$/.test(image.file)) {
      throw new ImagineError(`任务 manifest 里的文件名不安全：${JSON.stringify(image.file)}`, "IMAGINE_BAD_MANIFEST");
    }
    const source = join(jobDir(jobId), image.file);
    const destination = join(outputDir, image.file);
    await copyFile(source, destination);
    files.push({
      path: destination,
      file: image.file,
      mime: image.mime,
      width: image.width,
      height: image.height,
      bytes: image.bytes,
      prompt: target.prompt,
      tabId: target.tabId ?? null,
    });
  }
  const committed = { ...job, status: "committed", outputDir, committedAt: new Date().toISOString() };
  await writeFile(join(outputDir, "manifest.json"), `${JSON.stringify(committed, null, 2)}\n`, "utf8");
  await rm(jobDir(jobId), { recursive: true, force: true });
  return { jobId, outputDir, files, totalImages: files.length };
}

/** 丢弃暂存任务；不存在时返回 discarded:false，不抛异常。 */
export async function discardJob(jobId) {
  assertJobId(jobId);
  const dir = jobDir(jobId);
  if (!existsSync(dir)) return { jobId, discarded: false };
  await rm(dir, { recursive: true, force: true });
  return { jobId, discarded: true };
}

// ---------------------------------------------------------------- 小工具

async function evaluate(cfg, ws, expression, timeoutMs = 15000) {
  const { result, exceptionDetails } = await cdpSend(
    ws,
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true, userGesture: true },
    timeoutMs,
  );
  if (exceptionDetails) {
    const detail = exceptionDetails.exception?.description ?? exceptionDetails.text ?? "unknown";
    throw new ImagineError(`页面内 JS 抛异常：${String(detail).slice(0, 2000)}`, "IMAGINE_PAGE_JS");
  }
  return result?.value;
}
