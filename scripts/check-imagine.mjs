/**
 * 生图适配层自检（不启动 Chrome、不消耗配额）。
 *
 *   node scripts/check-imagine.mjs
 *
 * 覆盖：jobId 形态、输出子目录与越界校验、Grok 张数吸附、配置夹取、摘要统计。
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
  IMAGE_DEFAULTS,
  createJobId,
  resolveImageConfig,
  resolveOutputDir,
  sanitizeSubdir,
  summarizeJob,
} from "../lib/imagine.js";

let assertions = 0;
const check = (fn, label) => {
  assertions += 1;
  try {
    fn();
    console.log(`  ✓ ${label}`);
  } catch (error) {
    console.error(`  ✗ ${label} —— ${error?.message ?? error}`);
    process.exitCode = 1;
  }
};

console.log("生图适配层自检\n");

check(() => assert.match(createJobId(), /^[A-Za-z0-9_-]{10,64}$/), "jobId 只含安全字符");
check(() => assert.notEqual(createJobId(), createJobId()), "两次 jobId 不同");

check(() => assert.equal(sanitizeSubdir(""), IMAGE_DEFAULTS.imageOutputSubdir), "空子目录回退默认值");
check(() => assert.equal(sanitizeSubdir("a/b"), "a/b"), "允许嵌套相对子目录");
check(() => assert.equal(sanitizeSubdir("a\\b"), "a/b"), "反斜杠归一化");
check(() => assert.throws(() => sanitizeSubdir(".."), /相对路径|不能包含/), "拒绝 ..");
check(() => assert.throws(() => sanitizeSubdir("a/../b"), /相对路径|不能包含/), "拒绝 a/../b");
check(() => assert.throws(() => sanitizeSubdir("C:\\temp"), /相对路径|不能包含/), "拒绝盘符绝对路径");
check(() => assert.throws(() => sanitizeSubdir("/tmp"), /相对路径|不能包含/), "拒绝 POSIX 绝对路径");

const jobId = createJobId();
const out = resolveOutputDir("E:\\project", "chrome-images", jobId);
check(() => assert.equal(out, resolve("E:\\project", "chrome-images", jobId)), "输出目录落在工作区内");
check(() => assert.throws(() => resolveOutputDir("E:\\project", "..", jobId), /相对路径|不能包含/), "输出目录拒绝越界");
check(() => assert.throws(() => resolveOutputDir("", "chrome-images", jobId), /工作区/), "空 cwd 被拒绝");

check(() => {
  const cfg = resolveImageConfig({ imageGrokCount: 3 });
  assert.equal(cfg.imageGrokCount, 4);
}, "Grok 张数向上吸附到 4");
check(() => {
  const cfg = resolveImageConfig({ imageGrokCount: 99, imageConcurrency: 99 });
  assert.equal(cfg.imageGrokCount, 12);
  assert.equal(cfg.imageConcurrency, 4);
}, "Grok 张数与并发被夹取");

check(() => {
  const summary = summarizeJob({
    jobId: "20261202-190930-ab12",
    site: "grok",
    targets: [
      { index: 0, prompt: "a", status: "ok", images: [{ file: "grok-01-1.jpg", mime: "image/jpeg", width: 768, height: 1152, bytes: 100 }] },
      { index: 1, prompt: "b", status: "failed", error: "bad", images: [] },
    ],
  });
  assert.equal(summary.targetCount, 2);
  assert.equal(summary.okCount, 1);
  assert.equal(summary.failedCount, 1);
  assert.equal(summary.totalImages, 1);
  assert.equal(summary.totalBytes, 100);
}, "摘要统计成功/失败/字节数");

if (assertions === 0) {
  console.error("✗ 空跑：一项检查都没执行");
  process.exit(1);
}
if (process.exitCode) {
  console.error(`✗ 有断言失败（共 ${assertions} 项）`);
  process.exit(process.exitCode);
}
console.log(`✓ 生图适配层自检通过（${assertions} 项断言）`);
