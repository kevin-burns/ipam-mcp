// The planning core: address maths and allocation. Pure — no DOM, no storage, no network.
// One entry point, buildPlan(config). Everything else here serves it or is shared with exports.

/** Per-cloud facts, held as data. `reserved` = addresses a provider keeps in every subnet. */
export const CLOUDS = {
  azure: {
    label: "Azure",
    reserved: 5,
    // Ranges an Azure VNet cannot use (Microsoft Learn, Azure Virtual Network FAQ).
    forbidden: ["224.0.0.0/4", "255.255.255.255/32", "127.0.0.0/8", "169.254.0.0/16", "168.63.129.16/32"],
  },
  aws: { label: "AWS", reserved: 5, forbidden: ["224.0.0.0/4", "255.255.255.255/32", "127.0.0.0/8", "169.254.0.0/16"] },
  gcp: { label: "Google Cloud", reserved: 4, forbidden: ["224.0.0.0/4", "255.255.255.255/32", "127.0.0.0/8", "169.254.0.0/16"] },
  // STACKIT: regions are network areas (SNAs), each with a transfer network outside its ranges.
  // `reserved` has no exact published figure. Core Networking concepts: "Reserved addresses for
  // system purposes (typically 2-3 per network)"; Virtual Network concepts: a /29 holds
  // "effectively 6" hosts; IaaS API how-to: "by default, the first IP of the network will be the
  // gateway". 3 (network, gateway, broadcast) is the top of the documented range (checked 2026-12-16).
  // `forbidden` is the Network Area FAQ's list of CIDRs an SNA cannot use (checked 2026-12-15).
  stackit: {
    label: "STACKIT",
    reserved: 3,
    forbidden: [
      "0.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "192.0.2.0/24", "192.88.99.0/24",
      "192.168.123.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
    ],
  },
  private: { label: "On-premises", reserved: 2, forbidden: ["224.0.0.0/4", "255.255.255.255/32", "127.0.0.0/8", "169.254.0.0/16"] },
};

export const KINDS = ["region", "hub", "platform", "landingzone", "subnet", "reserved", "transfer"];

/** Kinds allowed at the top level. A transfer network is a STACKIT network area's sibling. */
export const TOP_KINDS = ["region", "transfer"];

/** Subnet roles the STACKIT export reads: the firewall's LAN and WAN ranges inside an area. */
export const ROLES = ["firewall-lan", "firewall-wan"];

/** STACKIT network area prefix limits; the defaults follow stackit-landing-zone's sample tfvars. */
export const STACKIT_PREFIX = { min: 24, max: 28, default: 26, floor: 8, ceiling: 29 };

/** Which kinds may sit directly inside which. A subnet may sit in a region for VPC-style clouds. */
export const CHILD_KINDS = {
  region: ["hub", "platform", "landingzone", "subnet", "reserved"],
  hub: ["subnet", "reserved"],
  platform: ["subnet", "reserved"],
  landingzone: ["subnet", "reserved"],
  subnet: [],
  reserved: [],
  transfer: [],
};

export const DEFAULT_PROFILES = { small: 24, medium: 22, large: 21, vmware: 20 };

/* ---------- Address maths (BigInt, IPv4 and IPv6) ---------- */

function ip4ToInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) throw new Error(`"${ip}" is not an IPv4 address`);
  let n = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) throw new Error(`"${ip}" is not an IPv4 address`);
    n = (n << 8n) | BigInt(Number(p));
  }
  return n;
}

function intToIp4(n) {
  return [24n, 16n, 8n, 0n].map((s) => ((n >> s) & 255n).toString()).join(".");
}

function ip6ToInt(ip) {
  if (!/^[0-9a-fA-F:]+$/.test(ip)) throw new Error(`"${ip}" is not an IPv6 address`);
  const halves = ip.split("::");
  if (halves.length > 2) throw new Error(`"${ip}" has more than one "::"`);
  const groups = (s) =>
    s === ""
      ? []
      : s.split(":").map((g) => {
          if (!/^[0-9a-fA-F]{1,4}$/.test(g)) throw new Error(`"${ip}" is not an IPv6 address`);
          return parseInt(g, 16);
        });
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  if (halves.length === 1 && head.length !== 8) throw new Error(`"${ip}" needs 8 groups or "::"`);
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 2 && missing < 1)) throw new Error(`"${ip}" is too long`);
  let n = 0n;
  for (const g of [...head, ...new Array(missing).fill(0), ...tail]) n = (n << 16n) | BigInt(g);
  return n;
}

function intToIp6(n) {
  const g = [];
  for (let i = 7; i >= 0; i--) g.push(Number((n >> BigInt(16 * i)) & 0xffffn));
  // Compress the longest run (length >= 2) of zero groups, first one on a tie (RFC 5952).
  let best = -1, bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (g[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > bestLen) { best = i; bestLen = j - i; }
    i = j;
  }
  const hex = (a) => a.map((x) => x.toString(16)).join(":");
  if (bestLen < 2) return hex(g);
  return hex(g.slice(0, best)) + "::" + hex(g.slice(best + bestLen));
}

/** Parse "10.0.0.0/16" or "fd00::/48". Throws an Error with a plain-language message. */
export function parseCidr(text) {
  const m = /^([^/\s]+)\/(\d{1,3})$/.exec(String(text).trim());
  if (!m) throw new Error(`"${text}" is not a CIDR range — write it like 10.0.0.0/16`);
  const family = m[1].includes(":") ? "v6" : "v4";
  const bits = family === "v4" ? 32 : 128;
  const prefix = Number(m[2]);
  if (prefix > bits) throw new Error(`/${prefix} is too long for ${family === "v4" ? "IPv4" : "IPv6"} (max /${bits})`);
  const addr = family === "v4" ? ip4ToInt(m[1]) : ip6ToInt(m[1]);
  const size = 1n << BigInt(bits - prefix); // /0 is the whole space; no mask arithmetic to get wrong
  const start = addr - (addr % size);
  const fmt = family === "v4" ? intToIp4 : intToIp6;
  if (start !== addr) throw new Error(`"${text}" is not the start of a range — did you mean ${fmt(start)}/${prefix}?`);
  return { family, bits, prefix, start, end: start + size - 1n, cidr: `${fmt(start)}/${prefix}` };
}

export function formatAddress(n, family) {
  return family === "v6" ? intToIp6(n) : intToIp4(n);
}

const overlaps = (a, b) => a.start <= b.end && b.start <= a.end;
const alignUp = (n, size) => ((n + size - 1n) / size) * size;

/** Smallest prefix whose block holds `hosts` usable addresses after the cloud's reservation. */
export function prefixForHosts(hosts, bits, reserved) {
  const needed = BigInt(hosts) + BigInt(reserved);
  let prefix = bits;
  let size = 1n;
  while (size < needed && prefix > 0) { size <<= 1n; prefix--; }
  return prefix;
}

/** Usable addresses in a subnet-sized block. */
export function usableAddresses(block, reserved) {
  const u = block.end - block.start + 1n - BigInt(reserved);
  return u < 0n ? 0n : u;
}

/* ---------- Allocation ---------- */

/**
 * First fit, aligned: the lowest start inside `container` that is aligned to `size` and
 * clashes with nothing in `taken`. Returns null when the block does not fit.
 */
function firstFit(container, size, taken) {
  let c = alignUp(container.start, size);
  for (;;) {
    if (c + size - 1n > container.end) return null;
    const candidate = { start: c, end: c + size - 1n };
    const clash = taken.find((t) => overlaps(t, candidate));
    if (!clash) return candidate;
    c = alignUp(clash.end + 1n, size);
  }
}

function blockPrefix(node, ctx) {
  if (node.cidr) return parseCidr(node.cidr).prefix; // a fixed block's size is its CIDR's
  if (node.hosts != null) return prefixForHosts(node.hosts, ctx.bits, ctx.reserved);
  if (node.profile) return ctx.profiles[node.profile];
  return node.prefix;
}

function validateTree(nodes, ctx, errors, parentKind = null, depth = 0) {
  const seen = new Set();
  for (const n of nodes) {
    const name = n.name || "(unnamed)";
    if (depth === 0 && !TOP_KINDS.includes(n.kind)) errors.push(`"${name}": the top level holds regions and transfer networks only`);
    if (n.kind === "transfer" && ctx.cloud !== "stackit") errors.push(`"${name}": transfer networks are a STACKIT concept — switch the cloud to STACKIT or remove it`);
    if (n.role != null && n.kind !== "subnet") errors.push(`"${name}": only a subnet can be a firewall LAN or WAN`);
    if (n.role != null && !ROLES.includes(n.role)) errors.push(`"${name}": unknown role "${n.role}"`);
    for (const key of ["minPrefix", "maxPrefix", "defaultPrefix"])
      if (n[key] != null && (!Number.isInteger(n[key]) || n[key] < STACKIT_PREFIX.floor || n[key] > STACKIT_PREFIX.ceiling))
        errors.push(`"${name}": ${key} must be a whole number from ${STACKIT_PREFIX.floor} to ${STACKIT_PREFIX.ceiling}`);
    const lim = areaLimits(n);
    if (n.kind === "region" && !(lim.min <= lim.default && lim.default <= lim.max))
      errors.push(`"${name}": network prefix lengths must run min ≤ default ≤ max (now ${lim.min} / ${lim.default} / ${lim.max})`);
    if (depth > 0 && !CHILD_KINDS[parentKind]?.includes(n.kind))
      errors.push(`"${name}": a ${n.kind} cannot sit inside a ${parentKind}`);
    if (!n.name) errors.push(`A ${n.kind} block has no name`);
    else if (n.name.includes("/")) errors.push(`"${name}": names cannot contain "/" — exports join names with "/" into paths`);
    else if (seen.has(n.name)) errors.push(`"${n.name}" is used twice at the same level — names become export keys, so they must differ`);
    seen.add(n.name);
    if (n.profile && !(n.profile in ctx.profiles)) errors.push(`"${name}": unknown size profile "${n.profile}"`);
    if (n.cidr != null) {
      try {
        const c = parseCidr(n.cidr);
        if (c.family !== ctx.family) errors.push(`"${name}": fixed range ${n.cidr} is not ${ctx.family === "v4" ? "IPv4" : "IPv6"} like the supernets`);
      } catch (e) {
        errors.push(`"${name}": fixed range — ${e.message}`);
      }
    } else if (n.prefix == null && n.hosts == null && !n.profile) errors.push(`"${name}": give a prefix, a host count, a size profile or a fixed CIDR`);
    if (n.prefix != null && (!Number.isInteger(n.prefix) || n.prefix < 0 || n.prefix > ctx.bits))
      errors.push(`"${name}": /${n.prefix} is not a valid prefix`);
    if (n.hosts != null && (!Number.isInteger(n.hosts) || n.hosts < 1)) errors.push(`"${name}": host count must be a whole number above 0`);
    else if (n.hosts != null && BigInt(n.hosts) + BigInt(ctx.reserved) > 1n << BigInt(ctx.bits))
      errors.push(`"${name}": ${n.hosts} hosts do not fit in any ${ctx.family === "v4" ? "IPv4" : "IPv6"} block`);
    if (n.growth != null && (!Number.isInteger(n.growth) || n.growth < 0 || n.growth > 64))
      errors.push(`"${name}": growth slots must be between 0 and 64`);
    validateTree(n.children || [], ctx, errors, n.kind, depth + 1);
  }
}

/** A network area's min/max/default network prefix, with STACKIT's sample values filling gaps. */
export function areaLimits(n) {
  return {
    min: n.minPrefix ?? STACKIT_PREFIX.min,
    max: n.maxPrefix ?? STACKIT_PREFIX.max,
    default: n.defaultPrefix ?? STACKIT_PREFIX.default,
  };
}

function subtreeRoles(node, out = []) {
  for (const k of node.children || []) {
    if (k.role) out.push(k.role);
    subtreeRoles(k, out);
  }
  return out;
}

/** STACKIT rules that span siblings: one transfer network per area, firewall LAN and WAN in pairs. */
function validateStackit(tree, errors) {
  const areas = tree.filter((n) => n.kind === "region").map((n) => n.name);
  const served = new Map();
  for (const t of tree.filter((n) => n.kind === "transfer")) {
    if (!t.area || !areas.includes(t.area)) errors.push(`Transfer network "${t.name}": pick the network area it serves`);
    else if (served.has(t.area)) errors.push(`Network area "${t.area}" has two transfer networks ("${served.get(t.area)}" and "${t.name}")`);
    else served.set(t.area, t.name);
  }
  for (const a of tree.filter((n) => n.kind === "region")) {
    if (!served.has(a.name)) errors.push(`Network area "${a.name}" needs a transfer network — add one at the top level`);
    const roles = subtreeRoles(a);
    for (const r of ROLES) if (roles.filter((x) => x === r).length > 1) errors.push(`Network area "${a.name}" has more than one ${r} subnet`);
    if (roles.includes("firewall-lan") !== roles.includes("firewall-wan"))
      errors.push(`Network area "${a.name}": give the firewall both a LAN and a WAN subnet, or neither`);
  }
}

/**
 * Turn a planning config into an address plan.
 *
 * config = { cloud, supernets: string[], existing: {cidr,label}[], profiles: {name: prefix},
 *            tree: Node[] }, Node = { kind, name, prefix?, hosts?, profile?, growth?, comment?, children }
 *
 * Returns { ok: true, plan } or { ok: false, errors: string[] } — every problem found, not just the first.
 * Rules: siblings are packed largest-first (ties keep their order), each block is aligned to its
 * own size, and no block ever overlaps an existing or forbidden range — the planner goes around them.
 */
export function buildPlan(config) {
  const errors = [];
  const cloud = CLOUDS[config.cloud];
  if (!cloud) return { ok: false, errors: [`Unknown cloud "${config.cloud}"`] };

  const supernets = [];
  for (const s of config.supernets || []) {
    try { supernets.push(parseCidr(s)); } catch (e) { errors.push(`Supernet: ${e.message}`); }
  }
  if (!supernets.length && !errors.length) errors.push("Add at least one supernet");
  const family = supernets[0]?.family ?? "v4";
  if (supernets.some((s) => s.family !== family)) errors.push("Supernets mix IPv4 and IPv6 — plan one family at a time");
  for (let i = 0; i < supernets.length; i++)
    for (let j = i + 1; j < supernets.length; j++)
      if (overlaps(supernets[i], supernets[j])) errors.push(`Supernets ${supernets[i].cidr} and ${supernets[j].cidr} overlap`);

  const existing = [];
  for (const e of config.existing || []) {
    try {
      const r = parseCidr(e.cidr);
      if (r.family === family) existing.push({ ...r, label: e.label || "" });
    } catch (err) { errors.push(`Existing range: ${err.message}`); }
  }
  const forbidden = family === "v4" ? cloud.forbidden.map((c) => ({ ...parseCidr(c), label: `reserved by ${cloud.label}` })) : [];

  const ctx = {
    cloud: config.cloud,
    family,
    bits: family === "v4" ? 32 : 128,
    reserved: cloud.reserved,
    profiles: config.profiles || DEFAULT_PROFILES,
  };
  const tree = config.tree || [];
  if (!tree.length) errors.push("Add at least one region");
  validateTree(tree, ctx, errors);
  if (config.cloud === "stackit") validateStackit(tree, errors);
  if (errors.length) return { ok: false, errors };

  const blocked = [...existing, ...forbidden];

  // Fixed blocks first, in input order, so the rest are packed around them; then the rest
  // largest-first, ties in input order. Deterministic either way.
  const packingOrder = (list) =>
    list
      .map((k, i) => ({ k, i, size: 1n << BigInt(ctx.bits - blockPrefix(k, ctx)), fixed: !!k.cidr }))
      .sort((a, b) => (a.fixed !== b.fixed ? (a.fixed ? -1 : 1) : a.fixed || a.size === b.size ? a.i - b.i : a.size > b.size ? -1 : 1));
  const fail = [];

  function place(node, containers, depth) {
    if (node.cidr) return pin(node, containers, depth);
    const prefix = blockPrefix(node, ctx);
    const size = 1n << BigInt(ctx.bits - prefix);
    for (const c of containers) {
      const spot = firstFit(c, size, [...blocked, ...c.taken]);
      if (spot) {
        Object.assign(spot, { name: node.name, kind: node.kind, prefix });
        c.taken.push(spot);
        return { node, spot, prefix, depth };
      }
    }
    fail.push(notFit(node, prefix, size, containers, depth));
    return null;
  }

  /**
   * Why a block found no room, naming what takes the space, so a person (or an agent) can see
   * which block to shrink. Packing is largest-first, so the block reported is often not the one
   * to change: the big sibling that went first is.
   */
  function notFit(node, prefix, size, containers, depth) {
    const label = `${node.kind} "${node.name}" (/${prefix})`;
    const one = containers.length === 1 && containers[0].cidr;
    if (containers.every((c) => c.end - c.start + 1n < size))
      return `${label} is larger than ${one ? `${containers[0].cidr}, its ${depth ? "parent" : "supernet"}` : "every supernet"}`;
    const inWay = [];
    for (const c of containers) {
      for (const t of c.taken)
        inWay.push(t.name != null ? `${t.kind} "${t.name}" ${formatAddress(t.start, family)}/${t.prefix}` : `growth room ${formatAddress(t.start, family)}/${t.prefix}`);
      for (const b of blocked)
        if (overlaps(b, c)) inWay.push(`${b.cidr} (${existing.includes(b) ? `${b.label ? `${b.label}, ` : ""}already in use` : b.label})`);
    }
    const listed = inWay.length > 4 ? `${inWay.slice(0, 4).join(", ")} and ${inWay.length - 4} more` : inWay.join(", ");
    return `${label} does not fit ${one ? `inside ${containers[0].cidr}` : "in the supernets"}: the space is taken by ${listed || "nothing that fits around it"}. Make a block smaller or add a supernet`;
  }

  /** A fixed block goes exactly where it says, or the plan reports why it cannot. */
  function pin(node, containers, depth) {
    const r = parseCidr(node.cidr);
    const c = containers.find((x) => r.start >= x.start && r.end <= x.end);
    const label = `${node.kind} "${node.name}" is fixed at ${r.cidr}`;
    if (!c) {
      fail.push(`${label}, which is outside ${containers.length === 1 && containers[0].cidr ? containers[0].cidr : "the supernets"}`);
      return null;
    }
    const hit = blocked.find((b) => overlaps(b, r));
    if (hit) {
      fail.push(`${label}, which overlaps ${hit.cidr}${hit.label ? ` (${hit.label})` : ""}${existing.includes(hit) ? ' — remove it from "already in use" if this is the same network' : ""}`);
      return null;
    }
    const sib = c.taken.find((t) => overlaps(t, r));
    if (sib) {
      fail.push(`${label}, which overlaps ${sib.name ? `"${sib.name}" ` : ""}${formatAddress(sib.start, family)}/${sib.prefix}`);
      return null;
    }
    const spot = { start: r.start, end: r.end, name: node.name, kind: node.kind, prefix: r.prefix };
    c.taken.push(spot);
    return { node, spot, prefix: r.prefix, depth };
  }

  function carve(node, spot, prefix, depth) {
    const block = {
      id: node.id ?? null, // the page's handle on the tree node; exports ignore it
      name: node.name,
      kind: node.kind,
      comment: node.comment || "",
      ...(node.role ? { role: node.role } : {}),
      ...(node.cidr ? { pinned: true } : {}),
      ...(node.kind === "transfer" ? { area: node.area } : {}),
      ...(node.kind === "region" && config.cloud === "stackit" ? { limits: areaLimits(node) } : {}),
      prefix,
      start: spot.start,
      end: spot.end,
      cidr: `${formatAddress(spot.start, family)}/${prefix}`,
      depth,
      children: [],
    };
    const container = { start: spot.start, end: spot.end, cidr: block.cidr, taken: [] };
    const kids = packingOrder(node.children || []);
    for (const { k } of kids) {
      const placed = place(k, [container], depth + 1);
      if (placed) block.children.push(carve(placed.node, placed.spot, placed.prefix, depth + 1));
    }
    // Growth room: slots the size of the smallest child, kept free. Best effort, never an error.
    const growth = node.growth || 0;
    if (growth > 0 && kids.length) {
      const slotSize = kids.reduce((m, k) => (k.size < m ? k.size : m), kids[0].size);
      const slotPrefix = ctx.bits - (slotSize.toString(2).length - 1);
      for (let i = 0; i < growth; i++) {
        const spot2 = firstFit(container, slotSize, [...blocked, ...container.taken]);
        if (!spot2) break;
        container.taken.push(spot2);
        block.children.push({
          id: null, name: `growth ${i + 1}`, kind: "growth", comment: "kept free for later", prefix: slotPrefix,
          start: spot2.start, end: spot2.end, cidr: `${formatAddress(spot2.start, family)}/${slotPrefix}`,
          depth: depth + 1, children: [],
        });
      }
    }
    block.children.sort((a, b) => (a.start < b.start ? -1 : 1)); // address order for reading
    const used = block.children.filter((c) => c.kind !== "growth").reduce((a, c) => a + (c.end - c.start + 1n), 0n);
    const kept = block.children.filter((c) => c.kind === "growth").reduce((a, c) => a + (c.end - c.start + 1n), 0n);
    block.free = block.children.length ? spot.end - spot.start + 1n - used - kept : null;
    block.kept = kept;
    return block;
  }

  const pool = [...supernets]
    .sort((a, b) => (a.start < b.start ? -1 : 1))
    .map((s) => ({ start: s.start, end: s.end, cidr: s.cidr, taken: [] }));
  const regions = packingOrder(tree)
    .map(({ k: r }) => {
      const placed = place(r, pool, 0);
      return placed ? carve(placed.node, placed.spot, placed.prefix, 0) : null;
    })
    .filter(Boolean)
    .sort((a, b) => (a.start < b.start ? -1 : 1));

  if (fail.length) return { ok: false, errors: fail };
  return {
    ok: true,
    plan: {
      cloud: config.cloud,
      family,
      reserved: cloud.reserved,
      supernets: supernets.map((s) => s.cidr),
      existing: existing.map((e) => ({ cidr: e.cidr, label: e.label })),
      regions,
    },
  };
}

/** Depth-first list of every block, parents before children. */
export function flatten(blocks, out = []) {
  for (const b of blocks) { out.push(b); flatten(b.children, out); }
  return out;
}

/**
 * Every placed block of a plan, growth slots left out, keyed by its id when it has one (the
 * page's handle, so a rename is still the same block) and otherwise by its path of names,
 * which is unique because sibling names must differ.
 */
function placedIndex(plan) {
  const index = new Map();
  const walk = (list, path, parentKey) => {
    for (const b of list) {
      if (b.kind === "growth") continue;
      const p = [...path, b.name];
      const key = b.id ?? p.join("/");
      index.set(key, { path: p.join("/"), cidr: b.cidr, start: b.start, parentKey });
      walk(b.children, p, key);
    }
  };
  walk(plan?.regions || [], [], null);
  return index;
}

/**
 * Blocks whose range differs between two plans of the same tree: [{ name, from, to, inside }].
 * A block that moved only because its parent moved (same shift) is not listed on its own; it
 * is counted in its parent's `inside`. Blocks that are new or gone are not moves and are left out.
 */
export function movedBlocks(before, after) {
  const was = placedIndex(before);
  const now = placedIndex(after);
  const shift = (key) => {
    const a = was.get(key), b = now.get(key);
    return a && b && a.cidr !== b.cidr ? b.start - a.start : null;
  };
  const moved = [];
  const byKey = new Map();
  for (const [key, b] of now) {
    const s = shift(key);
    if (s === null) continue;
    let up = b.parentKey;
    // Same shift as an ancestor that is itself listed: count it there.
    while (up != null && byKey.has(up) === false && shift(up) === s) up = now.get(up).parentKey;
    const owner = up != null && byKey.has(up) && shift(up) === s ? byKey.get(up) : null;
    if (owner) { owner.inside += 1; continue; }
    const entry = { name: b.path, from: was.get(key).cidr, to: b.cidr, inside: 0 };
    byKey.set(key, entry);
    moved.push(entry);
  }
  return moved;
}

/**
 * A copy of the tree with every block that the plan placed fixed at its current range, so
 * adding blocks later cannot move it. Sizes are kept, so removing the CIDR un-pins a block.
 */
export function pinAll(tree, plan) {
  const index = placedIndex(plan);
  const copy = (list, path) =>
    list.map((n) => {
      const p = [...path, n.name];
      const placed = index.get(n.id ?? p.join("/"));
      return { ...n, ...(placed ? { cidr: placed.cidr } : {}), children: copy(n.children || [], p) };
    });
  return copy(tree || [], []);
}
