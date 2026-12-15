/**
 * 生图开关 + 审批闸门自检（不启动 DSH、不启动 Chrome）。
 *
 *   node scripts/check-approval.mjs
 *
 * 用假 ctx 跑 apply()，验证：
 *   - 生图开关默认关闭：chrome_imagine_* 根本不注册，commit 被闸门拒；
 *   - 打开开关才注册三个生图工具；
 *   - 运行时切换（loader/volatile-update）能动态注册/注销；
 *   - 只对 chrome_imagine_commit 返回 ask，reason 带张数与目标目录；
 *   - 任务不存在时 deny；其他工具原样 next()。
 */
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../lib/index.js";
import { createJobId, manifestPath } from "../lib/imagine.js";

process.env.DSH_HOME = join(tmpdir(), "dsh-chrome-debug-approval-check-" + process.pid);
const HOME = process.env.DSH_HOME;

let assertions = 0;
const check = async (fn, label) => {
  assertions += 1;
  try {
    await fn();
    console.log(`  ✓ ${label}`);
  } catch (error) {
    console.error(`  ✗ ${label} —— ${error?.message ?? error}`);
    process.exitCode = 1;
  }
};

/** 最小假 ctx：记录已注册的工具名（register 返回真正的注销闭包），并保存事件监听。 */
function makeCtx() {
  const listeners = new Map();
  const registered = [];
  const ctx = {
    on(event, handler) {
      listeners.set(event, handler);
      return () => {};
    },
    effect(fn) {
      return fn();
    },
    tools: {
      register(spec) {
        registered.push(spec.name);
        return () => {
          const index = registered.indexOf(spec.name);
          if (index >= 0) registered.splice(index, 1);
        };
      },
    },
    webServer: { register: () => () => {} },
    settings: { async update() { return {}; } },
    workingDirectory: { get: () => "E:\\project" },
  };
  return { ctx, listeners, registered };
}

const jobId = createJobId();
const dir = join(HOME, "chrome-debug", "staging", jobId);
await mkdir(dir, { recursive: true });
await writeFile(manifestPath(jobId), JSON.stringify({
  version: 1,
  jobId,
  site: "gemini",
  status: "ready",
  targets: [{
    index: 0,
    prompt: "a red apple",
    status: "ok",
    images: [{ file: "gemini-01-1.png", mime: "image/png", width: 1376, height: 768, bytes: 100 }],
  }],
}, null, 2), "utf8");

console.log("生图开关 + 审批闸门自检\n");

// ---------------------------------------------------------------- 1. 默认关闭
const off = makeCtx();
apply(off.ctx, {});
await check(async () => {
  assert.equal(typeof off.listeners.get("tools/pre-execute"), "function", "apply() 注册了 tools/pre-execute 监听");
  assert(
    !off.registered.some((name) => name.startsWith("chrome_imagine_")),
    "开关默认关闭：chrome_imagine_* 不注册",
  );
  assert(off.registered.includes("chrome_status"), "其他工具照常注册");
}, "默认关闭：插件照常加载，但不注册生图工具");

await check(async () => {
  const decision = await off.listeners.get("tools/pre-execute")(
    { name: "chrome_imagine_commit", arguments: { jobId }, agent: { session: { header: { cwd: "E:\\project" } } } },
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /未启用/);
}, "关闭时 chrome_imagine_commit 直接被闸门拒绝");

// ---------------------------------------------------------------- 2. 打开开关
const on = makeCtx();
apply(on.ctx, { imageEnabled: true });
await check(async () => {
  for (const name of ["chrome_imagine_generate", "chrome_imagine_commit", "chrome_imagine_discard"]) {
    assert(on.registered.includes(name), `开关打开时注册了 ${name}`);
  }
}, "开关打开：三个 chrome_imagine_* 工具注册到位");

const preExecute = on.listeners.get("tools/pre-execute");

// ---------------------------------------------------------------- 3. 运行时切换
await check(async () => {
  const flag = { value: false };
  const dyn = makeCtx();
  apply(dyn.ctx, { imageEnabled: { get: () => flag.value } });
  assert(!dyn.registered.includes("chrome_imagine_generate"), "初始关闭时不注册");
  flag.value = true;
  dyn.listeners.get("loader/volatile-update")();
  assert(dyn.registered.includes("chrome_imagine_generate"), "打开后注册");
  assert(dyn.registered.includes("chrome_imagine_discard"), "三个工具都注册");
  flag.value = false;
  dyn.listeners.get("loader/volatile-update")();
  assert(!dyn.registered.includes("chrome_imagine_generate"), "关掉后注销");
  assert(dyn.registered.includes("chrome_status"), "其他工具不受影响");
}, "运行时切换：volatile 更新能动态注册/注销生图工具");

await check(async () => {
  const decision = await preExecute(
    { name: "chrome_imagine_commit", arguments: { jobId }, agent: { session: { header: { cwd: "E:\\project" } } } },
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "ask");
  assert.match(decision.reason, /1 张/);
  assert.match(decision.reason, /chrome-images/);
  assert.match(decision.reason, /E:\\project/);
  assert.equal(decision.displayReason.zh, decision.reason);
}, "commit 任务返回 ask，reason 带张数与目标目录");

await check(async () => {
  const decision = await preExecute(
    { name: "chrome_imagine_commit", arguments: { jobId: "no-such-job-1234" }, agent: { session: { header: { cwd: "E:\\project" } } } },
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /找不到|不能确认/);
}, "不存在的任务直接 deny，不弹审批卡");

await check(async () => {
  const decision = await preExecute(
    { name: "chrome_status", arguments: {}, agent: { session: { header: { cwd: "E:\\project" } } } },
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "allow");
}, "其他工具原样交给 next()");

await check(async () => {
  const decision = await preExecute(
    { name: "chrome_imagine_commit", arguments: { jobId }, agent: { session: { header: { cwd: "E:\\project" } } } },
    async () => ({ kind: "allow" }),
  );
  assert.match(decision.reason, /拒绝会保留暂存/);
}, "reason 说明拒绝的后果");

await rm(join(HOME, "chrome-debug"), { recursive: true, force: true });

if (assertions === 0) {
  console.error("✗ 空跑：一项检查都没执行");
  process.exit(1);
}
if (process.exitCode) {
  console.error(`✗ 有断言失败（共 ${assertions} 项）`);
  process.exit(process.exitCode);
}
console.log(`✓ 审批闸门自检通过（${assertions} 项断言）`);
