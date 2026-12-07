import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Value } from "../Value.mjs";
import {
  CPU_IMAGE_TYPE, importCPUImage, exportCPUImagePixels, halfCPUImage, grayCPUImage
} from "../uvm/cpu-images.mjs";
import { compileUVMLiveWasm, createUVMLiveSession, generateUVMLiveC, instantiateUVMLiveWasm } from "../uvm/index.mjs";

const deviceType = "image.example/DeviceImage@1";
const cpu = [["opaque", CPU_IMAGE_TYPE]];
const image = [["opaque", deviceType]];
function slot(name, input = image, output = image, maySuspend = false) {
  return { id: `image.example/${name}@1`, input, output, maySuspend };
}
const imports = {
  upload: slot("upload", cpu), half: slot("half"), gray: slot("gray"),
  readback: slot("readback", image, cpu, true), isBright: slot("isBright", image, image, true),
  forceFail: slot("forceFail")
};
const input = [
  ["closed-union", [["pipeline", 1], ["discard", 2], ["read", 2], ["predicate", 2], ["device", 1], ["recursive", 3]]],
  ...cpu, ...image, ["closed-union", [["leaf", 2], ["next", 3]]]
];
const walkLayout = [["closed-union", [["leaf", 1], ["next", 0]]], ...image];
const options = { imports, signatures: { walk: { input: walkLayout, output: image } } };
const source = `
  chosen = < { half tmp, forceFail failure } .tmp, () >;
  inspect = < { () keep, isBright isBright check } .check |bright, |dim >;
  walk = < /leaf isBright, /next walk >;
  < /pipeline upload { half gray down, half other } .down readback |pixels,
    /discard chosen |unchanged, /predicate inspect, /read readback |pixels,
    /device upload |unchanged, /recursive walk |bright >
`;

const red = [255, 0, 0, 255];
const bytes = new Uint8Array(40).fill(0xee);
bytes.set([0, 0, 0, 255, ...red, ...red, ...red], 4);
bytes.set([0, 255, 0, 255, 0, 0, 255, 255, ...red, ...red], 24);
const golden = importCPUImage(bytes, { width: 4, height: 2, offset: 4, stride: 20 });

function mockDevice(session) {
  const token = {};
  const jobs = [];
  const transfers = [];
  const halves = [];
  const deallocated = [];
  const state = { lost: false, threshold: 0, waits: 0, transfers, halves, deallocated };
  const ok = value => ({ status: "OK", value });
  const failed = { status: "FAILED" };
  const wait = { status: "WAIT" };

  function imageFor(ref) {
    const value = session.borrow(ref, deviceType);
    if (value.device !== token) throw new Error("Wrong image device");
    return value;
  }

  function enqueue(inRef, outRef, action) {
    if (state.lost) throw new Error("Mock device lost");
    const dependency = inRef && imageFor(inRef).ready;
    const inputOwner = inRef && session.retain(inRef, deviceType);
    const outputOwner = outRef && session.retain(outRef, deviceType);
    const event = { state: "pending" };
    if (dependency?.state === "pending") state.waits++;
    if (outRef) imageFor(outRef).ready = event;
    jobs.push(() => {
      assert.notEqual(dependency?.state, "pending", "the producer must settle before the consumer");
      try {
        if (state.lost || dependency?.state === "error") throw new Error("Mock device lost");
        const result = action(inputOwner);
        event.state = "ready";
        return result;
      } catch (error) {
        event.state = "error";
        return { status: "HOST_ERROR", error };
      } finally {
        if (inputOwner) session.release(inputOwner);
        if (outputOwner) session.release(outputOwner);
      }
    });
  }

  function output(host, descriptor, name) {
    const resource = { device: token, ...descriptor, pixels: null, ready: null, name };
    const handle = host.adopt(deviceType, resource, { dispose: value => deallocated.push(value.name) });
    return { resource, handle };
  }

  function transform(name, handle, host) {
    const { width, height, format } = imageFor(handle);
    if (format !== "RGBA8" || (name === "half" && (width < 2 || height < 2))) {
      throw new Error("Unsupported mock image extent or format");
    }
    const descriptor = name === "half"
      ? { width: Math.floor(width / 2), height: Math.floor(height / 2), format }
      : { width, height, format: "Gray8" };
    const out = output(host, descriptor, name);
    enqueue(handle, out.handle, ref => {
      const source = imageFor(ref).pixels;
      out.resource.pixels = name === "half" ? halfCPUImage(source) : grayCPUImage(source);
      if (name === "half") halves.push(exportCPUImagePixels(out.resource.pixels));
    });
    return ok(out.handle);
  }

  const operations = {
    upload(handle, host) {
      const { width, height, format } = host.borrow(handle, CPU_IMAGE_TYPE);
      if (state.lost || format !== "RGBA8") throw new Error("Unsupported mock upload");
      const packed = exportCPUImagePixels(host.borrow(handle, CPU_IMAGE_TYPE));
      transfers.push(["upload", packed.length]);
      const out = output(host, { width, height, format }, "upload");
      enqueue(null, out.handle, () => { out.resource.pixels = importCPUImage(packed, { width, height, format }); });
      return ok(out.handle);
    },
    half: (handle, host) => transform("half", handle, host),
    gray: (handle, host) => transform("gray", handle, host),
    readback(handle) {
      if (state.lost) return { status: "HOST_ERROR" };
      enqueue(handle, null, ref => {
        const { width, height, format, pixels } = imageFor(ref);
        const packed = exportCPUImagePixels(pixels);
        transfers.push(["read", packed.length]);
        return ok(session.adopt(CPU_IMAGE_TYPE, importCPUImage(packed, { width, height, format })));
      });
      return wait;
    },
    isBright(handle) {
      const threshold = state.threshold;
      enqueue(handle, null, ref => exportCPUImagePixels(imageFor(ref).pixels)[0] >= threshold
        ? ok(session.retain(ref, deviceType)) : failed);
      return wait;
    },
    forceFail: () => failed
  };

  return {
    state, imageFor,
    bindings: Object.entries(operations).map(([name, invoke]) => ({ ...imports[name], invoke, abiVersion: 1 })),
    complete() {
      assert.ok(jobs.length, "one pending submission is needed");
      return jobs.shift()();
    },
    get pending() { return jobs.length; }
  };
}

async function testWasm() {
  const artifact = await compileUVMLiveWasm(source, input, options);
  const session = createUVMLiveSession();
  const mock = mockDevice(session);
  const run = options => instantiateUVMLiveWasm(artifact.wasmBytes, { session, bindings: mock.bindings, ...options });
  await assert.rejects(run({ bindings: mock.bindings.map(binding => ({ ...binding, maySuspend: false })) }), /compatible live/);
  const [vm, other] = await Promise.all([run(), run()]);
  const { state } = mock;
  const host = session.adopt(CPU_IMAGE_TYPE, golden);
  const execute = (entry, value = host, runner = vm) => runner.execute(Value.variant(entry, value));
  function resume(runner, ticket, outcome) {
    try { return runner.resume(ticket, outcome); } finally {
      if (outcome.status === "OK") session.release(outcome.value);
    }
  }

  // I3: Both consumers receive the pending upload; only the selected result is read back.
  const pipeline = execute("pipeline");
  assert.equal(pipeline.status, "WAIT");
  assert.equal(mock.pending, 5);
  assert.equal(state.waits, 4);
  assert.deepEqual(state.transfers, [["upload", 32]]);
  assert.deepEqual(state.deallocated, []);
  while (mock.pending > 1) assert.equal(mock.complete(), undefined);
  const result = resume(vm, pipeline.ticket, mock.complete());
  assert.equal(result.value.tag, "pixels");
  assert.deepEqual(result.stats, { liveRcObjects: 0 });
  assert.deepEqual(exportCPUImagePixels(session.borrow(result.value.value, CPU_IMAGE_TYPE)), Uint8Array.of(64, 54));
  assert.deepEqual(state.transfers, [["upload", 32], ["read", 2]]);
  assert.deepEqual(state.halves[0], state.halves[1]);
  session.release(result.value.value);

  // I4: strict product failure drops the wrapper before the queued operation settles.
  const resident = execute("device").value.value;
  const unchanged = execute("discard", resident);
  assert.equal(unchanged.value.tag, "unchanged");
  assert.equal(mock.imageFor(resident), mock.imageFor(unchanged.value.value));
  session.release(unchanged.value.value);
  state.deallocated.length = 0;
  assert.equal(mock.complete(), undefined);
  assert.deepEqual(state.deallocated, []);
  assert.equal(mock.complete(), undefined);
  assert.deepEqual(state.deallocated, ["half"]);

  const doomed = execute("device").value.value;
  const read = execute("read", doomed);
  state.lost = true;
  assert.equal(mock.complete().status, "HOST_ERROR");
  assert.throws(() => resume(vm, read.ticket, mock.complete()), /device lost/);
  assert.equal(mock.imageFor(doomed).ready.state, "error");
  session.release(doomed);
  state.lost = false;

  // I5: both nested suspensions, ordinary failure, execution error, and late completion.
  const first = execute("predicate", resident);
  assert.equal(first.status, "WAIT");
  assert.throws(() => execute("predicate", resident), /already running/);
  assert.throws(() => vm.resume(first.ticket, { status: "WAIT" }), /Expected OK/);
  assert.throws(() => other.cancel(first.ticket), /cross-instance/);
  const second = resume(vm, first.ticket, mock.complete());
  assert.equal(second.status, "WAIT");
  assert.throws(() => resume(vm, first.ticket, { status: "FAILED" }), /expired/);
  const bright = resume(vm, second.ticket, mock.complete());
  assert.equal(bright.value.tag, "bright");
  assert.equal(mock.imageFor(bright.value.value), mock.imageFor(resident));
  assert.equal(bright.stats.liveRcObjects, 0);
  session.release(bright.value.value);

  state.threshold = 200;
  const low = execute("predicate", resident);
  const dim = resume(vm, low.ticket, mock.complete());
  assert.equal(dim.value.tag, "dim");
  assert.equal(mock.imageFor(dim.value.value), mock.imageFor(resident));
  session.release(dim.value.value);
  const error = execute("predicate", resident);
  state.lost = true;
  assert.throws(() => resume(vm, error.ticket, mock.complete()), /device lost/);
  state.lost = false;

  state.threshold = 0;
  const isolated = execute("device").value.value;
  mock.complete();
  const eliminated = state.deallocated.length;
  const cancelling = execute("predicate", isolated);
  session.release(isolated);
  const concurrently = execute("predicate", resident, other);
  assert.throws(() => other.resume(cancelling.ticket, { status: "FAILED" }), /cross-instance/);
  assert.equal(vm.cancel(cancelling.ticket), undefined);
  assert.equal(state.deallocated.length, eliminated);
  assert.throws(() => resume(vm, cancelling.ticket, mock.complete()), /expired/);
  assert.deepEqual(state.deallocated.slice(eliminated), ["upload"]);
  state.threshold = 200;
  const otherSecond = resume(other, concurrently.ticket, mock.complete());
  assert.equal(otherSecond.status, "WAIT");
  const otherDim = resume(other, otherSecond.ticket, mock.complete());
  assert.equal(otherDim.value.tag, "dim");
  session.release(otherDim.value.value);
  const badCompletion = execute("predicate", resident);
  assert.throws(() => vm.resume(badCompletion.ticket, { status: "OK", value: host }), /Expected image/);
  assert.equal(mock.complete().status, "FAILED");
  const hostError = new WebAssembly.RuntimeError("the provider reported a RuntimeError");
  const failed = execute("predicate", resident);
  assert.throws(() => vm.resume(failed.ticket, { status: "HOST_ERROR", error: hostError }), error => error === hostError);
  assert.equal(mock.complete().status, "FAILED");

  state.threshold = 0;
  let nested = Value.variant("leaf", resident);
  for (let level = 0; level < 32768; level++) nested = Value.variant("next", nested);
  const deep = execute("recursive", nested);
  assert.equal(deep.status, "WAIT");
  const recursivelySelected = resume(vm, deep.ticket, mock.complete());
  assert.equal(recursivelySelected.value.tag, "bright");
  assert.equal(recursivelySelected.stats.liveRcObjects, 0);
  assert.equal(mock.imageFor(recursivelySelected.value.value), mock.imageFor(resident));
  session.release(recursivelySelected.value.value);
  assert.equal(mock.pending, 0);
  session.release(resident);
  session.release(host);
  vm.close();
  other.close();
}

async function testNative() {
  const runtime = fileURLToPath(new URL("../uvm/runtime/", import.meta.url));
  const driver = fileURLToPath(new URL("./fixtures/uvm-live-device.c", import.meta.url));
  const directory = await mkdtemp(join(tmpdir(), "k-uvm-device-"));
  try {
    const program = join(directory, "program.c");
    const binary = join(directory, "device");
    await writeFile(program, generateUVMLiveC(source, input, options).cSource);
    const run = promisify(execFile);
    await run(process.env.CC || "clang", [
      "-std=c11", "-O2", "-I", runtime, program, driver, join(runtime, "live-session.c"), "-o", binary
    ]);
    await run(binary, []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

await testWasm();
await testNative();
console.log("OK: device dependency leases and suspending live continuations on native and Wasm");
