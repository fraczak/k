import { isForeignTypeId } from "./live-layout.mjs";

export class UVMLiveBoundaryError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const MAX_LEASE_ID = (1n << 64n) - 1n;
const liveHandles = new WeakSet();

export function isUVMLiveHandle(value) {
  return liveHandles.has(value);
}

function checkType(entry, type) {
  if (type != null && entry.type !== type) {
    throw new UVMLiveBoundaryError("type-mismatch", `Expected ${type}, received ${entry.type}`);
  }
  return entry;
}

/** A host-owned resource table shared by any instances in the same session. */
export function createUVMLiveSession() {
  const handles = new WeakMap();
  const slots = [];
  const freeSlots = [];
  let nextLease = 1n;

  function adoptEntry(type, value, dispose) {
    if (!isForeignTypeId(type)) {
      throw new TypeError("Expected a qualified and versioned foreign type ID");
    }
    if (dispose != null && typeof dispose !== "function") {
      throw new TypeError("Expected a foreign resource disposal callback");
    }
    const index = freeSlots.pop() ?? slots.length;
    const generation = (slots[index]?.generation ?? 0n) + 1n;
    const entry = { index, generation, type, value, dispose, owners: 1 };
    slots[index] = { generation, entry };
    return entry;
  }

  function releaseEntry(entry) {
    entry.owners--;
    if (entry.owners === 0) {
      slots[entry.index].entry = null;
      freeSlots.push(entry.index);
      entry.dispose?.(entry.value);
    }
  }

  function drain(entries) {
    const errors = [];
    for (const entry of entries) {
      try {
        releaseEntry(entry);
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }

  function ownedHandle(entry) {
    const handle = Object.freeze(Object.create(null));
    handles.set(handle, entry);
    liveHandles.add(handle);
    return handle;
  }

  function entryFor(handle, type) {
    const entry = handles.get(handle);
    if (!entry || slots[entry.index]?.generation !== entry.generation) {
      throw new UVMLiveBoundaryError("invalid-reference", "Invalid, released, or cross-session foreign reference");
    }
    return checkType(entry, type);
  }

  return Object.freeze({
    adopt(type, value, { dispose = null } = {}) {
      return ownedHandle(adoptEntry(type, value, dispose));
    },
    retain(handle, type) {
      const entry = entryFor(handle, type);
      entry.owners++;
      return ownedHandle(entry);
    },
    release(handle) {
      const entry = entryFor(handle);
      handles.delete(handle);
      releaseEntry(entry);
    },
    borrow(handle, type) {
      return entryFor(handle, type).value;
    },
    beginRequest() {
      const leases = new Map();
      const staged = [];
      let active = true;

      function requireActive() {
        if (!active) throw new UVMLiveBoundaryError("closed-request", "The live request has ended");
      }

      function leaseId() {
        requireActive();
        if (nextLease > MAX_LEASE_ID) {
          throw new UVMLiveBoundaryError("lease-space", "This session exhausted its request lease IDs");
        }
        return nextLease++;
      }

      function fromLease(id, type) {
        requireActive();
        const entry = leases.get(id);
        if (!entry) throw new UVMLiveBoundaryError("invalid-lease", "Invalid or released request lease");
        return checkType(entry, type);
      }

      function endRequest() {
        active = false;
        const local = [...leases.values()];
        leases.clear();
        return local;
      }

      return Object.freeze({
        acquire(handle, type) {
          const id = leaseId();
          const entry = entryFor(handle, type);
          entry.owners++;
          leases.set(id, entry);
          return id;
        },
        adopt(type, value, { dispose = null } = {}) {
          const id = leaseId();
          leases.set(id, adoptEntry(type, value, dispose));
          return id;
        },
        borrow(id, type) {
          return fromLease(id, type).value;
        },
        view(id, type) {
          const entry = fromLease(id, type);
          entry.owners++;
          return ownedHandle(entry);
        },
        drop(id) {
          const entry = fromLease(id);
          leases.delete(id);
          releaseEntry(entry);
        },
        stageExport(id, type) {
          const entry = fromLease(id, type);
          entry.owners++;
          staged.push(entry);
          return staged.length - 1;
        },
        commit() {
          requireActive();
          const errors = drain(endRequest());
          if (errors.length) {
            throw new AggregateError(errors.concat(drain(staged.splice(0))), "Foreign request cleanup failed");
          }
          return staged.splice(0).map(ownedHandle);
        },
        abort() {
          if (!active) return;
          const errors = drain(endRequest().concat(staged.splice(0)));
          if (errors.length) throw new AggregateError(errors, "Foreign request cleanup failed");
        }
      });
    }
  });
}
