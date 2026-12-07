import { isFullHash } from "../hash.mjs";
import { isClosedPlist, mooreMinimize } from "../ktvm/schema.mjs";

export const WIRE_PROVIDER_ABI = 1;
export const WIRE_PROVIDER_SECTION = "k.uvm.wire-providers";
export const WIRE_PROVIDER_CALL = "borrowed-wire";

function requireField(valid, field) {
  if (!valid) throw new TypeError(`Invalid UVM wire provider ${field}`);
}

function names(value, field) {
  requireField(Array.isArray(value), field);
  requireField(Array.from(value).every(item => typeof item === "string" && item.length > 0), field);
  return Object.freeze([...new Set(value)].sort());
}

function closedLayout(plist, field) {
  requireField(isClosedPlist(plist), field);
  for (const [, edges] of plist) {
    requireField(Array.isArray(edges), field);
    const seen = new Set();
    for (const edge of edges) {
      requireField(Array.isArray(edge) && edge.length === 2, field);
      const [label, target] = edge;
      requireField(typeof label === "string" && !seen.has(label) &&
        Number.isInteger(target) && target >= 0 && target < plist.length, field);
      seen.add(label);
    }
  }
  const layout = mooreMinimize(plist, 0);
  for (const node of layout.plist) {
    node[1].forEach(Object.freeze);
    Object.freeze(node[1]);
    Object.freeze(node);
  }
  Object.freeze(layout.plist);
  return layout;
}

function slotContract(hash, input, output) {
  requireField(isFullHash(hash), "hash");
  const inLayout = closedLayout(input, "input layout");
  const outLayout = closedLayout(output, "output layout");
  return {
    hash,
    input: inLayout.plist,
    output: outLayout.plist,
    inputKey: inLayout.key,
    outputKey: outLayout.key
  };
}

function keyOf({ hash, inputKey, outputKey }) {
  return JSON.stringify([hash, inputKey, outputKey]);
}

export function normalizeWireProviderPolicy(hashes = []) {
  const policy = names(hashes, "compile policy");
  requireField(policy.every(isFullHash), "compile policy hash");
  return policy;
}

export function buildWireProviderSlots(relationContracts, policy = []) {
  const requested = new Set(normalizeWireProviderPolicy(policy));
  const byContract = new Map();
  const byProc = new Map();
  for (const relation of relationContracts) {
    if (!requested.has(relation.hash)) continue;
    const contract = slotContract(relation.hash, relation.input, relation.output);
    const key = keyOf(contract);
    let slot = byContract.get(key);
    if (!slot) {
      slot = Object.freeze({ index: byContract.size, ...contract });
      byContract.set(key, slot);
    }
    byProc.set(relation.proc, slot);
  }
  return {
    byProc,
    manifest: Object.freeze({
      abiVersion: WIRE_PROVIDER_ABI,
      callingConvention: WIRE_PROVIDER_CALL,
      slots: Object.freeze([...byContract.values()])
    })
  };
}

export function readWireProviderManifest(module) {
  const sections = WebAssembly.Module.customSections(module, WIRE_PROVIDER_SECTION);
  if (sections.length === 0) return null;
  requireField(sections.length === 1, "manifest section count");
  const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(sections[0]));
  requireField(manifest?.abiVersion === WIRE_PROVIDER_ABI, "manifest ABI version");
  requireField(manifest.callingConvention === WIRE_PROVIDER_CALL, "manifest calling convention");
  requireField(Array.isArray(manifest.slots) && manifest.slots.length > 0, "manifest slots");
  const keys = new Set();
  const slots = manifest.slots.map((entry, index) => {
    requireField(entry?.index === index, "manifest slot index");
    const contract = slotContract(entry.hash, entry.input, entry.output);
    requireField(entry.inputKey === contract.inputKey && entry.outputKey === contract.outputKey, "manifest layout key");
    const key = keyOf(contract);
    requireField(!keys.has(key), "duplicate manifest slot");
    keys.add(key);
    return Object.freeze({ index, ...contract });
  });
  return Object.freeze({
    abiVersion: WIRE_PROVIDER_ABI,
    callingConvention: WIRE_PROVIDER_CALL,
    slots: Object.freeze(slots)
  });
}

export function bindWireProviders(manifest, rows, { target, capabilities = [] }) {
  requireField(Array.isArray(rows), "registry");
  const supported = new Set(names(capabilities, "host capabilities"));
  const eligible = new Map();
  for (const row of rows) {
    requireField(row && typeof row === "object", "registry row");
    const contract = slotContract(row.hash, row.input, row.output);
    requireField(typeof row.id === "string" && row.id.length > 0, "implementation ID");
    requireField(typeof row.version === "string" && row.version.length > 0, "implementation version");
    requireField(row.target === "native" || row.target === "wasm", "target");
    requireField(Number.isInteger(row.abiVersion) && row.abiVersion > 0, "ABI version");
    requireField(typeof row.callingConvention === "string" && row.callingConvention.length > 0, "calling convention");
    const required = names(row.capabilities ?? [], "capabilities");
    requireField(row.guard == null || typeof row.guard === "function", "guard");
    requireField(typeof row.invoke === "function", "implementation callback");
    if (row.target !== target || row.abiVersion !== manifest.abiVersion ||
        row.callingConvention !== manifest.callingConvention || !required.every(cap => supported.has(cap))) continue;
    const key = keyOf(contract);
    if (!eligible.has(key)) eligible.set(key, []);
    eligible.get(key).push(Object.freeze({ id: row.id, version: row.version, guard: row.guard, invoke: row.invoke }));
  }
  return Object.freeze(manifest.slots.map(slot => Object.freeze(eligible.get(keyOf(slot)) ?? [])));
}
