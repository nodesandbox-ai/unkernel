#!/usr/bin/env node
// Publish a built package tarball of our fork to npm.
//
//   pnpm release [TARBALL] [--dry-run]
//
// The kernel is built elsewhere (kernel/build.sh needs the Linux toolchain), so
// this publishes the tarball that build produced (`npm pack`) instead of
// rebuilding: ./dist here may be older than the build that was tested.
// TARBALL defaults to ../unkernel-builds/<name>-<version>.tgz.
//
// Refuses when the tarball is missing, when its package.json is not this
// checkout's (name, version, upstream marker, exports...), when a file the
// exports name is not in it, or when the version is already on npm.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

const root = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const unknown = args.filter((a) => a.startsWith("-") && a !== "--dry-run");
const positional = args.filter((a) => !a.startsWith("-"));

function fail(message) {
	console.error(`release: ${message}`);
	process.exit(1);
}

if (unknown.length || positional.length > 1) fail("usage: pnpm release [TARBALL] [--dry-run]");

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const { name, version } = pkg;
if (!pkg.upstream?.commit) fail("package.json has no upstream.commit: record the upstream build this is based on");

const defaultTarball = path.resolve(root, "..", "unkernel-builds", `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`);
const tarball = positional[0] ? path.resolve(positional[0]) : defaultTarball;
if (!existsSync(tarball)) fail(`no tarball at ${tarball}`);

// The tarball is the checkout's package: same package.json, every exported file present.
const tar = (...a) => execFileSync("tar", a, { encoding: "utf8", maxBuffer: 64 << 20 });
let packed;
try {
	packed = JSON.parse(tar("-xzOf", tarball, "package/package.json"));
} catch (e) {
	fail(`cannot read package/package.json from ${tarball}: ${e.message}`);
}
if (!isDeepStrictEqual(packed, pkg)) {
	const keys = [...new Set([...Object.keys(pkg), ...Object.keys(packed)])].filter((k) => !isDeepStrictEqual(pkg[k], packed[k]));
	fail(`the tarball's package.json differs from this checkout's in: ${keys.join(", ")} ` +
		`(tarball is ${packed.name}@${packed.version}, checkout is ${name}@${version})`);
}

const files = new Set(tar("-tzf", tarball).split("\n").filter(Boolean));
const exported = [];
(function walk(v) {
	if (typeof v === "string") exported.push(v);
	else if (v && typeof v === "object") Object.values(v).forEach(walk);
})(pkg.exports);
const missing = [...new Set(exported)].filter((f) => !files.has(path.posix.join("package", f)));
if (missing.length) fail(`the tarball lacks exported files: ${missing.join(", ")}`);

// The version is not on npm yet. A package npm has never seen (E404) is fine.
const view = spawnSync("npm", ["view", `${name}@${version}`, "version", "--json"], { encoding: "utf8" });
if (view.status === 0) {
	if (view.stdout.trim()) fail(`${name}@${version} is already on npm: bump the version in package.json and pack again`);
} else if (!/E404/.test(view.stdout + view.stderr)) {
	fail(`could not ask npm whether ${name}@${version} exists:\n${(view.stderr || view.stdout).trim()}`);
}

const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");
console.log(`${dryRun ? "Checking" : "Publishing"} ${name}@${version}`);
console.log(`  tarball   ${tarball}`);
console.log(`  sha256    ${sha256}`);
console.log(`  upstream  ${pkg.upstream.name}@${pkg.upstream.version} ${pkg.upstream.commit}`);

const publish = spawnSync("npm", ["publish", tarball, "--access", "public", ...(dryRun ? ["--dry-run"] : [])], { stdio: "inherit" });
if (publish.status !== 0) fail(`npm publish exited with ${publish.status ?? publish.signal}`);
console.log(dryRun ? "Dry run passed; nothing was published." : `Published ${name}@${version}.`);
