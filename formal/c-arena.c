/* Native integration check. The first 8192 pointers occupy a whole
 * 64 KiB page. Appending one more requires an oversized page. */
#include "../factorization/runtime/storage.h"
#include "../factorization/runtime/wire.h"
#include "../factorization/runtime/binding.h"
#include "c-arena-layout.h"
#include "../factorization/runtime/grammar.h"
#include "../factorization/runtime/machine.h"
#include "c-stack-layout.h"
#include <assert.h>

enum { N = 8193 };

static KGraph cycle(KLabel *label) {
  KGraph nodes = {0};
  KNode **old = NULL;
  for (unsigned i = 0; i < N; i++) {
    if (i == N - 1) old = nodes.v;
    KNode *v = K_NEW(KNode, 1);
    assert((uintptr_t)v % 16 == 0 && !v->rep && !v->edges.n);
    v->kind = K_SUM;
    K_ADD(nodes, v);
  }
  assert(old && old != nodes.v && nodes.cap == 16384);
  for (unsigned i = 0; i < N; i++) {
    if (i < N - 1) assert(old[i] == nodes.v[i]);
    unsigned next = (i + 1) % N;
    K_ADD(nodes.v[i]->edges, (KEdge){label, next, nodes.v[next]});
  }
  return nodes;
}

/* Every common label pairs one shared variable with a different
 * variable. LIFO processing must leave the first right variable as
 * root. An extra label on the left instead rejects before any pop. */
static void wide(unsigned reject) {
  KNode *a = K_NEW(KNode, 1), *b = K_NEW(KNode, 1), *shared = K_NEW(KNode, 1);
  a->kind = b->kind = K_SUM;
  for (unsigned i = 0; i < N + reject; i++) {
    KLabel *label = K_NEW(KLabel, 1);
    K_ADD(label->chars, i);
    K_ADD(a->edges, (KEdge){label,i,shared});
    if (i < N) {
      KNode *right = K_NEW(KNode, 1);
      K_ADD(b->edges, (KEdge){label,i,right});
    }
  }
  int ok = k_bind(a, b);
  assert(ok == !reject);
  KNode *c = a->rep;
  assert(c && c == b->rep && c->kind == K_SUM);
  assert(c->edges.n == N && c->edges.cap == 16384);
  KNode *first = b->edges.v[0].to;
  for (unsigned i = 0; i < N; i++) {
    KEdge edge = c->edges.v[i];
    assert(edge.label == a->edges.v[i].label && edge.to == shared);
    assert(edge.label->chars.v[0] == i && edge.target == i);
    KNode *right = b->edges.v[i].to;
    if (reject) assert(!right->rep && !shared->rep);
    else assert(k_find(right) == first && k_find(shared) == first);
  }
  k_reset();
  assert(!k_page);
}

/* Give each edge a distinct label object, even for equal strings.
 * Force ordering by the second scalar of a common non-ASCII prefix. */
static void edge(KNode *from, unsigned ordinal, KNode *to) {
  KLabel *label = K_NEW(KLabel, 1);
  K_ADD(label->chars, 0x1f600);
  K_ADD(label->chars, ordinal);
  K_ADD(from->edges, (KEdge){label,ordinal,to});
}

/* A 5120-byte stride gives the same hash modulo 64. Force a lookup
 * of an existing rule immediately after filling each smaller table. */
static void rule_growth(void) {
  enum { stride = 128, total = 35 };
  KNode *nodes = K_NEW(KNode, stride * total);
  KGrammar g = {0};
  KRule *saved[total];
  unsigned slot = k_hash_rule(K_VISIT, nodes, NULL) & 63;
  nodes->kind = K_OPEN_PRODUCT;
  for (unsigned i = 0; i < total; i++) {
    KNode *x = nodes + stride*i;
    assert((k_hash_rule(K_VISIT, x, NULL) & 63) == slot);
    if (i) {
      x->kind = K_SUM;
      edge(nodes, i, x);
    }
    saved[i] = k_rule(&g, K_VISIT, x, NULL);
    assert(g.rules.n == i+1 && g.rules.v[i] == saved[i]);
    if (i == 15 || i == 31) {
      assert(g.mask == i);
      saved[0]->empty = 1;
      assert(k_rule(&g, K_VISIT, nodes, NULL) == saved[0]);
      assert(g.mask == 2*i+1 && g.rules.n == i+1 && saved[0]->empty == 1);
      saved[0]->empty = 0;
    }
  }
  KRule *p = g.buckets[slot];
  for (unsigned j = total; j; j--) {
    assert(p == saved[j-1]);
    p = p->next;
  }
  assert(!p);
  edge(nodes, total, nodes+stride);
  edge(nodes+stride, 0, nodes);
  KGrammar fresh = {0};
  KRule *r = k_build(&fresh, K_VISIT, nodes, NULL);
  assert(fresh.mask == 63 && fresh.rules.n == total && fresh.built == total);
  assert(r == fresh.rules.v[0] && r->count == 1 && r->arms->n == total);
  for (unsigned i = 1; i < total; i++) {
    KRule *child = fresh.rules.v[i];
    assert(child->x == nodes + stride*i && !child->y);
    assert(r->arms->v[i-1].op == K_CALL && r->arms->v[i-1].call == child);
    assert(child->count == (i == 1));
  }
  KRule *shared = fresh.rules.v[1];
  assert(r->arms->v[total-1].call == shared && shared->arms->v[0].call == r);
  assert(k_build(&fresh, K_VISIT, nodes+stride, NULL) == shared);
  assert(fresh.built == total && fresh.rules.n == total && r->arms->n == total);
  KRule *other = k_rule(&g, K_SCAN, nodes, NULL);
  assert(other != saved[0] && k_rule(&g, K_SCAN, nodes, NULL) == other);
  KRule *a = k_rule(&g, K_RECODE, nodes, nodes);
  KRule *b = k_rule(&g, K_RECODE, nodes, nodes+stride);
  assert(a != b && k_rule(&g, K_RECODE, nodes, nodes) == a);
  k_reset();
  assert(!k_page);
}

static void pending(unsigned reject) {
  KNode *a = K_NEW(KNode, 1), *b = K_NEW(KNode, 1);
  KNode *x = K_NEW(KNode, 1), *y = K_NEW(KNode, 1), *z = K_NEW(KNode, 1);
  KNode *first = K_NEW(KNode, 1), *last = K_NEW(KNode, 1);
  KNode *child = K_NEW(KNode, 1);
  a->kind = b->kind = K_SUM;
  x->kind = y->kind = z->kind = K_OPEN_SUM;
  KNode *sources[] = {x, y, z};
  for (unsigned i = 0; i < 3; i++) edge(sources[i], 10 + i, K_NEW(KNode, 1));
  if (reject) {
    last->kind = K_SUM;
    edge(last, 10, child);
  }

  /* In pop order, merge x with y, then y with z. The pending x,z
   * equation now finds the same root and shortens the path from x.
   * Link first directly. The last pair either links in the opposite
   * direction or rejects after queuing one more child equation. */
  KNode *left[] = {x, first, x, y, x};
  KNode *right[] = {last, x, z, z, y};
  for (unsigned i = 0; i < 5; i++) {
    edge(a, i, left[i]);
    edge(b, i, right[i]);
  }
  int ok = k_bind(a, b);
  assert(ok == !reject);
  assert(a->rep && a->rep == b->rep && a->rep->edges.n == 5);
  for (unsigned i = 0; i < 5; i++) {
    KEdge out = a->rep->edges.v[i];
    assert(out.label == a->edges.v[i].label && out.label != b->edges.v[i].label);
    assert(!k_cmp(out.label, b->edges.v[i].label));
    assert(out.to == left[i] && b->edges.v[i].to == right[i]);
  }
  KNode *root = z->rep;
  assert(root && x->rep == root && first->rep == root && root->edges.n == 3);
  assert(y->rep && y->rep != root && y->rep->rep == root);
  for (unsigned i = 0; i < 3; i++) {
    KEdge out = root->edges.v[i], old = sources[i]->edges.v[0];
    assert(out.label == old.label && out.to == old.to && !out.to->rep);
    assert(out.label->chars.n == 2 && out.label->chars.v[0] == 0x1f600);
    assert(out.label->chars.v[1] == 10 + i);
  }
  if (reject) {
    KNode *partial = root->rep;
    assert(partial && last->rep == partial && partial->kind == K_SUM);
    assert(partial->edges.n == 1 && partial->edges.v[0].label == root->edges.v[0].label);
    assert(!child->rep);
  } else {
    assert(!root->rep && last->rep == root);
  }
  k_reset();
  assert(!k_page);
}

/* Build a header independently of k_header's numbering. Each of the
 * node, edge and scalar vectors must grow at least once. */
enum { LENGTH = 9 };
static KBits header(unsigned finalChar, unsigned finalTarget) {
  KBits b = {0};
  k_put(&b, K_OPEN_PRODUCT, 4); /* node marker and three-bit tag */
  for (unsigned i = 0; i < LENGTH; i++) {
    k_put(&b, 0, 1);
    for (unsigned j = 0; j < LENGTH; j++) {
      k_put(&b, 0, 4); /* character marker and ASCII tag */
      unsigned c = j+1 == LENGTH ? (i+1 == LENGTH ? finalChar : i) : 'k';
      for (unsigned n = 0; n < 7; n++) k_put(&b, (c >> n) & 1, 1);
    }
    k_put(&b, 1, 1);
    k_write_nat(&b, i+1 == LENGTH ? finalTarget : i+1);
  }
  k_put(&b, 1, 1);
  for (unsigned i = 1; i < LENGTH; i++) {
    k_put(&b, K_SUM, 4);
    k_put(&b, 1, 2); /* empty label */
    k_write_nat(&b, 0);
    k_put(&b, 1, 1);
  }
  k_put(&b, 1, 1);
  return b;
}

static void parsed_pair(void) {
  KBits b = header(LENGTH-1, 0);
  unsigned stop = b.n;
  k_put(&b, 5, 3);
  KRead r = {b.v, 0, b.n, 0}, other = r;
  int open = 0;
  KNode *x = k_parse(&r, &open), *y = k_parse(&other, NULL);
  assert(x && y && x != y && open && !r.bad && !other.bad);
  assert(r.pos == stop && other.pos == stop && k_get(&r, 3) == 5);
  KNode *roots[] = {x, y};
  for (unsigned k = 0; k < 2; k++) {
    KNode *a = roots[k];
    assert(!a->id && !a->rep && a->edges.n == LENGTH && a->edges.cap == 16);
    for (unsigned i = 0; i < LENGTH; i++) {
      KEdge e = a->edges.v[i];
      assert(e.label->chars.n == LENGTH && e.label->chars.cap == 16);
      assert(e.label->chars.v[LENGTH-1] == i);
      assert(e.target == (i+1) % LENGTH && e.to->id == e.target && !e.to->rep);
      if (e.target) {
        assert(e.to->kind == K_SUM && e.to->edges.n == 1);
        assert(!e.to->edges.v[0].label->chars.n && e.to->edges.v[0].to == a);
      } else assert(e.to == a);
    }
  }
  assert(k_bind(x, y) && k_find(x) == k_find(y));
  for (unsigned i = 0; i < LENGTH; i++)
    assert(k_find(x->edges.v[i].to) == k_find(y->edges.v[i].to));
  k_reset();
}

static void malformed(void) {
  KBits cases[] = {header(LENGTH-2, 0), header(0, 0), header(LENGTH-1, LENGTH),
                   header(LENGTH-1, 0)};
  cases[3].n--; /* missing end marker */
  for (unsigned i = 0; i < 4; i++) {
    KRead r = {cases[i].v, 0, cases[i].n, 0};
    assert(!k_parse(&r, NULL) && r.pos <= r.end);
    assert(r.bad == (i == 3));
    if (i == 2) assert(r.pos == r.end); /* late target failure */
  }
  k_reset();
  assert(!k_page);
}

/* Use a fresh rule table and stack after every rejected frame. */
static void reject_visit(KNode *root, uint8_t byte, unsigned length, int truncated) {
  KRead r = {&byte, 0, length, 0};
  KMachine machine = {0};
  KGrammar rules = {0};
  assert(!k_run_rule(&machine, k_build(&rules, K_VISIT, root, NULL), &r, NULL));
  assert(r.pos <= r.end && r.bad == truncated);
  k_reset();
}

static void malformed_visits(void) {
  KNode leaf = {.kind = K_OPEN_PRODUCT}, variable = {.kind = K_ANY};
  KEdge choices[] = {{.to = &leaf}, {.to = &variable}, {.to = &leaf}};
  KNode root = {.kind = K_OPEN_SUM};
  root.edges.v = choices;
  root.edges.n = root.edges.cap = 3;
  reject_visit(&root, 0xc0, 2, 0); /* unused ordinal 11 */
  reject_visit(&root, 0, 1, 1);    /* missing second bit */
  reject_visit(&root, 0x40, 2, 0); /* variable at a present value */
  assert(leaf.kind == K_OPEN_PRODUCT);
  root.edges.n = 1;
  choices[0].to = &root;
  reject_visit(&root, 0, 0, 0);    /* singleton cycle with no payload */
}

/* Each product suspends a call to a second union behind recursion.
 * Its second instruction must still be there on the way back up. */
static void deep_stack(void) {
  enum { depth = 4096 };
  KNode root = {.kind = K_SUM}, pair = {.kind = K_OPEN_PRODUCT};
  KNode suffix = {.kind = K_OPEN_SUM}, stop = {.kind = K_OPEN_PRODUCT};
  KNode left = {.kind = K_OPEN_PRODUCT}, right = {.kind = K_OPEN_PRODUCT};
  KEdge choose[] = {{.to = &pair}, {.to = &stop}};
  KEdge fields[] = {{.to = &root}, {.to = &suffix}};
  KEdge arms[] = {{.to = &left}, {.to = &right}};
  root.edges = (KEdges){choose, 2, 2};
  pair.edges = (KEdges){fields, 2, 2};
  suffix.edges = (KEdges){arms, 2, 2};
  KBits tape = {0};
  k_put(&tape, 5, 3);
  for (unsigned i = 0; i < depth; i++) k_put(&tape, 0, 1);
  k_put(&tape, 1, 1);
  for (unsigned i = 0; i < depth; i++) k_put(&tape, i % 2, 1);
  k_put(&tape, 6, 3);

  KMachine a = {0};
  KGrammar grammar = {0};
  KRule *entry = k_build(&grammar, K_VISIT, &root, NULL);
  KRule *product = entry->arms[0].v[0].call;
  KWord original = product->arms[0];
  KRead r = {tape.v, 3, tape.n, 0};
  assert(k_run_rule(&a, entry, &r, NULL));
  assert(r.pos == 3 + 2*depth + 1 && k_get(&r, 3) == 6 && !r.bad);
  assert(!a.stack.n && a.stack.cap == 16384 && !a.events);
  assert(stop.kind == K_PRODUCT && pair.kind == K_PRODUCT);
  assert(left.kind == K_PRODUCT && right.kind == K_PRODUCT);
  for (unsigned i = 0; i < grammar.rules.n; i++) {
    KRule *p = grammar.rules.v[i];
    assert(!p->active && p->empty == !p->x->edges.n);
  }
  assert(original.n == 2 && product->arms[0].n == 2 && product->arms[0].v == original.v);
  assert(a.stack.v[1].rule == product && a.stack.v[1].start == 4);
  assert(!a.stack.v[1].word.n && a.stack.v[1].word.v == original.v + 2);

  /* Reuse the buffer for a zero-bit production with a real action.
   * Two calls must emit two bits. Neither rule may be cached as empty. */
  KFrame *base = a.stack.v;
  KStep emit = {.op = K_EMIT, .value = 1, .width = 1};
  KWord output = {&emit, 1, 1};
  KRule child = {.mode = K_PRE, .count = 1, .arms = &output};
  KStep twice[] = {{.op = K_CALL, .call = &child}, {.op = K_CALL, .call = &child}};
  KWord calls = {twice, 2, 2};
  KRule parent = {.mode = K_PRE, .count = 1, .arms = &calls};
  KBits bits = {0};
  assert(k_run_rule(&a, &parent, &r, &bits));
  assert(a.stack.v == base && !a.stack.n && a.events == 2);
  assert(!parent.empty && !child.empty && !parent.active && !child.active);
  assert(bits.n == 2 && bits.v[0] == 0xc0 && r.pos == tape.n && !r.bad);
  k_reset();
  assert(!k_page);
}

int main(void) {
  rule_growth();
  deep_stack();
  parsed_pair();
  malformed();
  malformed_visits();
  pending(0);
  pending(1);
  wide(0);
  wide(1);
  const uint8_t nil = 0x80;
  KLabel label = {.raw = {&nil, 0, 1, 0}};
  for (unsigned run = 0; run < 2; run++) {
    KGraph a = cycle(&label), b = cycle(&label);
    int ok = k_bind(a.v[0], b.v[0]);
    assert(ok);
    KNode *root = k_find(a.v[0]), *chain = root;
    for (unsigned i = 0; i < N; i++) {
      KNode *parent = K_NEW(KNode, 1);
      parent->rep = chain;
      chain = parent;
    }
    assert(k_find(chain) == root);
    KBits out = {0};
    k_header(chain, &out);
    /* All representatives form one bisimulation class. The header
     * contains one closed union with an empty label and a self-edge. */
    assert(out.n == 10 && out.v[0] == 0x26 && out.v[1] == 0xc0);
    for (unsigned i = 0; i < N; i++) {
      KNode *rep = k_find(a.v[i]);
      assert(rep == k_find(b.v[i]) && rep->id == i);
      assert(rep->edges.n == 1 && rep->edges.v[0].label == &label);
      assert(k_find(rep->edges.v[0].to) == k_find(a.v[(i + 1) % N]));
    }
    k_reset();
    assert(!k_page);
  }
  puts("Native parser, rule growth, deep grammar stack, visit rejection, multi-page binding, pending aliases, labels, rejection, header and reset passed.");
}
