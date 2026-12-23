import { Buffer } from "./buffer.mjs";
import { vfsData } from "../vfs-data.mjs";

const vfs = new Map();
if (vfsData && typeof vfsData === "object") {
  for (const [k, v] of Object.entries(vfsData)) {
    vfs.set(k, v);
  }
}

function cleanPath(p) {
  let s = (p instanceof URL ? p.pathname : (p?.pathname || String(p))).replace(/\\/g, "/");
  if (s.startsWith("file://")) s = s.replace(/^file:\/\//, "");
  const ktvmWasmIdx = s.lastIndexOf("ktvm/wasm/");
  if (ktvmWasmIdx !== -1) return s.slice(ktvmWasmIdx);
  if (s.endsWith("runtime.wat")) return "backends/wasm/runtime.wat";
  for (const folder of ["lib/", "Examples/", "backends/wasm/", "codecs/"]) {
    const start = s.lastIndexOf(folder);
    if (start !== -1) return s.slice(start);
  }
  if (s.endsWith("/core.k") || s === "core.k") return "core.k";
  if (s.startsWith("./")) s = s.slice(2);
  while (s.startsWith("/")) s = s.slice(1);
  return s;
}

export function setVfsFile(path, content) {
  vfs.set(cleanPath(path), content);
}

export function getVfsFile(path) {
  const cleaned = cleanPath(path);
  const candidates = [cleaned];
  for (const folder of ["lib/", "Examples/", "codecs/"]) {
    if (cleaned.startsWith(folder)) {
      candidates.push(cleaned.slice(folder.length));
    } else if (folder !== "lib/" || !cleaned.startsWith("Examples/")) {
      candidates.push(folder + cleaned);
    }
  }
  return vfs.get(candidates.find((name) => vfs.has(name)));
}

const CURATED_VFS_FILES = [
  "core.k",
  "generic.k",
  "integer.k",
  "ieee.k",
  "djson.k",
  "ieee-arithmetics.k",
  "poly.k",
  "nat.k",
  "json.mjs",
  "djson.mjs",
  "utf8.mjs",
  "int.mjs",
  "unit.mjs",
  "ieee.mjs"
];

export function getAllVfsFiles() {
  const result = new Set();
  for (const name of CURATED_VFS_FILES) {
    if (getVfsFile(name) !== undefined) {
      result.add(name);
    }
  }
  for (const key of vfs.keys()) {
    if (key.endsWith("runtime.wat") || key.startsWith("backends/") || key.startsWith("ktvm/")) continue;
    if (key.startsWith("lib/") || key.startsWith("Examples/") || key.startsWith("codecs/")) continue;
    result.add(key);
  }
  return Array.from(result);
}

export function readFileSync(filePath, options) {
  const data = getVfsFile(filePath);
  if (data === undefined) {
    throw new Error(`ENOENT: no such file or directory, open '${filePath}'`);
  }
  const encoding = typeof options === "string" ? options : options?.encoding;
  if (encoding === "utf8" || encoding === "utf-8") {
    return typeof data === "string" ? data : new TextDecoder().decode(data);
  }
  return Buffer.from(data);
}

export function writeFileSync(filePath, data) {
  setVfsFile(filePath, data);
}

export function existsSync(filePath) {
  return getVfsFile(filePath) !== undefined;
}

export function readdirSync(dirPath, options = {}) {
  const cleanedDir = cleanPath(dirPath);
  const prefix = (!cleanedDir || cleanedDir === ".") ? "" : (cleanedDir.endsWith("/") ? cleanedDir : cleanedDir + "/");
  const results = new Set();
  for (const key of vfs.keys()) {
    if (prefix === "" || key.startsWith(prefix)) {
      const rest = key.slice(prefix.length);
      const name = rest.split("/")[0];
      if (name) results.add(name);
    }
  }
  if (!options?.withFileTypes) return Array.from(results);
  return Array.from(results, (name) => {
    const isDir = [...vfs.keys()].some((key) => key.startsWith(`${prefix}${name}/`));
    return { name, isDirectory: () => isDir, isFile: () => !isDir };
  });
}

export function realpathSync(p) {
  return cleanPath(p);
}

export function statSync(p) {
  const data = readFileSync(p);
  const size = typeof data === "string" ? new TextEncoder().encode(data).length : data.length;
  return {
    size,
    isFile: () => true,
    isDirectory: () => false
  };
}

export default {
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  realpathSync,
  statSync,
  setVfsFile,
  getVfsFile,
  getAllVfsFiles
};
