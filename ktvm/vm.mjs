/**
 * Strictly Iterative Small-Step Reference Virtual Machine for concrete `kTVM`.
 *
 * Implements DOCS/KTVM_SPEC.md §5–§7:
 *   - Explicit heap demand stack (zero host call-stack recursion)
 *   - Dual-schema `(prodSchema, consSchema)` + `aligned` enforcement
 *   - O(1) zero-copy `splice`, same-scope `MUX -> DEMUX` bundle fusion
 *   - Strict K partiality via `drain` / `barrier` / `gate`
 *   - Ordered backtracking `spec` with exact `replay` rollback, upstream-failure
 *     abort, and last-branch tail splice
 *   - Sequential sibling settlement (`after %tok` / `as %tok`)
 *   - Compiled `kernel` execution (`reg`, LIFO `BitStack`, `yield`, `handoff`,
 *     `chunk_table`, `stack_table`, `fsm_table`)
 *   - Configurable runtime quotas (`maxBitDequeBytes`, `maxNodes`, `maxSteps`)
 */

import { KTVMSchemaError, collectSwitchOuterIO, unpackInt32Base64 } from "./ast.mjs";
import { parseModule } from "./parser.mjs";
import { BitDeque, BitStack, QuotaTracker } from "./bit-deque.mjs";
import { compressBitsWithMask } from "./kernel-sim.mjs";
import {
  compileSchemaExprToPlist,
  mooreMinimize,
  productFields,
  schemasEquivalent,
  unionTagInfo
} from "./schema.mjs";
import {
  DPDA_RESULT,
  createDpdaCoerce,
  createDpdaCopy,
  createDpdaSkip,
  decodeDequeToValue,
  encodePayloadToDeque,
  frameEnvelopedWire,
  splitEnvelopedWire,
  stepDpdaCoerce,
  stepDpdaCopy,
  stepDpdaSkip
} from "./wire.mjs";
import { choiceWidth } from "../codecs/runtime/prefix-codec.mjs";
import { validateModule } from "./validator.mjs";
import { specializeKTVM } from "./specialize.mjs";

// --- Table Compilation Helpers ---

function applyInputCompress(rawVal, { compress, raw_bits: rawBits }) {
  if (!compress || compress.ident === "none") return rawVal;
  if (Array.isArray(compress.lut)) return compress.lut[rawVal] ?? 0;
  return typeof compress.mask === "number" ? compressBitsWithMask(rawVal, rawBits || 32, compress.mask) : rawVal;
}

const modeOf = (mode) => mode?.ident ?? mode ?? "push";

function toList(val) {
  if (Array.isArray(val)) return val;
  return typeof val === "number" ? [val] : [];
}

function normalizeTableEntry(val) {
  if (!val || typeof val !== "object") return null;
  const emitWord = toList(val.emit_word);
  const emitLen = toList(val.emit_len);
  return {
    kind: val.kind?.ident ?? val.kind,
    next_q: val.next_q ?? 0,
    exit: val.exit ?? 0,
    shift: toList(val.shift),
    emit_word: emitWord,
    emit_len: emitLen,
    // stack_table fields
    shift_stream: val.shift_stream ?? 0,
    pop_stack: val.pop_stack ?? 0,
    push_stack_word: val.push_stack_word ?? 0,
    push_stack_len: val.push_stack_len ?? 0,
    emit_word_single: emitWord[0] ?? 0,
    emit_len_single: emitLen[0] ?? 0
  };
}

function compileTableDecl(decl) {
  const flat = new Map();
  if (Array.isArray(decl.entries)) {
    for (const row of decl.entries) {
      flat.set(row.index, normalizeTableEntry(row.value));
    }
  } else if (decl.packedBase64 && decl.props?.stride) {
    // Compact packed Int32 format: stride words per entry
    // [kindCode (0=CONT,1=EXIT,2=NEED_MORE,3=FAIL), next_q, exit, shift0, ..., emitWord0, ..., emitLen0, ...]
    const arr = unpackInt32Base64(decl.packedBase64);
    const { stride } = decl.props;
    const wordsAt = 3 + ((decl.props.inputs || []).length || 1);
    const nOut = (decl.props.outputs || []).length || 1;
    const count = Math.floor(arr.length / stride);
    for (let i = 0; i < count; i++) {
      const row = Array.from(arr.subarray(i * stride, i * stride + wordsAt + 2 * nOut));
      flat.set(i, {
        kind: ["CONT", "EXIT", "NEED_MORE", "FAIL"][row[0]] || "FAIL",
        next_q: row[1],
        exit: row[2],
        shift: row.slice(3, wordsAt),
        emit_word: row.slice(wordsAt, wordsAt + nOut).map((word) => word >>> 0),
        emit_len: row.slice(wordsAt + nOut)
      });
    }
  }
  return { decl, flat };
}

/** Environment that binds the input and output names of a proc, kernel or branch to channels. */
function bindChannels(inNames, ins, outNames, outs) {
  const env = new Map(inNames.map((name, i) => [name, ins[i]]));
  outNames.forEach((name, i) => env.set(name, outs[i]));
  return env;
}

/** Whether what is left of `src` has the very schema that is still owed on `dst`. */
const canSplice = (src, dst) =>
  src.aligned && schemasEquivalent(src.consSchema, src.consNodeId, dst.prodSchema, dst.prodNodeId);

// --- Kernel Control Flow ---

function jump(node, label) {
  node.pc = label;
  node.stmtIdx = 0;
  return null;
}

/** What a table step does when input `ch` is too short: wait, or go on in the bit-level CFG. */
function refillOrLeave(node, { exits }, ch) {
  if (ch.isOpen) return { needPull: ch };
  return jump(node, ch.isFailed ? exits.fail : exits.short);
}

const shouldYield = (node, out, mode) =>
  mode !== "unshift" && out.cons !== null && out.length >= node.yieldThreshold;

// --- Runtime Engine ---

export class KTVMRuntime {
  constructor(mod, { quota = null } = {}) {
    if (mod.layer !== "mono") {
      throw new KTVMSchemaError("KTVMRuntime only executes concrete 'mono' modules; specialize first");
    }
    this.mod = mod;
    this.quota = quota instanceof QuotaTracker ? quota : new QuotaTracker(quota || {});

    this.schemaMap = new Map((mod.schemas || []).map((s) => [s.name, s]));
    this.procMap = new Map((mod.procs || []).map((p) => [p.name, p]));
    this.kernelMap = new Map((mod.kernels || []).map((k) => [k.name, k]));
    this.tableMap = new Map((mod.tables || []).map((t) => [t.name, compileTableDecl(t)]));
    this.plistCache = new Map();

    this.nextNodeId = 1;
    this.nextChanId = 1;
    this.nextBarrierId = 1;
    this.nextScopeId = 1;

    this.scopes = new Map();
    this._createScope(0, null);

    this.telemetry = {
      steps: 0,
      peakActiveNodes: 0,
      peakBitDequeBytes: 0,
      splices: 0,
      spliceBitsCopied: 0,
      muxDemuxFusions: 0,
      tableLookups: 0,
      specRollbacks: 0,
      specUpstreamAborts: 0,
      specTailSplices: 0,
      afterSettlements: 0
    };
  }

  resolvePlist(schemaExpr) {
    const key = JSON.stringify(schemaExpr);
    let pl = this.plistCache.get(key);
    if (!pl) {
      pl = mooreMinimize(compileSchemaExprToPlist(schemaExpr, this.schemaMap, { allowOpen: false }), 0).plist;
      this.plistCache.set(key, pl);
    }
    return pl;
  }

  _createScope(scopeId, parentId) {
    this.scopes.set(scopeId, {
      id: scopeId,
      parent: parentId,
      nodes: new Set(),
      chans: new Set(),
      barriers: new Set(),
      children: new Set()
    });
    if (parentId !== null && this.scopes.has(parentId)) {
      this.scopes.get(parentId).children.add(scopeId);
    }
  }

  _allocChan(scopeId, plist, name = "") {
    const id = this.nextChanId++;
    const ch = new BitDeque(id, {
      name: name || `%c${id}`,
      prodSchema: plist,
      prodNodeId: 0,
      consSchema: plist,
      consNodeId: 0,
      aligned: true,
      scope: scopeId,
      quota: this.quota
    });
    this.scopes.get(scopeId)?.chans.add(ch);
    return ch;
  }

  _allocBarrier(scopeId, name = "") {
    const b = {
      id: this.nextBarrierId++,
      name,
      scope: scopeId,
      guards: new Set(),
      status: "PENDING" // PENDING | PASSED | FAILED
    };
    this.scopes.get(scopeId)?.barriers.add(b);
    return b;
  }

  _allocNode(scopeId, kind, props) {
    this.quota.addNode();
    const node = {
      id: this.nextNodeId++,
      kind,
      scope: scopeId,
      retired: false,
      inputs: [],
      outputs: [],
      ...props
    };
    this.scopes.get(scopeId)?.nodes.add(node);
    for (const ch of node.inputs) {
      if (ch) ch.cons = node;
    }
    for (const ch of node.outputs) {
      if (ch) ch.prod = node;
    }
    return node;
  }

  _retireNode(node) {
    if (!node || node.retired) return;
    node.retired = true;
    this.quota.removeNode();
    this.scopes.get(node.scope)?.nodes.delete(node);
    // Clean up any kernel-local BitStacks and private unshift buffers
    for (const owned of [node.stacks, node.unshiftBufs]) {
      if (!owned) continue;
      for (const buffer of owned.values()) buffer.release();
      owned.clear();
    }
    for (const ch of node.inputs) {
      if (ch && ch.cons === node) ch.cons = null;
    }
    for (const ch of node.outputs) {
      if (ch && ch.prod === node) ch.prod = null;
    }
  }

  _rebindOutput(prodNode, oldCh, newCh) {
    if (!prodNode) return;
    for (let i = 0; i < prodNode.outputs.length; i++) {
      if (prodNode.outputs[i] === oldCh) prodNode.outputs[i] = newCh;
    }
    for (const bindings of [prodNode.portMap, prodNode.env]) {
      if (!bindings) continue;
      for (const [k, v] of bindings) {
        if (v === oldCh) bindings.set(k, newCh);
      }
    }
    if (prodNode.activeChild) {
      for (const st of prodNode.activeChild.staged) {
        if (st.parentOut === oldCh) st.parentOut = newCh;
      }
    }
  }

  _cancelInput(ch) {
    if (!ch) return;
    ch.cons = null;
    // Note: if upstream producer belongs to an inner chain with no other consumers,
    // releasing unread bits immediately frees quota.
    if (!ch.isOpen) {
      ch.release();
    }
  }

  /** Retire `node` and tell both sides: every output fails, every input is cancelled. */
  _failNode(node) {
    this._retireNode(node);
    for (const out of node.outputs) out.fail();
    for (const input of node.inputs) this._cancelInput(input);
    return null;
  }

  /**
   * Section 3.3 O(1) Zero-Copy Channel Splice: `splice(src -> dst)`.
   */
  _splice(src, dst) {
    if (src === dst) return;
    this.telemetry.splices += 1;

    if (src.isFailed) {
      dst.fail();
      src.prod = null;
      src.cons = null;
      src.release();
      return;
    }

    if (!src.aligned) {
      throw new Error(`kTVM invariant violation: splice on unaligned source channel ${src.name}`);
    }
    if (!schemasEquivalent(src.consSchema, src.consNodeId, dst.prodSchema, dst.prodNodeId)) {
      throw new Error(`kTVM invariant violation: splice schema mismatch (${src.name} -> ${dst.name})`);
    }

    let copied = 0;
    if (dst.length === 0) {
      dst.adoptBufferFrom(src);
    } else if (src.length === 0) {
      // Nothing to move from src
    } else if (dst.length <= src.length) {
      copied = src.unshiftFromDeque(dst);
      dst.adoptBufferFrom(src);
    } else {
      copied = dst.pushFromDeque(src);
    }
    this.telemetry.spliceBitsCopied += copied;

    // Transfer upstream producer obligation & status to `dst` while preserving `dst`'s consumer view
    dst.prodSchema = src.prodSchema;
    dst.prodNodeId = src.prodNodeId;
    dst.status = src.status;
    dst.prod = src.prod;

    if (src.prod) {
      this._rebindOutput(src.prod, src, dst);
    }

    src.prod = null;
    src.cons = null;
    src.release();
  }

  /** Retire `node` and let `src` take over the rest of `dst`. */
  _finishWithSplice(node, src, dst) {
    this._retireNode(node);
    this._splice(src, dst);
    return null;
  }

  _destroyScope(scopeId) {
    // Destroy child scopes first (explicit iterative stack)
    const stack = [scopeId];
    const order = [];
    while (stack.length > 0) {
      const id = stack.pop();
      const s = this.scopes.get(id);
      if (!s) continue;
      order.push(s);
      for (const cid of s.children) stack.push(cid);
    }
    for (let i = order.length - 1; i >= 0; i--) {
      const s = order[i];
      for (const n of [...s.nodes]) {
        if (n.kind === "spec" && n.activeChild) {
          for (const t of n.activeChild.taps) t.replay.release();
        }
        this._retireNode(n);
      }
      for (const ch of [...s.chans]) {
        ch.prod = null;
        ch.cons = null;
        ch.release();
      }
      s.chans.clear();
      s.barriers.clear();
      if (s.parent !== null && this.scopes.has(s.parent)) {
        this.scopes.get(s.parent).children.delete(s.id);
      }
      this.scopes.delete(s.id);
    }
  }

  // --- Network Instantiation ---

  _instantiateBlock(stmts, scopeId, outerEnv, outerBarriers = new Map(), outerTokens = new Map()) {
    const env = new Map(outerEnv);
    const barriers = new Map(outerBarriers);
    const tokens = new Map(outerTokens);

    const chan = (name) => env.get(name);
    const alloc = (kind, inputs, outputs, props) =>
      this._allocNode(scopeId, kind, { inputs: inputs.map(chan), outputs: outputs.map(chan), ...props });
    const orderedNames = (stmt, fields) => {
      const byLabel = new Map(stmt.fields.map((f) => [f.label, f.name]));
      return fields.map((f) => byLabel.get(f.label));
    };

    for (const s of stmts) {
      switch (s.op) {
        case "chan":
          env.set(s.name, this._allocChan(scopeId, this.resolvePlist(s.schema), s.name));
          break;
        case "barrier":
          barriers.set(s.name, this._allocBarrier(scopeId, s.name));
          break;
        case "drain": {
          const schema = this.resolvePlist(s.schema);
          const barrier = s.barrier ? barriers.get(s.barrier) : null;
          const node = alloc("drain", [s.src], [], {
            schema, barrier, dpda: createDpdaSkip(schema, 0), dpdaDone: false
          });
          if (barrier) barrier.guards.add(node);
          break;
        }
        case "gate":
          alloc("gate", [s.src], [s.dst], { barrier: barriers.get(s.barrier) });
          break;
        case "splice":
          alloc("splice", [s.src], [s.dst]);
          break;
        case "coerce":
          alloc("coerce", [s.src], [s.dst], {
            srcSchema: this.resolvePlist(s.srcSchema), dstSchema: this.resolvePlist(s.dstSchema), dpda: null
          });
          break;
        case "const_unit":
          alloc("const_unit", [], [s.dst]);
          break;
        case "tee":
          alloc("tee", [s.src], s.dsts);
          break;
        case "wrap":
        case "match":
          alloc(s.op, [s.src], [s.dst], { tag: s.tag });
          break;
        case "demux": {
          const schema = this.resolvePlist(s.schema);
          const fields = productFields(schema, 0);
          alloc("demux", [s.src], orderedNames(s, fields), { schema, fields, fieldIdx: 0, dpda: null });
          break;
        }
        case "mux": {
          const schema = this.resolvePlist(s.schema);
          const fields = productFields(schema, 0);
          alloc("mux", orderedNames(s, fields), [s.dst], { schema, fields, fieldIdx: 0 });
          break;
        }
        case "spawn": {
          const node = alloc("spawn", s.inputs, s.outputs, {
            target: s.target, afterToken: s.after ? tokens.get(s.after) : null
          });
          if (s.token) {
            tokens.set(s.token, { outputs: [...node.outputs], settled: false, originNode: node });
          }
          break;
        }
        case "exec":
          this._instantiateKernel(s.target, scopeId, s.inputs.map(chan), s.outputs.map(chan));
          break;
        case "switch": {
          // Determine the exact outer channels consumed/produced by this switch's arms
          // (supports both terminal switches and mid-block / nested switches!).
          const firstBody = s.arms.length > 0 ? s.arms[0].body : (s.defaultBody || []);
          const { cons, prod } = collectSwitchOuterIO(firstBody, env);
          alloc("switch", [...cons], [...prod], {
            inspectVars: s.inputs,
            inspectChans: s.inputs.map(chan),
            arms: s.arms,
            defaultBody: s.defaultBody,
            env: new Map(env),
            barriers: new Map(barriers),
            tokens: new Map(tokens)
          });
          break;
        }
        case "spec":
          alloc("spec", s.inputs, s.outputs, {
            inVars: s.inputs, outVars: s.outputs, branches: s.branches, branchIdx: 0, activeChild: null
          });
          break;
        default:
          throw new Error(`Unsupported runtime instruction '${s.op}' in mono kTVM`);
      }
    }
  }

  _instantiateKernel(kernelName, scopeId, ins, outs) {
    const kDecl = this.kernelMap.get(kernelName);
    if (!kDecl) throw new Error(`Unknown kernel '${kernelName}'`);
    const inNames = kDecl.inputs.map((p) => p.name);
    const outNames = kDecl.outputs.map((p) => p.name);
    const portMap = bindChannels(inNames, ins, outNames, outs);
    const regs = new Map((kDecl.regs || []).map((r) => [r.name, r.init ?? 0]));
    const stacks = new Map((kDecl.stacks || []).map((s) => [s.name, new BitStack(this.quota)]));
    const blockMap = new Map(kDecl.blocks.map((b) => [b.label, b]));

    return this._allocNode(scopeId, "kernel", {
      inputs: [...ins],
      outputs: [...outs],
      kernelDecl: kDecl,
      blockMap,
      pc: "entry",
      stmtIdx: 0,
      regs,
      stacks,
      unshiftBufs: new Map(),
      temps: new Map(),
      portMap,
      ownedInputs: new Set(inNames),
      ownedOutputs: new Set(outNames),
      pendingDpda: null,
      yieldThreshold: 64
    });
  }

  // --- Small-Step Node Transitions ---

  _stepNode(node) {
    this.quota.tickStep();
    this.telemetry.steps = this.quota.steps;

    switch (node.kind) {
      case "const_unit":
        return this._stepConstUnit(node);
      case "splice":
        return this._stepSplice(node);
      case "coerce":
        return this._stepCoerce(node);
      case "wrap":
        return this._stepWrap(node);
      case "match":
        return this._stepMatch(node);
      case "demux":
        return this._stepDemux(node);
      case "mux":
        return this._stepMux(node);
      case "tee":
        return this._stepTee(node);
      case "drain":
        return this._stepDrain(node);
      case "gate":
        return this._stepGate(node);
      case "switch":
        return this._stepSwitch(node);
      case "spec":
        return this._stepSpec(node);
      case "tap":
        return this._stepTap(node);
      case "spawn":
        return this._stepSpawn(node);
      case "kernel":
        return this._stepKernel(node);
      default:
        throw new Error(`Unknown node kind '${node.kind}'`);
    }
  }

  _stepConstUnit(node) {
    const out = node.outputs[0];
    this._retireNode(node);
    out.close();
    return null;
  }

  _stepSplice(node) {
    return this._finishWithSplice(node, node.inputs[0], node.outputs[0]);
  }

  _stepCoerce(node) {
    const src = node.inputs[0];
    const dst = node.outputs[0];
    if (!node.dpda) {
      if (canSplice(src, dst)) return this._finishWithSplice(node, src, dst);
      node.dpda = createDpdaCoerce(src.consSchema, src.consNodeId, dst.prodSchema, dst.prodNodeId);
    }
    const res = stepDpdaCoerce(src, dst, node.dpda);
    if (res === DPDA_RESULT.FAILED) return this._failNode(node);
    // DONE: ensure src settles cleanly (CLOSED, 0 leftover bits)
    if (src.isOpen) return { needPull: src };
    if (res === DPDA_RESULT.NEED_BITS || src.isFailed || src.length > 0) return this._failNode(node);
    this._retireNode(node);
    src.release();
    dst.close();
    return null;
  }

  /** Splice when both ends of `node` agree by now, otherwise degrade in-place to `coerce`. */
  _spliceOrCoerce(node) {
    const src = node.inputs[0];
    const dst = node.outputs[0];
    if (canSplice(src, dst)) return this._finishWithSplice(node, src, dst);
    node.kind = "coerce";
    node.dpda = null;
    return null;
  }

  _stepWrap(node) {
    const dst = node.outputs[0];
    const info = unionTagInfo(dst.prodSchema, dst.prodNodeId, node.tag);
    if (!info) return this._failNode(node);
    dst.pushBits(info.ordinal, info.width);
    dst.prodNodeId = info.targetId;
    return this._spliceOrCoerce(node);
  }

  _stepMatch(node) {
    const src = node.inputs[0];
    const info = unionTagInfo(src.consSchema, src.consNodeId, node.tag);
    if (!info) return this._failNode(node);
    if (src.length < info.width) return src.isOpen ? { needPull: src } : this._failNode(node);
    if (src.peekBits(info.width) !== info.ordinal) return this._failNode(node);
    src.shiftBits(info.width);
    src.consNodeId = info.targetId;
    src.aligned = true;
    return this._spliceOrCoerce(node);
  }

  /** Same-scope MUX -> DEMUX O(1) bundle fusion over the channel `bundle` between both nodes. */
  _fuseMuxDemux(muxNode, demuxNode, bundle) {
    this._retireNode(muxNode);
    this._retireNode(demuxNode);
    bundle.prod = null;
    bundle.cons = null;
    bundle.release();
    demuxNode.outputs.forEach((out, i) => this._splice(muxNode.inputs[i], out));
    this.telemetry.muxDemuxFusions += 1;
    return null;
  }

  _stepDemux(node) {
    const src = node.inputs[0];
    const outs = node.outputs;
    const fields = node.fields;

    // Same-scope MUX -> DEMUX O(1) bundle fusion!
    if (
      node.fieldIdx === 0 &&
      (outs.length === 0 || outs[0].length === 0) &&
      src.length === 0 &&
      src.aligned &&
      src.prod &&
      src.prod.kind === "mux" &&
      src.prod.scope === node.scope &&
      src.prod.fieldIdx === 0 &&
      schemasEquivalent(src.consSchema, src.consNodeId, src.prod.schema, 0)
    ) {
      return this._fuseMuxDemux(src.prod, node, src);
    }

    if (fields.length === 0) {
      if (src.isOpen) return { needPull: src };
      this._retireNode(node);
      src.release();
      return null;
    }

    // Stream fields 0 .. m-2 with DPDA copy, then zero-copy splice final field m-1!
    while (node.fieldIdx < fields.length - 1) {
      const i = node.fieldIdx;
      const dst = outs[i];
      if (!node.dpda) {
        node.dpda = createDpdaCopy(node.schema, fields[i].targetId);
      }
      const res = stepDpdaCopy(src, dst, node.dpda);
      if (res === DPDA_RESULT.NEED_BITS && src.isOpen) return { needPull: src };
      if (res !== DPDA_RESULT.DONE) return this._failRemainingDemux(node, i);
      // Field i complete!
      dst.close();
      node.dpda = null;
      node.fieldIdx += 1;
    }

    // Final field m-1: `src` now sits at exact aligned boundary of fields[m-1]!
    src.consSchema = node.schema;
    src.consNodeId = fields[node.fieldIdx].targetId;
    src.aligned = true;
    return this._finishWithSplice(node, src, outs[node.fieldIdx]);
  }

  _failRemainingDemux(node, fromIdx) {
    this._retireNode(node);
    for (const out of node.outputs.slice(fromIdx)) out.fail();
    this._cancelInput(node.inputs[0]);
    return null;
  }

  _stepMux(node) {
    const ins = node.inputs;
    const dst = node.outputs[0];
    const fields = node.fields;

    // Symmetric same-scope MUX -> DEMUX O(1) bundle fusion!
    if (
      node.fieldIdx === 0 &&
      dst.length === 0 &&
      dst.aligned &&
      dst.cons &&
      dst.cons.kind === "demux" &&
      dst.cons.scope === node.scope &&
      dst.cons.fieldIdx === 0 &&
      (dst.cons.outputs.length === 0 || dst.cons.outputs[0].length === 0) &&
      schemasEquivalent(dst.consSchema, dst.consNodeId, node.schema, 0) &&
      schemasEquivalent(dst.cons.schema, 0, node.schema, 0)
    ) {
      return this._fuseMuxDemux(node, dst.cons, dst);
    }

    if (fields.length === 0) {
      this._retireNode(node);
      dst.close();
      return null;
    }

    // Stream fields 0 .. m-2, then O(1) tail-splice final field m-1!
    while (node.fieldIdx < fields.length - 1) {
      const i = node.fieldIdx;
      const src = ins[i];
      if (src.length > 0) {
        dst.pushFromDeque(src);
      }
      if (src.isFailed) return this._failNode(node);
      if (src.isOpen) {
        return { needPull: src };
      }
      // src is CLOSED and empty
      src.cons = null;
      src.release();
      node.fieldIdx += 1;
    }

    // Final field m-1: narrow prodSchema and execute O(1) tail-splice!
    dst.prodSchema = node.schema;
    dst.prodNodeId = fields[node.fieldIdx].targetId;
    return this._finishWithSplice(node, ins[node.fieldIdx], dst);
  }

  _stepTee(node) {
    const src = node.inputs[0];
    const liveOuts = node.outputs.filter((o) => o && o.isOpen);

    if (liveOuts.length === 0) {
      this._retireNode(node);
      this._cancelInput(src);
      return null;
    }

    // Single-survivor splice degradation
    if (liveOuts.length === 1 && canSplice(src, liveOuts[0])) {
      return this._finishWithSplice(node, src, liveOuts[0]);
    }

    if (src.length > 0) {
      // Transfer up to 256 bits per step
      let burst = 0;
      while (src.length > 0 && burst < 256) {
        const chunk = Math.min(src.length, 30);
        const bits = src.shiftBits(chunk);
        for (const o of liveOuts) o.pushBits(bits, chunk);
        burst += chunk;
      }
      return null;
    }

    if (src.isOpen) {
      return { needPull: src };
    }
    this._retireNode(node);
    src.release();
    for (const o of liveOuts) {
      if (src.isClosed) o.close();
      else o.fail();
    }
    return null;
  }

  _stepDrain(node) {
    const src = node.inputs[0];

    if (!node.dpdaDone) {
      const res = stepDpdaSkip(src, node.dpda);
      if (res === DPDA_RESULT.NEED_BITS && src.isOpen) return { needPull: src };
      if (res !== DPDA_RESULT.DONE) return this._failBarrierDrain(node);
      node.dpdaDone = true;
    }

    // Verify source reaches CLOSED cleanly (catches failed unit producers!)
    if (src.isOpen) return { needPull: src };
    if (src.isFailed || src.length > 0) return this._failBarrierDrain(node);
    return this._settleDrain(node, "PASSED");
  }

  _failBarrierDrain(node) {
    return this._settleDrain(node, "FAILED");
  }

  _settleDrain(node, status) {
    const bar = node.barrier;
    this._retireNode(node);
    this._cancelInput(node.inputs[0]);
    if (!bar) return null;
    bar.guards.delete(node);
    if (status === "FAILED" || (bar.status === "PENDING" && bar.guards.size === 0)) bar.status = status;
    return null;
  }

  _stepGate(node) {
    const bar = node.barrier;
    const src = node.inputs[0];
    const dst = node.outputs[0];

    if (bar.status === "PENDING") {
      if (bar.guards.size === 0) {
        bar.status = "PASSED";
      } else {
        // Drive first pending guard drain directly!
        const nextGuard = bar.guards.values().next().value;
        return { needStepNode: nextGuard };
      }
    }

    if (bar.status === "PASSED") return this._finishWithSplice(node, src, dst);
    return this._failNode(node);
  }

  _stepSwitch(node) {
    const { arms, inspectChans } = node;
    const tags = inspectChans.map(() => null);

    for (let j = 0; j < inspectChans.length; j++) {
      // Only read positions that are actually tested by any arm
      if (!arms.some(({ patterns }) => patterns[j]?.kind === "tag")) continue;
      const ch = inspectChans[j];
      const [kind, edges] = ch.consSchema[ch.consNodeId];
      if (kind !== "closed-union" || edges.length === 0) return this._failSwitch(node);
      const w = choiceWidth(edges.length);
      if (ch.length < w) return ch.isOpen ? { needPull: ch } : this._failSwitch(node);
      const ord = ch.peekBits(w);
      if (ord >= edges.length) return this._failSwitch(node);
      tags[j] = edges[ord][0];
    }

    // Match first matching arm (patterns are prefix-disjoint)
    const matches = ({ patterns }) => patterns.every((p, j) => p.kind !== "tag" || p.tag === tags[j]);
    const chosenBody = arms.find(matches)?.body || node.defaultBody;
    if (!chosenBody) return this._failSwitch(node);

    const { scope, env, barriers, tokens } = node;
    this._retireNode(node);
    this._instantiateBlock(chosenBody, scope, env, barriers, tokens);
    return null;
  }

  _failSwitch(node) {
    return this._failNode(node);
  }

  _stepTap(node) {
    const parentCh = node.parentCh;
    const childCh = node.outputs[0];
    const replay = node.replay;

    if (parentCh.length > 0) {
      const chunk = Math.min(parentCh.length, 30);
      const bits = parentCh.shiftBits(chunk);
      replay.pushBits(bits, chunk);
      childCh.pushBits(bits, chunk);
      return null;
    }
    if (parentCh.isOpen) {
      return { needPull: parentCh };
    }
    if (parentCh.isClosed) {
      this._retireNode(node);
      childCh.close();
      return null;
    }
    // parentCh.isFailed
    node.sawUpstreamFailure = true;
    this._retireNode(node);
    childCh.fail();
    return null;
  }

  _stepSpec(node) {
    const branches = node.branches;
    const parentIns = node.inputs;
    const parentOuts = node.outputs;

    // Empty choice -> fail immediately
    if (branches.length === 0) return this._failNode(node);

    // Immediate upstream failure check
    for (const pIn of parentIns) {
      if (pIn.isFailed) {
        this.telemetry.specUpstreamAborts += 1;
        if (node.activeChild) this._destroyScope(node.activeChild.scopeId);
        this._retireNode(node);
        for (const o of parentOuts) o.fail();
        return null;
      }
    }

    if (!node.activeChild) {
      // Rule 3: Last-branch tail splice!
      if (node.branchIdx === branches.length - 1) {
        this.telemetry.specTailSplices += 1;
        const env = bindChannels(node.inVars, parentIns, node.outVars, parentOuts);
        this._retireNode(node);
        this._instantiateBlock(branches[node.branchIdx].body, node.scope, env);
        return null;
      }

      // Speculative branch i < k - 1: create child scope + TAPs + staging outputs
      const childScopeId = this.nextScopeId++;
      this._createScope(childScopeId, node.scope);

      const chans = this.scopes.get(childScopeId).chans;
      const allocView = (name, schema, nodeId, aligned) => new BitDeque(this.nextChanId++, {
        name,
        prodSchema: schema,
        prodNodeId: nodeId,
        consSchema: schema,
        consNodeId: nodeId,
        aligned,
        scope: childScopeId,
        quota: this.quota
      });

      const taps = parentIns.map((parentCh) => {
        const { name, consSchema, consNodeId } = parentCh;
        const replay = allocView(`%replay_${name}`, consSchema, consNodeId, true);
        const childCh = allocView(`%tap_${name}`, consSchema, consNodeId, parentCh.aligned);
        chans.add(childCh);
        const tapNode = this._allocNode(childScopeId, "tap", {
          inputs: [],
          outputs: [childCh],
          parentCh,
          replay,
          sawUpstreamFailure: false
        });
        parentCh.cons = tapNode;
        return { parentCh, childCh, replay, tapNode };
      });

      const staged = parentOuts.map((parentOut) => {
        const { name, prodSchema, prodNodeId } = parentOut;
        const childOut = allocView(`%stage_${name}`, prodSchema, prodNodeId, true);
        chans.add(childOut);
        return { childOut, parentOut };
      });

      const env = bindChannels(
        node.inVars, taps.map((t) => t.childCh), node.outVars, staged.map((st) => st.childOut)
      );
      this._instantiateBlock(branches[node.branchIdx].body, childScopeId, env);
      node.activeChild = { scopeId: childScopeId, taps, staged };
    }

    const { scopeId, taps, staged } = node.activeChild;

    // Check failure of any staging output
    const anyFailed = staged.some((st) => st.childOut.isFailed);
    if (anyFailed) {
      const upstreamFailed = taps.some((t) => t.parentCh.isFailed || t.tapNode.sawUpstreamFailure);
      if (upstreamFailed) {
        // Rule 1 (Upstream Failure Abort): fail outputs immediately, DO NOT try branch i+1!
        this.telemetry.specUpstreamAborts += 1;
        for (const t of taps) {
          if (t.parentCh.cons === t.tapNode) t.parentCh.cons = null;
          t.replay.release();
        }
        node.activeChild = null;
        this._destroyScope(scopeId);
        this._retireNode(node);
        for (const o of parentOuts) o.fail();
        return null;
      }

      // Local mismatch rollback: destroy child scope, restore parent inputs bit-for-bit!
      this.telemetry.specRollbacks += 1;
      for (const t of taps) {
        if (t.parentCh.cons === t.tapNode) t.parentCh.cons = node;
      }
      node.activeChild = null;
      this._destroyScope(scopeId);
      for (const t of taps) {
        t.parentCh.unshiftFromDeque(t.replay);
        t.replay.release();
      }
      node.branchIdx += 1;
      return null;
    }

    // Check commit (all staging outputs CLOSED)
    const allClosed = staged.every((st) => st.childOut.isClosed);
    if (allClosed) {
      for (const t of taps) {
        // If branch left unread tapped bits, return them to parentCh
        if (t.childCh.length > 0) {
          t.parentCh.unshiftFromDeque(t.childCh);
        }
        if (t.parentCh.cons === t.tapNode) t.parentCh.cons = null;
        t.replay.release();
      }
      // Splice staged outputs to parent outputs BEFORE destroying child scope!
      const childChans = this.scopes.get(scopeId)?.chans;
      for (const st of staged) childChans?.delete(st.childOut);
      node.activeChild = null;
      this._retireNode(node);
      for (const st of staged) this._splice(st.childOut, st.parentOut);
      this._destroyScope(scopeId);
      return null;
    }

    // Drive first still-OPEN staging output!
    const nextOpen = staged.find((st) => st.childOut.isOpen);
    return { needPull: nextOpen.childOut };
  }

  _stepSpawn(node) {
    // Pre-expansion sequential sibling settlement (`after %tok`)!
    if (node.afterToken && !node.afterToken.settled) {
      const pendingOut = node.afterToken.outputs.find((ch) => ch.isOpen);
      if (pendingOut) {
        return { needPull: pendingOut };
      }
      node.afterToken.settled = true;
      this.telemetry.afterSettlements += 1;
    }

    const proc = this.procMap.get(node.target);
    if (!proc) throw new Error(`Unknown proc '${node.target}'`);

    const names = (ports) => ports.map((p) => p.name);
    const env = bindChannels(names(proc.inputs), node.inputs, names(proc.outputs), node.outputs);
    this._retireNode(node);
    this._instantiateBlock(proc.body, node.scope, env);
    return null;
  }

  _getKernelUnshiftBuf(node, portName) {
    let ub = node.unshiftBufs.get(portName);
    if (!ub) {
      ub = new BitDeque(this.nextChanId++, { name: `%ub_${portName}`, scope: node.scope, quota: this.quota });
      node.unshiftBufs.set(portName, ub);
    }
    return ub;
  }

  _flushKernelUnshiftBuf(node, portName, dst) {
    const ub = node.unshiftBufs.get(portName);
    if (!ub) return;
    node.unshiftBufs.delete(portName);
    if (ub.length > 0) {
      if (dst.length === 0) dst.adoptBufferFrom(ub);
      else dst.pushFromDeque(ub);
    }
    ub.release();
  }

  // --- Compiled Kernel Execution ---

  _stepKernel(node) {
    const blk = node.blockMap.get(node.pc);
    if (!blk) throw new Error(`Kernel ${node.kernelDecl.name}: missing block '${node.pc}'`);
    const port = (name) => node.portMap.get(name);

    // Execute statements in current basic block
    for (; node.stmtIdx < blk.stmts.length; node.stmtIdx += 1) {
      const s = blk.stmts[node.stmtIdx];
      switch (s.op) {
        case "peek_bits": {
          const ch = port(s.src);
          if (ch.length < s.offset + s.width) {
            if (ch.isOpen) return { needPull: ch };
            if (ch.isFailed) return this._failKernel(node);
            // CLOSED with insufficient bits -> jump to `onEof`
            return jump(node, s.onEof);
          }
          node.temps.set(s.dst, ch.peekBitsAt(s.offset, s.width));
          break;
        }
        case "shift_bits":
        case "shift_tag": {
          const ch = port(s.src);
          if (ch.length < s.width) {
            if (ch.isOpen) return { needPull: ch };
            return this._failKernel(node);
          }
          ch.shiftBits(s.width);
          ch.aligned = s.op === "shift_tag";
          if (ch.aligned) {
            ch.consSchema = this.resolvePlist(s.nextSchema);
            ch.consNodeId = 0;
          }
          break;
        }
        case "push_bits":
          port(s.dst).pushBits(parseInt(s.bits, 2), s.width);
          break;
        case "unshift_bits":
          this._getKernelUnshiftBuf(node, s.dst).unshiftBits(parseInt(s.bits, 2), s.width);
          break;
        case "set_reg":
          node.regs.set(s.reg, s.value);
          break;
        case "stack_push":
          node.stacks.get(s.stack).push(parseInt(s.bits, 2), s.width);
          break;
        case "stack_pop": {
          const st = node.stacks.get(s.stack);
          if (st.length < s.width) return jump(node, s.onEmpty);
          node.temps.set(s.dst, st.pop(s.width));
          break;
        }
        case "stack_clear":
          node.stacks.get(s.stack).clear();
          break;
        case "drain_guard": {
          const ch = port(s.src);
          node.pendingDpda ??= { state: createDpdaSkip(this.resolvePlist(s.schema), 0), done: false };
          if (!node.pendingDpda.done) {
            const res = stepDpdaSkip(ch, node.pendingDpda.state);
            if (res === DPDA_RESULT.NEED_BITS && ch.isOpen) return { needPull: ch };
            if (res !== DPDA_RESULT.DONE) return this._failKernel(node);
            node.pendingDpda.done = true;
          }
          if (ch.isOpen) return { needPull: ch };
          if (ch.isFailed || ch.length > 0) return this._failKernel(node);
          node.pendingDpda = null;
          node.ownedInputs.delete(s.src);
          ch.cons = null;
          ch.release();
          break;
        }
        case "dpda_copy":
        case "dpda_coerce": {
          const src = port(s.src);
          const isCopy = s.op === "dpda_copy";
          node.pendingDpda ??= isCopy
            ? createDpdaCopy(this.resolvePlist(s.schema), 0)
            : createDpdaCoerce(this.resolvePlist(s.srcSchema), 0, this.resolvePlist(s.dstSchema), 0);
          const res = (isCopy ? stepDpdaCopy : stepDpdaCoerce)(src, port(s.dst), node.pendingDpda);
          if (res === DPDA_RESULT.NEED_BITS && src.isOpen) return { needPull: src };
          if (res !== DPDA_RESULT.DONE) return this._failKernel(node);
          node.pendingDpda = null;
          break;
        }
        case "splice": {
          const src = port(s.src);
          const dst = this._releaseOutput(node, s.dst);
          node.ownedInputs.delete(s.src);
          if (src.cons === node) src.cons = null;
          this._splice(src, dst);
          break;
        }
        case "close":
          this._releaseOutput(node, s.dst).close();
          break;
        case "yield": {
          const dst = port(s.dst);
          node.yieldThreshold = s.threshold;
          if (dst.length >= s.threshold && dst.cons !== null) {
            node.stmtIdx += 1;
            return { yielded: true };
          }
          break;
        }
        default:
          throw new Error(`Unsupported kernel stmt '${s.op}'`);
      }
    }

    // Execute block terminator
    const t = blk.term;
    switch (t.op) {
      case "goto":
        return jump(node, t.target);
      case "retire":
        this._retireNode(node);
        return null;
      case "fail":
        return this._failKernel(node);
      case "handoff": {
        const inputs = t.inputs.map(port);
        const outputs = t.outputs.map(port);
        this._retireNode(node);
        if (this.kernelMap.has(t.target)) {
          this._instantiateKernel(t.target, node.scope, inputs, outputs);
        } else {
          this._allocNode(node.scope, "spawn", { inputs, outputs, target: t.target, afterToken: null });
        }
        return null;
      }
      case "switch_bits": {
        const val = node.temps.get(t.src);
        const next = t.cases.find((c) => parseInt(c.bits, 2) === val)?.target ?? t.defaultTarget;
        return next ? jump(node, next) : this._failKernel(node);
      }
      case "switch_reg": {
        const val = node.regs.get(t.reg);
        const found = t.cases.find((c) => c.value === val);
        return found ? jump(node, found.target) : this._failKernel(node);
      }
      case "table_step":
      case "stack_table_step":
      case "fsm_table_step": {
        const table = this.tableMap.get(t.table);
        // Unpopulated/placeholder table -> fall back seamlessly to exact `short` CFG!
        if (!table || table.flat.size === 0) return jump(node, t.exits.short || t.exits.fail);
        if (t.op === "table_step") return this._execTableStep(node, t);
        if (t.op === "stack_table_step") return this._execStackTableStep(node, t);
        return this._execFsmTableStep(node, t);
      }
      default:
        throw new Error(`Unsupported kernel terminator '${t.op}'`);
    }
  }

  /** Give up the output port `name` with everything written to it, and return its channel. */
  _releaseOutput(node, name) {
    const dst = node.portMap.get(name);
    this._flushKernelUnshiftBuf(node, name, dst);
    node.ownedOutputs.delete(name);
    if (dst.prod === node) dst.prod = null;
    return dst;
  }

  _failKernel(node) {
    this._retireNode(node);
    for (const name of node.ownedOutputs) node.portMap.get(name)?.fail();
    for (const name of node.ownedInputs) this._cancelInput(node.portMap.get(name));
    return null;
  }

  /** Append `width` bits to output `ch`, or put them in front of what the kernel wrote (`unshift`). */
  _emitWord(node, portName, ch, mode, word, width) {
    if (mode === "unshift") this._getKernelUnshiftBuf(node, portName).unshiftBits(word, width);
    else ch.pushBits(word, width);
  }

  _lookupEntry({ flat }, index) {
    this.telemetry.tableLookups += 1;
    return flat.get(index);
  }

  /** Go on at state `q` within the same step of the node, which still counts as a step. */
  _continueTable(node, t, q) {
    node.regs.set(t.reg, q);
    this.quota.tickStep();
    this.telemetry.steps = this.quota.steps;
  }

  _execTableStep(node, t) {
    const table = this.tableMap.get(t.table);
    const inputsSpec = table.decl.props.inputs || [];
    const outputsSpec = table.decl.props.outputs || [];
    const inChs = t.inputs.map((v) => node.portMap.get(v));
    const outChs = t.outputs.map((v) => node.portMap.get(v));
    const modes = outChs.map((_, o) => modeOf(outputsSpec[o]?.mode));

    // Hot burst (bounded to keep cooperative yield and quota responsive)
    for (let iter = 0; iter < 32; iter++) {
      // Cooperative yield check if downstream consumer exists (skip unshift-mode outputs!)
      for (let o = 0; o < outChs.length; o++) {
        if (shouldYield(node, outChs[o], modes[o])) return { yielded: true };
      }

      // Compute flat index: (((q << W_eff0) | c0) << W_eff1) | c1 ...
      for (let p = 0; p < inChs.length; p++) {
        if (inChs[p].length < inputsSpec[p].raw_bits) return refillOrLeave(node, t, inChs[p]);
      }
      let idx = node.regs.get(t.reg);
      for (let p = 0; p < inChs.length; p++) {
        const spec = inputsSpec[p];
        const eff = applyInputCompress(inChs[p].peekBits(spec.raw_bits), spec);
        idx = (idx << (spec.eff_bits ?? spec.raw_bits)) | eff;
      }

      const entry = this._lookupEntry(table, idx);
      if (!entry) return jump(node, t.exits.short || t.exits.fail);
      if (entry.kind === "NEED_MORE") return jump(node, t.exits.short);
      if (entry.kind === "FAIL") return jump(node, t.exits.fail);

      // Apply shifts & emits
      for (let p = 0; p < inChs.length; p++) inChs[p].shiftBits(entry.shift[p] ?? 0);
      this._emitEntry(node, t, entry, outChs, modes);
      if (entry.kind === "EXIT") return jump(node, t.exits[String(entry.exit)]);
      // kind === "CONT" -> continue hot loop!
      this._continueTable(node, t, entry.next_q);
    }
    return null;
  }

  _emitEntry(node, t, entry, outChs, modes) {
    for (let o = 0; o < outChs.length; o++) {
      const width = entry.emit_len[o] ?? 0;
      if (width > 0) this._emitWord(node, t.outputs[o], outChs[o], modes[o], entry.emit_word[o] ?? 0, width);
    }
  }

  _execStackTableStep(node, t) {
    const table = this.tableMap.get(t.table);
    const { props } = table.decl;
    const wStream = props.stream_bits;
    const wStack = props.stack_bits ?? 0;
    const isDepthOnly = (props.stack_encoding?.ident ?? props.stack_encoding) === "depth_only";
    const stackStride = isDepthOnly ? wStack + 1 : (1 << (wStack + 1)) - 1;
    const outMode = modeOf(props.output_mode);

    const inCh = node.portMap.get(t.input);
    const outCh = node.portMap.get(t.output);
    const st = node.stacks.get(t.stack);

    for (let iter = 0; iter < 32; iter++) {
      if (shouldYield(node, outCh, outMode)) return { yielded: true };
      if (inCh.length < wStream) return refillOrLeave(node, t, inCh);

      const d = Math.min(st.length, wStack);
      const stCode = isDepthOnly ? d : ((1 << d) - 1) + st.peekTop(d);
      const q = node.regs.get(t.reg);
      const idx = (((q << wStream) | inCh.peekBits(wStream)) * stackStride) + stCode;
      const entry = this._lookupEntry(table, idx);
      if (!entry || entry.kind === "NEED_MORE") return jump(node, t.exits.short);
      if (entry.kind === "FAIL") return jump(node, t.exits.fail);

      if (entry.shift_stream > 0) inCh.shiftBits(entry.shift_stream);
      if (entry.pop_stack > 0) st.pop(entry.pop_stack);
      if (entry.push_stack_len > 0) st.push(entry.push_stack_word, entry.push_stack_len);
      if (entry.emit_len_single > 0) {
        this._emitWord(node, t.output, outCh, outMode, entry.emit_word_single, entry.emit_len_single);
      }
      if (entry.kind === "EXIT") return jump(node, t.exits[String(entry.exit)]);
      this._continueTable(node, t, entry.next_q);
    }
    return null;
  }

  _execFsmTableStep(node, t) {
    const table = this.tableMap.get(t.table);
    const { input_bits: wRaw, output_modes: outModes = [] } = table.decl.props;
    const inCh = node.portMap.get(t.input);
    if (inCh.length < wRaw) return refillOrLeave(node, t, inCh);

    const entry = this._lookupEntry(table, inCh.peekBits(wRaw));
    if (!entry || entry.kind === "NEED_MORE") return jump(node, t.exits.short);
    if (entry.kind === "FAIL") return jump(node, t.exits.fail);

    inCh.shiftBits(entry.shift[0] ?? 0);
    const outChs = t.outputs.map((v) => node.portMap.get(v));
    this._emitEntry(node, t, entry, outChs, outChs.map((_, o) => modeOf(outModes[o])));
    return entry.kind === "EXIT" ? jump(node, t.exits[String(entry.exit)]) : null;
  }

  // --- Strictly Iterative Demand-Driven Pull Scheduler ---

  /**
   * Drive all `rootOuts` to completion (`CLOSED` or `FAILED`) using an explicit
   * heap demand stack (zero host call-stack recursion).
   */
  driveToCompletion(rootOuts) {
    // Demand stack frames: { kind: "chan", ch } | { kind: "node", node }
    const demandStack = [];

    for (const rootOut of rootOuts) {
      while (rootOut.isOpen) {
        if (!rootOut.prod) {
          throw new Error(`Deadlock/unproduced channel '${rootOut.name}' is OPEN with no producer`);
        }
        demandStack.push({ kind: "chan", ch: rootOut });

        while (demandStack.length > 0) {
          const top = demandStack[demandStack.length - 1];
          let targetNode = null;

          if (top.kind === "chan") {
            const ch = top.ch;
            if (!ch.isOpen || !ch.prod) {
              demandStack.pop();
              continue;
            }
            targetNode = ch.prod;
          } else {
            if (top.node.retired) {
              demandStack.pop();
              continue;
            }
            targetNode = top.node;
          }

          const outcome = this._stepNode(targetNode);

          if (outcome && outcome.needPull) {
            if (outcome.needPull.isOpen && !outcome.needPull.prod) {
              throw new Error(
                `Deadlock/unproduced channel '${outcome.needPull.name}' pulled by ${targetNode.kind} (${targetNode.kernelDecl?.name || targetNode.target || ""})`
              );
            }
            demandStack.push({ kind: "chan", ch: outcome.needPull });
          } else if (outcome && outcome.needStepNode) {
            demandStack.push({ kind: "node", node: outcome.needStepNode });
          } else if (outcome && outcome.yielded) {
            // Cooperative yield: pop current producer frame so downstream consumer resumes!
            demandStack.pop();
          } else {
            // Normal progress: if we were fulfilling an upstream pull on an internal channel
            // that now has readable finalized bits (or settled), pop back to its consumer immediately!
            if (top.kind === "chan") {
              const ch = top.ch;
              if (!ch.isOpen || (demandStack.length > 1 && ch.length > 0)) {
                demandStack.pop();
              }
            } else if (top.node.retired) {
              demandStack.pop();
            }
          }
        }
      }
    }

    this.telemetry.peakActiveNodes = this.quota.peakNodes;
    this.telemetry.peakBitDequeBytes = this.quota.peakBitDequeBytes;
    this.telemetry.steps = this.quota.steps;
  }

  /**
   * Execute an entry procedure or kernel on pre-populated closed input `BitDeque`s.
   */
  run(entryName, inputDeques) {
    const entry = entryName || this.mod.entry;
    if (!entry) throw new Error("KTVMRuntime.run requires an entry name");

    const proc = this.procMap.get(entry);
    const target = proc || this.kernelMap.get(entry);
    if (!target) throw new Error(`Unknown entry '${entry}'`);
    if (target.inputs.length !== inputDeques.length) {
      throw new Error(`Entry '${entry}' expects ${target.inputs.length} inputs, got ${inputDeques.length}`);
    }

    const rootIns = inputDeques.map((dq, i) => {
      const expectedPl = this.resolvePlist(target.inputs[i].schema);
      dq.prodSchema = expectedPl;
      dq.prodNodeId = 0;
      dq.consSchema = expectedPl;
      dq.consNodeId = 0;
      dq.aligned = true;
      dq.scope = 0;
      if (!dq.quota) {
        dq.quota = this.quota;
        this.quota.addBufferBytes(dq.words.byteLength);
      }
      return dq;
    });

    const outputPlists = target.outputs.map((o) => this.resolvePlist(o.schema));
    const rootOuts = target.outputs.map((o, i) => this._allocChan(0, outputPlists[i], o.name));

    if (proc) {
      this._allocNode(0, "spawn", {
        inputs: rootIns,
        outputs: rootOuts,
        target: entry,
        afterToken: null
      });
    } else {
      this._instantiateKernel(entry, 0, rootIns, rootOuts);
    }

    this.driveToCompletion(rootOuts);

    const failed = rootOuts.some((o) => o.isFailed);
    if (!failed) {
      // Detach rootOuts from scope 0 before cleanup so callers can consume them!
      const rootChans = this.scopes.get(0)?.chans;
      for (const o of rootOuts) rootChans?.delete(o);
    }
    this._destroyScope(0);

    return {
      status: failed ? "FAILED" : "OK",
      outputDeques: failed ? [] : rootOuts,
      outputPlists,
      telemetry: { ...this.telemetry }
    };
  }
}

// --- High-Level Runners ---

function cloneDequeBits(src) {
  const copy = new BitDeque(-99, {
    prodSchema: src.prodSchema,
    prodNodeId: src.prodNodeId,
    consSchema: src.consSchema,
    consNodeId: src.consNodeId,
    aligned: src.aligned
  });
  for (let off = 0; off < src.length; off += 30) {
    const chunk = Math.min(src.length - off, 30);
    copy.pushBits(src.peekBitsAt(off, chunk), chunk);
  }
  if (src.isClosed) copy.close();
  return copy;
}

/** Decode the value in `dq` and leave its bits in place. */
function readValue(dq, plist) {
  const copy = cloneDequeBits(dq);
  const value = decodeDequeToValue(copy, plist, 0, { exact: true });
  copy.release();
  return value;
}

/**
 * Execute a `kTVM` (or `kTVM-P` with `inputPlists`) module on K `Value`s or `BitDeque`s.
 */
export function executeKTVM(moduleOrSource, inputsArg, opts = {}) {
  const parsed = typeof moduleOrSource === "string" ? parseModule(moduleOrSource) : moduleOrSource;
  const entryName = opts.entry || parsed.entry;
  const rawInputs = Array.isArray(inputsArg) ? inputsArg : [inputsArg];

  let monoMod = parsed;
  let monoEntry = entryName;

  if (parsed.layer === "poly") {
    if (!opts.inputPlists) {
      throw new KTVMSchemaError("Executing a 'poly' kTVM-P module requires `opts.inputPlists` or `executeKTVMWire`");
    }
    const spec = specializeKTVM(parsed, entryName, opts.inputPlists, {
      useCache: opts.useCache !== false,
      validate: opts.validate !== false
    });
    monoMod = spec.module;
    monoEntry = spec.entry;
  } else if (opts.validate !== false) {
    validateModule(monoMod, { verifyTables: opts.verifyTables !== false });
  }

  const quota = new QuotaTracker(opts.quota || {});
  const vm = new KTVMRuntime(monoMod, { quota });
  const target = vm.procMap.get(monoEntry) || vm.kernelMap.get(monoEntry);
  if (!target) throw new Error(`Unknown entry '${monoEntry}'`);

  const inputDeques = rawInputs.map((item, i) => {
    if (item instanceof BitDeque) {
      if (item.isOpen) item.close();
      return item;
    }
    const pl = vm.resolvePlist(target.inputs[i].schema);
    const dq = new BitDeque(10000 + i, { prodSchema: pl, consSchema: pl, quota });
    encodePayloadToDeque(item, pl, dq, 0);
    dq.close();
    return dq;
  });

  const res = vm.run(monoEntry, inputDeques);
  if (res.status === "FAILED") {
    return { status: "FAILED", telemetry: res.telemetry };
  }

  const values = opts.decodeValues === false
    ? null
    : res.outputDeques.map((dq, i) => readValue(dq, res.outputPlists[i]));

  return {
    status: "OK",
    outputDeques: res.outputDeques,
    values,
    value: values ? values[0] : null,
    outputPlists: res.outputPlists,
    telemetry: res.telemetry
  };
}

/**
 * Full end-to-end enveloped `k-wire` execution:
 *   enveloped wire bytes -> split header -> boundary specialization (`kTVM-P` -> `kTVM`)
 *   -> iterative execution -> framed enveloped output `k-wire` bytes.
 */
export function executeKTVMWire(moduleOrSource, envelopedWireBuffer, opts = {}) {
  const parsed = typeof moduleOrSource === "string" ? parseModule(moduleOrSource) : moduleOrSource;
  const entryName = opts.entry || parsed.entry;
  const quota = new QuotaTracker(opts.quota || {});

  // 1. Split & validate incoming k-wire envelope strictly iteratively
  const { plist: inPlist, payloadDeque } = splitEnvelopedWire(envelopedWireBuffer, {
    quota,
    trusted: Boolean(opts.trusted)
  });

  // 2. Boundary specialization / compatibility check (throws KTVMSchemaError on mismatch)
  let spec;
  try {
    spec = specializeKTVM(parsed, entryName, inPlist, {
      useCache: opts.useCache !== false,
      validate: opts.validate !== false
    });
  } catch (err) {
    payloadDeque.release();
    throw err;
  }

  if (parsed.layer === "mono" && opts.validate !== false) {
    validateModule(spec.module, { verifyTables: opts.verifyTables !== false });
  }

  // 3. Execute concrete mono module
  const vm = new KTVMRuntime(spec.module, { quota });
  const res = vm.run(spec.entry, [payloadDeque]);
  if (res.status === "FAILED") {
    return {
      status: "FAILED",
      specialized: spec,
      telemetry: res.telemetry
    };
  }

  const outDeque = res.outputDeques[0];
  const outPlist = res.outputPlists[0];

  const value = opts.decodeValue === false ? null : readValue(outDeque, outPlist);

  // 4. Frame output payload with derived closed output schema header
  const wire = frameEnvelopedWire(outPlist, outDeque);
  outDeque.release();

  return {
    status: "OK",
    wire,
    value,
    outputPlist: outPlist,
    specialized: spec,
    telemetry: res.telemetry
  };
}
