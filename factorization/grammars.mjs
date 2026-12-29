import { choiceWidth } from "../codecs/runtime/prefix-codec.mjs";
import { ports } from "./patterns.mjs";
import { simpleGrammar } from "./simple.mjs";

function ordinal(index, count, op = "emit") {
  const letters = [];
  for (let i = choiceWidth(count) - 1; i >= 0; i--) {
    letters.push({ op, bit: (index >>> i) & 1 });
  }
  return letters;
}

function advance(count) {
  return Array(choiceWidth(count)).fill({ op: "advance" });
}

// p reads the source layout. A hidden subtree contributes one advance
// per bit, including tag bits, and cannot allocate nested handles.
function inputGrammar(signature, input, witness) {
  return simpleGrammar(({ word, choice, dead }) => {
    function scan(source) {
      return word("scan:" + source, () => {
        const [kind, edges] = input[source];
        if (kind === "closed-product") return edges.map(([, child]) => scan(child));
        if (kind.endsWith("-union")) {
          return choice(edges.map(([, child]) => [...advance(edges.length), scan(child)]));
        }
        return dead("Input visits an unresolved pattern");
      });
    }

    function visit(source, role) {
      return word(source + ":" + role, () => {
        const [shape, edges] = input[source];
        const [kind, listed] = signature[role];
        if (kind === "any") {
          return [{ op: "begin", role, source }, scan(source), { op: "end" }];
        }
        if (shape === "closed-product") {
          const fields = new Map(listed);
          const open = kind === "open-product";
          const body = open ? [{ op: "open", role }] : [];
          for (const [label, child] of edges) {
            if (fields.has(label)) {
              body.push(visit(child, fields.get(label)));
            } else {
              if (!open) return dead("Unexpected input field");
              body.push({ op: "fbegin", label, source: child }, scan(child), { op: "fend", label });
            }
          }
          if (open) body.push({ op: "close", role });
          return body;
        }
        if (!shape.endsWith("-union")) return dead("Input visits an unresolved pattern");
        const open = kind === "open-union";
        const count = listed.length + Number(open);
        const indices = new Map(listed.map(([label], i) => [label, i]));
        return choice(edges.map(([label, child]) => {
          const i = indices.get(label);
          if (i !== undefined) {
            return [...advance(edges.length), ...ordinal(i, count), visit(child, listed[i][1])];
          }
          if (!open) return dead("Unexpected input tag");
          // The tag has already been read to select the rule. Delaying its
          // advances until after begin keeps the original ordinal in the span.
          return [...ordinal(listed.length, count), { op: "begin", role, source },
            ...advance(edges.length), scan(child), { op: "end" }];
        }));
      });
    }
    return [visit(0, ports(signature).input)];
  }, witness);
}

// q reads the closed result. A gap consumes no bits. Its field can occur
// before the listed fields even though the row handle always comes last.
function outputGrammar(signature, output, witness) {
  return simpleGrammar(({ word, choice, dead }) => {
    function handle() {
      // H = <H 0, H 1, {} _>. Copy each two-bit code until the terminator.
      return word("handle", () => choice([
        [...ordinal(0, 3, "copy"), handle()],
        [...ordinal(1, 3, "copy"), handle()],
        ordinal(2, 3, "copy")
      ]));
    }
    function lookup(role, dest) {
      return [{ op: "lookup", role, dest }, handle(), { op: "end_lookup" }];
    }
    function visit(role, dest) {
      return word(role + ":" + dest, () => {
        const [kind, listed] = signature[role];
        const [shape, edges] = output[dest];
        if (shape === "any" || shape === "open-product") {
          return dead("Output visits an unresolved pattern");
        }
        if (kind === "any") return lookup(role, dest);
        if (kind.endsWith("-union")) {
          const indices = new Map(edges.map(([label], i) => [label, i]));
          const branches = listed.map(([label, child]) => {
            const i = indices.get(label);
            if (i === undefined) return dead("Tag missing from output pattern");
            return [...ordinal(i, edges.length), visit(child, edges[i][1])];
          });
          if (kind === "open-union") branches.push(lookup(role, dest));
          return choice(branches);
        }

        const fields = new Map(listed);
        const open = kind === "open-product";
        const body = open ? [{ op: "popen", role, dest }] : [];
        for (const [label, child] of edges) {
          if (fields.has(label)) {
            body.push(visit(fields.get(label), child));
          } else {
            if (!open) return dead("Unexpected output field");
            body.push({ op: "gap", label, dest: child });
          }
        }
        if (open) body.push({ op: "pclose", role }, handle(), { op: "end_prod" });
        return body;
      });
    }
    return [visit(ports(signature).output, 0)];
  }, witness);
}

export function compileTransformations(signature, binding, witness) {
  return {
    input: inputGrammar(signature, binding.input, witness?.input),
    output: outputGrammar(signature, binding.output, witness?.output)
  };
}
