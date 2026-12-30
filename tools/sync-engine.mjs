#!/usr/bin/env node
// Copies the planning engine from an IPAM Planner checkout into engine/, unchanged, and records
// where it came from in engine/VERSION (the source commit and a SHA-256 per file).
//
//   node tools/sync-engine.mjs <path to ipam-planner>   copy, then write engine/VERSION
//   node tools/sync-engine.mjs --check                  fail if a copied file was edited here
//
// The engine is not edited in this repo: fix it in IPAM Planner, then sync. --check runs in
// `npm test`, so a hand edit fails CI.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const ENGINE_FILES = ["plan.js", "share.js", "export.js", "entry.js", "templates.js"];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const engine = join(root, "engine");
const versionFile = join(engine, "VERSION");
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Every engine file whose content no longer matches engine/VERSION. Empty when all match. */
export function changedFiles() {
  if (!existsSync(versionFile)) return ["engine/VERSION is missing"];
  const recorded = Object.fromEntries(
    readFileSync(versionFile, "utf8").split("\n").filter((l) => /^[0-9a-f]{64}  /.test(l)).map((l) => [l.slice(66), l.slice(0, 64)]),
  );
  return ENGINE_FILES.filter((f) => !existsSync(join(engine, f)) || recorded[f] !== sha(join(engine, f)));
}

function sync(source) {
  const from = join(source, "site", "js");
  for (const f of ENGINE_FILES) if (!existsSync(join(from, f))) throw new Error(`${join(from, f)} not found`);
  const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
  const commit = git("rev-parse", "HEAD");
  const dirty = git("status", "--porcelain", "--", "site/js") !== "";
  for (const f of ENGINE_FILES) copyFileSync(join(from, f), join(engine, f));
  const lines = [
    `IPAM Planner engine, copied by tools/sync-engine.mjs. Do not edit these files here.`,
    `source commit: ${commit}${dirty ? " (with uncommitted changes in site/js)" : ""}`,
    "",
    ...ENGINE_FILES.map((f) => `${sha(join(engine, f))}  ${f}`),
    "",
  ];
  writeFileSync(versionFile, lines.join("\n"));
  console.log(`Copied ${ENGINE_FILES.length} files from ${commit.slice(0, 7)}${dirty ? " (dirty)" : ""}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = process.argv[2];
  if (arg === "--check") {
    const bad = changedFiles();
    if (bad.length) {
      console.error(`engine/ does not match engine/VERSION: ${bad.join(", ")}. Fix the engine in IPAM Planner and sync.`);
      process.exit(1);
    }
    console.log("engine/ matches engine/VERSION");
  } else if (arg) sync(arg);
  else {
    console.error("Usage: node tools/sync-engine.mjs <path to ipam-planner> | --check");
    process.exit(2);
  }
}
