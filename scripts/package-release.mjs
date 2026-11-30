#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { join, resolve } from "node:path";
import { root, currentRelease } from "./check-release.mjs";

const args = process.argv.slice(2);
assert(args.length === 2 && args[0] === "--tag", "usage: node scripts/package-release.mjs --tag vX.Y.Z");
const info = currentRelease(args[1]);
assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim(), "", "package the clean, checked tag only");
const out = resolve(root, "release-artifacts");
mkdirSync(out, { recursive: true });
const name = `bili-context-patch-${info.version}.zip`, zip = join(out, name);
execFileSync("git", ["archive", "--format=zip", "--prefix=bili-context-patch/", "-o", zip, "HEAD"], { cwd: root, stdio: "inherit" });
const tar = execFileSync("git", ["archive", "--format=tar", "--prefix=package/", "HEAD"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const tgz = gzipSync(tar, { level: 9 });
writeFileSync(join(out, info.marketAsset), tgz);
const archivedManifest = JSON.parse(execFileSync("tar", ["-xOf", "-", "package/package.json"], { input: tar, encoding: "utf8" }));
assert.equal(archivedManifest.name, "bili-context-patch");
assert.equal(archivedManifest.version, info.version);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const checksums = `${hash(readFileSync(zip))}  ${name}\n${hash(tgz)}  ${info.marketAsset}\n`;
writeFileSync(join(out, "SHA256SUMS"), checksums);
writeFileSync(join(out, "release-notes.md"), info.notes + "\n");
console.log(checksums.trimEnd());
