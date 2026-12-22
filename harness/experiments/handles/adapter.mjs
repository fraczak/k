import assert from "node:assert/strict";
import { Value } from "../../../Value.mjs";
import { INT_LIST_PATTERN, parse, print } from "../../../codecs/int.mjs";
import {
  adaptPolymorphicInputWords, liveCarrierLayout, POLYMORPHIC_SPAN_TYPE,
  PRESENT_LABEL, restorePolymorphicOutputWords
} from "../../../codecs/runtime/polymorphic-wire.mjs";
import { decodeWire, encodeToWire } from "../../../codecs/runtime/prefix-codec.mjs";
import { add } from "../../../foreign/examples/functions.mjs";
import { schemasEquivalent } from "../../../ktvm/schema.mjs";
import { planPolymorphicRelation } from "../../../objects/polymorphic.mjs";
import { parse as parseK } from "../../../parser.mjs";
import { digest, identity, read, readContext } from "../../../tests/foreign/context.mjs";
import {
  compileUVMLiveWasm, generateUVMLiveC, instantiateUVMLiveWasm, normalizeKObject
} from "../../../uvm/index.mjs";
import { createLiveLayouts, isForeignTypeId } from "../../../uvm/live-layout.mjs";
import { decodeLiveWords, encodeLiveWords } from "../../../uvm/live-transfer.mjs";

export const source = `
list[X] = < {} nil, { X car, L cdr } cons > = L;
second = ?list[X] /cons .cdr /cons .car ?X;
second`;
const plan = planPolymorphicRelation(normalizeKObject(source));
const element = "experiment.example/Element@1";
export const vector = "example.org/Vector@1";

// This plan has one pattern variable and no open rows. All opaque leaves
// therefore stand for the same X.
function listLayout(type) {
  return liveCarrierLayout(plan, plan.input).map(([kind, edges]) =>
    kind === "opaque" && edges === POLYMORPHIC_SPAN_TYPE ? [kind, type] : [kind, edges]);
}

function resourceList(handles) {
  const present = value => Value.variant(PRESENT_LABEL, value);
  const nil = Value.variant("nil", {});
  return handles.reduceRight((cdr, car) =>
    Value.variant("cons", { car: present(car), cdr: present(cdr) }), nil);
}

// An explicit codec choice for this experiment only.
export function importInts(wire) {
  const { pattern, value } = decodeWire(wire, { eager: true });
  if (!schemasEquivalent(pattern, 0, INT_LIST_PATTERN, 0)) throw new TypeError("Expected a K list of integers");
  const items = JSON.parse(print(value));
  if (!items.every(x => Number.isInteger(x) && x >= -2147483648 && x <= 2147483647)) {
    throw new RangeError("Integer outside the signed 32-bit range");
  }
  return Int32Array.from(items);
}

export function exportInts(view) {
  if (!(view instanceof Int32Array)) throw new TypeError("Expected an Int32Array");
  return encodeToWire(parse("[" + view.join(",") + "]"), INT_LIST_PATTERN);
}

export async function compileSecond(session) {
  // The private slot can refer to either backing. Never claim that a host
  // object is a k.uvm/WireSpan or pass a generic slot to a provider.
  const input = listLayout(element);
  const { wasmBytes } = await compileUVMLiveWasm(plan.carrierObject, input, {
    relation: plan.relation, output: [["opaque", element]]
  });
  const vm = await instantiateUVMLiveWasm(wasmBytes, { session });
  assert.deepEqual(vm.manifest.imports, []);

  // All slots in one invocation have the same interpretation of X. Only
  // the adapter sees the table. The transfer words index it by occurrence.
  function select(words, entries) {
    const slots = [];
    try {
      for (const entry of entries) slots.push(session.adopt(element, entry));
      const carrier = decodeLiveWords(words, input, (index, type, into, key) => {
        assert.equal(type, element);
        into[key] = slots[Number(index)];
      }).value;
      const result = vm.execute(carrier);
      assert.equal(result.stats.liveRcObjects, 0);
      if (result.status === "FAILED") return { status: "FAILED", words };
      assert.equal(result.status, "OK");
      slots.push(result.value);
      return { status: "OK", words, value: session.borrow(result.value, element) };
    } finally {
      for (const slot of slots) session.release(slot);
    }
  }

  return {
    wire(frame) {
      const state = adaptPolymorphicInputWords(plan, frame);
      const entries = state.handles.map(span => ({ span, frame: state.source }));
      const result = select(state.words, entries);
      if (result.status === "OK") {
        const { span, frame } = result.value;
        assert.equal(frame, state.source);
        // The output of second is exactly one X, hence one index, zero.
        result.value = restorePolymorphicOutputWords(plan, state, [0n], [span]);
      }
      return result;
    },
    resources(type, handles) {
      // The caller owns the inputs for the synchronous call. Give the
      // selected resource its own owner before returning to the caller.
      if (!isForeignTypeId(type)) throw new TypeError("Expected a resource type");
      const entries = [];
      const words = encodeLiveWords(resourceList(handles), input, handle => {
        session.borrow(handle, type);
        return BigInt(entries.push(handle) - 1);
      });
      const result = select(words, entries);
      if (result.status === "OK") result.value = session.retain(result.value, type);
      return result;
    },
    close: () => vm.close()
  };
}

// Use the repository's fixed example catalog. This is not a context loader.
export async function compileChain(session, observe, dispose) {
  const bindings = readContext(read("examples/add-allocating.kv"));
  assert.equal(bindings.length, 1);
  const [binding] = bindings;
  assert.equal(binding.relation.define.operation, "example.org/add@1");
  assert.equal(binding.when, "runtime");
  assert.deepEqual(binding.provider, {
    artifact: { sha256: digest(read("examples/functions.mjs")) },
    entry: "add", target: "ecmascript@2022", abi: "example.org/functions@1",
    carrier: "live", writes: []
  });
  const name = identity(binding);
  const slot = {
    id: binding.relation.define.operation,
    input: [["closed-product", [["dst", 1], ["src", 1]]], ["opaque", vector]],
    output: [
      ["closed-union", [["ok", 1], ["unsuccessful", 2]]],
      ["opaque", vector], ["closed-product", []]
    ]
  };
  // Link the already planned body of second into a closed live program.
  // The import requires a particular X, so this instance uses that type
  // directly. No generic slot or span can cross this import boundary.
  const program = "{ .items second dst, .src src } { " + name + " /ok dst, .src src } " + name + " /ok";
  const carrier = plan.carrierObject;
  const linked = {
    ...carrier,
    rels: { ...carrier.rels, chain: { def: parseK(program).exp } }
  };
  function input(type) {
    const layouts = createLiveLayouts();
    return layouts.subtree(layouts.combine("closed-product", [
      ["items", layouts.read(listLayout(type))], ["src", layouts.read([["opaque", vector]])]
    ]));
  }
  const options = { relation: "chain", imports: { [name]: slot }, output: [["opaque", vector]] };
  for (const type of [element, POLYMORPHIC_SPAN_TYPE]) {
    assert.throws(() => generateUVMLiveC(linked, input(type), options), /Incompatible live layouts/);
  }
  const { wasmBytes } = await compileUVMLiveWasm(linked, input(vector), options);
  const provider = {
    ...slot, abiVersion: 1,
    invoke(pair, host) {
      const dst = host.borrow(pair.product.dst, vector);
      const src = host.borrow(pair.product.src, vector);
      if (!(dst instanceof Int32Array && src instanceof Int32Array)) {
        throw new TypeError("Expected Int32Array views");
      }
      const result = add({ dst, src });
      observe({ dst, src, result });
      if (result.ok instanceof Int32Array) {
        return { status: "OK", value: Value.variant("ok", host.adopt(vector, result.ok, { dispose })) };
      }
      assert.deepEqual(result, { unsuccessful: {} });
      return { status: "OK", value: Value.variant("unsuccessful", Value.product({})) };
    }
  };
  const vm = await instantiateUVMLiveWasm(wasmBytes, { session, bindings: [provider] });
  return {
    execute: (items, src) => vm.execute({ items: resourceList(items), src }),
    close: () => vm.close()
  };
}
