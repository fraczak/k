import assert from "node:assert/strict";
import { KTVMRuntime, splitEnvelopedWire, frameEnvelopedWire } from "../../ktvm/index.mjs";

// Attach counters to a separate reference execution, outside either target's timer.
class ProfileRuntime extends KTVMRuntime {
  allocations = {};
  dispatches = {};
  spawns = new Map();
  replay = new Map();

  _allocNode(scope, kind, props) {
    this.allocations[kind] = (this.allocations[kind] ?? 0) + 1;
    if (kind === "spawn") this.spawns.set(props.target, (this.spawns.get(props.target) ?? 0) + 1);
    return super._allocNode(scope, kind, props);
  }

  _stepNode(node) {
    this.dispatches[node.kind] = (this.dispatches[node.kind] ?? 0) + 1;
    return super._stepNode(node);
  }

  _stepSpec(node) {
    const child = node.activeChild;
    const saved = child?.taps.reduce((sum, tap) => sum + tap.replay.length, 0) ?? 0;
    const previous = this.telemetry.specRollbacks;
    const demand = super._stepSpec(node);
    if (child && node.activeChild !== child) {
      const site = this.replay.get(node.branches);
      site.attempts++;
      site.peakBits = Math.max(site.peakBits, saved);
      if (this.telemetry.specRollbacks > previous) {
        site.rollbacks++;
        site.restoredBits += saved;
      }
    }
    return demand;
  }
}

export function profileNetwork(module, input, expected) {
  const vm = new ProfileRuntime(module);
  // The VM shares the IR's branch array across dynamic instances of a choice.
  for (const proc of module.procs) {
    let ordinal = 0;
    function visit(block) {
      for (const stmt of block) {
        if (stmt.op === "spec") {
          vm.replay.set(stmt.branches, { site: proc.name + "/" + ordinal++,
            attempts: 0, rollbacks: 0, peakBits: 0, restoredBits: 0 });
          for (const branch of stmt.branches) visit(branch.body);
        } else if (stmt.op === "switch") {
          for (const arm of stmt.arms) visit(arm.body);
          visit(stmt.defaultBody ?? []);
        }
      }
    }
    visit(proc.body);
  }
  const { payloadDeque } = splitEnvelopedWire(input);
  const res = vm.run(module.entry, [payloadDeque]);
  assert.equal(res.status, "OK");
  const [out] = res.outputDeques;
  assert.deepEqual(Buffer.from(frameEnvelopedWire(res.outputPlists[0], out)), expected);
  out.release();
  const replay = [...vm.replay.values()].filter(site => site.attempts);
  assert.equal(replay.reduce((n, site) => n + site.rollbacks, 0), res.telemetry.specRollbacks);
  const topSpawns = [...vm.spawns.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  return { allocations: vm.allocations, dispatches: vm.dispatches, topSpawns, replay, ...res.telemetry };
}
