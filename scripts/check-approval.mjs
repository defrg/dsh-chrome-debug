/**
 * 审批闸门自检（不启动 DSH、不启动 Chrome）。
 *
 *   node scripts/check-approval.mjs
 *
 * 用假 ctx 跑 apply()，拿到 tools/pre-execute 监听，验证：
 *   - 只对 chrome_imagine_commit 返回 ask；
 *   - reason 里带张数与目标目录；
 *   - 任务不存在时 deny；
 *   - 其他工具原样 next()。
 */
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { apply } from "../lib/index.js";
import { createJobId, manifestPath } from "../lib/imagine.js";

process.env.DSH_HOME = "E:\\project\\.dsh-tmp\\approval-check-home";
const HOME = process.env.DSH_HOME;

const listeners = new Map();
const disposers = [];
const ctx = {
  on(event, handler) {
    listeners.set(event, handler);
    return () => {};
  },
  effect(fn) {
    const dispose = fn();
    if (typeof dispose === "function") disposers.push(dispose);
    return dispose;
  },
  tools: {
    register() {
      return () => {};
    },
  },
  webServer: {
    register() {
      return () => {};
    },
  },
  settings: {
    async update() {
      return {};
    },
  },
  connection: {
    requestRejection() {
      return undefined;
    },
  },
  workingDirectory: {
    get() {
      return "E:\\project";
    },
  },
};

apply(ctx, {});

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

const preExecute = listeners.get("tools/pre-execute");
assert(typeof preExecute === "function", "apply() 注册了 tools/pre-execute 监听");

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

console.log("审批闸门自检\n");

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
