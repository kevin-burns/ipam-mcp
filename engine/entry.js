// Text in, planning nodes out: bulk entry ("app 500", "GatewaySubnet /27") and importing an
// existing IP plan pasted from Excel, a CSV or an IPAM export. Pure: no DOM, no storage.
//
// Nothing here is trusted on its way out either: the page passes every result through
// share.js's sanitizeConfig() before it touches the plan, the same fence as share links.

import { parseCidr, CHILD_KINDS, KINDS } from "./plan.js";

export const MAX_ROWS = 500;

const KIND_WORDS = {
  region: "region", vnet: "region", vpc: "region", "network area": "region", area: "region", sna: "region",
  hub: "hub", connectivity: "hub", transit: "hub",
  platform: "platform", shared: "platform", identity: "platform", management: "platform",
  landingzone: "landingzone", "landing zone": "landingzone", lz: "landingzone", spoke: "landingzone",
  subnet: "subnet", reserved: "reserved", transfer: "transfer",
};

/** A kind from a word someone typed ("LZ", "Landing zone", "VNet"), or null. */
export function kindFromWord(word) {
  const w = String(word || "").trim().toLowerCase().replace(/[_-]+/g, " ");
  return KIND_WORDS[w] ?? KIND_WORDS[w.replace(/\s+/g, "")] ?? null;
}

const cleanName = (s) => String(s).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").replace(/\//g, "-").trim().slice(0, 64);

/* ---------- bulk entry ---------- */

/**
 * One block per line: `name [kind] size [comment]`. Size is `/24` (a prefix), `500` or
 * `500 hosts` (a host count), or a CIDR such as `10.0.5.0/24` (fixed there). Lines may also be
 * tab-, comma- or semicolon-separated, which is what a copy from a spreadsheet gives; then a
 * name may contain spaces. Blank lines and lines starting with # are skipped.
 *
 * Returns { nodes, errors }: errors name the line, and a bad line adds no node.
 */
export function parseBulk(text, { defaultKind = "subnet", allowedKinds = KINDS } = {}) {
  const nodes = [];
  const errors = [];
  const lines = String(text).split(/\r?\n/);
  if (lines.length > MAX_ROWS) return { nodes, errors: [`At most ${MAX_ROWS} lines at once`] };
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const at = `Line ${i + 1}`;
    const fields = /[\t,;]/.test(line) ? line.split(/\s*[\t,;]\s*/) : line.split(/\s+/);
    const name = cleanName(fields.shift() ?? "");
    if (!name) return errors.push(`${at}: starts with no name`);
    let kind = defaultKind;
    const k = kindFromWord(fields[0]);
    if (k && fields.length > 1) {
      kind = k;
      fields.shift();
    } else if (fields.length > 2 && kindFromWord(`${fields[0]} ${fields[1]}`)) {
      kind = kindFromWord(`${fields[0]} ${fields[1]}`);
      fields.splice(0, 2);
    }
    if (!allowedKinds.includes(kind)) return errors.push(`${at}: a ${kind} cannot go here`);
    const sizeText = fields.shift();
    const node = { kind, name, prefix: null, hosts: null, profile: null, growth: 0, comment: "", children: [] };
    if (!sizeText) return errors.push(`${at}: "${name}" needs a size, such as /24 or 500 for hosts`);
    if (/^\/\d{1,3}$/.test(sizeText)) node.prefix = Number(sizeText.slice(1));
    else if (/^\d+$/.test(sizeText)) {
      node.hosts = Number(sizeText);
      if (/^hosts?$/i.test(fields[0] ?? "")) fields.shift();
    } else if (sizeText.includes("/")) {
      try { node.cidr = parseCidr(sizeText).cidr; } catch (e) { return errors.push(`${at}: ${e.message}`); }
    } else return errors.push(`${at}: "${sizeText}" is not a size — write /24, 500 (hosts) or a CIDR`);
    node.comment = fields.join(" ").trim().slice(0, 200);
    nodes.push(node);
  });
  return { nodes, errors };
}

/* ---------- tables: CSV, TSV, Excel paste ---------- */

/** Undo the CSV export's formula guard (csvCell in export.js): drop one ' in front of = + - @ tab CR. */
const unguardCell = (c) => (/^'+[=+\-@\t\r]/.test(c) ? c.slice(1) : c);

/** Split delimited text into rows of cells, honouring double-quoted fields with "" escapes. */
export function splitTable(text) {
  const src = String(text).replace(/^﻿/, "");
  const first = src.split(/\r?\n/).find((l) => l.trim()) ?? "";
  const counts = { "\t": first.split("\t").length, ",": first.split(",").length, ";": first.split(";").length };
  const delim = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][1] > 1 ? Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0] : "\t";
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === delim) { row.push(unguardCell(cell.trim())); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(unguardCell(cell.trim())); cell = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(unguardCell(cell.trim()));
  if (row.some((c) => c !== "")) rows.push(row);
  return { rows, delimiter: delim };
}

const looksCidr = (s) => /^[0-9a-fA-F:.]+\/\d{1,3}$/.test(s);
const looksIp = (s) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s) || (/^[0-9a-fA-F:]+$/.test(s) && s.includes(":"));
const looksMask = (s) => /^\/?\d{1,3}$/.test(s) || /^255\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(s);

function maskToPrefix(s) {
  if (/^\/?\d{1,3}$/.test(s)) return Number(s.replace("/", ""));
  const n = s.split(".").reduce((a, o) => (a << 8n) | BigInt(Number(o)), 0n);
  const bits = n.toString(2).padStart(32, "0");
  if (!/^1*0*$/.test(bits)) throw new Error(`${s} is not a contiguous netmask`);
  return bits.indexOf("0") === -1 ? 32 : bits.indexOf("0");
}

/** NetBox prefix status to a planner kind: null lets nesting decide. Deprecated is skipped. */
const NETBOX_STATUS = { container: null, active: null, reserved: "reserved", deprecated: null };
/** NetBox writes "Global" for no VRF in its exports; its import shape leaves the cell empty. */
const vrfName = (v) => String(v ?? "").trim() || "Global";

const HEAD = {
  cidr: /^(cidr|prefix|subnet|range|address ?space|address ?prefix|network|ip ?range|block|cidr ?block)$/i,
  address: /^(address|ip|ip ?address|network ?address|start|first)$/i,
  mask: /^(mask|netmask|subnet ?mask|prefix ?length|length|bits|size)$/i,
  name: /^(name|vnet|vpc|subnet ?name|vnet ?name|vpc ?name|label|title|network ?name|display ?name)$/i,
  kind: /^(kind|type|role|tier|level|category)$/i,
  comment: /^(description|comment|comments|notes?|purpose|usage|owner)$/i,
};

/**
 * Read a table of ranges. Columns are found by header ("CIDR", "Address space", "Name",
 * "Subnet mask", "Description"...) or, with no header, by content: the first column of CIDRs,
 * or an address column next to a mask column, then the first text column as the name.
 *
 * A NetBox prefix export (its "Prefix" and "Status" columns, either of its two CSV exports or
 * NetBox's own import shape) is read as NetBox means it: prefixes have no name, so Description
 * names the block; Status gives the kind (reserved) and deprecated prefixes are left out; Role
 * is not a kind. Prefixes in different VRFs may overlap, so one VRF is read at a time: `vrf`
 * picks it, by default the global table (or the first VRF when there is none).
 *
 * Returns { rows: [{ cidr, name, kind, comment, line }], errors, columns, notes, source, vrfs,
 * vrf } — columns says which header (or column number) was used for what, so the page can show
 * it; source is "netbox" or null; vrfs lists the VRFs found, vrf the one read.
 */
export function readTable(text, { vrf: wantVrf = null } = {}) {
  const { rows: cells } = splitTable(text);
  const errors = [];
  const none = (msg) => ({ rows: [], errors: [msg], columns: {}, notes: [], source: null, vrfs: [], vrf: null });
  if (!cells.length) return none("Nothing to read: paste rows or choose a file");
  if (cells.length > MAX_ROWS + 1) return none(`At most ${MAX_ROWS} rows at once`);

  const header = cells[0].some((c) => looksCidr(c) || looksIp(c)) ? null : cells[0];
  const body = header ? cells.slice(1) : cells;
  const width = Math.max(...cells.map((r) => r.length));
  const col = {};
  if (header)
    header.forEach((hText, i) => {
      for (const [role, re] of Object.entries(HEAD)) if (col[role] == null && re.test(hText.trim())) { col[role] = i; break; }
    });
  const share = (i, test) => body.filter((r) => r[i] && test(r[i])).length / Math.max(1, body.filter((r) => r[i]).length);
  if (col.cidr == null && col.address == null) {
    for (let i = 0; i < width; i++) if (share(i, looksCidr) > 0.6) { col.cidr = i; break; }
    if (col.cidr == null)
      for (let i = 0; i < width; i++)
        if (share(i, looksIp) > 0.6) {
          col.address = i;
          for (let j = 0; j < width; j++) if (j !== i && share(j, looksMask) > 0.6) { col.mask = j; break; }
          break;
        }
  }
  if (col.cidr == null && (col.address == null || col.mask == null))
    return none("No column of ranges found. Give one column like 10.0.0.0/16, or an address column with a mask column");

  // NetBox: tested against NetBox 4.7.7's exports (docs/netbox-integration.md).
  const headerAt = (re) => (header ? header.findIndex((c) => re.test(c.trim())) : -1);
  const statusAt = headerAt(/^status$/i);
  const source = header && col.cidr != null && /^prefix$/i.test(header[col.cidr].trim()) && statusAt >= 0 &&
    share(statusAt, (v) => Object.hasOwn(NETBOX_STATUS, v.trim().toLowerCase())) > 0.6 ? "netbox" : null;
  const notes = [];
  let vrfs = [], vrf = null;
  if (source) {
    for (const k of ["name", "kind", "comment"]) delete col[k];
    const at = { name: headerAt(/^description$/i), comment: headerAt(/^comments$/i), status: statusAt, vrf: headerAt(/^vrf$/i) };
    for (const [k, i] of Object.entries(at)) if (i >= 0) col[k] = i;
    if (col.vrf != null) {
      vrfs = [...new Set(body.map((r) => vrfName(r[col.vrf])))];
      vrf = vrfs.includes(wantVrf) ? wantVrf : vrfs.includes("Global") ? "Global" : vrfs[0] ?? null;
      if (vrfs.length > 1) notes.push(`Prefixes in ${vrfs.length} VRFs (${vrfs.join(", ")}): importing ${vrf} only, as VRFs may overlap; choose another VRF above`);
    }
  }
  const used = new Set(Object.values(col));
  if (col.name == null && !source)
    for (let i = 0; i < width; i++)
      if (!used.has(i) && share(i, (v) => !looksCidr(v) && !looksIp(v) && !/^\d+$/.test(v)) > 0.6) { col.name = i; used.add(i); break; }

  const rows = [];
  body.forEach((r, k) => {
    const line = k + 1 + (header ? 1 : 0);
    let text = col.cidr != null ? r[col.cidr] : `${r[col.address] ?? ""}/${(() => { try { return maskToPrefix(r[col.mask] ?? ""); } catch (e) { return e.message; } })()}`;
    if (!text || text === "/" ) return;
    if (source && col.vrf != null && vrfName(r[col.vrf]) !== vrf) return;
    const status = source ? String(r[col.status] ?? "").trim().toLowerCase() : "";
    if (status === "deprecated") return notes.push(`Row ${line}: ${text} is deprecated in NetBox, so it was left out`);
    let parsed;
    try { parsed = parseCidr(text); } catch (e) { return errors.push(`Row ${line}: ${e.message}`); }
    rows.push({
      cidr: parsed.cidr,
      name: col.name != null ? cleanName(r[col.name] ?? "") : "",
      kind: source ? NETBOX_STATUS[status] ?? null : col.kind != null ? kindFromWord(r[col.kind]) : null,
      comment: col.comment != null ? String(r[col.comment] ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200) : "",
      line,
    });
  });
  const columns = {};
  for (const [role, i] of Object.entries(col)) columns[role] = header ? header[i] || `column ${i + 1}` : `column ${i + 1}`;
  return { rows, errors, columns, notes, source, vrfs, vrf };
}

/* ---------- ranges to a hierarchy ---------- */

const MAX_LEVELS = 3; // region > hub, platform or landing zone > subnet

function guessMiddleKind(name) {
  if (/hub|connectivity|transit/i.test(name)) return "hub";
  if (/identity|management|mgmt|platform|shared/i.test(name)) return "platform";
  return "landingzone";
}

/**
 * Nest ranges by containment: each range becomes a child of the smallest range that holds it,
 * so a sheet needs no parent column. Every block is fixed at its CIDR.
 *
 * A range above three levels of nesting (say, the 10.0.0.0/8 itself in the sheet) becomes a
 * supernet. Top-level ranges outside every given supernet are added as supernets too.
 *
 * Returns { tree, supernets, notes } — supernets is the full new list.
 */
export function rangesToTree(rows, { supernets = [] } = {}) {
  const notes = [];
  const seen = new Map();
  const items = [];
  for (const r of rows) {
    const c = parseCidr(r.cidr);
    if (seen.has(c.cidr)) { notes.push(`Row ${r.line}: ${c.cidr} repeats row ${seen.get(c.cidr)}, so it was skipped`); continue; }
    seen.set(c.cidr, r.line);
    items.push({ ...r, range: c, children: [], parent: null });
  }
  // Largest first, so every parent exists before its children look for it.
  items.sort((a, b) => a.range.prefix - b.range.prefix || (a.range.start < b.range.start ? -1 : 1));
  const roots = [];
  for (const it of items) {
    let parent = null;
    for (let list = roots; ; ) {
      const holder = list.find((p) => it.range.start >= p.range.start && it.range.end <= p.range.end);
      if (!holder) break;
      parent = holder;
      list = holder.children;
    }
    it.parent = parent;
    (parent ? parent.children : roots).push(it);
  }
  const height = (n) => 1 + Math.max(0, ...n.children.map(height));
  const supers = [...supernets];
  let top = roots;
  for (;;) {
    // A row that holds more levels than a plan has is a supernet. So is a row equal to a
    // supernet that holds two levels below it (a summary row over VNets with subnets); one
    // equal to a supernet with only leaves inside is a VNet or VPC that fills it, and stays.
    const promote = (n) => height(n) > MAX_LEVELS || (supers.includes(n.range.cidr) && height(n) === MAX_LEVELS);
    if (!top.some(promote)) break;
    top = top.flatMap((n) => {
      if (!promote(n)) return [n];
      if (supers.includes(n.range.cidr)) notes.push(`${n.range.cidr}${n.name ? ` (${n.name})` : ""} is a supernet already, so its contents became the top level`);
      else {
        supers.push(n.range.cidr);
        notes.push(`${n.range.cidr}${n.name ? ` (${n.name})` : ""} holds more than ${MAX_LEVELS} levels, so it became a supernet`);
      }
      for (const k of n.children) k.parent = null;
      return n.children;
    });
  }
  const covered = (r) => supers.some((s) => { try { const p = parseCidr(s); return r.start >= p.start && r.end <= p.end; } catch { return false; } });
  for (const n of top)
    if (!covered(n.range)) {
      supers.push(n.range.cidr);
      notes.push(`${n.range.cidr}${n.name ? ` (${n.name})` : ""} is outside the supernets, so it was added as one`);
    }

  function toNode(n, depth, parentKind) {
    const allowed = depth === 0 ? ["region"] : CHILD_KINDS[parentKind] || [];
    const leaf = !n.children.length;
    let kind = n.kind && allowed.includes(n.kind) && (leaf || (CHILD_KINDS[n.kind] || []).length) ? n.kind : null;
    if (!kind) kind = depth === 0 ? "region" : leaf ? (allowed.includes("subnet") ? "subnet" : allowed[0]) : guessMiddleKind(n.name);
    return {
      kind,
      name: n.name || `net-${n.range.cidr.replace("/", "-")}`,
      cidr: n.range.cidr,
      prefix: null, hosts: null, profile: null, growth: 0,
      comment: n.comment || "",
      children: n.children.sort((a, b) => (a.range.start < b.range.start ? -1 : 1)).map((k) => toNode(k, depth + 1, kind)),
    };
  }
  const tree = top.sort((a, b) => (a.range.start < b.range.start ? -1 : 1)).map((n) => toNode(n, 0, null));

  // Names become export keys, so siblings must differ. Rename visibly rather than fail the import.
  (function dedupe(list) {
    const used = new Set();
    for (const n of list) {
      let name = n.name;
      for (let i = 2; used.has(name); i++) name = `${n.name}-${i}`;
      if (name !== n.name) notes.push(`"${n.name}" (${n.cidr}) appears twice at one level, so it was renamed "${name}"`);
      n.name = name;
      used.add(name);
      dedupe(n.children);
    }
  })(tree);
  return { tree, supernets: supers, notes };
}
