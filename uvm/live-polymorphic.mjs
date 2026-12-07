import {
  adaptPolymorphicInputWords, liveCarrierLayout, POLYMORPHIC_SPAN_TYPE, restorePolymorphicOutputWords
} from "../codecs/runtime/polymorphic-wire.mjs";
import { liveLayoutKey } from "./live-layout.mjs";
import { decodeLiveWords, encodeLiveWords } from "./live-transfer.mjs";
import { UVMLiveBoundaryError } from "./live-session.mjs";
import { instantiateUVMLiveWasm } from "./live-wasm.mjs";
import { readPolymorphicWasmPlan } from "../backends/wasm/src/polymorphic.mjs";

/** Run a compiled live carrier on an arriving k-wire envelope. */
export function bindUVMLivePolymorphic(plan, instance) {
  const input = liveCarrierLayout(plan, plan.input);
  const output = liveCarrierLayout(plan, plan.output);
  if (liveLayoutKey(input) !== liveLayoutKey(instance.manifest.input) ||
      liveLayoutKey(output) !== liveLayoutKey(instance.manifest.output)) {
    throw new TypeError("Compiled live carrier layouts differ from the polymorphic adapter plan");
  }
  if (instance.manifest.imports.length) {
    throw new TypeError("A polymorphic span carrier cannot pass opaque wire spans to foreign imports");
  }
  const { session } = instance;
  return {
    execute(frame, options = {}) {
      const state = adaptPolymorphicInputWords(plan, frame, options);
      const incoming = [];
      const published = [];
      try {
        for (const span of state.handles) incoming.push(session.adopt(POLYMORPHIC_SPAN_TYPE, { span, frame: state.source }));
        const carrier = decodeLiveWords(state.words, input, (index, type, into, key) => {
          const reference = incoming[Number(index)];
          if (type !== POLYMORPHIC_SPAN_TYPE || !reference) {
            throw new UVMLiveBoundaryError("invalid-reference", "Invalid polymorphic input span");
          }
          into[key] = reference;
        }).value;
        const result = instance.execute(carrier);
        if (result.status !== "OK") return { ...result, wire: null };
        const words = encodeLiveWords(result.value, output, (reference, type) => {
          published.push({ reference, type });
          return BigInt(published.length - 1);
        });
        const outgoing = published.map(({ reference, type }) => {
          const { span, frame } = session.borrow(reference, type);
          if (frame !== state.source) {
            throw new UVMLiveBoundaryError("invalid-reference", "Polymorphic result refers to a different input frame");
          }
          return span;
        });
        return { status: "OK", wire: restorePolymorphicOutputWords(plan, state, words, outgoing), stats: result.stats };
      } finally {
        for (const { reference } of published) session.release(reference);
        for (const handle of incoming) session.release(handle);
      }
    },
    close: () => instance.close()
  };
}

export async function instantiateUVMLivePolymorphicWasm(wasm) {
  const module = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm);
  const plan = readPolymorphicWasmPlan(module);
  if (!plan) throw new TypeError("Expected a polymorphic contract for the compiled live carrier");
  const live = await instantiateUVMLiveWasm(module);
  return bindUVMLivePolymorphic(plan, live);
}
