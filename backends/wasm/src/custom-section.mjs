import { Buffer } from "node:buffer";

function encodeU32(value) {
  const bytes = [];
  do {
    let byte = value & 0x7f;
    value = Math.floor(value / 128);
    if (value > 0) byte |= 0x80;
    bytes.push(byte);
  } while (value > 0);
  return Buffer.from(bytes);
}

export function appendCustomSection(wasmBuffer, name, data) {
  const nameBuffer = Buffer.from(name, "utf8");
  const dataBuffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const payload = Buffer.concat([
    encodeU32(nameBuffer.length),
    nameBuffer,
    dataBuffer
  ]);
  return Buffer.concat([
    Buffer.from(wasmBuffer),
    Buffer.from([0]),
    encodeU32(payload.length),
    payload
  ]);
}
