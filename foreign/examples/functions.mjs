// Plain foreign functions for the conformance examples. The adapter
// supplies nonempty arrays, image objects or equal-length Int32Arrays.
export function first(items) {
  return items[0];
}

export function left({ left }) {
  return left;
}

export function add({ dst, src }) {
  return dst.map((item, i) => item + src[i]);
}

export function addInPlace({ dst, src }) {
  for (let i = 0; i < dst.length; i++) dst[i] += src[i];
  return dst;
}
