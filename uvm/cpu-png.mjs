import { Buffer } from "node:buffer";
import { deflateSync, inflateSync } from "node:zlib";
import { Value, isProduct, isVariant } from "../Value.mjs";
import { byteProduct, parseByteProduct } from "../codecs/runtime/unicode-string.mjs";
import { CPU_IMAGE_TYPE, exportCPUImagePixels, importCPUImage } from "./cpu-images.mjs";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
const DEFAULT_MAX_DECODED_BYTES = 0x0fffffff;
const SRGB_CHROMATICITIES = [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000];
const CRC = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

export class UVMPngError extends Error {}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

function parseHeader(data, limit) {
  if (data.length !== 13) throw new UVMPngError("Invalid PNG header size");
  const width = data.readUInt32BE(0);
  const height = data.readUInt32BE(4);
  const colorType = data[9];
  if (data[8] !== 8 || (colorType !== 0 && colorType !== 6) || data[10] || data[11] || data[12]) {
    throw new UVMPngError("Expected an 8-bit noninterlaced grayscale or RGBA PNG");
  }
  const channels = colorType === 0 ? 1 : 4;
  const rowBytes = width * channels;
  if (!width || !height || width > 0x7fffffff || height > 0x7fffffff ||
      height > Math.floor(limit / (rowBytes + 1))) {
    throw new UVMPngError("PNG extent exceeds the decoded image limit");
  }
  return { width, height, channels, rowBytes };
}

function checkAncillary(type, data, header, seenData) {
  if (type === "PLTE" && (!seenData && header.channels === 4 && data.length &&
      data.length <= 768 && data.length % 3 === 0)) return;
  if ((type.charCodeAt(0) & 32) === 0) throw new UVMPngError(`Unsupported PNG critical chunk ${type}`);
  if (["iCCP", "cICP", "tRNS", "acTL", "fcTL", "fdAT"].includes(type)) {
    throw new UVMPngError(`PNG uses an unsupported color, alpha, or animation convention (${type})`);
  }
  if ((type === "sRGB" && (data.length !== 1 || data[0] > 3)) ||
      (type === "gAMA" && (data.length !== 4 || data.readUInt32BE(0) === 0)) ||
      (type === "cHRM" && data.length !== 32)) throw new UVMPngError(`Invalid PNG ${type} chunk`);
}

function parsePNG(bytes, maxDecodedBytes) {
  const file = Buffer.from(bytes);
  if (!file.subarray(0, 8).equals(PNG_SIGNATURE)) throw new UVMPngError("Invalid PNG signature");
  let offset = 8;
  let header = null;
  let ended = false;
  let afterData = false;
  const chunks = [];
  const unique = new Set();
  let srgbCalibration = true;
  while (offset + 12 <= file.length && !ended) {
    const length = file.readUInt32BE(offset);
    const end = offset + 12 + length;
    const type = file.toString("latin1", offset + 4, offset + 8);
    if (length > 0x7fffffff || end > file.length || !/^[A-Za-z]{4}$/.test(type)) {
      throw new UVMPngError("Invalid or truncated PNG chunk");
    }
    if (crc32(file.subarray(offset + 4, end - 4)) !== file.readUInt32BE(end - 4)) {
      throw new UVMPngError(`Invalid PNG ${type} checksum`);
    }
    const data = file.subarray(offset + 8, end - 4);
    offset = end;
    if (type === "IHDR" || !header) {
      if (header || type !== "IHDR") throw new UVMPngError("Expected a single leading PNG header");
      header = parseHeader(data, maxDecodedBytes);
    } else if (type === "IDAT") {
      if (afterData) throw new UVMPngError("PNG image data chunks must be consecutive");
      chunks.push(data);
    } else if (type === "IEND") {
      if (length) throw new UVMPngError("Invalid PNG end chunk");
      ended = true;
    } else {
      if (chunks.length) afterData = true;
      if (["PLTE", "sRGB", "gAMA", "cHRM"].includes(type)) {
        if (afterData || unique.has(type) || (type !== "PLTE" && unique.has("PLTE"))) {
          throw new UVMPngError(`Misplaced or duplicate PNG ${type} chunk`);
        }
        unique.add(type);
      }
      checkAncillary(type, data, header, afterData);
      if (type === "gAMA" && data.readUInt32BE(0) !== 45455) srgbCalibration = false;
      if (type === "cHRM" && SRGB_CHROMATICITIES.some((n, i) => data.readUInt32BE(4 * i) !== n)) {
        srgbCalibration = false;
      }
    }
  }
  if (!ended || offset !== file.length || !chunks.length) throw new UVMPngError("Missing or misplaced PNG image data or end");
  if (!unique.has("sRGB") && !srgbCalibration) throw new UVMPngError("Unsupported PNG color calibration");
  return { ...header, compressed: Buffer.concat(chunks), finalChunkBytes: chunks.at(-1).length };
}

function paeth(left, above, corner) {
  const estimate = left + above - corner;
  const a = Math.abs(estimate - left);
  const b = Math.abs(estimate - above);
  const c = Math.abs(estimate - corner);
  if (a <= b && a <= c) return left;
  return b <= c ? above : corner;
}

function unfilter(rows, { rowBytes, height, channels }) {
  const pixels = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const src = y * (rowBytes + 1);
    const dst = y * rowBytes;
    const filter = rows[src];
    if (filter > 4) throw new UVMPngError("Invalid PNG row filter");
    for (let x = 0; x < rowBytes; x++) {
      const left = x >= channels ? pixels[dst + x - channels] : 0;
      const above = y > 0 ? pixels[dst + x - rowBytes] : 0;
      const corner = y > 0 && x >= channels ? pixels[dst + x - rowBytes - channels] : 0;
      let prediction = 0;
      switch (filter) {
        case 1: prediction = left; break;
        case 2: prediction = above; break;
        case 3: prediction = (left + above) >> 1; break;
        case 4: prediction = paeth(left, above, corner); break;
      }
      pixels[dst + x] = rows[src + 1 + x] + prediction;
    }
  }
  return pixels;
}

export function decodeCPUImagePNG(bytes, { maxDecodedBytes = DEFAULT_MAX_DECODED_BYTES } = {}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected PNG bytes");
  if (!Number.isSafeInteger(maxDecodedBytes) || maxDecodedBytes <= 0) throw new RangeError("Invalid PNG limit");
  const header = parsePNG(bytes, maxDecodedBytes);
  const { width, height, rowBytes, channels, compressed, finalChunkBytes } = header;
  const expected = (rowBytes + 1) * height;
  let inflated;
  try {
    inflated = inflateSync(compressed, { maxOutputLength: expected, info: true });
  } catch (cause) {
    throw new UVMPngError("Invalid PNG compressed image data", { cause });
  }
  // An encoder can leave unused bytes at the end of the final IDAT chunk.
  if (inflated.buffer.length !== expected || inflated.engine.bytesWritten < compressed.length - finalChunkBytes) {
    throw new UVMPngError("Wrong PNG image data length");
  }
  const pixels = unfilter(inflated.buffer, header);
  try {
    return importCPUImage(pixels, { width, height, format: channels === 4 ? "RGBA8" : "Gray8" });
  } catch (cause) {
    throw new UVMPngError("PNG pixels violate the opaque image contract", { cause });
  }
}

function chunk(type, data) {
  const block = Buffer.alloc(data.length + 12);
  block.writeUInt32BE(data.length, 0);
  block.write(type, 4, "ascii");
  block.set(data, 8);
  block.writeUInt32BE(crc32(block.subarray(4, block.length - 4)), block.length - 4);
  return block;
}

export function encodeCPUImagePNG(image) {
  const pixels = exportCPUImagePixels(image);
  const rowBytes = pixels.length / image.height;
  const rows = Buffer.alloc((rowBytes + 1) * image.height);
  for (let y = 0; y < image.height; y++) {
    rows.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), y * (rowBytes + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  header[8] = 8;
  header[9] = image.format === "RGBA8" ? 6 : 0;
  return Buffer.concat([
    PNG_SIGNATURE, chunk("IHDR", header), chunk("sRGB", Uint8Array.of(0)),
    chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))
  ]);
}

// The portable PNG envelope is an ordinary K list[byte[]].
const unit = Value.product({});
const pngLayout = [
  ["closed-union", [["cons", 1], ["nil", 4]]],
  ["closed-product", [["car", 2], ["cdr", 0]]],
  ["closed-product", Array.from({ length: 8 }, (_, i) => [String(i), 3])],
  ["closed-union", [["0", 4], ["1", 4]]],
  ["closed-product", []]
];
for (const node of pngLayout) {
  node[1].forEach(Object.freeze);
  Object.freeze(node[1]);
  Object.freeze(node);
}
Object.freeze(pngLayout);
const imageLayout = Object.freeze([Object.freeze(["opaque", CPU_IMAGE_TYPE])]);

export const CPU_PNG_IMPORTS = Object.freeze({
  decodePNG: Object.freeze({ id: "k.uvm.image/decodePNG@1", input: pngLayout, output: imageLayout }),
  encodePNG: Object.freeze({ id: "k.uvm.image/encodePNG@1", input: imageLayout, output: pngLayout })
});

export function pngBytesValue(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected PNG bytes");
  let value = Value.variant("nil", unit);
  for (let i = bytes.length - 1; i >= 0; i--) {
    value = Value.variant("cons", Value.product({ car: byteProduct(bytes[i]), cdr: value }));
  }
  return value;
}

export function pngValueBytes(value) {
  const bytes = [];
  const seen = new Set();
  let cell = value;
  while (isVariant(cell) && cell.tag === "cons" && isProduct(cell.value) && !seen.has(cell)) {
    seen.add(cell);
    bytes.push(parseByteProduct(cell.value.product.car, "PNG octet"));
    cell = cell.value.product.cdr;
  }
  if (!isVariant(cell) || cell.tag !== "nil") throw new TypeError("Expected a finite PNG byte list");
  return Uint8Array.from(bytes);
}

export function cpuPNGBindings(options) {
  return [
    {
      ...CPU_PNG_IMPORTS.decodePNG, abiVersion: 1,
      invoke(value, host) {
        let image;
        try {
          image = decodeCPUImagePNG(pngValueBytes(value), options);
        } catch (error) {
          if (error instanceof UVMPngError) return { status: "FAILED" };
          throw error;
        }
        return { status: "OK", value: host.adopt(CPU_IMAGE_TYPE, image) };
      }
    },
    {
      ...CPU_PNG_IMPORTS.encodePNG, abiVersion: 1,
      invoke(reference, host) {
        return { status: "OK", value: pngBytesValue(encodeCPUImagePNG(host.borrow(reference, CPU_IMAGE_TYPE))) };
      }
    }
  ];
}
