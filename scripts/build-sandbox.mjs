#!/usr/bin/env node
// Build the package in a Vercel Sandbox and bring the tarball back.
//
//   pnpm build:sandbox [--snapshot ID] [--keep] [--dry-run]
//
// The kernel needs Zig, LLVM with a patched wasm-ld and the kernel tree, which
// a snapshot holds ready (see SNAPSHOT). This builds the commit at HEAD there:
// emulator tests, kernel, base, the guest's own test (kwtest) three ways, the
// SDK's typecheck and API test, the package, `npm pack`. The tarball lands in
// ../unkernel-builds/, where `pnpm release` looks for it, with the Alpine
// image beside it.
//
// A sandbox is billed while it runs; this one is stopped at the end, pass or
// fail (--keep leaves it up to look around). --dry-run stops before creating
// one and prints the script it would run.
//
// Needs the `sandbox` CLI, logged in (`sandbox login`) to the team that owns
// the snapshot.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

/** Toolchain and a built tree under ~/unkernel, PATH in ~/env.sh. Snapshots expire: `sandbox snapshots ls`. */
const SNAPSHOT = "snap_Aktlbfglx85P1tORU80QCjbediyN";
const HOME = "/home/vercel-sandbox";
const SANDBOX_TIMEOUT = "2h";
const DEADLINE_MS = 100 * 60_000; // the whole remote build
const POLL_MS = 20_000;

const root = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const known = new Set(["--snapshot", "--keep", "--dry-run"]);
const stray = args.filter((a, i) => !known.has(a) && args[i - 1] !== "--snapshot");
const snapshot = option("--snapshot") ?? process.env.UNKERNEL_BUILD_SNAPSHOT ?? SNAPSHOT;
const keep = flag("--keep");
const dryRun = flag("--dry-run");

let sandboxId;
function stop() {
	if (!sandboxId || keep) return;
	const id = sandboxId;
	sandboxId = undefined;
	const r = spawnSync("sandbox", ["stop", id], { encoding: "utf8", timeout: 120_000 });
	console.log(r.status === 0 ? `Stopped sandbox ${id}.` : `Could not stop sandbox ${id}: stop it with \`sandbox stop ${id}\`.`);
}
function fail(message) {
	console.error(`build:sandbox: ${message}`);
	stop();
	if (sandboxId && keep) console.error(`Sandbox ${sandboxId} is still running (--keep): \`sandbox stop ${sandboxId}\` when done.`);
	process.exit(1);
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => fail(`interrupted (${sig})`));

if (stray.length || (flag("--snapshot") && !option("--snapshot"))) fail("usage: pnpm build:sandbox [--snapshot ID] [--keep] [--dry-run]");

/** Run a local command; its stdout. Fails the build on a non-zero exit or the timeout. */
function run(cmd, cmdArgs, { timeout = 120_000, what = `${cmd} ${cmdArgs.join(" ")}` } = {}) {
	const r = spawnSync(cmd, cmdArgs, { encoding: "utf8", timeout, maxBuffer: 64 << 20 });
	if (r.error?.code === "ENOENT") fail(`\`${cmd}\` is not installed`);
	if (r.error) fail(`${what}: ${r.error.message}`);
	if (r.status !== 0) fail(`${what} exited with ${r.status}:\n${(r.stderr || r.stdout).trim()}`);
	return r.stdout;
}
const git = (...a) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();
const remote = (script, opts) => run("sandbox", ["exec", sandboxId, "--", "bash", "-lc", script], opts);

// What is built is a commit, so the tarball can be traced to one.
const dirty = git("status", "--porcelain", "--untracked-files=no");
if (dirty) fail(`uncommitted changes to tracked files; commit them first, the build is of HEAD:\n${dirty}`);
const commit = git("rev-parse", "HEAD");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const tgzName = `${pkg.name.replace(/^@/, "").replace("/", "-")}-${pkg.version}.tgz`;
const outDir = path.resolve(root, "..", "unkernel-builds");
const tarball = path.join(outDir, tgzName);
const image = path.join(outDir, `alpine-${pkg.version}.erofs`);

// Each step logs to ~/log-NAME.txt; ~/build-progress.txt has one line as a step starts and one as it ends.
const kwtest = (name, extra = "", cmdline = "") =>
	`step ${name} bash -c 'timeout 900 node js/cli.ts ${extra} --append "console=hvc0 rdinit=/usr/bin/kwtest${cmdline}" | tee /dev/stderr | grep -q "kwtest: 0 failure(s)"'`;
const buildScript = `#!/bin/bash
. ~/env.sh
cd ~/unkernel || { echo "BUILD-FAILED cd"; exit 1; }
step() {
	local n=$1; shift
	echo "=== START $n $(date +%T)"
	( "$@" ) > ~/log-$n.txt 2>&1
	local rc=$?
	echo "=== END $n exit=$rc $(date +%T)"
	[ $rc -eq 0 ] || { echo "BUILD-FAILED $n"; exit 1; }
}
checkout() { git fetch -q /tmp/src.bundle HEAD && git checkout -q -f --detach FETCH_HEAD && [ "$(git rev-parse HEAD)" = "${commit}" ]; }
step checkout checkout
step zigtest timeout 1200 zig build test
step kernel env KW_SMP=0 JOBS=8 timeout 2400 kernel/build.sh kernel
step base env KW_SMP=0 JOBS=8 timeout 1200 kernel/build.sh base
${kwtest("kwtest-jit")}
${kwtest("kwtest-nojit", "--no-jit")}
${kwtest("kwtest-armv8", "", " kw.isa=armv8")}
step typecheck timeout 600 pnpm typecheck
step testapi timeout 1500 pnpm test:api
step pnpmbuild timeout 900 pnpm build
step pack npm pack
[ -f "${tgzName}" ] || { echo "BUILD-FAILED pack (no ${tgzName})"; exit 1; }
echo BUILD-OK
`;

const tmp = mkdtempSync(path.join(os.tmpdir(), "unkernel-build-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const bundle = path.join(tmp, "src.bundle");
const scriptFile = path.join(tmp, "build.sh");
writeFileSync(scriptFile, buildScript);
run("git", ["-C", root, "bundle", "create", bundle, "HEAD"], { what: "git bundle" });

console.log(`Building ${pkg.name}@${pkg.version} at ${commit.slice(0, 12)} from snapshot ${snapshot}`);
if (dryRun) {
	console.log(`\nDry run: no sandbox created. It would run:\n\n${buildScript}`);
	console.log(`and bring back ${tarball}`);
	process.exit(0);
}

const created = run("sandbox", ["create", "--snapshot", snapshot, "--vcpus", "8", "--timeout", SANDBOX_TIMEOUT], { timeout: 300_000, what: "sandbox create" });
sandboxId = /sbx_[A-Za-z0-9]+/.exec(created)?.[0];
if (!sandboxId) fail(`sandbox create did not print a sandbox id:\n${created.trim()}`);
console.log(`Sandbox ${sandboxId} (billed until stopped)`);

run("sandbox", ["cp", bundle, `${sandboxId}:/tmp/src.bundle`], { timeout: 300_000, what: "copying the source in" });
run("sandbox", ["cp", scriptFile, `${sandboxId}:/tmp/build.sh`], { what: "copying the build script in" });
remote("chmod +x /tmp/build.sh; nohup /tmp/build.sh > ~/build-progress.txt 2>&1 & echo started");

// Follow the progress file until the build says how it ended.
const started = Date.now();
let shown = 0;
let outcome;
while (!outcome) {
	if (Date.now() - started > DEADLINE_MS) fail(`the build did not finish in ${DEADLINE_MS / 60_000} minutes`);
	await new Promise((r) => setTimeout(r, POLL_MS));
	const lines = remote("cat ~/build-progress.txt 2>/dev/null || true").split("\n").filter(Boolean);
	for (const line of lines.slice(shown)) console.log(`  ${line}`);
	shown = lines.length;
	outcome = lines.find((l) => l === "BUILD-OK" || l.startsWith("BUILD-FAILED"));
}
if (outcome !== "BUILD-OK") {
	const step = outcome.split(" ")[1];
	const log = spawnSync("sandbox", ["exec", sandboxId, "--", "bash", "-lc", `tail -n 60 ~/log-${step}.txt`], { encoding: "utf8", timeout: 120_000 });
	fail(`step "${step}" failed. The end of its log:\n${(log.stdout || "").trimEnd()}`);
}

mkdirSync(outDir, { recursive: true });
run("sandbox", ["cp", `${sandboxId}:${HOME}/unkernel/${tgzName}`, tarball], { timeout: 300_000, what: "copying the tarball out" });
run("sandbox", ["cp", `${sandboxId}:${HOME}/unkernel/vendor/build/distro/alpine.erofs`, image], { timeout: 300_000, what: "copying the Alpine image out" });
stop();

// The tarball is this checkout's package.
const packed = JSON.parse(run("tar", ["-xzOf", tarball, "package/package.json"]));
if (!isDeepStrictEqual(packed, pkg)) fail(`the tarball's package.json is not this checkout's (${packed.name}@${packed.version})`);

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
console.log(`\nBuilt ${pkg.name}@${pkg.version} at ${commit.slice(0, 12)} in ${Math.round((Date.now() - started) / 60_000)} min`);
console.log(`  tarball  ${tarball}\n           sha256 ${sha256(tarball)}`);
console.log(`  image    ${image}\n           sha256 ${sha256(image)}`);
console.log("Test it, then publish with `pnpm release`.");
