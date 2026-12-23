export class Buffer extends Uint8Array {
  static from(data, encodingOrOffset, length) {
    if (typeof data === "string") {
      if (encodingOrOffset === "base64") {
        const bin = atob(data.replace(/\s+/g, ""));
        const out = new Buffer(bin.length);
        for (let i = 0; i < bin.length; i++) {
          out[i] = bin.charCodeAt(i);
        }
        return out;
      }
      if (encodingOrOffset === "hex") {
        const clean = data.replace(/\s+/g, "");
        const out = new Buffer(Math.floor(clean.length / 2));
        for (let i = 0; i < out.length; i++) {
          out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
        }
        return out;
      }
      return new Buffer(new TextEncoder().encode(data));
    }
    if (data instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && data instanceof SharedArrayBuffer)) {
      const offset = typeof encodingOrOffset === "number" ? encodingOrOffset : 0;
      const len = typeof length === "number" ? length : (data.byteLength - offset);
      return new Buffer(data, offset, len);
    }
    if (data instanceof Uint8Array || Array.isArray(data)) {
      return new Buffer(data);
    }
    if (data?.buffer instanceof ArrayBuffer) {
      return new Buffer(data.buffer, data.byteOffset, data.byteLength);
    }
    return new Buffer(data || 0);
  }

  static isBuffer(val) {
    return val instanceof Uint8Array;
  }

  static alloc(size, fill = 0) {
    const buf = new Buffer(size);
    if (fill !== 0) buf.fill(fill);
    return buf;
  }

  static concat(list, totalLength) {
    const total = totalLength ?? list.reduce((acc, c) => acc + (c?.length || 0), 0);
    const result = new Buffer(total);
    let offset = 0;
    for (const chunk of list) {
      if (!chunk) continue;
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  }

  static compare(a, b) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
  }

  toString(encoding = "utf8") {
    if (encoding === "hex") {
      return Array.from(this).map(b => b.toString(16).padStart(2, "0")).join("");
    }
    if (encoding === "base64") {
      let bin = "";
      const chunk = 0x8000;
      for (let i = 0; i < this.length; i += chunk) {
        bin += String.fromCharCode(...this.subarray(i, Math.min(i + chunk, this.length)));
      }
      return btoa(bin);
    }
    return new TextDecoder("utf-8").decode(this);
  }

  subarray(start, end) {
    const sub = super.subarray(start, end);
    return new Buffer(sub.buffer, sub.byteOffset, sub.byteLength);
  }
}

// Names in Buffer and in DataView, sizes in bytes, and the conversion of written values
const NUMBER_TYPES = [
  ["UInt32", "Uint32", 4, Number],
  ["Int32", "Int32", 4, Number],
  ["UInt16", "Uint16", 2, Number],
  ["Int16", "Int16", 2, Number],
  ["UInt8", "Uint8", 1, Number],
  ["Int8", "Int8", 1, Number],
  ["Double", "Float64", 8, Number],
  ["Float", "Float32", 4, Number],
  ["BigUInt64", "BigUint64", 8, BigInt],
  ["BigInt64", "BigInt64", 8, BigInt]
];

function viewOf(buffer) {
  return new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function defineMethod(name, value) {
  Object.defineProperty(Buffer.prototype, name, { value, writable: true, configurable: true });
}

for (const [name, viewName, size, convert] of NUMBER_TYPES) {
  for (const endianness of size === 1 ? [""] : ["BE", "LE"]) {
    const littleEndian = endianness === "LE";
    defineMethod(`write${name}${endianness}`, function (val, offset = 0) {
      viewOf(this)[`set${viewName}`](offset, convert(val), littleEndian);
      return offset + size;
    });
    defineMethod(`read${name}${endianness}`, function (offset = 0) {
      return viewOf(this)[`get${viewName}`](offset, littleEndian);
    });
  }
}

if (typeof globalThis !== "undefined") {
  globalThis.Buffer = Buffer;
}

export default Buffer;
