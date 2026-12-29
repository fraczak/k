import { runSimple } from "./simple.mjs";

// H uses least significant digits first. The third tag ends the code.
function writeHandle(bits, index) {
  while (index) {
    bits.pushBits(index % 2, 2);
    index = Math.floor(index / 2);
  }
  bits.pushBits(2, 2);
}

function readHandle(code) {
  // The grammar accepts only (00 | 01)* 10. A leading zero in the
  // most significant position would give the same name a second spelling.
  if (code.length > 2 && !code.at(-3)) throw new TypeError("Invalid handle encoding");
  let index = 0;
  for (let i = code.length - 3; i > 0; i -= 2) index = 2 * index + code[i];
  return index;
}

export function allocate(grammar, wire, start, bits, run = runSimple) {
  const entries = [];
  const rows = [];
  let pos = start;
  let span = null;
  function reserve(entry) {
    writeHandle(bits, entries.length);
    entries.push(entry);
  }

  const end = run(grammar, wire, start, a => {
    switch (a.op) {
      case "advance": pos++; break;
      case "emit": bits.pushBits(a.bit, 1); break;
      case "begin":
        span = { role: a.role, source: a.source, start: pos };
        reserve(span);
        break;
      case "end":
        span.end = pos;
        span = null;
        break;
      case "open":
        rows.push(new Map());
        break;
      case "fbegin":
        span = { source: a.source, start: pos };
        break;
      case "fend":
        span.end = pos;
        rows.at(-1).set(a.label, span);
        span = null;
        break;
      case "close":
        reserve({ role: a.role, fields: rows.pop() });
        break;
      default: throw new TypeError("Unknown allocation action");
    }
  });
  if (span || rows.length || end !== pos) throw new Error("Incomplete allocation word");
  return { entries, end };
}

export function resolve(grammar, wire, start, bits, entries, recode, run = runSimple) {
  const rows = [];
  const pending = [];
  let lookup;
  const code = [];
  function entry() {
    const saved = entries[readHandle(code)];
    if (saved?.role !== lookup.role) throw new TypeError("Unknown handle or wrong role");
    return saved;
  }

  function write(item) {
    if (item.op === "emit") bits.pushBits(item.bit, 1);
    else recode(item.span, item.dest);
  }
  function append(item) {
    if (rows.length) pending.push(item);
    else write(item);
  }

  // Nested products share a single sequence of pending writes. Each gap
  // belongs to one row and is filled once, when its trailing handle arrives.
  const end = run(grammar, wire, start, a => {
    switch (a.op) {
      case "emit": append(a); break;
      case "lookup":
      case "pclose":
        lookup = a;
        code.length = 0;
        break;
      case "copy":
        // At most 53 binary digits and one terminator.
        if (code.length >= 108) throw new TypeError("Invalid handle encoding");
        code.push(a.bit);
        break;
      case "end_lookup":
        append({ span: entry(), dest: lookup.dest });
        break;
      case "popen":
        rows.push([]);
        break;
      case "gap": {
        const gap = { label: a.label, dest: a.dest };
        rows.at(-1).push(gap);
        pending.push(gap);
        break;
      }
      case "end_prod": {
        const { fields } = entry();
        const gaps = rows.pop();
        if (fields.size !== gaps.length) throw new TypeError("Output product has different fields");
        for (const gap of gaps) {
          gap.span = fields.get(gap.label);
          if (!gap.span) throw new TypeError(`Missing output field '${gap.label}'`);
        }
        if (!rows.length) {
          for (const item of pending) write(item);
          pending.length = 0;
        }
        break;
      }
      default: throw new TypeError("Unknown resolution action");
    }
  });
  if (rows.length || pending.length) throw new Error("Incomplete resolution word");
  return end;
}
