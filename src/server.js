// The MCP adapter: it turns tool calls into calls on the IPAM Planner engine (engine/) and the
// results back into tool output. It makes no planning decisions of its own. Every config goes
// through the engine's sanitizeConfig, the same whitelist and size caps share links get.
//
// Everything is local and read-only: no network, no files. Share links put the plan in the URL
// fragment (#p=), which browsers never send to the server.

import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { buildPlan, flatten, movedBlocks, pinAll, CLOUDS, KINDS, TOP_KINDS, CHILD_KINDS, ROLES, DEFAULT_PROFILES, STACKIT_PREFIX } from "../engine/plan.js";
import { sanitizeConfig, encodeShare, decodeShare, LIMITS } from "../engine/share.js";
import { planDocument, render, toText, FORMATS, formatsFor } from "../engine/export.js";
import { readTable, rangesToTree } from "../engine/entry.js";
import { TEMPLATES } from "../engine/templates.js";

export const PLANNER_URL = "https://ipam.kevinburns.de/";
const VERSION = "0.2.0";

/* ---------- Input shapes. The engine checks the details; these give agents the outline. ---------- */

const NODE_HELP =
  "A block: { kind, name, prefix?, hosts?, profile?, growth?, cidr?, comment?, role?, children: [] }. " +
  `Top-level kinds: ${TOP_KINDS.join(", ")}. Which kinds sit inside which: ` +
  Object.entries(CHILD_KINDS).filter(([, v]) => v.length).map(([k, v]) => `${k} → ${v.join("/")}`).join("; ") +
  ". Give a size as prefix (24 for a /24), as hosts (the cloud's reserved addresses are added), or as a profile name. " +
  "cidr pins a block to a fixed range: give one to every block that is already deployed, so adding blocks cannot move it. growth keeps that many same-size slots free next to it. " +
  "Everything else is placed by the planner: largest first, aligned, never overlapping a sibling, an existing range or a range the cloud forbids.";

const config = z
  .object({
    cloud: z.enum(Object.keys(CLOUDS)).describe("Target platform. private means on-premises."),
    supernets: z.array(z.string()).describe('The address space to carve, for example ["10.0.0.0/8"]. One address family.'),
    existing: z
      .array(z.object({ cidr: z.string(), label: z.string().optional() }))
      .optional()
      .describe("Ranges already in use (on-premises, peered networks). The plan goes around them."),
    profiles: z.record(z.string(), z.number().int()).optional().describe(`Named sizes, default ${JSON.stringify(DEFAULT_PROFILES)}.`),
    tree: z.array(z.looseObject({})).describe(NODE_HELP),
  })
  .describe("A planning config, the same shape the planner page and its share links use.");

/* ---------- Results ---------- */

const json = (value) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);
const ok = (data, ...texts) => ({
  content: [...texts.map((text) => ({ type: "text", text })), { type: "text", text: json(data) }],
  structuredContent: data,
});
const problems = (errors, extra = {}) => {
  const data = { ok: false, errors, ...extra };
  return { isError: true, content: [{ type: "text", text: json(data) }], structuredContent: data };
};

/** Whitelist, then plan. One place, so every tool sees the same rules and the same errors. */
function plan(raw) {
  const clean = sanitizeConfig(raw);
  if (!clean.ok) return { errors: clean.errors };
  const built = buildPlan(clean.config);
  if (!built.ok) return { errors: built.errors };
  return { config: clean.config, plan: built.plan };
}

/** A share link, its #p= part, or a config: the config it holds, or { errors }. */
async function configFrom(source) {
  if (typeof source !== "string") return { config: source };
  const at = source.indexOf("#p=");
  const r = await decodeShare(at >= 0 ? source.slice(at + 3) : source.replace(/^p=/, ""));
  return r.ok ? { config: r.config } : { errors: r.errors };
}

const movedText = (moved) =>
  moved.length
    ? `${moved.length} placed ${moved.length === 1 ? "block moves" : "blocks move"} compared with previous: ` +
      moved.map((m) => `${m.name} ${m.from} → ${m.to}${m.inside ? ` (and the ${m.inside} blocks inside it)` : ""}`).join("; ") +
      ". If any of these is deployed, pin it at its old range (set its cidr to the from value) and build again."
    : "Nothing placed in previous moves.";

const shareUrl = async (cfg) => `${PLANNER_URL}#p=${await encodeShare(cfg)}`;

const blocksOf = (p) =>
  flatten(p.regions).map((b) => ({ depth: b.depth, cidr: b.cidr, kind: b.kind, name: b.name, free_addresses: String(b.free ?? 0n) }));

/* ---------- The server ---------- */

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** A new server with every tool and the prompt registered. One per connection. */
export function createServer() {
  const server = new McpServer({ name: "ipam-mcp", version: VERSION }, { capabilities: { tools: {}, prompts: {} } });

  server.registerTool(
    "list_templates",
    {
      title: "List starting templates",
      description: "The planner's starting layouts, one per platform, each as a complete planning config. Start from one, change it, then call build_plan.",
      annotations: READ_ONLY,
    },
    async () => ok({ templates: Object.entries(TEMPLATES).map(([key, t]) => ({ key, label: t.label, config: t.config })) }),
  );

  server.registerTool(
    "cloud_facts",
    {
      title: "Platform rules",
      description:
        "What the planner knows about each platform: addresses reserved in every subnet, ranges a network may not use, the block kinds and how they nest, the default size profiles, the export formats and the size limits. Use these instead of guessing.",
      inputSchema: z.object({ cloud: z.enum(Object.keys(CLOUDS)).optional() }),
      annotations: READ_ONLY,
    },
    async ({ cloud }) =>
      ok({
        clouds: cloud ? { [cloud]: CLOUDS[cloud] } : CLOUDS,
        kinds: KINDS,
        top_level_kinds: TOP_KINDS,
        child_kinds: CHILD_KINDS,
        subnet_roles: ROLES,
        default_profiles: DEFAULT_PROFILES,
        stackit_area_prefix: STACKIT_PREFIX,
        formats: Object.fromEntries(Object.entries(FORMATS).map(([k, f]) => [k, { label: f.label, file: f.file, clouds: f.clouds ?? "all" }])),
        limits: LIMITS,
      }),
  );

  server.registerTool(
    "build_plan",
    {
      title: "Build an address plan",
      description:
        "Carve the supernets into the block tree and return every block's CIDR and free addresses, the checked config (change it and call again to refine the plan), the ip-plan JSON document, a text outline, and a link that opens the plan in IPAM Planner for a person to check on the map and change. On a problem it returns every error at once. Blocks never overlap, every child stays inside its parent, and every block is aligned to its own size. " +
        "Blocks given only a size are packed largest-first, so adding a larger block can move ones already placed. When you change an existing plan, pass the earlier version as previous: the result lists every block that moves. Once a plan is deployed, call with pin: true and keep using the returned config: every block is then fixed at its range and new blocks go into the free space.",
      inputSchema: z.object({
        config,
        previous: z
          .union([z.string().max(LIMITS.hash + 100), config])
          .optional()
          .describe("The earlier version of this plan, as its share_url (or the part after #p=) or its config. The result then lists in moved every block whose range changed."),
        pin: z.boolean().optional().describe("Fix every placed block at its range in the returned config and share_url. Use it once the plan is deployed."),
      }),
      annotations: READ_ONLY,
    },
    async ({ config: raw, previous, pin }) => {
      let r = plan(raw);
      if (r.errors) return problems(r.errors);
      if (pin) {
        r = plan({ ...r.config, tree: pinAll(r.config.tree, r.plan) });
        if (r.errors) return problems(r.errors);
      }
      let moved;
      if (previous !== undefined) {
        const from = await configFrom(previous);
        const before = from.errors ? from : plan(from.config);
        if (before.errors) return problems(before.errors.map((e) => `previous: ${e}`));
        moved = movedBlocks(before.plan, r.plan);
      }
      const url = await shareUrl(r.config);
      const data = { ok: true, share_url: url, ...(moved ? { moved } : {}), ...(pin ? { pinned: true } : {}), blocks: blocksOf(r.plan), config: r.config, document: planDocument(r.plan) };
      return ok(data, ...(moved ? [movedText(moved)] : []), toText(r.plan), `Open in IPAM Planner: ${url}`);
    },
  );

  server.registerTool(
    "render_plan",
    {
      title: "Export a plan",
      description:
        "Build the plan and render it in one export format, as text to put into a file: tfvars, hcl (Terraform locals) or flat (Terraform flat maps) for Terraform and OpenTofu; netbox for NetBox's prefix import; stackit for stackit-landing-zone's connectivity variable; csv, yaml, txt or json (ip-plan). The tool never writes files.",
      inputSchema: z.object({ config, format: z.enum(Object.keys(FORMATS)) }),
      annotations: READ_ONLY,
    },
    async ({ config: raw, format }) => {
      const r = plan(raw);
      if (r.errors) return problems(r.errors);
      const allowed = formatsFor(r.config.cloud);
      if (!allowed.includes(format)) return problems([`${FORMATS[format].label} is not available for ${CLOUDS[r.config.cloud].label}. Choose one of: ${allowed.join(", ")}`]);
      const text = render(format, r.plan);
      return ok({ ok: true, format, suggested_file: FORMATS[format].file, text }, text);
    },
  );

  server.registerTool(
    "open_share_link",
    {
      title: "Read a planner link",
      description:
        "Turn an IPAM Planner link (https://ipam.kevinburns.de/#p=…), or just the part after #p=, back into a planning config. Use it when a person has changed the plan on the page and sends the link back.",
      inputSchema: z.object({ link: z.string().max(LIMITS.hash + 100) }),
      annotations: READ_ONLY,
    },
    async ({ link }) => {
      const at = link.indexOf("#p=");
      const r = await decodeShare(at >= 0 ? link.slice(at + 3) : link.replace(/^p=/, ""));
      return r.ok ? ok({ ok: true, config: r.config }) : problems(r.errors);
    },
  );

  server.registerTool(
    "read_table",
    {
      title: "Read an existing plan",
      description:
        "Read ranges pasted from a spreadsheet, a CSV file or an IPAM export (NetBox prefix exports are recognised) and nest them into a block tree. Returns the tree and supernets to put into a config, plus notes on what was read. Choose a NetBox VRF with vrf.",
      inputSchema: z.object({
        text: z.string().max(LIMITS.json),
        supernets: z.array(z.string()).optional().describe("Supernets already known; ranges outside them are added as supernets."),
        vrf: z.string().optional(),
      }),
      annotations: READ_ONLY,
    },
    async ({ text, supernets = [], vrf = null }) => {
      const read = readTable(text, { vrf });
      if (!read.rows.length) return problems(read.errors.length ? read.errors : ["No ranges found"], { notes: read.notes });
      const nested = rangesToTree(read.rows, { supernets });
      return ok({ ok: true, tree: nested.tree, supernets: nested.supernets, notes: [...read.notes, ...nested.notes], errors: read.errors, source: read.source, vrfs: read.vrfs, vrf: read.vrf });
    },
  );

  server.registerPrompt(
    "design_network",
    {
      title: "Design a network address plan",
      description: "Walk a person from a supernet down to subnets, check each level with them, and hand over a plan they can review in IPAM Planner.",
      argsSchema: z.object({
        cloud: z.string().optional().describe(`One of ${Object.keys(CLOUDS).join(", ")}`),
        destination: z.string().optional().describe("Where the plan goes: terraform, netbox, stackit, a spreadsheet…"),
      }),
    },
    ({ cloud, destination }) => ({
      messages: [{ role: "user", content: { type: "text", text: designBrief(cloud, destination) } }],
    }),
  );

  return server;
}

function designBrief(cloud, destination) {
  return [
    "Help me design an IP address plan with the ipam-mcp tools. A person decides; you propose.",
    "",
    "1. Ask, unless already known: the platform" + (cloud ? ` (I said ${cloud})` : "") + ", the supernet, the ranges already in use (on-premises, peered networks, partners), the regions, the hubs, platform and landing zones per region, and the hosts or sizes per subnet. Ask where the plan will go" + (destination ? ` (I said ${destination})` : "") + ".",
    "2. Call cloud_facts for the platform's reserved addresses and forbidden ranges, and list_templates. Offer the matching template as a starting point, or start from scratch.",
    "2b. Ask whether any part of this network is already deployed. If it is, start from what exists: the person's planner link (open_share_link) or an export of their ranges (read_table, which pins every range it reads). Never move a deployed block.",
    "3. Build level by level with build_plan: first the regions, then hubs and landing zones, then subnets. After each level show the CIDRs and free space and ask before going deeper. Leave growth room where the person expects growth.",
    "4. If build_plan returns errors, explain them in plain words and propose a fix. Do not work around the engine's rules.",
    "4b. Whenever you change a plan that a person has already seen, pass the earlier share_url as previous. If moved is not empty, show each move and ask; if a moved block is deployed, pin it at its old range and build again.",
    "5. Give the person the share_url so they can check the plan on the map and change it. If they send a link back, read it with open_share_link and carry on from there.",
    "6. Once the person says the plan is deployed, call build_plan with pin: true and give them that share_url: from then on, new blocks cannot move what exists.",
    "7. Render the final plan with render_plan in the format for its destination: tfvars, hcl or flat for Terraform and OpenTofu, netbox for NetBox, stackit for stackit-landing-zone. Show where you would put the file and ask before writing it into their repository.",
  ].join("\n");
}
