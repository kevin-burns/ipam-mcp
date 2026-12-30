// Share links and JSON import: everything that turns untrusted input into a planning config.
// Pure apart from the browser/Node CompressionStream API. Nothing here touches the DOM.
//
// Every value from a link or a file goes through sanitizeConfig(), a whitelist: known keys
// only, known enum values only, bounded integers, capped strings, capped tree size and depth.
// The page must still build its DOM with textContent; this is the first of two fences.

import { CLOUDS, KINDS, ROLES, TOP_KINDS, CHILD_KINDS, DEFAULT_PROFILES } from "./plan.js";

export const LIMITS = {
  nodes: 500,
  depth: 6,
  supernets: 16,
  existing: 64,
  profiles: 12,
  name: 64,
  comment: 200,
  label: 80,
  cidr: 49, // the longest IPv6 CIDR text is 43 characters; some slack, no more
  hash: 64 * 1024,
  json: 512 * 1024,
};

const PROFILE_NAME = /^[a-z][a-z0-9-]{0,23}$/;
const CIDR_CHARS = /^[0-9a-fA-F:.]+\/\d{1,3}$/;
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Check untrusted data against the config shape. Returns { ok, config } with only known
 * fields copied, or { ok: false, errors } listing every problem found.
 */
export function sanitizeConfig(raw) {
  const errors = [];
  const say = (m) => { if (errors.length < 50) errors.push(m); };
  if (!isObj(raw)) return { ok: false, errors: ["The plan data is not an object"] };

  const text = (v, max, what, { required = false } = {}) => {
    if (v == null || v === "") { if (required) say(`${what} is missing`); return ""; }
    if (typeof v !== "string") { say(`${what} must be text`); return ""; }
    if (v.length > max) { say(`${what} is longer than ${max} characters`); return ""; }
    if (CONTROL.test(v)) { say(`${what} contains control characters`); return ""; }
    return v;
  };
  const int = (v, lo, hi, what) => {
    if (v == null || v === "") return null;
    if (!Number.isInteger(v) || v < lo || v > hi) { say(`${what} must be a whole number from ${lo} to ${hi}`); return null; }
    return v;
  };
  const cidr = (v, what) => {
    const s = text(v, LIMITS.cidr, what, { required: true });
    if (s && !CIDR_CHARS.test(s)) { say(`${what} "${s}" is not a CIDR range`); return ""; }
    return s;
  };

  const cloud = typeof raw.cloud === "string" && Object.hasOwn(CLOUDS, raw.cloud) ? raw.cloud : null;
  if (!cloud) say("Unknown cloud");

  const supernets = [];
  if (!Array.isArray(raw.supernets)) say("Supernets must be a list");
  else if (raw.supernets.length > LIMITS.supernets) say(`At most ${LIMITS.supernets} supernets`);
  else raw.supernets.forEach((s, i) => { const c = cidr(s, `Supernet ${i + 1}`); if (c) supernets.push(c); });

  const existing = [];
  const rawExisting = raw.existing ?? [];
  if (!Array.isArray(rawExisting)) say("Existing ranges must be a list");
  else if (rawExisting.length > LIMITS.existing) say(`At most ${LIMITS.existing} existing ranges`);
  else
    rawExisting.forEach((e, i) => {
      if (!isObj(e)) return say(`Existing range ${i + 1} is not an object`);
      const c = cidr(e.cidr, `Existing range ${i + 1}`);
      if (c) existing.push({ cidr: c, label: text(e.label, LIMITS.label, `Existing range ${i + 1} label`) });
    });

  let profiles = { ...DEFAULT_PROFILES };
  if (raw.profiles != null) {
    if (!isObj(raw.profiles)) say("Profiles must be an object");
    else {
      const entries = Object.entries(raw.profiles);
      if (entries.length > LIMITS.profiles) say(`At most ${LIMITS.profiles} profiles`);
      else {
        profiles = {};
        for (const [k, v] of entries) {
          if (!PROFILE_NAME.test(k)) { say(`Profile name "${k.slice(0, 30)}" must be lower-case letters, digits and hyphens`); continue; }
          const p = int(v, 0, 128, `Profile "${k}"`);
          if (p != null) profiles[k] = p;
        }
      }
    }
  }

  let count = 0;
  function node(n, depth, parentKind, where) {
    if (++count > LIMITS.nodes) { if (count === LIMITS.nodes + 1) say(`At most ${LIMITS.nodes} blocks`); return null; }
    if (!isObj(n)) { say(`${where} is not an object`); return null; }
    const allowed = depth === 0 ? TOP_KINDS : CHILD_KINDS[parentKind] || [];
    if (typeof n.kind !== "string" || !KINDS.includes(n.kind) || !allowed.includes(n.kind)) {
      say(`${where}: kind "${String(n.kind).slice(0, 20)}" is not allowed here`);
      return null;
    }
    const name = text(n.name, LIMITS.name, `${where} name`, { required: true });
    const label = name ? `"${name}"` : where;
    const out = { kind: n.kind, name, prefix: int(n.prefix, 0, 128, `${label} prefix`) };
    out.hosts = int(n.hosts, 1, Number.MAX_SAFE_INTEGER, `${label} hosts`);
    out.profile = null;
    if (n.profile != null && n.profile !== "") {
      if (typeof n.profile === "string" && Object.hasOwn(profiles, n.profile)) out.profile = n.profile;
      else say(`${label}: unknown profile`);
    }
    out.growth = int(n.growth, 0, 64, `${label} growth`) ?? 0;
    out.comment = text(n.comment, LIMITS.comment, `${label} comment`);
    if (n.cidr != null && n.cidr !== "") {
      const c = cidr(n.cidr, `${label} fixed range`);
      if (c) out.cidr = c;
    }
    if (n.role != null && n.role !== "") {
      if (n.kind === "subnet" && ROLES.includes(n.role)) out.role = n.role;
      else say(`${label}: role is not allowed`);
    }
    if (n.kind === "transfer") out.area = text(n.area, LIMITS.name, `${label} area`);
    if (n.kind === "region")
      for (const k of ["minPrefix", "maxPrefix", "defaultPrefix"]) {
        const v = int(n[k], 8, 29, `${label} ${k}`);
        if (v != null) out[k] = v;
      }
    out.children = [];
    if (n.children != null) {
      if (!Array.isArray(n.children)) say(`${label}: children must be a list`);
      else if (n.children.length && depth + 1 >= LIMITS.depth) say(`${label}: the tree is deeper than ${LIMITS.depth} levels`);
      else
        n.children.forEach((c, i) => {
          const k = node(c, depth + 1, n.kind, `${label} child ${i + 1}`);
          if (k) out.children.push(k);
        });
    }
    return out;
  }

  const tree = [];
  if (!Array.isArray(raw.tree)) say("The hierarchy must be a list");
  else raw.tree.forEach((n, i) => { const k = node(n, 0, null, `Block ${i + 1}`); if (k) tree.push(k); });

  if (errors.length) return { ok: false, errors };
  return { ok: true, config: { cloud, supernets, existing, profiles, tree } };
}

/* ---------- Share link: #p=<base64url(deflate-raw(JSON))> ---------- */

function toBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(s) {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("The link is damaged: unexpected characters");
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function pump(bytes, stream, cap) {
  const out = new Blob([bytes]).stream().pipeThrough(stream).getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await out.read();
    if (done) break;
    total += value.length;
    if (cap && total > cap) { await out.cancel(); throw new Error("The link holds more data than a plan can"); }
    parts.push(value);
  }
  const all = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { all.set(p, o); o += p.length; }
  return all;
}

/** The part after "#p=" for a config. Only fields the whitelist knows are written. */
export async function encodeShare(config) {
  const clean = sanitizeConfig(config);
  if (!clean.ok) throw new Error(clean.errors[0]);
  const json = new TextEncoder().encode(JSON.stringify({ v: 1, ...clean.config }));
  return toBase64Url(await pump(json, new CompressionStream("deflate-raw")));
}

/** Decode a share fragment. Returns { ok, config } or { ok: false, errors }. Never throws. */
export async function decodeShare(fragment) {
  try {
    if (typeof fragment !== "string" || fragment.length > LIMITS.hash) return { ok: false, errors: ["The link is too long to be a plan"] };
    const bytes = await pump(fromBase64Url(fragment), new DecompressionStream("deflate-raw"), LIMITS.json);
    const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!isObj(raw) || raw.v !== 1) return { ok: false, errors: ["The link was made by a version of the planner this page does not know"] };
    return sanitizeConfig(raw);
  } catch (e) {
    return { ok: false, errors: [`The link could not be read: ${e.message}`] };
  }
}

/* ---------- Import an ip-plan v1 JSON document ---------- */

function blockToNode(b) {
  const kids = Array.isArray(b?.children) ? b.children : [];
  const growth = kids.filter((c) => c?.kind === "growth").length;
  const node = {
    kind: b?.kind,
    name: b?.name,
    prefix: typeof b?.cidr === "string" ? Number(b.cidr.split("/")[1]) : null,
    hosts: null,
    profile: null,
    growth,
    comment: b?.comment ?? "",
    children: kids.filter((c) => c?.kind !== "growth").map(blockToNode),
  };
  if (b?.role) node.role = b.role;
  if (b?.pinned === true) node.cidr = b.cidr; // a fixed block stays fixed
  if (b?.kind === "transfer") node.area = b.area;
  if (b?.limits && typeof b.limits === "object") {
    node.minPrefix = b.limits.min;
    node.maxPrefix = b.limits.max;
    node.defaultPrefix = b.limits.default;
  }
  return node;
}

/**
 * Turn an exported ip-plan v1 document (text) back into a config. Each block keeps the prefix
 * it was given, so building the result again gives the same CIDRs: the planner is deterministic.
 */
export function importPlanJson(textIn) {
  if (typeof textIn !== "string" || textIn.length > LIMITS.json) return { ok: false, errors: ["The file is too large to be a plan"] };
  let doc;
  try { doc = JSON.parse(textIn); } catch (e) { return { ok: false, errors: [`The file is not JSON: ${e.message}`] }; }
  if (!isObj(doc) || doc.format !== "ip-plan" || doc.version !== 1)
    return { ok: false, errors: ['The file is not an ip-plan v1 document (it needs "format": "ip-plan" and "version": 1)'] };
  if (!Array.isArray(doc.regions)) return { ok: false, errors: ["The file has no regions list"] };
  return sanitizeConfig({
    cloud: doc.cloud,
    supernets: doc.supernets,
    existing: doc.existing,
    profiles: DEFAULT_PROFILES,
    tree: doc.regions.map(blockToNode),
  });
}
