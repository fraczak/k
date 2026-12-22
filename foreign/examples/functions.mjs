// The adapter supplies arrays, image references or Int32Array views.
export function first(items) {
  return items.length ? { ok: items[0] } : { unsuccessful: {} };
}

export function left({ left }) {
  return left;
}

export function add({ dst, src }) {
  if (dst.length !== src.length) return { unsuccessful: {} };
  return { ok: dst.map((item, i) => item + src[i]) };
}

export function addInPlace({ dst, src }) {
  if (dst.length !== src.length) return { unsuccessful: {} };
  for (let i = 0; i < dst.length; i++) dst[i] += src[i];
  return { ok: dst };
}
