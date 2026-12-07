import { canonicalLiveLayout, isForeignTypeId, liveLayoutKey, LIVE_ABI_VERSION, LIVE_MANIFEST_SECTION } from "./live-layout.mjs";
import { createUVMLiveSession, UVMLiveBoundaryError } from "./live-session.mjs";

import { decodeLiveWords, encodeLiveWords } from "./live-transfer.mjs";

export const UVM_LIVE_LINKER_FLAGS = [
  "--no-entry", "--export-memory", "-z", "stack-size=1048576",
  ...["live_prepare", "live_execute", "live_transfer_alloc", "live_output", "live_output_count", "live_rc_objects",
    "live_resume_prepare", "live_resume", "live_cancel"]
    .map(name => `--export=uvm_${name}`)
];

const OK = 0;
const FAILED = 1;
const INVALID = 2;
const HOST_ERROR = 3;
const WAIT = 4;

function freezeLayout(layout) {
  const nodes = canonicalLiveLayout(layout);
  for (const node of nodes) {
    if (node[0] !== "opaque") {
      node[1].forEach(Object.freeze);
      Object.freeze(node[1]);
    }
    Object.freeze(node);
  }
  return Object.freeze(nodes);
}

function readManifest(module) {
  const sections = WebAssembly.Module.customSections(module, LIVE_MANIFEST_SECTION);
  if (sections.length !== 1) throw new TypeError("Expected one uVM live manifest");
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(sections[0]));
  if (data?.abiVersion !== LIVE_ABI_VERSION || !Array.isArray(data.imports) || !Array.isArray(data.types) ||
      !Array.from(data.types).every(isForeignTypeId) || new Set(data.types).size !== data.types.length) {
    throw new TypeError("Invalid uVM live manifest");
  }
  const types = new Set(data.types);
  const layout = input => {
    const result = freezeLayout(input);
    for (const [kind, type] of result) {
      if (kind === "opaque" && !types.has(type)) throw new TypeError("Undeclared uVM live type");
    }
    return result;
  };
  const ids = new Set();
  const imports = data.imports.map(slot => {
    if (!isForeignTypeId(slot?.id) || ids.has(slot.id) ||
        (slot.maySuspend !== undefined && typeof slot.maySuspend !== "boolean")) {
      throw new TypeError("Invalid uVM live import declaration");
    }
    ids.add(slot.id);
    return Object.freeze({ id: slot.id, input: layout(slot.input), output: layout(slot.output),
      maySuspend: slot.maySuspend === true });
  });
  return Object.freeze({
    abiVersion: LIVE_ABI_VERSION, input: layout(data.input), output: layout(data.output),
    imports: Object.freeze(imports), types: Object.freeze([...data.types])
  });
}

function bindImports(manifest, bindings) {
  if (!Array.isArray(bindings)) throw new TypeError("Expected a uVM live bindings array");
  return manifest.imports.map(slot => {
    const matches = bindings.filter(binding =>
      binding?.id === slot.id && binding.abiVersion === LIVE_ABI_VERSION &&
      (binding.maySuspend === undefined ? false : binding.maySuspend) === slot.maySuspend &&
      liveLayoutKey(binding.input) === liveLayoutKey(slot.input) &&
      liveLayoutKey(binding.output) === liveLayoutKey(slot.output) && typeof binding.invoke === "function");
    if (matches.length !== 1) throw new TypeError(`Expected one compatible live binding for ${slot.id}`);
    return matches[0].invoke;
  });
}

/** Instantiate a live artifact with an external request lease ledger. */
export async function instantiateUVMLiveWasm(wasm, { session = createUVMLiveSession(), bindings = [] } = {}) {
  const module = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm);
  const manifest = readManifest(module);
  const imports = bindImports(manifest, bindings);
  let ex;
  let request;
  let closed = false;

  function memoryView(pointer, length) {
    return new DataView(ex.memory.buffer, pointer >>> 0, length);
  }

  function readWords(pointer, count) {
    const view = memoryView(pointer, (count >>> 0) * 8);
    return Array.from({ length: count >>> 0 }, (_, i) => view.getBigUint64(i * 8, true));
  }

  function writeWords(pointer, words) {
    const view = memoryView(pointer, words.length * 8);
    words.forEach((word, i) => view.setBigUint64(i * 8, word, true));
  }

  function guest(call, ...args) {
    try {
      return call(...args);
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        closed = true;
        request.guestTrap = error;
      }
      throw error;
    }
  }

  function safe(action, hostError = 0) {
    if (!request) return hostError;
    try {
      return action();
    } catch (error) {
      if (request.guestTrap && request.guestTrap === error) throw error;
      request.error ??= error;
      return hostError;
    }
  }

  function typeAt(index) {
    const type = manifest.types[index];
    if (!type) throw new TypeError("Unknown uVM live type");
    return type;
  }

  function claimed(lease) {
    if (!request.claimed.has(lease)) throw new UVMLiveBoundaryError("invalid-lease", "Expected a claimed live lease");
  }

  function temporaryHandles() {
    const handles = [];
    const track = handle => {
      handles.push(handle);
      return handle;
    };
    return {
      view: (lease, type) => track(request.ledger.view(lease, type)),
      adopt: (type, value, options) => track(session.adopt(type, value, options)),
      release() {
        const errors = [];
        for (const handle of handles) {
          try { session.release(handle); } catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, "Foreign call cleanup failed");
      }
    };
  }

  const instance = await WebAssembly.instantiate(module, { uvm: {
    live_claim(word, type) {
      return safe(() => {
        const lease = BigInt.asUintN(64, word);
        if (request.claimed.has(lease)) throw new UVMLiveBoundaryError("invalid-lease", "Duplicate live lease");
        request.ledger.borrow(lease, typeAt(type));
        request.claimed.add(lease);
        return 1;
      });
    },
    live_drop(word) {
      return safe(() => {
        const lease = BigInt.asUintN(64, word);
        claimed(lease);
        request.claimed.delete(lease);
        request.ledger.drop(lease);
        return 1;
      });
    },
    live_stage(word, type, output) {
      return safe(() => {
        const lease = BigInt.asUintN(64, word);
        claimed(lease);
        const name = typeAt(type);
        const index = request.ledger.stageExport(lease, name);
        request.staged.push(name);
        memoryView(output, 8).setBigUint64(0, BigInt(index), true);
        return 1;
      });
    },
    live_invoke(index, input, count, output, outputCount) {
      return safe(() => {
        const slot = manifest.imports[index];
        if (!slot) throw new TypeError("Unknown uVM live import");
        const scratch = temporaryHandles();
        let words;
        try {
          const argument = decodeLiveWords(readWords(input, count), slot.input, (lease, type, into, key) => {
            claimed(lease);
            into[key] = scratch.view(lease, type);
          }).value;
          const result = imports[index](argument, {
            borrow: session.borrow, adopt: scratch.adopt, retain: session.retain
          });
          if (result?.status === "FAILED") return FAILED;
          if (result?.status === "WAIT" && slot.maySuspend && !Object.hasOwn(result, "value")) {
            request.pending = slot;
            return WAIT;
          }
          if (result?.status !== "OK") {
            throw new UVMLiveBoundaryError("provider-error", `Live import ${slot.id} failed`);
          }
          words = encodeLiveWords(result.value, slot.output, request.ledger.acquire);
        } finally {
          scratch.release();
        }
        const pointer = guest(ex.uvm_live_transfer_alloc, words.length) >>> 0;
        if (!pointer) throw new RangeError("Live provider result exceeds the transfer limit");
        writeWords(pointer, words);
        memoryView(output, 4).setUint32(0, pointer, true);
        memoryView(outputCount, 4).setUint32(0, words.length, true);
        return OK;
      }, HOST_ERROR);
    }
  } });
  ex = instance.exports;
  if (manifest.imports.some(slot => slot.maySuspend) &&
      [ex.uvm_live_resume_prepare, ex.uvm_live_resume, ex.uvm_live_cancel].some(fn => typeof fn !== "function")) {
    throw new TypeError("Missing uVM live suspension entry points");
  }

  function finish(status) {
    const { ledger, staged } = request;
    const stats = { liveRcObjects: ex.uvm_live_rc_objects() | 0 };
    if (status === FAILED) {
      if (staged.length || request.claimed.size || stats.liveRcObjects) {
        throw new UVMLiveBoundaryError("guest-error", "uVM live execution retained owners after K failure");
      }
      return { status: "FAILED", stats };
    }
    if (status !== OK) throw new UVMLiveBoundaryError("guest-error", `uVM live execution status ${status}`);
    const used = new Set();
    const sites = [];
    const result = decodeLiveWords(readWords(ex.uvm_live_output(), ex.uvm_live_output_count()), manifest.output,
      (index, type, into, key) => {
        const id = Number(index);
        if (staged[id] !== type || used.has(id)) {
          throw new UVMLiveBoundaryError("invalid-lease", "Invalid staged export in live result");
        }
        used.add(id);
        sites.push({ id, into, key });
      });
    if (used.size !== staged.length || request.claimed.size !== 0 || stats.liveRcObjects !== 0) {
      throw new UVMLiveBoundaryError("guest-error", "uVM live execution retained request-local owners");
    }
    const handles = ledger.commit();
    for (const { id, into, key } of sites) into[key] = handles[id];
    return { status: "OK", value: result.value, stats };
  }

  function endRequest() {
    try { request.ledger.abort(); } finally { request = null; }
  }

  function advance(step) {
    try {
      const status = step() | 0;
      request.waiting = status === WAIT || (status === INVALID && request.waiting);
      if (request.error) throw request.error;
      if (status === WAIT && request.pending) {
        request.ticket = Object.freeze(Object.create(null));
        return { status: "WAIT", ticket: request.ticket };
      }
      const completed = finish(status);
      endRequest();
      return completed;
    } catch (error) {
      try {
        if (request?.waiting && !closed && guest(ex.uvm_live_cancel) !== 1) closed = true;
      } catch (trap) {
        closed = true;
        error = new AggregateError([error, trap], "Live request and guest cancellation failed");
      }
      try { if (request) endRequest(); } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Live request and cleanup failed");
      }
      throw error;
    }
  }

  function requireTicket(ticket) {
    if (!ticket || !request?.ticket || ticket !== request.ticket) {
      throw new UVMLiveBoundaryError("invalid-ticket", "Invalid, expired, or cross-instance uVM live ticket");
    }
  }

  return {
    manifest, session,
    execute(value) {
      if (closed || request) throw new UVMLiveBoundaryError("unavailable", "The uVM live instance is closed or already running");
      const ledger = session.beginRequest();
      request = { ledger, claimed: new Set(), staged: [], error: null };
      return advance(() => {
        const input = encodeLiveWords(value, manifest.input, ledger.acquire);
        const pointer = guest(ex.uvm_live_prepare, input.length) >>> 0;
        if (!pointer) throw new RangeError("Live input exceeds the transfer limit");
        writeWords(pointer, input);
        return guest(ex.uvm_live_execute);
      });
    },
    resume(ticket, completion) {
      const status = completion?.status;
      requireTicket(ticket);
      if (status !== "OK" && status !== "FAILED" && status !== "HOST_ERROR") {
        throw new TypeError("Expected OK, FAILED, or HOST_ERROR to resume a live request");
      }
      const { pending, ledger } = request;
      request.ticket = null;
      request.pending = null;
      return advance(() => {
        if (status === "FAILED") return guest(ex.uvm_live_resume, FAILED, 0);
        if (status === "HOST_ERROR") {
          request.error = completion.error ?? new UVMLiveBoundaryError("provider-error", `Live import ${pending.id} failed`);
          return guest(ex.uvm_live_resume, HOST_ERROR, 0);
        }
        const words = encodeLiveWords(completion.value, pending.output, ledger.acquire);
        if (words.length) {
          const pointer = guest(ex.uvm_live_resume_prepare, words.length) >>> 0;
          if (!pointer) throw new RangeError("Live provider result exceeds the transfer limit");
          writeWords(pointer, words);
        }
        return guest(ex.uvm_live_resume, OK, words.length);
      });
    },
    cancel(ticket) {
      requireTicket(ticket);
      request.ticket = null;
      try {
        if (guest(ex.uvm_live_cancel) !== 1) throw new UVMLiveBoundaryError("guest-error", "uVM rejected a valid cancellation");
      } catch (error) {
        closed = true;
        throw error;
      } finally {
        endRequest();
      }
    },
    close() {
      if (request) throw new UVMLiveBoundaryError("unavailable", "Cannot close an active uVM live instance");
      closed = true;
    }
  };
}
