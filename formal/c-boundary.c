/* Test-only extractor. Compile the production runtime headers directly.
 * A call points into the original rule vector. Never infer a callee from
 * a source pattern. JSON strings containing labels are avoided entirely. */
#include "../factorization/runtime/storage.h"
#include "../factorization/runtime/wire.h"
#include "../factorization/runtime/binding.h"
#include "c-arena-layout.h"
#include "observed-grammar.h"
#include "../factorization/runtime/machine.h"
#include "c-stack-layout.h"

typedef K_VEC(KPair) View;
static View source, roles, destination;

static void require(int condition) {
  if (!condition) { fputs("invalid C boundary observation\n", stderr); exit(1); }
}

static void comma(unsigned i) { if (i) putchar(','); }

static void label(KLabel *l) {
  putchar('[');
  for (unsigned j = 0; j < l->chars.n; j++) {
    comma(j);
    printf("%u", l->chars.v[j]);
  }
  putchar(']');
}

/* k_header renumbers nodes. Pair each pointer with the corresponding
 * node in a fresh parse of its own header. Check every edge, including
 * shared children and back edges, before trusting a destination ID. */
static View identify(KNode *root, KRead wire, int solved) {
  View view = {0};
  KNode *parsed = k_parse(&wire, NULL);
  require(parsed && (!solved || wire.pos == wire.end));
  K_ADD(view, (KPair){root, parsed});
  for (unsigned i = 0; i < view.n; i++) {
    KPair p = view.v[i];
    KEdges x = p.a->edges, y = p.b->edges;
    require(p.a->kind == p.b->kind && x.n == y.n);
    for (unsigned j = 0; j < x.n; j++) {
      require(!k_cmp(x.v[j].label, y.v[j].label));
      KNode *to = solved ? k_find(x.v[j].to) : x.v[j].to;
      unsigned k = 0;
      while (k < view.n && view.v[k].a != to) k++;
      if (k == view.n) K_ADD(view, (KPair){to, y.v[j].to});
      else require(view.v[k].b == y.v[j].to);
    }
  }
  return view;
}

static void bits(KBits b) {
  putchar('"');
  for (unsigned i = 0; i < b.n; i++) putchar('0' + ((b.v[i/8] >> (7-i%8)) & 1));
  putchar('"');
}

#include "c-binding.h"

static unsigned index_of(View view, KNode *node) {
  for (unsigned i = 0; i < view.n; i++) if (view.v[i].a == node) return view.v[i].b->id;
  abort();
}
static unsigned dest(KNode *node) { return index_of(destination, node); }

/* Chains use zero for NULL and one plus the insertion index otherwise. */
static unsigned rule_link(KGrammar *g, KRule *rule) {
  if (!rule) return 0;
  for (unsigned i = 0; i < g->rules.n; i++)
    if (g->rules.v[i] == rule) return i+1;
  abort();
}

static void step(KGrammar *g, KStep s) {
  switch (s.op) {
    case K_CALL: {
      require(s.call != NULL);
      printf("[\"call\",%u]", rule_link(g, s.call)-1); break;
    }
    case K_EMIT: printf("[\"emit\",%u,%u]", s.value, s.width); break;
    case K_BEGIN: printf("[\"beginSpan\",%u,%u,%u]", index_of(roles, s.role), index_of(source, s.node), s.width); break;
    case K_END: printf("[\"finish\"]"); break;
    case K_ROW: printf("[\"row\"]"); break;
    case K_FIELD:
      require(s.width == 0);
      printf("[\"field\","); label(s.label); printf(",%u]", index_of(source, s.node)); break;
    case K_SAVE_ROW: printf("[\"saveRow\",%u]", index_of(roles, s.role)); break;
    case K_LOOKUP: printf("[\"lookup\",%u,%u]", index_of(roles, s.role), dest(s.node)); break;
    case K_OPEN: printf("[\"openRow\"]"); break;
    case K_GAP: printf("[\"gap\","); label(s.label); printf(",%u]", dest(s.node)); break;
    case K_FILL: printf("[\"fill\",%u]", index_of(roles, s.role)); break;
    case K_REJECT: printf("[\"reject\"]"); break;
    default: abort();
  }
}

static void table(KGrammar *g, KRule *entry) {
  if (entry) require(g->rules.n && g->rules.v[0] == entry);
  putchar('[');
  for (unsigned i = 0; i < g->rules.n; i++) {
    KRule *r = g->rules.v[i];
    comma(i);
    switch (r->mode) {
      case K_VISIT:
        require(!r->y && !r->active && r->empty <= 1);
        printf("[[\"visit\",%u,%u,%u,%u]", index_of(source, r->x), r->empty,
               k_hash_rule(r->mode, r->x, r->y), rule_link(g, r->next));
        break;
      case K_PRE: printf("[[\"input\",%u,%u]", index_of(source, r->x), index_of(roles, r->y)); break;
      case K_RECODE:
      case K_POST: printf("[[\"output\",%u,%u]", index_of(r->mode == K_POST ? roles : source, r->x), dest(r->y)); break;
      case K_SCAN: printf("[[\"scan\",%u]", index_of(source, r->x)); break;
      default: abort();
    }
    printf(",%u,[", k_width(r->count));
    for (unsigned j = 0; j < r->count; j++) {
      KWord w = r->arms[j];
      comma(j);
      putchar('[');
      for (unsigned l = 0; l < w.n; l++) {
        if (r->mode == K_VISIT) require(w.v[l].op == K_CALL);
        if (r->mode == K_RECODE) require(w.v[l].op == K_EMIT || w.v[l].op == K_CALL);
        comma(l);
        step(g, w.v[l]);
      }
      putchar(']');
    }
    printf("]]");
  }
  putchar(']');
}

static void span(KSpan *s) {
  printf("[%u,%u,%u]", index_of(source, s->node), s->slice.pos, s->slice.end);
}

static void entries(KMachine *a) {
  putchar('[');
  for (unsigned i = 0; i < a->entries.n; i++) {
    KEntry e = a->entries.v[i];
    comma(i);
    printf("[%u,", index_of(roles, e.role));
    if (e.span) { printf("0,"); span(e.span); }
    else {
      printf("1,[");
      for (unsigned j = 0; j < e.fields.n; j++) {
        comma(j);
        putchar('['); label(e.fields.v[j]->label); putchar(','); span(e.fields.v[j]); putchar(']');
      }
      putchar(']');
    }
    putchar(']');
  }
  putchar(']');
}

static void sample(KMachine *a, KRule *p, KRule *q, KRead wire, KRead result, KGrammar *copies) {
  KBits closed = {0}, output = {0};
  printf(",\"start\":%u", wire.pos);
  require(k_run_rule(a, p, &wire, &closed) && k_padding(wire));
  printf(",\"stop\":%u,\"closed\":", wire.pos);
  bits(closed);
  printf(",\"entries\":"); entries(a);
  require(k_parse(&result, NULL) != NULL);
  printf(",\"outStart\":%u", result.pos);
  a->post = 1;
  require(k_run_rule(a, q, &result, &output) && k_padding(result));
  a->post = 0;
  require(k_resolve(a, &output));
  printf(",\"outStop\":%u,\"restored\":", result.pos);
  bits(output);

  /* Observe each bounded transport independently of its write position. */
  printf(",\"slices\":[");
  unsigned n = 0;
  for (unsigned i = 0; i < a->writes.n; i++) {
    KWrite w = a->writes.v[i];
    if (!w.span) continue;
    KRead r = w.span->slice;
    KBits b = {0};
    KRule *root = k_build(copies, K_RECODE, w.span->node, w.step.node);
    require(k_run_rule(a, root, &r, &b) && r.pos == r.end);
    comma(n++);
    putchar('['); span(w.span); printf(",%u,", dest(w.step.node)); bits(b); putchar(']');
  }
  putchar(']');
}

static void observe(KRead contract, KRead wire, KRead result) {
  KMachine a = {0};
  KGrammar visit = {0}, pre = {0}, post = {0};
  int open = 0;
  KRead signature = contract, actual = wire;
  KNode *sig = k_parse(&contract, NULL);
  KNode *src = k_parse(&wire, &open);
  require(sig && src && sig->edges.n == 2);
  roles = identify(sig, signature, 0);
  source = identify(src, actual, 0);
  KRead witness = wire;
  KRule *entry = NULL;
  if (result.p && open) {
    watch_begin(&visit);
    entry = k_build(&visit, K_VISIT, src, NULL);
    watch_end();
    require(entry->x == src && visit.rules.n == source.n && visit.built == visit.rules.n);
    for (unsigned i = 0; i < visit.rules.n; i++) {
      KRule *rule = visit.rules.v[i];
      require(!rule->active && !rule->empty);
    }
    require(k_run_rule(&a, entry, &witness, NULL) && !a.events && !a.stack.n);
  }
  KNode *left = sig->edges.v[0].to, *right = sig->edges.v[1].to;
  require(binding(src, left));
  if (entry) {
    watch_print();
    printf(",\"visitNodes\":[");
    for (unsigned i = 0; i < source.n; i++) {
      comma(i);
      printf("[%u,%u]", index_of(source, source.v[i].a), location(source.v[i].a));
    }
    printf("],\"visitHeads\":[");
    for (unsigned h = 0; h <= visit.mask; h++) {
      comma(h); printf("%u", rule_link(&visit, visit.buckets[h]));
    }
    printf("],\"visitStop\":%u,\"visit\":", witness.pos);
    table(&visit, entry);
  }
  KNode *dst = k_find(right);
  KRule *p = k_build(&pre, K_PRE, src, left);
  KRule *q = k_build(&post, K_POST, right, dst);
  KBits header = {0};
  k_header(dst, &header);
  destination = identify(dst, (KRead){header.v, 0, header.n, 0}, 1);
  printf(",\"header\":"); bits(header);
  printf(",\"pre\":"); table(&pre, p);
  printf(",\"post\":"); table(&post, q);
  KGrammar copies = {0};
  if (result.p) sample(&a, p, q, wire, result, &copies);
  /* Also check unvisited alternatives when both ports coincide. */
  if (left == right) k_build(&copies, K_RECODE, src, dst);
  printf(",\"copies\":"); table(&copies, NULL);
  puts("}");
  k_reset();
}

int main(void) {
#include "observations.h"
  return 0;
}
