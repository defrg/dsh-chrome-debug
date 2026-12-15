/**
 * dsh-chrome-debug 路由鉴权自检（不依赖 DSH，也不启动 Chrome）。
 *
 *   node scripts/check-route-auth.mjs
 *
 * 背景（DSH 0.3 起）：`/chrome-debug/api/config` 由 `ctx.webServer` 提供。0.2.2 之后
 * WebServer 的路由默认准入策略是 `auth: 'required'`，由 Connection 统一做
 * Host/Origin 白名单与浏览器会话鉴权；插件**不再**自己调 `connection.requestRejection()`
 * （该方法已从 Connection 移除）。因此这条路由的安全前提变成两条可静态检查的声明：
 *
 *   1. 注册时没有把 `auth` 降级成 `'anonymous'`（省略 = required，也可以显式写出来）；
 *   2. 插件的 `inject` 不再依赖已删除的 connection 鉴权 API。
 *
 * 此外仍用假 ctx 捕获路由并验证 handler 自身的行为：
 *   - GET /config 返回配置（含生效值）；
 *   - POST /config 只通过官方 settings.update() 写入；
 *   - 未知路径 404。
 *
 * 退出码：0 = 全部通过，1 = 有断言失败。
 */
import { apply, inject } from "../lib/index.js";

let failed = 0;
/**
 * 「空跑判据」：数断言到底被调用了多少次。
 * 一条都没跑 = 脚本被清空 / 被提前 return / 循环体没进 —— 那种「绿」比红更危险。
 * 收尾处断言数为 0 判为**失败**。
 */
let assertions = 0;

function ok(label) {
  assertions += 1;
  console.log(`  ✓ ${label}`);
}

function bad(label, detail) {
  assertions += 1;
  failed += 1;
  console.error(`  ✗ ${label}${detail ? ` —— ${detail}` : ""}`);
}

function assert(condition, label, detail) {
  if (condition) ok(label);
  else bad(label, detail);
}

// ---------------------------------------------------------------- 假 req / res

/** 极简 IncomingMessage 替身：够 readJson() 用即可。 */
function makeReq({ method = "GET", url = "/", headers = {}, body } = {}) {
  const handlers = {};
  const req = {
    method,
    url,
    headers,
    // 无 body 时让 readJson() 走「已结束」短路分支
    complete: body === undefined,
    readableEnded: body === undefined,
    on(event, callback) {
      handlers[event] = callback;
      // 注册顺序是 data 先于 end，用微任务保持同样的先后
      if (event === "data" && body !== undefined) queueMicrotask(() => callback(Buffer.from(body, "utf8")));
      if (event === "end") queueMicrotask(() => handlers.end?.());
      return req;
    },
  };
  return req;
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(key, value) {
      this.headers[String(key).toLowerCase()] = value;
    },
    end(body) {
      this.body = body;
    },
  };
}

// ---------------------------------------------------------------- 假 ctx

const routes = [];
const toolSpecs = [];
const writes = [];
const disposers = [];

const ctx = {
  on() {
    return () => {};
  },
  effect(fn) {
    const dispose = fn();
    if (typeof dispose === "function") disposers.push(dispose);
    return dispose;
  },
  tools: {
    register(spec) {
      toolSpecs.push(spec);
      return () => {};
    },
  },
  webServer: {
    register(route) {
      routes.push(route);
      return () => {};
    },
  },
  settings: {
    async update(entryId, patch) {
      writes.push({ entryId, patch });
      return { layer: "profile", entryId };
    },
  },
};

apply(ctx, { screenshotDir: "E:/tmp/shots", userDataDir: "E:/tmp/profile" });

const route = routes.find((item) => item.path === "/chrome-debug/api");
const URL_CONFIG = "/chrome-debug/api/config";

console.log("dsh-chrome-debug 路由准入自检\n");

// ---------------------------------------------------------------- 1. 准入声明
console.log("[1] 准入声明");
assert(Boolean(route), "已注册 /chrome-debug/api 路由");
assert(route?.kind === "prefix", '路由是 prefix 类型', `实际 ${String(route?.kind)}`);
assert(
  route?.auth === "required",
  "路由声明为 auth: required（受保护，默认策略也一样）",
  `实际 auth = ${JSON.stringify(route?.auth)}`,
);
assert(
  !Array.isArray(inject) || !inject.includes("connection"),
  "inject 不再依赖已删除的 connection 鉴权 API",
  `实际 inject = ${JSON.stringify(inject)}`,
);

if (!route || typeof route.handler !== "function") {
  console.error("\n路由未注册，后续断言无法进行。");
  process.exit(1);
}

// ---------------------------------------------------------------- 2. GET
console.log("\n[2] GET 配置");
let res = makeRes();
await route.handler(makeReq({ method: "GET", url: URL_CONFIG }), res);
let parsed = null;
try {
  parsed = JSON.parse(String(res.body));
} catch {
  /* 下面的断言会报出来 */
}
assert(res.statusCode === 200, "返回 200", `实际 ${res.statusCode}`);
assert(parsed?.ok === true, "响应体是合法配置 JSON", `实际：${String(res.body).slice(0, 120)}`);
assert(
  parsed?.result?.effective?.userDataDir === "E:/tmp/profile",
  "生效值取自传入配置",
  `实际：${parsed?.result?.effective?.userDataDir}`,
);

// ---------------------------------------------------------------- 3. POST
console.log("\n[3] POST 配置（期望走 settings.update）");
const writesBefore = writes.length;
res = makeRes();
await route.handler(
  makeReq({
    method: "POST",
    url: URL_CONFIG,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ screenshotDir: "E:/tmp/other-shots" }),
  }),
  res,
);
assert(res.statusCode === 200, "返回 200", `实际 ${res.statusCode}`);
assert(writes.length === writesBefore + 1, "发生了一次 settings.update", `实际 ${writes.length - writesBefore} 次`);
assert(
  writes[writes.length - 1]?.patch?.screenshotDir === "E:/tmp/other-shots",
  "写入内容正确",
  JSON.stringify(writes[writes.length - 1]?.patch),
);
assert(
  String(writes[writes.length - 1]?.entryId ?? "").length > 0,
  "写入时指定了 profile 条目 id",
  JSON.stringify(writes[writes.length - 1]?.entryId),
);

// ---------------------------------------------------------------- 3b. 生图开关
console.log("\n[3b] POST 生图开关（imageEnabled）");
const writesBeforeToggle = writes.length;
res = makeRes();
await route.handler(
  makeReq({
    method: "POST",
    url: URL_CONFIG,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ imageEnabled: true }),
  }),
  res,
);
assert(res.statusCode === 200, "imageEnabled=true 返回 200", `实际 ${res.statusCode}`);
assert(writes.length === writesBeforeToggle + 1, "发生了一次 settings.update", `实际 ${writes.length - writesBeforeToggle} 次`);
assert(
  writes[writes.length - 1]?.patch?.imageEnabled === true,
  "imageEnabled 以布尔值写入",
  JSON.stringify(writes[writes.length - 1]?.patch),
);

const writesBeforeBadToggle = writes.length;
res = makeRes();
await route.handler(
  makeReq({
    method: "POST",
    url: URL_CONFIG,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ imageEnabled: "yes" }),
  }),
  res,
);
assert(res.statusCode === 400, "非布尔 imageEnabled 被拒（400）", `实际 ${res.statusCode}`);
assert(writes.length === writesBeforeBadToggle, "被拒的请求不写配置", `实际写了 ${writes.length - writesBeforeBadToggle} 次`);

// ---------------------------------------------------------------- 4. 未知路径
console.log("\n[4] 未知路径");
res = makeRes();
await route.handler(makeReq({ method: "GET", url: "/chrome-debug/api/nope" }), res);
assert(res.statusCode === 404, "返回 404", `实际 ${res.statusCode}`);

// ---------------------------------------------------------------- 汇总
console.log("");
if (failed > 0) {
  console.error(`✗ ${failed} 项断言失败 —— 这条路由的准入声明或 handler 行为有问题`);
  process.exit(1);
}
// 空跑即失败：断言数为 0 时绝不能报「通过」
if (assertions === 0) {
  console.error("✗ 空跑：一条断言都没执行 —— 判为失败（不是通过）");
  process.exit(1);
}
console.log(`✓ 路由准入声明正确（required，且不依赖已删除的 requestRejection）handler 读写正常（${assertions} 项断言）`);
