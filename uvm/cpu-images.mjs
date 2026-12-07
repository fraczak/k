export const CPU_IMAGE_TYPE = "k.uvm.image/Image@1";

const images = new WeakMap();
const imageLayout = Object.freeze([Object.freeze(["opaque", CPU_IMAGE_TYPE])]);

export const CPU_IMAGE_IMPORTS = Object.freeze(Object.fromEntries(["half", "gray"].map(name => [
  name, Object.freeze({ id: `k.uvm.image/${name}@1`, input: imageLayout, output: imageLayout })
])));

function storeImage(bytes, descriptor) {
  const image = Object.freeze({ ...descriptor });
  images.set(image, bytes);
  return image;
}

function pixelStride(format) {
  if (format === "RGBA8") return 4;
  if (format === "Gray8") return 1;
  throw new TypeError("Expected an RGBA8 or Gray8 CPU image");
}

function storage(image, format = image?.format) {
  const bytes = images.get(image);
  if (!bytes || image.format !== format) throw new TypeError(`Expected a checked ${format} CPU image`);
  return bytes;
}

/** Snapshot a checked opaque sRGB pixel buffer, including any row padding. */
export function importCPUImage(bytes, {
  width, height, format = "RGBA8", color = "srgb",
  alpha = format === "RGBA8" ? "opaque" : "none", offset = 0, stride
}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected CPU image bytes");
  const bpp = pixelStride(format);
  if (color !== "srgb" || alpha !== (bpp === 4 ? "opaque" : "none")) {
    throw new TypeError("Unsupported CPU image color or alpha convention");
  }
  if (![width, height, offset].every(Number.isSafeInteger) || width <= 0 || height <= 0 ||
      offset < 0 || width > Math.floor(Number.MAX_SAFE_INTEGER / bpp)) {
    throw new RangeError("Invalid CPU image extent or offset");
  }
  const rowBytes = width * bpp;
  const rowStride = stride ?? rowBytes;
  if (!Number.isSafeInteger(rowStride) || rowStride < rowBytes) throw new RangeError("Invalid CPU image stride");
  const available = bytes.length - offset - rowBytes;
  if (available < 0 || height - 1 > Math.floor(available / rowStride)) {
    throw new RangeError("CPU image footprint exceeds its buffer");
  }
  const last = offset + (height - 1) * rowStride + rowBytes;
  const snapshot = new Uint8Array(bytes.subarray(0, last));
  if (bpp === 4) {
    for (let y = 0; y < height; y++) {
      const row = offset + y * rowStride;
      for (let x = 3; x < rowBytes; x += 4) {
        if (snapshot[row + x] !== 255) throw new TypeError("RGBA8 CPU image declares opaque alpha");
      }
    }
  }
  return storeImage(snapshot, { width, height, format, color, alpha, offset, stride: rowStride });
}

export function halfCPUImage(image) {
  const source = storage(image, "RGBA8");
  const width = Math.floor(image.width / 2);
  const height = Math.floor(image.height / 2);
  if (!width || !height) throw new RangeError("Halving requires dimensions of at least two pixels");
  const stride = 4 * width;
  const bytes = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const row = image.offset + 2 * y * image.stride;
    for (let x = 0; x < width; x++) {
      const a = row + x * 8;
      const b = a + image.stride;
      const out = y * stride + x * 4;
      for (let c = 0; c < 3; c++) {
        bytes[out + c] = (source[a + c] + source[a + c + 4] + source[b + c] + source[b + c + 4] + 2) >> 2;
      }
      bytes[out + 3] = 255;
    }
  }
  return storeImage(bytes, { ...image, width, height, stride, offset: 0 });
}

export function grayCPUImage(image) {
  const source = storage(image, "RGBA8");
  const { width, height } = image;
  const bytes = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = image.offset + y * image.stride;
    for (let x = 0; x < width; x++) {
      const p = row + x * 4;
      bytes[y * width + x] = (54 * source[p] + 183 * source[p + 1] + 19 * source[p + 2] + 128) >> 8;
    }
  }
  return storeImage(bytes, { ...image, format: "Gray8", alpha: "none", stride: width, offset: 0 });
}

/** Return a tightly packed copy through the explicit host pixel export. */
export function exportCPUImagePixels(image) {
  const source = storage(image);
  const rowBytes = image.width * pixelStride(image.format);
  const bytes = new Uint8Array(rowBytes * image.height);
  for (let y = 0; y < image.height; y++) {
    const row = image.offset + y * image.stride;
    bytes.set(source.subarray(row, row + rowBytes), y * rowBytes);
  }
  return bytes;
}

export function cpuImageBindings() {
  return Object.entries({ half: halfCPUImage, gray: grayCPUImage }).map(([name, transform]) => ({
    ...CPU_IMAGE_IMPORTS[name],
    abiVersion: 1,
    invoke(reference, host) {
      const image = host.borrow(reference, CPU_IMAGE_TYPE);
      return { status: "OK", value: host.adopt(CPU_IMAGE_TYPE, transform(image)) };
    }
  }));
}
