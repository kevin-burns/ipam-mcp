// End to end: start src/cli.js as a real stdio MCP server, talk to it with the official client,
// and check that each tool returns what the engine returns when called directly.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { buildPlan, flatten } from "../engine/plan.js";
import { render } from "../engine/export.js";
import { TEMPLATES } from "../engine/templates.js";
import { PLANNER_URL } from "../src/server.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
let client;

before(async () => {
  client = new Client({ name: "ipam-mcp-test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli] }));
});
after(async () => client?.close());

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { ...r, data: JSON.parse(r.content.at(-1).text) };
};
const copy = (key) => structuredClone(TEMPLATES[key].config);

test("lists the six tools, all read-only, and the design prompt", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["build_plan", "cloud_facts", "list_templates", "open_share_link", "read_table", "render_plan"]);
  for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true, t.name);
  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((p) => p.name), ["design_network"]);
  const p = await client.getPrompt({ name: "design_network", arguments: { cloud: "azure", destination: "terraform" } });
  assert.match(p.messages[0].content.text, /I said azure/);
});

test("list_templates gives every template as a full config", async () => {
  const { data } = await call("list_templates");
  assert.deepEqual(data.templates.map((t) => t.key), Object.keys(TEMPLATES));
  assert.deepEqual(data.templates[0].config, TEMPLATES.azure.config);
});

test("cloud_facts reports the engine's reserved counts and forbidden ranges", async () => {
  const { data } = await call("cloud_facts", { cloud: "azure" });
  assert.equal(data.clouds.azure.reserved, 5);
  assert.ok(data.clouds.azure.forbidden.includes("168.63.129.16/32"));
  assert.equal(data.formats.stackit.clouds[0], "stackit");
});

test("build_plan matches the engine for every template, and its link opens the same config", async () => {
  for (const key of Object.keys(TEMPLATES)) {
    const { data, isError } = await call("build_plan", { config: copy(key) });
    assert.ok(!isError, `${key}: ${JSON.stringify(data.errors)}`);
    const direct = buildPlan(copy(key));
    assert.deepEqual(data.blocks.map((b) => b.cidr), flatten(direct.plan.regions).map((b) => b.cidr), key);
    assert.ok(data.share_url.startsWith(`${PLANNER_URL}#p=`));
    const back = await call("open_share_link", { link: data.share_url });
    const again = await call("build_plan", { config: back.data.config });
    assert.deepEqual(again.data.blocks, data.blocks, `${key}: the link round-trips`);
  }
});

test("build_plan goes around ranges already in use", async () => {
  const config = { cloud: "aws", supernets: ["10.0.0.0/16"], existing: [{ cidr: "10.0.0.0/17", label: "on-prem" }], tree: [{ kind: "region", name: "eu", prefix: 18, children: [] }] };
  const { data } = await call("build_plan", { config });
  assert.equal(data.blocks[0].cidr, "10.0.128.0/18");
});

const acme = () => ({
  cloud: "aws",
  supernets: ["10.20.0.0/16"],
  tree: [{ kind: "region", name: "vpc", prefix: 16, children: [
    { kind: "landingzone", name: "prod", prefix: 20, children: [{ kind: "subnet", name: "app", prefix: 24, children: [] }] },
    { kind: "landingzone", name: "dev", prefix: 21, children: [{ kind: "subnet", name: "app", prefix: 24, children: [] }, { kind: "subnet", name: "db", prefix: 24, children: [] }] },
  ] }],
});
const addZone = (config, prefix) => {
  const next = structuredClone(config);
  next.tree[0].children.push({ kind: "landingzone", name: "new", prefix, children: [] });
  return next;
};

test("build_plan with previous lists the blocks an edit moves, from a link or a config", async () => {
  const first = await call("build_plan", { config: acme() });
  const grown = addZone(acme(), 20);
  const expected = [{ name: "vpc/dev", from: "10.20.16.0/21", to: "10.20.32.0/21", inside: 2 }];
  const byLink = await call("build_plan", { config: grown, previous: first.data.share_url });
  assert.deepEqual(byLink.data.moved, expected);
  assert.match(byLink.content[0].text, /vpc\/dev 10\.20\.16\.0\/21 → 10\.20\.32\.0\/21/);
  const byConfig = await call("build_plan", { config: grown, previous: first.data.config });
  assert.deepEqual(byConfig.data.moved, expected);
  const small = await call("build_plan", { config: addZone(acme(), 22), previous: first.data.share_url });
  assert.deepEqual(small.data.moved, []);
  assert.match(small.content[0].text, /Nothing placed in previous moves/);
  const plain = await call("build_plan", { config: grown });
  assert.equal("moved" in plain.data, false, "no previous, no moved");
  const broken = await call("build_plan", { config: grown, previous: "#p=not-a-plan" });
  assert.equal(broken.isError, true);
  assert.ok(broken.data.errors.every((e) => e.startsWith("previous: ")), JSON.stringify(broken.data.errors));
});

test("build_plan with pin fixes every block, and a pinned plan does not move when it grows", async () => {
  const pinned = await call("build_plan", { config: acme(), pin: true });
  assert.equal(pinned.data.pinned, true);
  assert.ok(flatten(pinned.data.config.tree).every((n) => n.cidr), "every node has a cidr");
  const grown = await call("build_plan", { config: addZone(pinned.data.config, 19), previous: pinned.data.share_url });
  assert.deepEqual(grown.data.moved, []);
  const zones = Object.fromEntries(grown.data.blocks.filter((b) => b.depth === 1).map((b) => [b.name, b.cidr]));
  assert.deepEqual(zones, { prod: "10.20.0.0/20", dev: "10.20.16.0/21", new: "10.20.32.0/19" });
});

test("build_plan returns every problem at once, as a tool error", async () => {
  const config = { cloud: "azure", supernets: ["10.0.0.0/24"], tree: [{ kind: "region", name: "a", prefix: 16, children: [] }, { kind: "hub", name: "top-level-hub", children: [] }] };
  const { data, isError } = await call("build_plan", { config });
  assert.equal(isError, true);
  assert.equal(data.ok, false);
  assert.ok(data.errors.some((e) => /kind "hub" is not allowed/.test(e)), JSON.stringify(data.errors));
});

test("build_plan returns a config to reuse, and names the block that takes the space", async () => {
  const config = copy("azure");
  config.supernets = ["10.40.0.0/16"];
  config.tree[0].prefix = 18;
  const { data, isError } = await call("build_plan", { config });
  assert.equal(isError, true);
  assert.match(data.errors[0], /taken by region "northeurope" 10\.40\.0\.0\/16/);
  config.tree.pop(); // drop the /16 region the error named
  const fixed = await call("build_plan", { config });
  assert.ok(!fixed.isError, JSON.stringify(fixed.data.errors));
  fixed.data.config.tree[0].children.push({ kind: "landingzone", name: "lz-new", prefix: 24, children: [] });
  const again = await call("build_plan", { config: fixed.data.config });
  assert.ok(again.data.blocks.some((b) => b.name === "lz-new"), "the returned config is reused as is");
});

test("build_plan refuses input over the engine's limits", async () => {
  const tree = Array.from({ length: 501 }, (_, i) => ({ kind: "region", name: `r${i}`, prefix: 24, children: [] }));
  const { data, isError } = await call("build_plan", { config: { cloud: "aws", supernets: ["10.0.0.0/8"], tree } });
  assert.equal(isError, true);
  assert.ok(data.errors.some((e) => /At most 500 blocks/.test(e)));
});

test("render_plan gives the same text as the engine, and refuses a format the cloud lacks", async () => {
  for (const format of ["tfvars", "hcl", "flat", "netbox"]) {
    const { data } = await call("render_plan", { config: copy("azure"), format });
    assert.equal(data.text, render(format, buildPlan(copy("azure")).plan), format);
  }
  const { data, isError } = await call("render_plan", { config: copy("azure"), format: "stackit" });
  assert.equal(isError, true);
  assert.match(data.errors[0], /not available for Azure/);
  const ok = await call("render_plan", { config: copy("stackit"), format: "stackit" });
  assert.ok(!ok.isError);
});

test("open_share_link reports a broken link instead of throwing", async () => {
  const { isError, data } = await call("open_share_link", { link: "https://ipam.kevinburns.de/#p=not-a-plan" });
  assert.equal(isError, true);
  assert.equal(data.ok, false);
});

test("read_table nests a pasted sheet and reads a NetBox export", async () => {
  const sheet = "cidr,name\n10.1.0.0/16,eu\n10.1.0.0/24,web\n10.1.1.0/24,db\n";
  const { data } = await call("read_table", { text: sheet, supernets: ["10.0.0.0/8"] });
  assert.equal(data.tree[0].name, "eu");
  assert.deepEqual(data.tree[0].children.map((c) => c.name), ["web", "db"]);
  const netbox = "Prefix,Status,VRF,Description\n10.2.0.0/16,Container,Global,hub\n10.2.0.0/24,Active,Global,gw\n";
  const nb = await call("read_table", { text: netbox });
  assert.equal(nb.data.source, "netbox");
  assert.equal(nb.data.tree[0].name, "hub");
});
