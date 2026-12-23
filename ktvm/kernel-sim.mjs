/**
 * Reference simulation of a kernel's un-chunked CFG over a finite input window,
 * shared by table synthesis (which records its outcomes) and by the validator
 * (which checks every table entry against it).
 */

import { BitDeque, BitStack } from "./bit-deque.mjs";

/** Block terminators that dispatch through a synthesized table. */
export const TABLE_STEP_OPS = new Set(["table_step", "stack_table_step", "fsm_table_step"]);

/**
 * Exact PEXT-style bit compression matching `vm.mjs`'s `applyInputCompress`.
 */
export function compressBitsWithMask(rawVal, rawBits, mask) {
  let out = 0;
  let bitPos = 0;
  const m = mask >>> 0;
  for (let i = 0; i < rawBits; i++) {
    if ((m >>> i) & 1) {
      out |= ((rawVal >>> i) & 1) << bitPos;
      bitPos++;
    }
  }
  return out;
}

/**
 * Decode a bijective virtual-stack code into its known `depth` and `topBits`.
 */
export function decodeStackCode(code, stackBits) {
  let rem = code;
  for (let depth = 1; rem > 0 && depth <= stackBits; depth++) {
    const count = 1 << depth;
    if (rem <= count) return { depth, topBits: rem - 1 };
    rem -= count;
  }
  return { depth: 0, topBits: 0 };
}

/**
 * Simulate a kernel's reference CFG (`slow_step`) over finite input bit windows
 * (+ optional initial register state and optional initial LIFO BitStack).
 *
 * Returns `{ kind: "CONT"|"EXIT"|"NEED_MORE"|"FAIL", nextQ, shifts, emitWords,
 * emitLens, exitId, stackPop, stackPushWord, stackPushLen, stackCleared }`.
 */
export function simulateKernelReferenceCFG({
  kernel,
  blockMap,
  loopHeader,
  slowLabel,
  regName,
  startQ,
  inputNames,
  inputBits,
  inputWidths,
  outputNames,
  stackName = null,
  initStackBits = 0,
  initStackDepth = 0,
  stackWindowTruncated = initStackDepth > 0,
  exitLabelToId,
  failLabel = "err",
  maxSteps = 256
}) {
  const inDqs = new Map();
  const initLens = new Map();
  for (let p = 0; p < inputNames.length; p++) {
    const dq = new BitDeque(p);
    dq.pushBits(inputBits[p], inputWidths[p]);
    inDqs.set(inputNames[p], dq);
    initLens.set(inputNames[p], inputWidths[p]);
  }
  const outDqs = new Map();
  for (let o = 0; o < outputNames.length; o++) {
    outDqs.set(outputNames[o], new BitDeque(100 + o));
  }
  const regs = new Map((kernel.regs || []).map((r) => [r.name, r.init ?? 0]));
  if (regName) regs.set(regName, startQ);

  // Track stack operations precisely using a symbolic stack suffix + explicit top bits!
  // We track net pops from the initial stack (`baseDepth`) plus newly pushed bits (`pushed[]`)
  // so we can reconstruct exact `(pop_stack, push_stack_word, push_stack_len)`!
  const stacks = new Map((kernel.stacks || []).map((s) => [s.name, new BitStack()]));
  let totalPoppedFromInit = 0;
  const pushedBits = []; // bottom-to-top bits pushed above remaining init stack
  let stackCleared = false;
  if (stackName && initStackDepth > 0) {
    stacks.get(stackName).push(initStackBits, initStackDepth);
  }

  let curBlock = slowLabel;
  let lastValid = null;
  const temps = new Map();

  for (let step = 0; step < maxSteps; step++) {
    if (exitLabelToId.has(curBlock)) {
      // `EXIT` table entries do not carry `next_q`: ONLY if this exit block actually
      // reads `regName` (e.g. `switch_reg`) AND an earlier unrolled iteration modified
      // `regName`, stop at `lastValid` (`CONT`) so the exit sees the updated register!
      const exitBlk = blockMap.get(curBlock);
      const exitReadsReg = Boolean(
        regName && exitBlk && exitBlk.term?.op === "switch_reg" && exitBlk.term.reg === regName
      );
      if (exitReadsReg && regs.get(regName) !== startQ) {
        return lastValid || snapshot("NEED_MORE", {});
      }
      return snapshot("EXIT", { exitId: exitLabelToId.get(curBlock) });
    }
    if (curBlock === failLabel) {
      return snapshot("FAIL", {});
    }
    if (curBlock === loopHeader) {
      lastValid = snapshot("CONT", {});
      // For acyclic FSMs (`loopHeader === null`), stop immediately; for loops, keep unrolling!
      if (!loopHeader) return lastValid;
      curBlock = slowLabel;
      continue;
    }

    const blk = blockMap.get(curBlock);
    if (!blk) return lastValid || snapshot("NEED_MORE", {});
    let jumped = false;

    for (const s of blk.stmts) {
      switch (s.op) {
        case "peek_bits": {
          const dq = inDqs.get(s.src);
          if (!dq || s.offset + s.width > dq.length) {
            return lastValid || snapshot("NEED_MORE", {});
          }
          temps.set(s.dst, dq.peekBitsAt(s.offset, s.width));
          break;
        }
        case "shift_bits":
        case "shift_tag": {
          const dq = inDqs.get(s.src);
          if (!dq || s.width > dq.length) {
            return lastValid || snapshot("NEED_MORE", {});
          }
          dq.shiftBits(s.width);
          break;
        }
        case "push_bits":
          outDqs.get(s.dst).pushBits(parseInt(s.bits, 2), s.width);
          break;
        case "unshift_bits":
          outDqs.get(s.dst).unshiftBits(parseInt(s.bits, 2), s.width);
          break;
        case "set_reg":
          regs.set(s.reg, s.value);
          break;
        case "stack_push": {
          const val = parseInt(s.bits, 2);
          stacks.get(s.stack).push(val, s.width);
          if (s.stack === stackName) {
            for (let b = 0; b < s.width; b++) pushedBits.push((val >>> b) & 1);
          }
          break;
        }
        case "stack_pop": {
          const st = stacks.get(s.stack);
          if (st.length < s.width) {
            // Note: if initial stack was truncated (`initStackDepth === W_k`), we don't know if
            // real stack is truly empty or deeper! Return `lastValid` (or `NEED_MORE`)!
            if (s.stack === stackName && stackWindowTruncated && totalPoppedFromInit >= initStackDepth) {
              return lastValid || snapshot("NEED_MORE", {});
            }
            curBlock = s.onEmpty;
            jumped = true;
          } else {
            const v = st.pop(s.width);
            temps.set(s.dst, v);
            if (s.stack === stackName) {
              for (let b = 0; b < s.width; b++) {
                if (pushedBits.length > 0) pushedBits.pop();
                else totalPoppedFromInit++;
              }
            }
          }
          break;
        }
        case "stack_clear":
          stacks.get(s.stack).clear();
          if (s.stack === stackName) {
            pushedBits.length = 0;
            stackCleared = true;
          }
          break;
        case "drain_guard":
        case "yield":
          break;
        default:
          return lastValid || snapshot("NEED_MORE", {});
      }
      if (jumped) break;
    }
    if (jumped) continue;

    const t = blk.term;
    if (t.op === "goto") {
      curBlock = t.target;
    } else if (t.op === "fail") {
      return snapshot("FAIL", {});
    } else if (t.op === "switch_bits") {
      const val = temps.get(t.src);
      let next = t.defaultTarget;
      for (const c of t.cases) {
        if (parseInt(c.bits, 2) === val) {
          next = c.target;
          break;
        }
      }
      curBlock = next || failLabel;
    } else if (t.op === "switch_reg") {
      const val = regs.get(t.reg);
      const found = t.cases.find((c) => c.value === val);
      curBlock = found ? found.target : failLabel;
    } else {
      return lastValid || snapshot("NEED_MORE", {});
    }
  }
  return lastValid || snapshot("NEED_MORE", {});

  function snapshot(kind, extra) {
    const shifts = inputNames.map((n) => initLens.get(n) - inDqs.get(n).length);
    const emitLens = outputNames.map((n) => outDqs.get(n).length);
    const emitWords = outputNames.map((n) => {
      const dq = outDqs.get(n);
      return dq.length > 0 ? dq.peekBits(dq.length) : 0;
    });
    let pushWord = 0;
    for (let i = 0; i < pushedBits.length; i++) {
      if (pushedBits[i]) pushWord |= (1 << i);
    }
    return {
      kind,
      nextQ: regName ? regs.get(regName) : 0,
      shifts,
      emitWords,
      emitLens,
      popStack: totalPoppedFromInit,
      pushStackWord: pushWord >>> 0,
      pushStackLen: pushedBits.length,
      stackCleared,
      ...extra
    };
  }
}
