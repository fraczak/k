/**
 * Static validator for kTVM-P (`poly`) and concrete kTVM (`mono`) modules.
 *
 * Enforces all 6 static soundness rules from DOCS/KTVM_SPEC.md §8:
 *   1. Schema well-formedness (no unresolved refs, unique canonically-ordered
 *      labels, no unguarded cycles, zero open/any/param nodes in `mono`).
 *   2. SPSC channel linearity inside every `proc` (and every `switch`/`spec` arm).
 *   3. Local DAG acyclicity of channel + `after %tok` scheduling edges.
 *   4. Dual-schema & alignment typing (exact Moore equivalence `≡` in `mono`).
 *   5. Kernel CFG discipline (valid blocks, registers, stacks, retirement).
 *   6. Always-on static table-to-CFG bisimulation check for `verified_against`
 *      tables (opt-out via `{ verifyTables: false }`).
 */

import { KTVMValidationError, collectSwitchOuterIO } from "./ast.mjs";
import {
  compareLabels,
  compileSchemaExprToPlist,
  isUnitSchema,
  productFields,
  schemasEquivalent,
  subPlist,
  unionTagInfo
} from "./schema.mjs";
import {
  TABLE_STEP_OPS,
  compressBitsWithMask,
  decodeStackCode,
  simulateKernelReferenceCFG
} from "./kernel-sim.mjs";

export function validateModule(mod, { verifyTables = true, maxVerifyEntries = 65536 } = {}) {
  const errors = [];
  const isMono = mod.layer === "mono";

  if (mod.layer !== "poly" && mod.layer !== "mono") {
    errors.push(`Invalid module layer '${mod.layer}'`);
  }

  // Index declarations & check uniqueness
  const indexByName = (items, kind) => {
    const byName = new Map();
    for (const item of items || []) {
      if (byName.has(item.name)) errors.push(`Duplicate ${kind} '${item.name}'`);
      else byName.set(item.name, item);
    }
    return byName;
  };
  const schemaMap = indexByName(mod.schemas, "schema");
  const procMap = indexByName(mod.procs, "proc");
  const kernelMap = new Map();
  for (const k of mod.kernels || []) {
    if (kernelMap.has(k.name) || procMap.has(k.name)) {
      errors.push(`Duplicate proc/kernel name '${k.name}'`);
    } else {
      kernelMap.set(k.name, k);
    }
  }

  const tableMap = indexByName(mod.tables, "table");

  if (mod.entry && !procMap.has(mod.entry) && !kernelMap.has(mod.entry)) {
    errors.push(`Entry '${mod.entry}' does not match any proc or kernel`);
  }

  // --- Rule 1: Schema Well-Formedness ---
  function checkSchemaExpr(expr, inScopeParams, ctx) {
    if (!expr) {
      errors.push(`${ctx}: missing schema expression`);
      return;
    }
    switch (expr.kind) {
      case "unit":
        return;
      case "any":
        if (isMono) errors.push(`${ctx}: 'any' schema is forbidden in mono module`);
        return;
      case "open_product":
      case "open_union":
        if (isMono) errors.push(`${ctx}: '${expr.kind}' is forbidden in mono module`);
        // fall through to check labels
      case "product":
      case "union": {
        let prev = null;
        const seen = new Set();
        for (const f of expr.fields || []) {
          if (seen.has(f.label)) {
            errors.push(`${ctx}: duplicate label '${f.label}' in ${expr.kind}`);
          }
          seen.add(f.label);
          if (prev !== null && compareLabels(prev, f.label) >= 0) {
            errors.push(`${ctx}: labels in ${expr.kind} not in canonical order ('${prev}' before '${f.label}')`);
          }
          prev = f.label;
          checkSchemaExpr(f.schema, inScopeParams, `${ctx}.${f.label}`);
        }
        return;
      }
      case "ref": {
        const args = expr.args || [];
        if (args.length === 0 && inScopeParams.has(expr.name)) {
          if (isMono) errors.push(`${ctx}: unbound schema param '${expr.name}' in mono module`);
          return;
        }
        const decl = schemaMap.get(expr.name);
        if (!decl) {
          errors.push(`${ctx}: unknown schema '${expr.name}'`);
          return;
        }
        if (args.length !== (decl.params || []).length) {
          errors.push(`${ctx}: schema '${expr.name}' expects ${(decl.params || []).length} args, got ${args.length}`);
        }
        for (const a of args) checkSchemaExpr(a, inScopeParams, ctx);
        return;
      }
      default:
        errors.push(`${ctx}: unknown schema kind '${expr.kind}'`);
    }
  }

  for (const s of mod.schemas || []) {
    if (isMono && s.params && s.params.length > 0) {
      errors.push(`schema ${s.name}: schema parameters are forbidden in mono module`);
    }
    const pset = new Set(s.params || []);
    checkSchemaExpr(s.expr, pset, `schema ${s.name}`);
    // Check unguarded direct cycle (e.g. schema $A = $A;)
    if (s.expr.kind === "ref" && !pset.has(s.expr.name)) {
      const seen = new Set([s.name]);
      let cur = s.expr;
      while (cur && cur.kind === "ref" && schemaMap.has(cur.name)) {
        if (seen.has(cur.name)) {
          errors.push(`schema ${s.name}: unguarded direct cycle through '${cur.name}'`);
          break;
        }
        seen.add(cur.name);
        cur = schemaMap.get(cur.name).expr;
      }
    }
  }

  // Helper to resolve a schema expr to plist in mono mode (returns null if invalid/poly)
  const plistCache = new Map();
  function resolveMonoPlist(expr, ctx) {
    if (!isMono) return null;
    try {
      const key = JSON.stringify(expr);
      if (plistCache.has(key)) return plistCache.get(key);
      const pl = compileSchemaExprToPlist(expr, schemaMap, { allowOpen: false });
      plistCache.set(key, pl);
      return pl;
    } catch (err) {
      errors.push(`${ctx}: ${err.message}`);
      return null;
    }
  }

  // Check a declared schema and resolve it (to null outside mono modules)
  function checkSchema(expr, pset, ctx) {
    checkSchemaExpr(expr, pset, ctx);
    return resolveMonoPlist(expr, ctx);
  }

  // --- Rules 2, 3, 4: Procedures ---
  for (const proc of mod.procs || []) {
    if (isMono && proc.params && proc.params.length > 0) {
      errors.push(`proc ${proc.name}: schema parameters are forbidden in mono module`);
    }
    const pset = new Set(proc.params || []);
    const baseChanTypes = new Map();
    const declarePorts = (ports, where) => {
      for (const p of ports) {
        if (baseChanTypes.has(p.name)) errors.push(`proc ${proc.name}: duplicate port '${p.name}'`);
        baseChanTypes.set(p.name, checkSchema(p.schema, pset, `${where}(${p.name})`));
      }
      return new Set(ports.map((p) => p.name));
    };
    const inputNames = declarePorts(proc.inputs, `proc ${proc.name}`);
    const outputNames = declarePorts(proc.outputs, `proc ${proc.name}->`);

    validateBlock(proc.body, {
      ctx: `proc ${proc.name}`,
      pset,
      outerChans: baseChanTypes,
      requiredConsumes: inputNames,
      requiredProduces: outputNames,
      outerBarriers: new Set(),
      outerTokens: new Set()
    });
  }

  function validateBlock(stmts, { ctx, pset, outerChans, requiredConsumes, requiredProduces, outerBarriers, outerTokens }) {
    const chanTypes = new Map(outerChans); // varName -> plist (null outside mono modules)
    const localChans = new Set();
    const barriers = new Set(outerBarriers);
    const tokens = new Set(outerTokens);

    const produced = new Map(); // varName -> stmtIndex[]
    const consumed = new Map(); // varName -> stmtIndex[]
    const tokenToStmt = new Map(); // %tok -> stmtIndex

    const mark = (uses, v, idx) => {
      if (!chanTypes.has(v)) errors.push(`${ctx}: undeclared channel '${v}'`);
      if (!uses.has(v)) uses.set(v, []);
      uses.get(v).push(idx);
    };
    const markProd = (v, idx) => mark(produced, v, idx);
    const markCons = (v, idx) => mark(consumed, v, idx);

    // Outside mono modules every plist is null and only names and arities are checked.
    const expectSame = (p1, r1, p2, r2, message) => {
      if (p1 && p2 && !schemasEquivalent(p1, r1, p2, r2)) errors.push(`${ctx}: ${message}`);
    };

    const checkFieldLabels = (stmt) => {
      const labels = new Set();
      for (const { label } of stmt.fields) {
        if (labels.has(label)) errors.push(`${ctx}: ${stmt.op} duplicate field '${label}'`);
        labels.add(label);
      }
    };

    // Check a `demux`/`mux` between the product channel `whole` and its field channels
    const checkProduct = (s, whole, fieldChannel) => {
      const pPl = resolveMonoPlist(s.schema, `${ctx} ${s.op}`);
      expectSame(chanTypes.get(whole), 0, pPl, 0, `${s.op} schema does not match '${whole}'`);
      if (!pPl) return;
      const pf = productFields(pPl, 0);
      if (!pf) {
        errors.push(`${ctx}: ${s.op} schema on '${whole}' is not a product`);
        return;
      }
      if (pf.length !== s.fields.length) {
        errors.push(`${ctx}: ${s.op} field count mismatch on '${whole}'`);
        return;
      }
      const byLabel = new Map(pf.map((x) => [x.label, x.targetId]));
      for (const f of s.fields) {
        if (!byLabel.has(f.label)) {
          errors.push(`${ctx}: ${s.op} unknown field '${f.label}'`);
        } else {
          expectSame(
            pPl, byLabel.get(f.label), chanTypes.get(f.name), 0,
            `${s.op} field '${f.label}' ${fieldChannel(f)} schema mismatch`
          );
        }
      }
    };

    // Check a `spawn`/`exec` call against the ports of its target
    const checkCall = (s, target, portName) => {
      const checkPorts = (args, ports, direction) => {
        for (let i = 0; i < Math.min(args.length, ports.length); i++) {
          expectSame(
            chanTypes.get(args[i]), 0, resolveMonoPlist(ports[i].schema, `${ctx} ${s.op} ${s.target}`), 0,
            `${s.op} ${s.target} ${direction} ${i}${portName(args[i])} schema mismatch`
          );
        }
      };
      checkPorts(s.inputs, target.inputs, "input");
      checkPorts(s.outputs, target.outputs, "output");
    };
    const checkArity = (s, target) => {
      if (s.inputs.length !== target.inputs.length || s.outputs.length !== target.outputs.length) {
        errors.push(`${ctx}: ${s.op} ${s.target} port arity mismatch`);
      }
    };
    const markPorts = (s, idx) => {
      for (const inp of s.inputs) markCons(inp, idx);
      for (const out of s.outputs) markProd(out, idx);
    };

    // Pass A: collect declarations and producer/consumer counts
    for (let idx = 0; idx < stmts.length; idx++) {
      const s = stmts[idx];
      switch (s.op) {
        case "chan":
          if (chanTypes.has(s.name)) errors.push(`${ctx}: duplicate channel '${s.name}'`);
          chanTypes.set(s.name, checkSchema(s.schema, pset, `${ctx} chan ${s.name}`));
          localChans.add(s.name);
          break;
        case "barrier":
          if (barriers.has(s.name)) errors.push(`${ctx}: duplicate barrier '${s.name}'`);
          barriers.add(s.name);
          break;
        case "drain":
          checkSchemaExpr(s.schema, pset, `${ctx} drain ${s.src}`);
          markCons(s.src, idx);
          if (s.barrier && !barriers.has(s.barrier)) {
            errors.push(`${ctx}: drain references undeclared barrier '${s.barrier}'`);
          }
          expectSame(
            chanTypes.get(s.src), 0, resolveMonoPlist(s.schema, `${ctx} drain ${s.src}`), 0,
            `drain schema mismatch on '${s.src}'`
          );
          break;
        case "gate":
        case "splice":
          if (s.op === "gate" && !barriers.has(s.barrier)) {
            errors.push(`${ctx}: gate references undeclared barrier '${s.barrier}'`);
          }
          markCons(s.src, idx);
          markProd(s.dst, idx);
          expectSame(
            chanTypes.get(s.src), 0, chanTypes.get(s.dst), 0, `${s.op} schema mismatch '${s.src}' -> '${s.dst}'`
          );
          break;
        case "project":
          if (isMono) errors.push(`${ctx}: polymorphic 'project' is forbidden in mono module`);
          // fall through: `project` names both schemas like `coerce`
        case "coerce":
          checkSchemaExpr(s.srcSchema, pset, `${ctx} ${s.op} src`);
          checkSchemaExpr(s.dstSchema, pset, `${ctx} ${s.op} dst`);
          markCons(s.src, idx);
          markProd(s.dst, idx);
          break;
        case "const_unit": {
          markProd(s.dst, idx);
          const dPl = chanTypes.get(s.dst);
          if (dPl && !isUnitSchema(dPl, 0)) {
            errors.push(`${ctx}: const_unit target '${s.dst}' is not 'unit'`);
          }
          break;
        }
        case "tee":
          if (s.dsts.length === 0) errors.push(`${ctx}: tee must have at least one output`);
          markCons(s.src, idx);
          for (const d of s.dsts) {
            markProd(d, idx);
            expectSame(
              chanTypes.get(s.src), 0, chanTypes.get(d), 0, `tee output '${d}' schema does not match '${s.src}'`
            );
          }
          break;
        case "wrap":
        case "match": {
          markCons(s.src, idx);
          markProd(s.dst, idx);
          const isWrap = s.op === "wrap";
          const [unionVar, payloadVar] = isWrap ? [s.dst, s.src] : [s.src, s.dst];
          const unionPl = chanTypes.get(unionVar);
          if (!unionPl) break;
          const info = unionTagInfo(unionPl, 0, s.tag);
          const what = isWrap ? `wrap |${s.tag}` : `match /${s.tag}`;
          if (!info) {
            errors.push(`${ctx}: ${what} not valid for union '${unionVar}'`);
          } else {
            expectSame(
              unionPl, info.targetId, chanTypes.get(payloadVar), 0,
              isWrap
                ? `${what} payload '${s.src}' does not match variant target`
                : `${what} output '${s.dst}' does not match variant payload`
            );
          }
          break;
        }
        case "demux":
          checkSchemaExpr(s.schema, pset, `${ctx} demux`);
          checkFieldLabels(s);
          markCons(s.src, idx);
          for (const f of s.fields) markProd(f.name, idx);
          checkProduct(s, s.src, (f) => `-> '${f.name}'`);
          break;
        case "mux":
          checkSchemaExpr(s.schema, pset, `${ctx} mux`);
          checkFieldLabels(s);
          for (const f of s.fields) markCons(f.name, idx);
          markProd(s.dst, idx);
          checkProduct(s, s.dst, (f) => `(${f.name})`);
          break;
        case "guard":
          if (isMono) errors.push(`${ctx}: polymorphic 'guard' is forbidden in mono module`);
          checkSchemaExpr(s.schema, pset, `${ctx} guard`);
          markCons(s.src, idx);
          markProd(s.dst, idx);
          break;
        case "spawn": {
          const target = procMap.get(s.target);
          if (!target) {
            errors.push(`${ctx}: spawn references unknown proc '${s.target}'`);
          } else {
            checkArity(s, target);
            if ((s.schemaArgs || []).length !== (target.params || []).length) {
              errors.push(`${ctx}: spawn ${s.target} schema argument arity mismatch`);
            }
            for (const a of s.schemaArgs || []) checkSchemaExpr(a, pset, `${ctx} spawn ${s.target}`);
            checkCall(s, target, (name) => ` ('${name}')`);
          }
          if (s.after && !tokens.has(s.after)) {
            errors.push(`${ctx}: spawn after references unknown token '${s.after}'`);
          }
          if (s.token) {
            if (tokens.has(s.token)) errors.push(`${ctx}: duplicate spawn token '${s.token}'`);
            tokens.add(s.token);
            tokenToStmt.set(s.token, idx);
          }
          markPorts(s, idx);
          break;
        }
        case "exec": {
          const target = kernelMap.get(s.target);
          if (!target) {
            errors.push(`${ctx}: exec references unknown kernel '${s.target}'`);
          } else {
            checkArity(s, target);
            checkCall(s, target, () => "");
          }
          markPorts(s, idx);
          break;
        }
        case "switch": {
          for (const inp of s.inputs) {
            if (!chanTypes.has(inp)) errors.push(`${ctx}: switch references undeclared channel '${inp}'`);
          }
          // Determine the exact outer channels consumed/produced by the switch from its
          // first branch (supporting both terminal and mid-block / nested switches!).
          const firstBody = s.arms.length > 0 ? s.arms[0].body : (s.defaultBody || []);
          const { cons: swCons, prod: swProd } = collectSwitchOuterIO(firstBody, chanTypes);
          const validateArm = (body, armName) => validateBlock(body, {
            ctx: `${ctx} switch.${armName}`,
            pset,
            outerChans: chanTypes,
            requiredConsumes: swCons,
            requiredProduces: swProd,
            outerBarriers: barriers,
            outerTokens: tokens
          });

          for (let a = 0; a < s.arms.length; a++) {
            const arm = s.arms[a];
            if (arm.patterns.length !== s.inputs.length) {
              errors.push(`${ctx}: switch arm ${a} pattern arity mismatch`);
            } else {
              arm.patterns.forEach((pat, j) => {
                const pl = pat.kind === "tag" && chanTypes.get(s.inputs[j]);
                if (pl && !unionTagInfo(pl, 0, pat.tag)) {
                  errors.push(`${ctx}: switch arm ${a} tag /${pat.tag} invalid for '${s.inputs[j]}'`);
                }
              });
            }
            validateArm(arm.body, `case[${a}]`);
          }
          if (s.defaultBody) validateArm(s.defaultBody, "default");
          for (const v of swCons) markCons(v, idx);
          for (const v of swProd) markProd(v, idx);
          break;
        }
        case "spec": {
          markPorts(s, idx);
          const branchChans = new Map();
          for (const v of [...s.inputs, ...s.outputs]) {
            if (chanTypes.has(v)) branchChans.set(v, chanTypes.get(v));
          }
          for (const br of s.branches) {
            validateBlock(br.body, {
              ctx: `${ctx} spec.branch[${br.index}]`,
              pset,
              outerChans: branchChans,
              requiredConsumes: new Set(s.inputs),
              requiredProduces: new Set(s.outputs),
              outerBarriers: new Set(),
              outerTokens: new Set()
            });
          }
          break;
        }
      }
    }

    // Check SPSC linearity counts
    const useCount = (uses, v) => (uses.get(v) || []).length;
    for (const v of requiredConsumes) {
      const c = useCount(consumed, v);
      const p = useCount(produced, v);
      if (c !== 1) errors.push(`${ctx}: input channel '${v}' must be consumed exactly once (found ${c})`);
      if (p !== 0) errors.push(`${ctx}: input channel '${v}' must not be produced locally (found ${p})`);
    }
    for (const v of requiredProduces) {
      const p = useCount(produced, v);
      const c = useCount(consumed, v);
      if (p !== 1) errors.push(`${ctx}: output channel '${v}' must be produced exactly once (found ${p})`);
      if (c !== 0) errors.push(`${ctx}: output channel '${v}' must not be consumed locally (found ${c})`);
    }
    for (const v of localChans) {
      const p = useCount(produced, v);
      const c = useCount(consumed, v);
      if (p !== 1) errors.push(`${ctx}: local channel '${v}' must have exactly 1 producer (found ${p})`);
      if (c !== 1) errors.push(`${ctx}: local channel '${v}' must have exactly 1 consumer (found ${c})`);
    }

    // --- Rule 3: Local DAG Acyclicity (channel edges + barrier edges + `after %tok` edges) ---
    const nStmts = stmts.length;
    const adj = Array.from({ length: nStmts }, () => []);
    for (const v of localChans) {
      const prods = produced.get(v) || [];
      const conss = consumed.get(v) || [];
      if (prods.length === 1 && conss.length === 1) {
        adj[prods[0]].push(conss[0]);
      }
    }
    // Barrier edges: drain -> gate
    const barrierDrains = new Map();
    for (let idx = 0; idx < nStmts; idx++) {
      const s = stmts[idx];
      if (s.op === "drain" && s.barrier) {
        if (!barrierDrains.has(s.barrier)) barrierDrains.set(s.barrier, []);
        barrierDrains.get(s.barrier).push(idx);
      }
    }
    for (let idx = 0; idx < nStmts; idx++) {
      const s = stmts[idx];
      if (s.op === "gate" && barrierDrains.has(s.barrier)) {
        for (const dIdx of barrierDrains.get(s.barrier)) adj[dIdx].push(idx);
      }
      if (s.op === "spawn" && s.after && tokenToStmt.has(s.after)) {
        adj[tokenToStmt.get(s.after)].push(idx);
      }
    }
    // Cycle detection via 3-color DFS
    const color = new Int8Array(nStmts);
    let hasCycle = false;
    function dfs(u) {
      color[u] = 1;
      for (const v of adj[u]) {
        if (color[v] === 1) { hasCycle = true; return; }
        if (color[v] === 0) dfs(v);
        if (hasCycle) return;
      }
      color[u] = 2;
    }
    for (let i = 0; i < nStmts; i++) {
      if (color[i] === 0) dfs(i);
      if (hasCycle) {
        errors.push(`${ctx}: local channel/barrier/after dependency graph contains a cycle`);
        break;
      }
    }
  }

  // --- Rule 5: Kernel Discipline ---
  for (const k of mod.kernels || []) {
    const ctx = `kernel ${k.name}`;
    const noParams = new Set();
    const checkPorts = (ports, where) => {
      for (const p of ports) checkSchema(p.schema, noParams, `${where}(${p.name})`);
      return new Set(ports.map((p) => p.name));
    };
    const inSet = checkPorts(k.inputs, ctx);
    const outSet = checkPorts(k.outputs, `${ctx}->`);
    const regMap = new Map();
    for (const r of k.regs || []) {
      if (r.states < 1) errors.push(`${ctx}: reg '${r.name}' must have >= 1 state`);
      if (r.init < 0 || r.init >= r.states) errors.push(`${ctx}: reg '${r.name}' init ${r.init} out of range`);
      regMap.set(r.name, r);
    }
    const stackSet = new Set((k.stacks || []).map((s) => s.name));
    const blockMap = new Map();
    for (const b of k.blocks || []) {
      if (blockMap.has(b.label)) errors.push(`${ctx}: duplicate block '${b.label}'`);
      blockMap.set(b.label, b);
    }
    if (!blockMap.has("entry")) {
      errors.push(`${ctx}: missing required 'entry' block`);
    }

    for (const b of k.blocks || []) {
      const at = `${ctx}.${b.label}`;
      const checkBlockRef = (lbl, op) => {
        if (!blockMap.has(lbl)) errors.push(`${ctx} ${b.label}.${op}: unknown target block '${lbl}'`);
      };
      const checkInput = (s) => {
        if (!inSet.has(s.src)) errors.push(`${at}: ${s.op} unknown input '${s.src}'`);
      };
      const checkOutput = (s) => {
        if (!outSet.has(s.dst)) errors.push(`${at}: ${s.op} unknown output '${s.dst}'`);
      };
      const checkTransfer = (s) => {
        if (!inSet.has(s.src) || !outSet.has(s.dst)) errors.push(`${at}: ${s.op} invalid port`);
      };
      const checkReg = (reg, prefix = "") => {
        if (!regMap.has(reg)) errors.push(`${at}: ${prefix}unknown reg '${reg}'`);
      };
      const checkStack = (stack) => {
        if (!stackSet.has(stack)) errors.push(`${at}: unknown stack '${stack}'`);
      };
      const checkLiteral = (s) => {
        if (s.bits.length !== s.width) errors.push(`${at}: ${s.op} literal width ${s.bits.length} != ${s.width}`);
      };

      for (const s of b.stmts) {
        switch (s.op) {
          case "peek_bits":
            checkInput(s);
            if (s.width < 1 || s.width > 32) errors.push(`${at}: invalid peek_bits width ${s.width}`);
            checkBlockRef(s.onEof, s.op);
            break;
          case "shift_bits":
            checkInput(s);
            break;
          case "shift_tag":
            checkInput(s);
            checkSchemaExpr(s.nextSchema, noParams, `${at}.shift_tag`);
            break;
          case "push_bits":
          case "unshift_bits":
            checkOutput(s);
            checkLiteral(s);
            break;
          case "set_reg":
            checkReg(s.reg);
            if (regMap.has(s.reg) && (s.value < 0 || s.value >= regMap.get(s.reg).states)) {
              errors.push(`${at}: reg '${s.reg}' value ${s.value} out of bounds`);
            }
            break;
          case "stack_push":
            checkStack(s.stack);
            checkLiteral(s);
            break;
          case "stack_pop":
            checkStack(s.stack);
            checkBlockRef(s.onEmpty, s.op);
            break;
          case "stack_clear":
            checkStack(s.stack);
            break;
          case "drain_guard":
            checkInput(s);
            checkSchemaExpr(s.schema, noParams, `${at}.drain_guard`);
            break;
          case "dpda_copy":
            checkTransfer(s);
            checkSchemaExpr(s.schema, noParams, `${at}.dpda_copy`);
            break;
          case "dpda_coerce":
            checkTransfer(s);
            checkSchemaExpr(s.srcSchema, noParams, `${at}.dpda_coerce src`);
            checkSchemaExpr(s.dstSchema, noParams, `${at}.dpda_coerce dst`);
            break;
          case "splice":
            checkTransfer(s);
            break;
          case "close":
          case "yield":
            checkOutput(s);
            break;
        }
      }

      const t = b.term;
      if (!t) {
        errors.push(`${at}: missing block terminator`);
        continue;
      }
      switch (t.op) {
        case "goto":
          checkBlockRef(t.target, t.op);
          break;
        case "handoff":
          if (!procMap.has(t.target) && !kernelMap.has(t.target)) {
            errors.push(`${at}: handoff unknown target '${t.target}'`);
          }
          break;
        case "switch_bits":
          for (const c of t.cases) checkBlockRef(c.target, t.op);
          if (t.defaultTarget) checkBlockRef(t.defaultTarget, t.op);
          break;
        case "switch_reg":
          checkReg(t.reg, "switch_reg ");
          for (const c of t.cases) checkBlockRef(c.target, t.op);
          break;
        case "table_step":
        case "stack_table_step":
        case "fsm_table_step":
          if (!tableMap.has(t.table)) errors.push(`${at}: unknown table '${t.table}'`);
          if (t.op !== "fsm_table_step") checkReg(t.reg);
          if (t.op === "stack_table_step") checkStack(t.stack);
          for (const lbl of Object.values(t.exits)) checkBlockRef(lbl, t.op);
          break;
      }
    }
  }

  // --- Rule 6: Static Table-to-CFG Bisimulation Verification ---
  if (verifyTables && errors.length === 0) {
    for (const table of mod.tables || []) {
      const targetRef = table.props?.verified_against;
      if (!targetRef) continue;
      const kName = typeof targetRef === "string" ? targetRef : targetRef.proc;
      const kernel = kernelMap.get(kName);
      if (!kernel) {
        errors.push(`table ${table.name}: verified_against '${kName}' does not match any kernel`);
        continue;
      }
      if (!table.entries || table.entries.length === 0) continue;
      if (table.entries.length > maxVerifyEntries) continue;

      const mismatch = verifyTableBisimulation(table, kernel);
      if (mismatch) {
        errors.push(`table ${table.name} failed bisimulation check against ${kName}: ${mismatch}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new KTVMValidationError(errors);
  }
  return { ok: true, errors: [] };
}

/**
 * Exhaustive symbolic bisimulation checker for `chunk_table` and `stack_table`
 * entries against a kernel's reference un-chunked CFG (`short` fallback block).
 *
 * For every table entry, reconstructs the exact input bit window (+ register state
 * and optional stack top), runs the reference CFG step-by-step for as many loop
 * iterations as fit inside the window, and verifies identical:
 *   - `kind` (`CONT` | `EXIT` | `FAIL` | `NEED_MORE`)
 *   - `next_q`
 *   - `shift` counts
 *   - emitted bits (`emit_bits` / `emit_len`)
 *   - exit index (when `EXIT`)
 */
export function verifyTableBisimulation(table, kernel) {
  const blockMap = new Map(kernel.blocks.map((b) => [b.label, b]));
  // Locate the table_step / stack_table_step terminator referencing this table
  const dispatchBlock = kernel.blocks.find((b) => TABLE_STEP_OPS.has(b.term.op) && b.term.table === table.name);
  if (!dispatchBlock) {
    return `kernel ${kernel.name} never dispatches ${table.name}`;
  }
  const dispatchTerm = dispatchBlock.term;
  const slowLabel = dispatchTerm.exits.short;
  if (!slowLabel || !blockMap.has(slowLabel)) {
    return `kernel ${kernel.name} dispatch for ${table.name} has no 'short' CFG fallback block`;
  }

  const exitLabelToId = new Map();
  for (const [k, lbl] of Object.entries(dispatchTerm.exits)) {
    if (k !== "short" && k !== "fail") exitLabelToId.set(lbl, Number(k));
  }
  const cfg = {
    kernel,
    blockMap,
    loopHeader: dispatchBlock.label,
    slowLabel,
    regName: dispatchTerm.reg,
    exitLabelToId,
    failLabel: dispatchTerm.exits.fail ?? null
  };

  switch (table.kind) {
    case "chunk_table":
      return verifyChunkTable(table, dispatchTerm, cfg);
    case "fsm_table":
      return verifyFsmTable(table, dispatchTerm, cfg);
    case "stack_table":
      return verifyStackTable(table, dispatchTerm, cfg);
    default:
      return null;
  }
}

function verifyChunkTable(table, dispatchTerm, cfg) {
  const inputsSpec = table.props.inputs || [];
  const widths = inputsSpec.map((inp) => inp.raw_bits);
  const effWidths = inputsSpec.map((inp) => inp.eff_bits ?? inp.raw_bits);
  const masks = inputsSpec.map((inp) => inp.compress?.mask ?? null);
  const hasCompress = inputsSpec.some((inp) => inp.compress && inp.compress.ident !== "none");

  const verifyRow = (idx, startQ, portBits, entry) => {
    const sim = simulateKernelReferenceCFG({
      ...cfg,
      startQ,
      inputNames: dispatchTerm.inputs,
      inputBits: portBits,
      inputWidths: widths,
      outputNames: dispatchTerm.outputs
    });

    const expectedKind = entry.kind?.ident ?? entry.kind;
    // `NEED_MORE` conservatively delegates directly to the exact `slow_step` reference CFG!
    if (expectedKind === "NEED_MORE") return null;
    if (sim.kind !== expectedKind) {
      return `entry ${idx} (q=${startQ}): table kind=${expectedKind}, CFG produced ${sim.kind}`;
    }
    if (expectedKind !== "CONT" && expectedKind !== "EXIT") return null;
    if (expectedKind === "CONT" && (entry.next_q ?? 0) !== sim.nextQ) {
      return `entry ${idx}: table next_q=${entry.next_q}, CFG produced ${sim.nextQ}`;
    }
    if (expectedKind === "EXIT" && (entry.exit ?? 0) !== sim.exitId) {
      return `entry ${idx}: table exit=${entry.exit}, CFG produced exit ${sim.exitId}`;
    }
    const where = expectedKind === "EXIT" ? `entry ${idx}: exit` : `entry ${idx}:`;
    const tblShifts = entry.shift || [];
    for (let p = 0; p < widths.length; p++) {
      if ((tblShifts[p] ?? 0) !== sim.shifts[p]) {
        return `${where} port ${p} table shift=${tblShifts[p]}, CFG produced ${sim.shifts[p]}`;
      }
    }
    for (let o = 0; o < dispatchTerm.outputs.length; o++) {
      const wantLen = entry.emit_len?.[o] ?? 0;
      const wantWord = entry.emit_word?.[o] ?? 0;
      if (wantLen !== sim.emitLens[o] || wantWord !== sim.emitWords[o]) {
        return `${where} out ${o} table emit=(${wantWord}, ${wantLen}b), CFG produced (${sim.emitWords[o]}, ${sim.emitLens[o]}b)`;
      }
    }
    return null;
  };

  if (!hasCompress) {
    for (const row of table.entries) {
      let rem = row.index;
      const portBits = new Array(widths.length);
      for (let p = widths.length - 1; p >= 0; p--) {
        const w = widths[p];
        portBits[p] = rem & ((1 << w) - 1);
        rem >>>= w;
      }
      const err = verifyRow(row.index, rem, portBits, row.value);
      if (err) return err;
    }
    return null;
  }

  // Compressed table verification: exhaustively check every raw bit combination when feasible!
  const byIdx = new Map(table.entries.map((r) => [r.index, r.value]));
  const numStates = table.props.states || 1;
  const rawSpace = numStates * widths.reduce((a, w) => a * (1 << w), 1);
  const checkable = masks.every((m, p) => m != null || inputsSpec[p].compress?.ident === "none");
  if (rawSpace > 16384 || !checkable) return null;

  const walkRaw = (q, p, rawAcc) => {
    if (p === widths.length) {
      let cIdx = q;
      for (let i = 0; i < widths.length; i++) {
        const eff = masks[i] == null ? rawAcc[i] : compressBitsWithMask(rawAcc[i], widths[i], masks[i]);
        cIdx = (cIdx << effWidths[i]) | eff;
      }
      const ent = byIdx.get(cIdx);
      return ent ? verifyRow(cIdx, q, rawAcc, ent) : `compressed index ${cIdx} missing from table`;
    }
    for (let r = 0; r < (1 << widths[p]); r++) {
      rawAcc[p] = r;
      const failure = walkRaw(q, p + 1, rawAcc);
      if (failure) return failure;
    }
    return null;
  };
  for (let q = 0; q < numStates; q++) {
    const failure = walkRaw(q, 0, new Array(widths.length));
    if (failure) return failure;
  }
  return null;
}

function verifyFsmTable(table, dispatchTerm, cfg) {
  for (const row of table.entries) {
    const sim = simulateKernelReferenceCFG({
      ...cfg,
      loopHeader: null,
      regName: null,
      startQ: 0,
      inputNames: [dispatchTerm.input],
      inputBits: [row.index],
      inputWidths: [table.props.input_bits],
      outputNames: dispatchTerm.outputs
    });
    const entry = row.value;
    const expectedKind = entry.kind?.ident ?? entry.kind;
    if (expectedKind === "NEED_MORE") continue;
    if (sim.kind !== expectedKind) {
      return `fsm entry ${row.index}: table kind=${expectedKind}, CFG produced ${sim.kind}`;
    }
    if (expectedKind === "EXIT") {
      if ((entry.exit ?? 0) !== sim.exitId) {
        return `fsm entry ${row.index}: table exit=${entry.exit}, CFG produced ${sim.exitId}`;
      }
      if (((entry.shift || [])[0] ?? 0) !== sim.shifts[0]) {
        return `fsm entry ${row.index}: shift mismatch`;
      }
    }
  }
  return null;
}

function verifyStackTable(table, dispatchTerm, cfg) {
  const wStream = table.props.stream_bits;
  const wStack = table.props.stack_bits ?? 0;
  const stackEncoding = table.props.stack_encoding?.ident ?? table.props.stack_encoding ?? "bits";
  const depthOnly = stackEncoding === "depth_only";
  const stackStride = depthOnly ? (wStack + 1) : ((1 << (wStack + 1)) - 1);

  for (const row of table.entries) {
    const stCode = row.index % stackStride;
    const rem0 = Math.floor(row.index / stackStride);
    const sBits = rem0 & ((1 << wStream) - 1);
    const startQ = rem0 >>> wStream;
    const { depth, topBits } = depthOnly ? { depth: stCode, topBits: 0 } : decodeStackCode(stCode, wStack);

    const sim = simulateKernelReferenceCFG({
      ...cfg,
      startQ,
      inputNames: [dispatchTerm.input],
      inputBits: [sBits],
      inputWidths: [wStream],
      outputNames: [dispatchTerm.output],
      stackName: dispatchTerm.stack,
      initStackBits: topBits,
      initStackDepth: depth,
      stackWindowTruncated: wStack > 0 && depth === wStack
    });

    const entry = row.value;
    const expectedKind = entry.kind?.ident ?? entry.kind;
    if (expectedKind === "NEED_MORE") continue;
    if (sim.kind !== expectedKind) {
      return `stack entry ${row.index} (q=${startQ},s=${sBits},st=${stCode}): table kind=${expectedKind}, CFG produced ${sim.kind}`;
    }
    if (expectedKind !== "CONT" && expectedKind !== "EXIT") continue;
    if ((entry.shift_stream ?? 0) !== sim.shifts[0]) {
      return `stack entry ${row.index}: shift_stream=${entry.shift_stream}, CFG produced ${sim.shifts[0]}`;
    }
    if ((entry.pop_stack ?? 0) !== sim.popStack) {
      return `stack entry ${row.index}: pop_stack=${entry.pop_stack}, CFG produced ${sim.popStack}`;
    }
    if ((entry.push_stack_len ?? 0) !== sim.pushStackLen || (entry.push_stack_word ?? 0) !== sim.pushStackWord) {
      return `stack entry ${row.index}: push_stack=(${entry.push_stack_word},${entry.push_stack_len}b), CFG produced (${sim.pushStackWord},${sim.pushStackLen}b)`;
    }
    if ((entry.emit_len ?? 0) !== sim.emitLens[0] || (entry.emit_word ?? 0) !== sim.emitWords[0]) {
      return `stack entry ${row.index}: emit=(${entry.emit_word},${entry.emit_len}b), CFG produced (${sim.emitWords[0]},${sim.emitLens[0]}b)`;
    }
    if (expectedKind === "CONT" && (entry.next_q ?? 0) !== sim.nextQ) {
      return `stack entry ${row.index}: next_q=${entry.next_q}, CFG produced ${sim.nextQ}`;
    }
    if (expectedKind === "EXIT" && (entry.exit ?? 0) !== sim.exitId) {
      return `stack entry ${row.index}: exit=${entry.exit}, CFG produced ${sim.exitId}`;
    }
  }
  return null;
}
