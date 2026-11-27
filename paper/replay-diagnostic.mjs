import assert from "node:assert/strict";
import { BitDeque } from "../ktvm/bit-deque.mjs";
import { parseModule } from "../ktvm/parser.mjs";
import { validateModule } from "../ktvm/validator.mjs";
import { KTVMRuntime } from "../ktvm/vm.mjs";

const module = parseModule(`
ktvm 0.1 mono entry @choice;
schema $bits = union { 0: $bits, 1: $bits, _: unit };

proc @choice(%xs: $bits) -> (%out: $bits) {
  spec (%xs) -> (%out) {
    branch 0: { spawn @zeros(%xs) -> (%out); }
    branch 1: { splice %xs -> %out; }
  }
}

proc @zeros(%xs: $bits) -> (%out: $bits) {
  switch (%xs) {
    case (/0): {
      chan %rest: $bits;
      match /0 %xs -> %rest;
      spawn @zeros(%rest) -> (%out);
    }
    default: {
      chan %unit: unit;
      match /_ %xs -> %unit;
      wrap |_ %unit -> %out;
    }
  }
}
`);
validateModule(module);

class ReplayDiagnostic extends KTVMRuntime {
  peakReplayBits = 0;

  _stepTap(node) {
    const demand = super._stepTap(node);
    this.peakReplayBits = Math.max(this.peakReplayBits, node.replay.length);
    return demand;
  }
}

const digits = 1024;
for (const oneAtDigit of [1, digits]) {
  const tags = Array(digits).fill(0);
  tags[oneAtDigit - 1] = 1;
  tags.push(2); // The "_" terminator is the third tag in wire order.
  const input = new BitDeque(10000);
  for (const tag of tags) input.pushBits(tag, 2);
  input.close();

  const vm = new ReplayDiagnostic(module);
  const { status, outputDeques, telemetry } = vm.run(module.entry, [input]);
  assert.equal(status, "OK");
  assert.equal(telemetry.specRollbacks, 1);
  const [output] = outputDeques;
  assert.equal(output.length, 2 * tags.length);
  for (const tag of tags) assert.equal(output.shiftBits(2), tag);
  output.release();
  console.log({ oneAtDigit, rollbacks: telemetry.specRollbacks, peakReplayBits: vm.peakReplayBits });
}
