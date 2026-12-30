// Exports: turn a plan from buildPlan() into text. Pure — no DOM, no clock unless asked.
// Each format function takes the plan and returns a string. Strings are always escaped for
// the target format; names are never trusted to be identifier-safe.

import { flatten, formatAddress, usableAddresses } from "./plan.js";

export const FORMATS = {
  json: { label: "ip-plan JSON", file: "ip-plan.json", mime: "application/json" },
  tfvars: { label: "tfvars", file: "ip-plan.auto.tfvars", mime: "text/plain" },
  hcl: { label: "HCL locals", file: "ip-plan.tf", mime: "text/plain" },
  yaml: { label: "YAML", file: "ip-plan.yaml", mime: "text/yaml" },
  csv: { label: "CSV", file: "ip-plan.csv", mime: "text/csv" },
  flat: { label: "Terraform flat maps", file: "ip-plan-flat.auto.tfvars", mime: "text/plain" },
  txt: { label: "Text", file: "ip-plan.txt", mime: "text/plain" },
  netbox: { label: "NetBox CSV", file: "netbox-prefixes.csv", mime: "text/csv" },
  stackit: { label: "STACKIT connectivity", file: "stackit-connectivity.hcl", mime: "text/plain", clouds: ["stackit"] },
};

/** The formats that make sense for a cloud, in display order. */
export const formatsFor = (cloud) => Object.keys(FORMATS).filter((f) => !FORMATS[f].clouds || FORMATS[f].clouds.includes(cloud));

/* ---------- JSON (ip-plan v1) ---------- */

function blockToJson(b) {
  const out = { name: b.name, kind: b.kind, cidr: b.cidr };
  if (b.comment) out.comment = b.comment;
  if (b.role) out.role = b.role;
  if (b.pinned) out.pinned = true;
  if (b.area) out.area = b.area;
  if (b.limits) out.limits = { ...b.limits };
  if (b.kind === "reserved" || b.kind === "growth") out.reserved = true;
  out.children = b.children.map(blockToJson);
  return out;
}

/** The ip-plan v1 document as an object. `generatedAt` only when a date is passed in. */
export function planDocument(plan, { generatedAt } = {}) {
  const doc = { format: "ip-plan", version: 1, cloud: plan.cloud };
  if (generatedAt) doc.generatedAt = generatedAt;
  doc.supernets = [...plan.supernets];
  doc.existing = plan.existing.map((e) => ({ cidr: e.cidr, ...(e.label ? { label: e.label } : {}) }));
  doc.regions = plan.regions.map(blockToJson);
  return doc;
}

export const toJson = (plan, opts) => JSON.stringify(planDocument(plan, opts), null, 2) + "\n";

/* ---------- HCL / tfvars ---------- */

/**
 * A quoted HCL string. Escapes backslash and quote, the two template openers `${` and `%{`
 * (doubled, which is HCL's literal form), newlines and every other control character.
 */
export function hclString(s) {
  let out = "";
  const str = String(s);
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const code = ch.charCodeAt(0);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if ((ch === "$" || ch === "%") && str[i + 1] === "{") out += ch + ch;
    else if (code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029)
      out += "\\u" + code.toString(16).padStart(4, "0");
    else out += ch;
  }
  return '"' + out + '"';
}

/** Object keys: bare when the name is already an HCL identifier, quoted otherwise. */
export function hclKey(name) {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) ? name : hclString(name);
}

function hclBlocks(blocks, pad) {
  if (!blocks.length) return "{}";
  const lines = ["{"];
  // Growth slots have generated names that can repeat across levels but never within one.
  for (const b of blocks) {
    lines.push(`${pad}  ${hclKey(b.name)} = {`);
    lines.push(`${pad}    cidr     = ${hclString(b.cidr)}`);
    lines.push(`${pad}    kind     = ${hclString(b.kind)}`);
    if (b.comment) lines.push(`${pad}    comment  = ${hclString(b.comment)}`);
    lines.push(`${pad}    children = ${hclBlocks(b.children, pad + "    ")}`);
    lines.push(`${pad}  }`);
  }
  lines.push(pad + "}");
  return lines.join("\n");
}

function hclExisting(plan) {
  return (
    "[" +
    plan.existing
      .map((e) => `{ cidr = ${hclString(e.cidr)}${e.label ? `, label = ${hclString(e.label)}` : ""} }`)
      .join(", ") +
    "]"
  );
}

export function toTfvars(plan) {
  return [
    "# ip-plan v1, written by IPAM Planner",
    `cloud     = ${hclString(plan.cloud)}`,
    `supernets = [${plan.supernets.map(hclString).join(", ")}]`,
    `existing  = ${hclExisting(plan)}`,
    "",
    `regions = ${hclBlocks(plan.regions, "")}`,
    "",
  ].join("\n");
}

export function toHcl(plan) {
  return [
    "# ip-plan v1, written by IPAM Planner",
    "locals {",
    `  ip_plan_cloud     = ${hclString(plan.cloud)}`,
    `  ip_plan_supernets = [${plan.supernets.map(hclString).join(", ")}]`,
    `  ip_plan_regions = ${hclBlocks(plan.regions, "  ")}`,
    "}",
    "",
  ].join("\n");
}

/* ---------- flat maps for for_each ---------- */

/** Every block with its path ("region/hub/subnet"), parent path and depth, parents first. */
export function pathed(plan) {
  const out = [];
  (function walk(list, parent) {
    for (const b of list) {
      const path = parent ? `${parent}/${b.name}` : b.name;
      out.push({ path, parent, block: b });
      walk(b.children, path);
    }
  })(plan.regions, null);
  return out;
}

/**
 * Flat maps keyed by path, ready for for_each: ip_plan_subnets (path → CIDR, subnets only) and
 * ip_plan_blocks (path → { cidr, kind, name, parent }), growth slots left out.
 */
export function toFlat(plan) {
  const rows = pathed(plan).filter((r) => r.block.kind !== "growth");
  const subnets = rows.filter((r) => r.block.kind === "subnet");
  const w = Math.max(0, ...subnets.map((r) => hclString(r.path).length));
  const L = [
    "# ip-plan v1 as flat maps, written by IPAM Planner. Keys are paths: names joined by \"/\".",
    "# for_each over ip_plan_subnets for subnets; ip_plan_blocks holds every level with its parent.",
    `ip_plan_cloud = ${hclString(plan.cloud)}`,
    "",
    subnets.length ? "ip_plan_subnets = {" : "ip_plan_subnets = {}",
  ];
  for (const r of subnets) L.push(`  ${hclString(r.path).padEnd(w)} = ${hclString(r.block.cidr)}`);
  if (subnets.length) L.push("}");
  L.push("", rows.length ? "ip_plan_blocks = {" : "ip_plan_blocks = {}");
  for (const r of rows) {
    const b = r.block;
    L.push(`  ${hclString(r.path)} = { cidr = ${hclString(b.cidr)}, kind = ${hclString(b.kind)}, name = ${hclString(b.name)}, parent = ${r.parent == null ? "null" : hclString(r.parent)} }`);
  }
  if (rows.length) L.push("}");
  return L.join("\n") + "\n";
}

/* ---------- YAML ---------- */

// JSON strings are valid YAML double-quoted scalars, so every string goes through JSON.stringify.
const y = (s) => JSON.stringify(String(s));

function yamlBlocks(blocks, pad, lines) {
  for (const b of blocks) {
    lines.push(`${pad}- name: ${y(b.name)}`);
    lines.push(`${pad}  kind: ${y(b.kind)}`);
    lines.push(`${pad}  cidr: ${y(b.cidr)}`);
    if (b.comment) lines.push(`${pad}  comment: ${y(b.comment)}`);
    if (b.children.length) {
      lines.push(`${pad}  children:`);
      yamlBlocks(b.children, pad + "    ", lines);
    } else lines.push(`${pad}  children: []`);
  }
}

export function toYaml(plan) {
  const lines = [
    "# ip-plan v1, written by IPAM Planner",
    'format: "ip-plan"',
    "version: 1",
    `cloud: ${y(plan.cloud)}`,
    plan.supernets.length ? "supernets:" : "supernets: []",
    ...plan.supernets.map((s) => `  - ${y(s)}`),
  ];
  if (plan.existing.length) {
    lines.push("existing:");
    for (const e of plan.existing) {
      lines.push(`  - cidr: ${y(e.cidr)}`);
      if (e.label) lines.push(`    label: ${y(e.label)}`);
    }
  } else lines.push("existing: []");
  if (plan.regions.length) {
    lines.push("regions:");
    yamlBlocks(plan.regions, "  ", lines);
  } else lines.push("regions: []");
  return lines.join("\n") + "\n";
}

/* ---------- NetBox ---------- */

// NetBox's prefix import (IPAM > Prefixes > Import). Prefixes have no name there, so the block
// name goes in Description; NetBox works out the hierarchy itself from containment. Only
// prefix and status are required, and scope, VRF and role must already exist in NetBox, so
// they are left out. Verified against NetBox 4.7.7 (docs/netbox-integration.md).
const NETBOX_STATUS = { subnet: "active", transfer: "active", reserved: "reserved", growth: "reserved" };

export function toNetbox(plan) {
  const rows = flatten(plan.regions).map((b) =>
    [b.cidr, NETBOX_STATUS[b.kind] ?? "container", b.name, b.comment].map(csvCell).join(","));
  return [["prefix", "status", "description", "comments"].join(","), ...rows].join("\r\n") + "\r\n";
}

/* ---------- CSV and text ---------- */

// A cell that starts with = + - @ (or a tab/CR) is read as a formula by spreadsheet apps, so it
// gets a leading '. A value that already starts with ' before such a character gets one more, so
// the importer can drop exactly one (unguardCell in entry.js) and every value survives a round trip.
const csvCell = (v) => {
  let s = String(v ?? "");
  if (/^'*[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
};

export function toCsv(plan) {
  const head = ["depth", "kind", "name", "cidr", "first", "last", "addresses", "usable", "comment"];
  const rows = flatten(plan.regions).map((b) =>
    [
      b.depth,
      b.kind,
      b.name,
      b.cidr,
      formatAddress(b.start, plan.family),
      formatAddress(b.end, plan.family),
      (b.end - b.start + 1n).toString(),
      b.kind === "subnet" ? usableAddresses(b, plan.reserved).toString() : "",
      b.comment,
    ]
      .map(csvCell)
      .join(","),
  );
  return [head.map(csvCell).join(","), ...rows].join("\r\n") + "\r\n";
}

export function toText(plan) {
  const blocks = flatten(plan.regions);
  const width = Math.max(20, ...blocks.map((b) => b.cidr.length + b.depth * 2 + 2));
  const lines = [`IP plan (${plan.cloud}), supernets ${plan.supernets.join(", ")}`, ""];
  for (const b of blocks) {
    const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, " ");
    const left = ("  ".repeat(b.depth) + b.cidr).padEnd(width);
    lines.push(`${left}${b.kind.padEnd(12)}${clean(b.name)}${b.comment ? `  (${clean(b.comment)})` : ""}`);
  }
  return lines.join("\n") + "\n";
}

/* ---------- STACKIT ---------- */

function findRole(block, role) {
  for (const c of block.children) {
    if (c.role === role) return c;
    const deep = findRole(c, role);
    if (deep) return deep;
  }
  return null;
}

/**
 * The network_areas and firewalls maps of stackit-landing-zone's `connectivity` variable, in
 * the shape of src/config/hub-and-spoke-prod-nonprod-firewall.tfvars. Only the address fields:
 * naming_pattern and each firewall's zone, flavor and name are not part of an IP plan.
 */
export function toStackit(plan) {
  if (plan.cloud !== "stackit") throw new Error("The STACKIT export needs a plan made for STACKIT");
  const areas = plan.regions.filter((b) => b.kind === "region");
  const transfer = new Map(plan.regions.filter((b) => b.kind === "transfer").map((t) => [t.area, t]));
  const L = [
    "# STACKIT network areas and firewall ranges, written by IPAM Planner.",
    "# Paste inside `connectivity = { ... }` of a stackit-landing-zone tfvars file, next to",
    "# naming_pattern. Add each firewall's zone, flavor and name: they are not part of an IP plan.",
    "network_areas = {",
  ];
  for (const a of areas) {
    const t = transfer.get(a.name);
    L.push(`  ${hclKey(a.name)} = {`);
    L.push(`    name                  = ${hclString(a.name)}`);
    L.push(`    ranges                = [${hclString(a.cidr)}]`);
    L.push(`    transfer_network      = ${t ? hclString(t.cidr) : "null # no transfer network planned"}`);
    L.push(`    max_prefix_length     = ${a.limits.max}`);
    L.push(`    min_prefix_length     = ${a.limits.min}`);
    L.push(`    default_prefix_length = ${a.limits.default}`);
    L.push("  }");
  }
  L.push("}", "");
  const fws = areas
    .map((a) => ({ a, lan: findRole(a, "firewall-lan"), wan: findRole(a, "firewall-wan") }))
    .filter((f) => f.lan && f.wan);
  if (fws.length) {
    L.push("firewalls = {");
    for (const { a, lan, wan } of fws) {
      L.push(`  ${hclKey(a.name)} = {`);
      L.push(`    lan_network_range = ${hclString(lan.cidr)}`);
      L.push(`    wan_network_range = ${hclString(wan.cidr)}`);
      L.push("  }");
    }
    L.push("}");
  } else L.push("firewalls = {}");
  return L.join("\n") + "\n";
}

export function render(format, plan, opts) {
  switch (format) {
    case "json": return toJson(plan, opts);
    case "tfvars": return toTfvars(plan);
    case "hcl": return toHcl(plan);
    case "yaml": return toYaml(plan);
    case "csv": return toCsv(plan);
    case "txt": return toText(plan);
    case "netbox": return toNetbox(plan);
    case "flat": return toFlat(plan);
    case "stackit": return toStackit(plan);
    default: throw new Error(`Unknown export format "${format}"`);
  }
}
