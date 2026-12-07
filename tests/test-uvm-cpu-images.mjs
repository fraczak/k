import assert from "node:assert/strict";
import {
  CPU_IMAGE_TYPE, CPU_IMAGE_IMPORTS, cpuImageBindings, importCPUImage, exportCPUImagePixels,
  halfCPUImage, grayCPUImage
} from "../uvm/cpu-images.mjs";
import { compileUVMLiveWasm, instantiateUVMLiveWasm } from "../uvm/index.mjs";
import { encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import {
  CPU_PNG_IMPORTS, cpuPNGBindings, decodeCPUImagePNG, encodeCPUImagePNG, pngBytesValue, pngValueBytes, UVMPngError
} from "../uvm/cpu-png.mjs";

const bytes = new Uint8Array(40).fill(0xee);
const black = [0, 0, 0, 255];
const red = [255, 0, 0, 255];
const green = [0, 255, 0, 255];
const blue = [0, 0, 255, 255];
bytes.set([...black, ...red, ...red, ...red], 4);
bytes.set([...green, ...blue, ...red, ...red], 24);
const original = bytes.slice();
const descriptor = { width: 4, height: 2, offset: 4, stride: 20 };
const input = importCPUImage(bytes, descriptor);
const half = halfCPUImage(input);
assert.deepEqual(exportCPUImagePixels(half), Uint8Array.of(64, 64, 64, 255, ...red));
const gray = grayCPUImage(half);
assert.equal(gray.format, "Gray8");
assert.equal(gray.width, 2);
assert.equal(gray.height, 1);
assert.deepEqual(exportCPUImagePixels(gray), Uint8Array.of(0x40, 0x36));
assert.deepEqual(bytes, original);

for (const bad of [{ stride: 15 }, { width: 0 }, { width: Number.MAX_SAFE_INTEGER },
  { height: Number.MAX_SAFE_INTEGER }, { offset: Number.MAX_SAFE_INTEGER }]) {
  assert.throws(() => importCPUImage(bytes, { ...descriptor, ...bad }), RangeError);
}
assert.throws(() => importCPUImage(bytes.subarray(0, 39), descriptor), /footprint/);
assert.throws(() => importCPUImage(bytes, { ...descriptor, alpha: "straight" }), /alpha convention/);
assert.throws(() => importCPUImage(bytes, { ...descriptor, color: "linear" }), /color/);
const badAlpha = bytes.slice();
badAlpha[7] = 200;
assert.throws(() => importCPUImage(badAlpha, descriptor), /opaque alpha/);
assert.throws(() => grayCPUImage(gray), /RGBA8/);
bytes.fill(0);
assert.deepEqual(exportCPUImagePixels(halfCPUImage(input)), exportCPUImagePixels(half));

const { wasmBytes } = await compileUVMLiveWasm("half gray", [["opaque", CPU_IMAGE_TYPE]], {
  imports: CPU_IMAGE_IMPORTS
});
const vm = await instantiateUVMLiveWasm(wasmBytes, { bindings: cpuImageBindings() });
const reference = vm.session.adopt(CPU_IMAGE_TYPE, input);
const result = vm.execute(reference);
assert.equal(result.status, "OK");
assert.equal(result.stats.liveRcObjects, 0);
vm.session.release(reference);
assert.deepEqual(exportCPUImagePixels(vm.session.borrow(result.value, CPU_IMAGE_TYPE)), Uint8Array.of(0x40, 0x36));
assert.throws(() => encodeToWire(result.value));
vm.session.release(result.value);
vm.close();

const png = encodeCPUImagePNG(input);
const decoded = decodeCPUImagePNG(png);
assert.equal(decoded.width, 4);
assert.equal(decoded.height, 2);
assert.deepEqual(exportCPUImagePixels(decoded), exportCPUImagePixels(input));
assert.throws(() => decodeCPUImagePNG(png, { maxDecodedBytes: 33 }), UVMPngError);
const corrupted = Buffer.from(png);
corrupted[corrupted.indexOf("IDAT") + 4] ^= 1;
assert.throws(() => decodeCPUImagePNG(corrupted), /checksum/);

const thumbnail = await compileUVMLiveWasm(
  "< decodePNG half gray encodePNG |thumbnail, {} |invalid >",
  CPU_PNG_IMPORTS.decodePNG.input, { imports: { ...CPU_PNG_IMPORTS, ...CPU_IMAGE_IMPORTS } }
);
const pipeline = await instantiateUVMLiveWasm(thumbnail.wasmBytes, {
  bindings: [...cpuImageBindings(), ...cpuPNGBindings()]
});
const finished = pipeline.execute(pngBytesValue(png));
assert.equal(finished.status, "OK");
assert.equal(finished.value.tag, "thumbnail");
assert.equal(finished.stats.liveRcObjects, 0);
assert.ok(encodeToWire(finished.value, thumbnail.manifest.output).length > 0);
const finalImage = decodeCPUImagePNG(pngValueBytes(finished.value.value));
assert.equal(finalImage.width, 2);
assert.equal(finalImage.height, 1);
assert.equal(finalImage.format, "Gray8");
assert.deepEqual(exportCPUImagePixels(finalImage), Uint8Array.of(0x40, 0x36));
assert.equal(pipeline.execute(pngBytesValue(corrupted)).value.tag, "invalid");
pipeline.close();

console.log("OK: checked CPU image layouts, PNG export, and thumbnail pixels");
