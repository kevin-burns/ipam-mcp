// The Terraform exports from render_plan must work in real code as they come. For each template
// and each Terraform format this writes a throwaway module that reads the export, then runs
// `plan` with OpenTofu (or Terraform). No provider and no state: only parsing and expressions.
// Skipped when neither binary is installed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/server.js";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { TEMPLATES } from "../engine/templates.js";

const which = (bin) => { try { execFileSync(bin, ["version"], { stdio: "ignore" }); return bin; } catch { return null; } };
const tf = which("tofu") ?? which("terraform");

// Every CIDR anywhere in the export must parse: cidrhost() fails on anything else.
const CHECK = `
locals {
  cidrs = regexall("\\"([0-9a-fA-F:.]+/[0-9]+)\\"", file("\${path.module}/export.txt"))
}
output "cidr_count" { value = length(local.cidrs) }
output "all_valid"  { value = alltrue([for c in local.cidrs : can(cidrhost(c[0], 0))]) }
`;

function run(dir, args) {
  return execFileSync(tf, ["-chdir=" + dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TF_IN_AUTOMATION: "1", TF_CLI_ARGS: "-no-color" } });
}

test("tfvars, hcl and flat exports plan cleanly in OpenTofu or Terraform", { skip: !tf && "neither tofu nor terraform is installed" }, async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(a);
  const client = new Client({ name: "tf-test", version: "0.0.0" });
  await client.connect(b);
  try {
    for (const key of Object.keys(TEMPLATES)) {
      for (const format of ["tfvars", "flat", "hcl"]) {
        const r = await client.callTool({ name: "render_plan", arguments: { config: structuredClone(TEMPLATES[key].config), format } });
        assert.ok(!r.isError, `${key}/${format}: ${r.content[0].text}`);
        const text = JSON.parse(r.content.at(-1).text).text;
        const dir = mkdtempSync(join(tmpdir(), "ipam-mcp-tf-"));
        try {
          writeFileSync(join(dir, "export.txt"), text);
          if (format === "hcl") writeFileSync(join(dir, "ip_plan.tf"), text);
          else {
            const names = [...text.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map((m) => m[1]);
            writeFileSync(join(dir, "variables.tf"), names.map((n) => `variable "${n}" { type = any }\noutput "${n}" { value = var.${n} }\n`).join(""));
            writeFileSync(join(dir, "plan.auto.tfvars"), text);
          }
          writeFileSync(join(dir, "check.tf"), CHECK);
          run(dir, ["init", "-input=false", "-backend=false"]);
          const out = run(dir, ["plan", "-input=false", "-refresh=false"]);
          assert.match(out, /all_valid\s+=\s+true/, `${key}/${format}:\n${out}`);
          assert.doesNotMatch(out, /cidr_count\s+=\s+0\b/, `${key}/${format}: no CIDRs found`);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  } finally {
    await client.close();
  }
});
