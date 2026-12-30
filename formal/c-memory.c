/* CBMC harnesses. Nondeterministic inputs are universally quantified
 * over the stated domain. Include the production definitions directly. */
#include "../factorization/runtime/storage.h"
#include <assert.h>
#ifdef BIND_OBJECTS
/* The small graphs below need only the first block of each vector.
 * Use separate live objects so an overrun cannot land in an adjacent
 * allocation on the same arena page. */
#undef K_NEW
#define K_NEW(T, n) ((T *)calloc((n), sizeof(T)))
static void *fresh_block(void *old, uint32_t *cap, size_t width) {
  assert(!old && !*cap);
  *cap = 4;
  return calloc(4, width);
}
#define k_grow fresh_block
#endif
#ifdef HEADER_OBJECTS
/* The two-node case needs exactly two slots per K_NEW array. The
 * temporary stack, node vector and bit buffer fit their initial four
 * slots. Assert every size and growth request, then use disjoint
 * zero-initialized objects of exactly the requested extent. */
#undef K_NEW
#define K_NEW(T, n) (assert((n) == 2), (T[2]){0})
struct KNode;
static struct KNode *first[4], *second[4];
static uint8_t bits[4];
static unsigned vectors, outputs;
static void *grow_object(void *old, uint32_t *cap, size_t width) {
  assert(old == NULL && *cap == 0);
  *cap = 4;
  if (width == 1) {
    assert(outputs == 0);
    outputs++;
    return bits;
  }
  assert(width == sizeof(struct KNode *) && vectors < 2);
  return vectors++ ? second : first;
}
#define k_grow grow_object
/* CBMC's generic memset model can leave nondeterministic elements
 * in non-byte arrays. Specialize exactly the call in k_header. */
static void clear_heads(uint32_t *p, int byte, size_t size) {
  assert(byte == 0 && size == 2 * sizeof(*p));
  p[0] = 0;
  p[1] = 0;
}
#define memset clear_heads
#endif
#include "../factorization/runtime/wire.h"
#include "../factorization/runtime/binding.h"
#include "c-arena-layout.h"

static unsigned any_unsigned(void) {
  unsigned x;
  __CPROVER_havoc_object(&x);
  return x;
}

/* The address order is immaterial. Use array position as a ranking
 * function. Every node is a possible start and every lower parent
 * (including a shared parent) is possible. */
enum { NODES = 5 };
void check_find(void) {
  KNode nodes[NODES] = {0};
  KNode *roots[NODES];
  for (unsigned i = 0; i < NODES; i++) {
    unsigned j = any_unsigned();
    __CPROVER_assume(j <= i);
    nodes[i].id = i;
    nodes[i].rep = j == i ? NULL : &nodes[j];
    roots[i] = j == i ? &nodes[i] : roots[j];
  }
  unsigned start = any_unsigned();
  __CPROVER_assume(start < NODES);
  KNode *root = k_find(&nodes[start]);
  assert(root == roots[start]);
  for (unsigned i = 0; i < NODES; i++) {
    KNode *p = nodes[i].rep;
    assert(nodes[i].id == i);
    if (p) {
      assert(p->id < i);
      assert(p == &nodes[p->id] && roots[p->id] == roots[i]);
    } else {
      assert(roots[i] == &nodes[i]);
    }
  }
}

/* Root with one edge to a second node. The latter may have one edge
 * to either node. Use the empty string as the label (encoded as nil). */
void check_header(void) {
  KNode a = {0}, b = {0};
  const uint8_t nil = 0x80;
  KLabel label = {.raw = {&nil, 0, 1, 0}};
  KEdge x = {&label, 1, &b}, y = {&label, 0, any_unsigned() ? &a : &b};
  a.kind = any_unsigned();
  b.kind = any_unsigned();
  a.id = any_unsigned();
  b.id = any_unsigned();
  __CPROVER_assume(a.kind >= K_PRODUCT && a.kind <= K_OPEN_SUM && b.kind <= K_OPEN_SUM);
  a.edges = (KEdges){&x, 1, 1};
  if (b.kind && any_unsigned()) b.edges = (KEdges){&y, 1, 1};
  const unsigned ka = a.kind, kb = b.kind, edges = b.edges.n;
  const int collapse = edges && ka == kb && ka <= K_SUM;
  const unsigned target = y.to == &b ? 1 : 0;
  KBits out = {0};
  k_header(&a, &out);
  assert(a.id == 0 && b.id == 1);
  assert(out.n <= out.cap * 8);
  assert(out.n == (collapse ? 10 : 12 + (edges ? 9 + 2*target : (kb ? 5 : 4))));
  /* Each edge appends 0 (cons), 1 (empty label), the target in
   * bits[] and 1 (nil). For 0 this is 01101, for 1 it is 0101101. */
  unsigned word = collapse ? (ka << 5) | 13 : (ka << 7) | 45;
  if (!collapse) {
    word = (word << 4) | kb;
    if (edges) word = target ? (word << 7) | 45 : (word << 5) | 13;
    else if (kb) word = (word << 1) | 1;
  }
  word = (word << 1) | 1;
  assert(out.n <= 24 && out.cap == 4);
  unsigned actual = (out.v[0] << 16) | (out.v[1] << 8) | out.v[2];
  assert(actual == word << (24 - out.n));
  assert(a.kind == ka && b.kind == kb && x.to == &b && y.to == (target ? &b : &a));
  k_reset();
}

/* The second allocation may consume the rest of this page or open
 * a new one. Probe any object byte, including the two endpoints. */
void check_arena(void) {
  unsigned n = any_unsigned(), m = any_unsigned();
  __CPROVER_assume(n && n <= 65537 && m && m <= 65537);
  unsigned i = any_unsigned(), j = any_unsigned();
  __CPROVER_assume(i < n && j < m);
  uint8_t *a = k_alloc(n, 1);
  assert(a[i] == 0);
  a[i] = 42;
  uint8_t *b = k_alloc(m, 1);
  assert(b[j] == 0);
  b[j] = 19;
  assert(a[i] == 42 && b[j] == 19);
  k_reset();
  assert(!k_page);
}

/* The old page has an arbitrary reachable capacity and free prefix.
 * Probe one live byte anywhere in the used suffix and one byte of
 * the next allocation. Width one covers every admitted byte count. */
void check_arena_step(void) {
  size_t n = any_unsigned(), cap = any_unsigned(), left = any_unsigned();
  __CPROVER_assume(n <= INT32_MAX - 16u);
  __CPROVER_assume(cap >= 65536 && cap < INT32_MAX && cap % 16 == 0);
  __CPROVER_assume(left < cap && left % 16 == 0 && (cap == 65536 || !left));
  size_t i = any_unsigned();
  __CPROVER_assume(left <= i && i < cap);
  KPage *old = calloc(1, sizeof(KPage) + cap);
  old->left = left;
  old->data[i] = 42;
  k_page = old;
  size_t size = ((n + 15) / 16) * 16;
  uint8_t *b = k_alloc(n, 1);
  if (!n) {
    assert(!b && k_page == old && old->left == left);
  } else {
    if (size <= left) {
      assert(k_page == old && old->left == left - size);
    } else {
      assert(k_page != old && k_page->prev == old && old->left == left);
      assert(k_page->left == (size > 65536 ? 0 : 65536 - size));
    }
    assert(b == k_page->data + k_page->left);
    size_t j = any_unsigned();
    __CPROVER_assume(j < n);
    assert(b[j] == 0);
    b[j] = 19;
    assert(b[j] == 19);
  }
  assert(!old->prev && old->data[i] == 42);
  k_reset();
  assert(!k_page);
}

/* Exercise the full native path through k_alloc, memcpy and k_reset. */
void check_native_grow(void) {
  uint32_t cap = 4;
  uint8_t *old = k_alloc(4, 1);
  unsigned i = any_unsigned();
  __CPROVER_assume(i < 4);
  old[i] = 62;
  uint8_t *larger = k_grow(old, &cap, 1);
  assert(cap == 8 && old[i] == 62 && larger[i] == 62 && !larger[i+4]);
  larger[i] = 29;
  assert(old[i] == 62);
  k_reset();
  assert(!k_page);
}

/* Materialize just the unused prefix of a partially filled page.
 * No old payload is accessed here. The allocator sees a normal page
 * header and must fit the entire execution in that prefix.
 * The binding worklist uses 64 bytes and a node needs 48 with padding. */
void check_bind_leaf(void) {
  k_page = calloc(1, sizeof(KPage) + 112);
  k_page->left = 112;
  KNode a = {0}, b = {0};
  unsigned x = any_unsigned(), y = any_unsigned();
  __CPROVER_assume(x <= K_OPEN_SUM && y <= K_OPEN_SUM);
  a.kind = x;
  b.kind = y;
  int ok = k_bind(&a, &b);
  assert(ok == (!x || !y || x % 2 == y % 2));
  if (ok && !x) assert(a.rep == &b && !b.rep);
  if (ok && x && !y) assert(b.rep == &a && !a.rep);
  if (ok && x && y) {
    assert(!k_page->left && !k_page->prev);
    assert(a.rep == b.rep && a.rep && a.rep->kind == (x < y ? x : y));
    assert(!a.rep->rep && !a.rep->edges.n);
  }
  k_reset();
  assert(!k_page);
}

void check_arena_find(void) {
  k_page = calloc(1, sizeof(KPage) + 144);
  k_page->left = 144;
  KNode *a = K_NEW(KNode, 1), *b = K_NEW(KNode, 1), *c = K_NEW(KNode, 1);
  assert(!k_page->left && !k_page->prev);
  assert(!a->rep && !b->rep && !c->rep);
  a->rep = b;
  KNode *parent = any_unsigned() ? c : NULL;
  b->rep = parent;
  uint32_t id = a->id = any_unsigned();
  KNode *result = k_find(a);
  assert(b->rep == parent && !c->rep);
  assert(result == (parent ? c : b) && a->rep == result && !result->rep);
  assert(a->id == id);
  k_reset();
  assert(!k_page);
}

#ifdef STEPS
/* Symbolic index into a real C array. All array extents here are
 * bounded by the runtime's largest permitted pointer vector. */
static unsigned length(void) {
  unsigned n = any_unsigned();
  __CPROVER_assume(n && n <= (INT32_MAX - 16u) / sizeof(KNode *));
  return n;
}
static unsigned index_in(unsigned n) {
  unsigned i = any_unsigned();
  __CPROVER_assume(i < n);
  return i;
}

/* One iteration has either two or three distinct live nodes. Keep
 * them in separate C objects and check both the target and frame. */
void check_halve(void) {
  KNode a = {0}, b = {0}, c = {0};
  KNode *x = &a, *g = any_unsigned() ? &c : NULL;
  a.rep = &b;
  b.rep = g;
  unsigned id = a.id = any_unsigned();
  unsigned kind = a.kind = any_unsigned();
  unsigned edges = a.edges.n = any_unsigned();
#include "halve.inc"
  assert(x == (g ? g : &b));
  assert(a.rep == x && b.rep == g && c.rep == NULL);
  assert(a.id == id && a.kind == kind && a.edges.n == edges);
}

/* On exit from the chain scan, h is zero or a one-based class.
 * A fresh class uses the next unused slot. Check an arbitrary
 * untouched location of every vector, including the old class map. */
void check_bucket(void) {
  unsigned n = length(), i = index_in(n), slot = index_in(n), q = index_in(n);
  unsigned count = any_unsigned(), h = any_unsigned(), head = any_unsigned();
  __CPROVER_assume(count <= i && h <= count && head <= count);
  const unsigned old = count, found = h;
  KNode value, other, *v = &value, *reps[n];
  uint32_t heads[n], links[n], scratch[n], active[n];
  uint32_t *next = scratch, *classes = active;
  heads[q] = any_unsigned();
  heads[slot] = head;
  const uint32_t prior = heads[q], link = links[q] = any_unsigned();
  const uint32_t in = classes[q] = any_unsigned(), out = next[q] = any_unsigned();
  reps[q] = &other;
#include "bucket.inc"
  assert(count == old + (found == 0));
  assert(h == (found ? found : old + 1));
  assert(next[i] == h - 1 && next[i] < count);
  assert(heads[slot] == (found ? head : h));
  if (!found) assert(links[old] == head && reps[old] == v);
  if (found || q != old) assert(links[q] == link && reps[q] == &other);
  if (found || q != slot) assert(heads[q] == prior);
  if (q != i) assert(next[q] == out);
  assert(classes[q] == in);
}

/* Check the final pointer swap, the two reused buffers, and one
 * fresh-visit write at arbitrary class and DFS indices. */
void check_number(void) {
  unsigned n = length(), count = index_in(n) + 1, q = index_in(n);
  unsigned c = index_in(count), seen = index_in(count), old = seen;
  uint32_t active[n], scratch[n], *classes = active, *next = scratch;
  KNode a, b, *nodes[n], *reps[n];
  KGraph graph = {nodes, n, n};
  const unsigned entry = scratch[q] = index_in(count);
  active[q] = any_unsigned();
  active[c] = UINT32_MAX;
  const unsigned before = active[q];
  reps[q] = &b;
  reps[c] = &a;
  nodes[q] = &b;
#include "swap.inc"
#include "buffers.inc"
  assert(classes == scratch && number == active && order == nodes);
  assert(number[c] == UINT32_MAX);
#include "record.inc"
  assert(seen == old + 1 && seen <= count && order[old] == &a && number[c] == old);
  assert(classes[q] == entry && reps[q] == (q == c ? &a : &b));
  if (q != old) assert(order[q] == &b);
  if (q != c) assert(number[q] == before);
}
#endif

/* Two independent nodes, each with at most one self-loop. This
 * exercises direct links, fresh roots, mismatches on closed rows
 * and a queued equation that reaches the same representative. */
void check_bind(void) {
  KNode a = {0}, b = {0};
  KLabel label = {0};
  KEdge left = {&label, 0, &a}, right = {&label, 0, &b};
  unsigned x = any_unsigned(), y = any_unsigned();
  __CPROVER_assume(x <= K_OPEN_SUM && y <= K_OPEN_SUM);
  a.kind = x;
  b.kind = y;
  if (x && any_unsigned()) a.edges = (KEdges){&left, 1, 1};
  if (y && any_unsigned()) b.edges = (KEdges){&right, 1, 1};
  unsigned l = a.edges.n, r = b.edges.n;
  int compatible = x % 2 == y % 2 && (!l || r || y > K_SUM) && (!r || l || x > K_SUM);
  int ok = k_bind(&a, &b);
  assert(ok == (!x || !y || compatible));
  assert(a.kind == x && b.kind == y && a.edges.n == l && b.edges.n == r);
  if (ok && !x) {
    assert(a.rep == &b && !b.rep);
  } else if (ok && !y) {
    assert(b.rep == &a && !a.rep);
  } else if (ok) {
    KNode *p = a.rep;
    assert(p && p != &a && p != &b && p == b.rep);
    assert(!p->rep && p->kind == (x < y ? x : y));
    assert(p->edges.n == (l || r));
    if (l || r) {
      assert(p->edges.v[0].label == &label);
      assert(p->edges.v[0].to == (l ? &a : &b));
    }
  }
}

#ifdef GROW_OBJECTS
/* Use the exact growth function with a fresh object per allocation.
 * The two-page arena is checked separately by check_arena. */
#define k_grow grow_separate
#define k_alloc calloc
#include "grow.inc"
#undef k_alloc
#undef k_grow
void check_grow(void) {
  uint8_t old[4];
  __CPROVER_havoc_object(&old);
  uint32_t cap = 4;
  unsigned i = any_unsigned();
  __CPROVER_assume(i < 4);
  uint8_t saved = old[i];
  uint8_t *larger = grow_separate(old, &cap, 1);
  assert(cap == 8 && old[i] == saved && larger[i] == saved);
  assert(larger[i+4] == 0);
  larger[i] ^= 1;
  assert(old[i] == saved);
  free(larger);
}
#endif

#ifdef STEPS
/* Run the exact scan and pop against preallocated buffers. Any growth
 * request is a failed assertion here. Growth has a separate harness. */
typedef K_VEC(KPair) Pending;
static void *unexpected_growth(void) {
  assert(0);
  return NULL;
}
#define k_grow(old, cap, width) unexpected_growth()
#define work (*pending)
static int scan_rows(KNode *a, KNode *b, KNode *c, Pending *pending) {
#include "scan.inc"
  return 1;
}
static KPair take_job(Pending *pending) {
  assert(pending->n);
#include "pop.inc"
  return p;
}
#undef work
#undef k_grow

/* The first label matches. The second on either side can be absent.
 * If both exist they may compare in any order. A rejected comparison
 * leaves earlier writes in the two private buffers. */
void check_scan(void) {
  KNode a = {0}, b = {0}, c = {0};
  unsigned x = any_unsigned(), y = any_unsigned();
  __CPROVER_assume(x >= K_PRODUCT && x <= K_OPEN_SUM);
  __CPROVER_assume(y >= K_PRODUCT && y <= K_OPEN_SUM && (x % 2) == (y % 2));
  a.kind = x;
  b.kind = y;
  uint32_t l = any_unsigned(), r = any_unsigned();
  /* check_scalar bounds every character produced by k_parse. */
  __CPROVER_assume(l <= 0x10ffff && r <= 0x10ffff);
  KLabel nil = {0}, left = {.chars = {&l,1,1}}, right = {.chars = {&r,1,1}};
  KEdge le[2] = {{&nil,0,&a},{&left,1,&b}}, re[2] = {{&nil,2,&b},{&right,3,&a}};
  unsigned hasL = !!any_unsigned(), hasR = !!any_unsigned();
  a.edges = (KEdges){le,1+hasL,2};
  b.edges = (KEdges){re,1+hasR,2};
  KEdge out[4] = {0};
  KPair jobs[4] = {{&c,&c}};
  c.edges = (KEdges){out,0,4};
  Pending todo = {jobs,1,4};
  int ok = scan_rows(&a,&b,&c,&todo);
  int shared = hasL && hasR && l == r;
  int rejectL = hasL && !shared && y <= K_SUM;
  int rejectR = hasR && !shared && x <= K_SUM;
  assert(ok == !(rejectL || rejectR));
  assert(c.edges.v == out && c.edges.cap == 4);
  assert(todo.v == jobs && todo.cap == 4 && todo.n == 2u + shared);
  assert(out[0].label == &nil && out[0].target == 0 && out[0].to == &a);
  int emitL = hasL && !rejectL && !(rejectR && r < l);
  int emitR = hasR && !shared && !rejectR && !(rejectL && l < r);
  assert(c.edges.n == 1u + emitL + emitR);
  if (emitL) {
    KEdge e = out[1 + (emitR && r < l)];
    assert(e.label == &left && e.target == 1 && e.to == &b);
  }
  if (emitR) {
    KEdge e = out[1 + (emitL && l < r)];
    assert(e.label == &right && e.target == 3 && e.to == &a);
  }
  if (shared) {
    KPair p = take_job(&todo);
    assert(p.a == &b && p.b == &a);
  }
  KPair p = take_job(&todo);
  assert(p.a == &a && p.b == &b);
  assert(todo.n == 1 && jobs[0].a == &c && jobs[0].b == &c);
  assert(!out[3].to && !jobs[3].a);
}
#endif

/* Verify the input bound of check_scan using the real bit reader.
 * A scalar uses at most 24 bits. Exercise every starting bit offset
 * and include truncated inputs as well as complete ones. */
void check_scalar(void) {
  uint8_t bytes[5];
  __CPROVER_havoc_object(&bytes);
  uint32_t start = any_unsigned(), end = any_unsigned();
  __CPROVER_assume(start < 8 && start <= end && end <= 40);
  KRead input = {bytes,start,end,0};
  unsigned cp = k_scalar(&input);
  assert(cp <= 0x10ffff);
  assert(input.pos <= end && input.pos - start <= 24);
}

/* Two rows. The first has one edge named "" and the second is a
 * variable. k_nat(r,0) permits the redundant zero digit of target 0.
 * The two high targets have a second digit, so both equal-to-length
 * and strictly out-of-range targets exercise the resolution guard. */
#ifdef BIND_OBJECTS
void check_parse(void) {
  unsigned kind = any_unsigned(), target = any_unsigned(), end = any_unsigned();
  __CPROVER_assume(kind >= 1 && kind <= 7 && target <= 3 && end <= 18);
  uint8_t data[] = {(uint8_t)((kind << 4) | 4 | (target & 1)),
                    (uint8_t)(target < 2 ? 0xa1 : 0x68), 0x40};
  KRead r = {data, 0, end, 0};
  int open = 0;
  KNode *root = k_parse(&r, &open);
  assert(r.pos <= end);
  assert((root != NULL) == (kind <= K_OPEN_SUM && target < 2 && end >= 16));
  if (!root) return;
  assert(!r.bad && r.pos == 16 && open == (kind == K_OPEN_PRODUCT));
  assert(root->kind == kind && !root->id && !root->rep);
  assert(root->edges.n == 1 && root->edges.cap == 4);
  KEdge e = root->edges.v[0];
  assert(e.label && !e.label->chars.n && !e.label->chars.v);
  assert(e.label->raw.p == data && e.label->raw.pos == 5 && e.label->raw.end == 6);
  assert(e.target == target && e.to && !e.to->rep && e.to->id == target);
  if (target) {
    assert(e.to != root && e.to->kind == K_ANY && !e.to->edges.n);
  } else assert(e.to == root);
}
#endif

#ifdef FRAME_STEPS
#ifdef RULE_OBJECTS
/* Each check allocates at most one new rule, arm and vector of each
 * kind. Give each allocation an independent static object. */
static void *rule_object(size_t count, size_t width);
static void *rule_vector(void *old, uint32_t *cap, size_t width);
#undef K_NEW
#define K_NEW(T, n) ((T *)rule_object((n), sizeof(T)))
#define k_grow rule_vector
#endif
#include "../factorization/runtime/grammar.h"
#include "../factorization/runtime/machine.h"
#include "c-stack-layout.h"

#ifdef RULE_OBJECTS
static KRule *heads[16], *list[4], rule;
static KWord arm;
static KStep code[4];
static unsigned new_heads, new_rule, new_arm, new_list, new_code;
static void *rule_object(size_t count, size_t width) {
  if (width == sizeof(KRule *)) {
    assert(count == 16 && !new_heads);
    new_heads++;
    return heads;
  }
  assert(count == 1);
  if (width == sizeof(KRule)) {
    assert(!new_rule);
    new_rule++;
    return &rule;
  }
  assert(width == sizeof(KWord) && !new_arm);
  new_arm++;
  return &arm;
}
static void *rule_vector(void *old, uint32_t *cap, size_t width) {
  assert(!old && !*cap);
  *cap = 4;
  if (width == sizeof(KRule *)) {
    assert(!new_list);
    new_list++;
    return list;
  }
  assert(width == sizeof(KStep) && !new_code);
  new_code++;
  return code;
}
#endif

/* Same masked hash for x and y in both positions. The third lookup
 * may hit either rule or append a new triple to the two-deep chain. */
void check_rule_chain(void) {
  KNode nodes[33] = {0};
  KNode *a = nodes, *b = nodes+32;
  KGrammar g = {0};
  KRule *first = k_rule(&g, K_RECODE, a, a);
  KRule *second = k_rule(&g, K_RECODE, b, a);
  unsigned slot = k_hash_rule(K_RECODE, a, a) & 15;
  assert(g.mask == 15 && first != second && g.buckets[slot] == second);
  assert(second->next == first && !first->next);
  first->empty = 1;
  KNode *x = any_unsigned() & 1 ? a : b;
  KNode *y = any_unsigned() & 1 ? a : b;
  KRule *r = k_rule(&g, K_RECODE, x, y);
  assert(r->mode == K_RECODE && r->x == x && r->y == y);
  assert(g.rules.v[0] == first && g.rules.v[1] == second && first->empty);
  assert(second->next == first && !first->next);
  if (y == a) {
    assert(g.rules.n == 2 && r == (x == a ? first : second));
    assert(g.buckets[slot] == second);
  } else {
    assert(g.rules.n == 3 && g.rules.v[2] == r && r != first && r != second);
    assert(!r->active && !r->empty && !r->count && !r->arms);
    assert(g.buckets[slot] == r && r->next == second);
  }
}

/* All sixteen entries are initially in one bucket. Doubling the
 * table splits the old chain in two. Probe either new head. */
void check_rule_resize(void) {
  KNode nodes[16*32] = {0};
  KRule records[16] = {0}, *slots[16], *heads[16] = {0};
  unsigned h = k_hash_rule(K_VISIT, nodes, NULL) & 15;
  for (unsigned i = 0; i < 16; i++) {
    slots[i] = records+i;
    records[i].x = nodes+i*32;
    records[i].next = heads[h];
    records[i].count = 3+i;
    heads[h] = records+i;
  }
  KGrammar g = {.mask = 15, .rules = {slots, 16, 16}, .buckets = heads, .built = 16};
  unsigned j = 14 + (any_unsigned() & 1);
  KRule *hit = k_rule(&g, K_VISIT, nodes+j*32, NULL);
  assert(hit == records+j && g.mask == 31 && g.rules.n == 16 && g.built == 16);
  assert(g.rules.v == slots && g.buckets != heads && heads[h] == records+15);
  for (unsigned i = 0; i < 16; i++) {
    unsigned bucket = k_hash_rule(K_VISIT, nodes+i*32, NULL) & 31;
    assert(g.buckets[bucket] == records+14+(i & 1));
    assert(slots[i] == records+i && records[i].count == 3+i);
    assert(records[i].next == (i < 2 ? NULL : records+(i-2)));
  }
}

#ifdef RULE_OBJECTS
/* The product is already interned. Its first field interns a second
 * rule in the same bucket. The next field may call either rule. */
void check_rule_product(void) {
  KNode nodes[33] = {0};
  KNode *root = nodes, *child = nodes+32;
  root->kind = K_OPEN_PRODUCT;
  child->kind = K_SUM;
  unsigned shared = any_unsigned() & 1;
  KEdge fields[2] = {{.to = child}, {.to = shared ? child : root}};
  root->edges.v = fields;
  root->edges.n = root->edges.cap = 2;
  KRule r = {.x = root};
  unsigned h = k_hash_rule(K_VISIT, root, NULL) & 15;
  heads[h] = list[0] = &r;
  KGrammar g = {.mask = 15, .rules = {list, 1, 4}, .buckets = heads, .built = 1};
  k_define(&g, &r);
  assert(g.built == 1 && g.rules.n == 2 && list[0] == &r && list[1] == &rule);
  assert(heads[h] == &rule && rule.next == &r && rule.x == child && !rule.y);
  assert(r.count == 1 && r.arms->n == 2 && !rule.count && !rule.arms);
  assert(r.arms->v[0].op == K_CALL && r.arms->v[0].call == &rule);
  assert(r.arms->v[1].op == K_CALL && r.arms->v[1].call == (shared ? &rule : &r));
}

/* The second definition closes the cycle. The caller's previously
 * emitted call and the collision chain must survive either target. */
void check_rule_union(void) {
  KNode nodes[33] = {0};
  KNode *root = nodes, *child = nodes+32;
  root->kind = K_OPEN_PRODUCT;
  child->kind = K_SUM;
  unsigned self = any_unsigned() & 1;
  KEdge back = {.to = self ? child : root};
  child->edges.v = &back;
  child->edges.n = child->edges.cap = 1;
  KRule r = {.x = root}, s = {.x = child, .next = &r};
  KStep calls[2] = {{.call = &s}, {.call = &s}};
  KWord parent = {calls, 2, 2};
  r.count = 1;
  r.arms = &parent;
  unsigned h = k_hash_rule(K_VISIT, root, NULL) & 15;
  list[0] = &r;
  heads[h] = list[1] = &s;
  KGrammar g = {.mask = 15, .rules = {list, 2, 4}, .buckets = heads, .built = 2};
  k_define(&g, &s);
  assert(g.built == 2 && g.rules.n == 2 && list[0] == &r && list[1] == &s);
  assert(heads[h] == &s && s.next == &r && !r.next && !new_rule);
  assert(s.count == 1 && s.arms->n == 1 && s.arms->v[0].op == K_CALL);
  assert(s.arms->v[0].call == (self ? &s : &r));
  assert(r.arms == &parent && parent.n == 2 && parent.v == calls);
  assert(calls[0].call == &s && calls[1].call == &s);
}
#endif

/* A self-edge is a hit before the first definition has finished.
 * One or two such calls must finish without growing the worklist. */
void check_rule_build(void) {
  KNode root = {.kind = K_OPEN_PRODUCT};
  KEdge fields[2] = {{.to = &root}, {.to = &root}};
  unsigned count = 1 + (any_unsigned() & 1);
  root.edges.v = fields;
  root.edges.n = root.edges.cap = count;
  KGrammar g = {0};
  KRule *r = k_build(&g, K_VISIT, &root, NULL);
  assert(g.built == 1 && g.rules.n == 1 && g.rules.v[0] == r);
  assert(r->x == &root && !r->y && r->mode == K_VISIT);
  assert(r->count == 1 && r->arms->n == count && !r->active && !r->empty);
  assert(r->arms->v[0].op == K_CALL && r->arms->v[0].call == r);
  if (count == 2) assert(r->arms->v[1].op == K_CALL && r->arms->v[1].call == r);
}

/* Execute the original top lookup, pop or instruction fetch. The do
 * loop lets the original continue finish a single return step. */
static int dispatch_one(KMachine *a, KRead *r, KStep *result) {
  KStack *stack = &a->stack;
  do {
#include "dispatch.inc"
    *result = s;
    return 1;
  } while (0);
  return 0;
}

/* The extracted continue skips a cached rule. Return a separate
 * observation for that path, before tag selection or any mutation. */
static int cache_entry(KRule *p, KRead *r) {
  do {
#include "cache_entry.inc"
    return 1;
  } while (0);
  return 2;
}

void check_cache_entry(void) {
  KRead r = {.pos = any_unsigned()};
  __CPROVER_assume(r.pos < UINT32_MAX);
  unsigned active = any_unsigned(), empty = any_unsigned(), count = any_unsigned();
  unsigned kind = any_unsigned();
  __CPROVER_assume(empty <= 1 && kind <= K_OPEN_SUM);
  KNode node = {.kind = kind};
  KWord word = {0};
  KRule neighbor = {.active = 29, .empty = 1};
  KRule p = {.mode = K_VISIT, .x = &node, .count = count, .active = active,
    .empty = empty, .arms = &word, .next = &neighbor};
  unsigned pos = r.pos;
  int out = cache_entry(&p, &r);
  assert(out == (empty ? 2 : (active == pos+1 || !count) ? 0 : 1));
  assert(p.active == (out == 1 ? pos+1 : active));
  assert(node.kind == (out == 1 && kind == K_OPEN_PRODUCT ? K_PRODUCT : kind));
  assert(p.empty == empty && p.count == count && p.x == &node && !p.y);
  assert(p.mode == K_VISIT && p.arms == &word && p.next == &neighbor);
  assert(neighbor.active == 29 && neighbor.empty == 1 && r.pos == pos);
}

/* Two suspended instances of one rule have different start positions.
 * Observe the same cache cell at each entry and after each return. */
void check_recursive_cache(void) {
  unsigned first = any_unsigned(), second = any_unsigned(), end = any_unsigned();
  __CPROVER_assume(first < second && second < end);
  KRead r = {.pos = first, .end = end};
  KNode node = {.kind = K_SUM};
  KRule rule = {.mode = K_VISIT, .x = &node, .count = 2};
  KFrame frames[2] = {{.rule = &rule, .start = first}, {.rule = &rule, .start = second}};
  KMachine a = {.stack = {frames, 2, 2}};
  KStep out = {0};
  assert(cache_entry(&rule, &r) == 1 && rule.active == first+1);
  r.pos = second;
  assert(cache_entry(&rule, &r) == 1 && rule.active == second+1);
  assert(cache_entry(&rule, &r) == 0 && rule.active == second+1);
  r.pos = end;
  assert(!dispatch_one(&a, &r, &out));
  assert(!rule.active && !rule.empty && a.stack.n == 1);
  assert(frames[0].rule == &rule && frames[0].start == first);
  assert(!dispatch_one(&a, &r, &out));
  assert(!rule.active && !rule.empty && !a.stack.n);
  assert(rule.count == 2 && rule.x == &node && node.kind == K_SUM);
}

void check_dispatch(void) {
  KFrame frames[4] = {0};
  KStep steps[4] = {0};
  KRule child = {0}, parent = {0};
  KMachine a = {0};
  KRead r = {0};
  unsigned depth = any_unsigned(), used = any_unsigned(), cursor = any_unsigned();
  __CPROVER_assume(depth > 0 && depth <= 4 && cursor <= used && used <= 4);
  unsigned start = any_unsigned(), events = any_unsigned();
  r.pos = any_unsigned();
  a.events = any_unsigned();
  a.stack = (KStack){frames, depth, 4};
  parent.active = 17;
  KFrame *top = &frames[depth-1];
  *top = (KFrame){&parent, {steps+cursor, used-cursor, 4}, start, events};
  unsigned value = any_unsigned();
  if (cursor < used) steps[cursor] = (KStep){.op = K_CALL, .call = &child, .value = value};
  KStep result = {0};
  int more = dispatch_one(&a, &r, &result);
  assert(more == (cursor < used));
  assert(a.stack.v == frames && a.stack.cap == 4);
  assert(top->rule == &parent && top->word.cap == 4);
  assert(top->start == start && top->events == events);
  if (depth > 1) assert(!frames[depth-2].rule && !frames[depth-2].word.n);
  if (more) {
    assert(a.stack.n == depth && parent.active == 17 && !parent.empty);
    assert(result.op == K_CALL && result.call == &child && result.value == value);
    assert(top->word.v == steps+cursor+1 && top->word.n == used-cursor-1);
  } else {
    assert(a.stack.n == depth-1 && !parent.active);
    assert(parent.empty == (start == r.pos && events == a.events));
    assert(top->word.v == steps+cursor && !top->word.n);
  }
}

#ifdef GROW_OBJECTS
/* Reuse the extracted k_grow with a separate object per buffer.
 * A suspended caller survives K_ADD on a full native KStack. After
 * the child returns the next fetch must use the new buffer. */
void check_frame_grow(void) {
  KMachine machine = {0}, *a = &machine;
  KStack *stack = &a->stack;
  KFrame old[4] = {0};
  *stack = (KStack){old, 4, 4};
  unsigned start = any_unsigned(), saved = any_unsigned();
  a->events = any_unsigned();
  KRead r = {.pos = start};
  KWord arms[2] = {0};
  KRule parent = {0}, child = {.arms = arms, .active = 1}, *p = &child;
  KStep code[2] = {{0}, {.op = K_CALL, .call = &child}};
  old[3] = (KFrame){&parent, {code+1, 1, 2}, saved, a->events};
  unsigned tag = any_unsigned();
  __CPROVER_assume(tag < 2);
  KStep buffer[4] = {0};
  arms[tag].cap = 4;
  arms[tag].v = buffer;
#define k_grow grow_separate
#include "frame.inc"
#undef k_grow
  assert(stack->v != old && stack->cap == 8 && stack->n == 5);
  KFrame *top = &stack->v[4];
  assert(top->rule == &child && top->word.v == buffer && top->word.cap == 4);
  assert(top->start == start && top->events == a->events);
  KStep result = {0};
  assert(!dispatch_one(a, &r, &result));
  assert(stack->n == 4 && child.empty && !child.active);
  assert(dispatch_one(a, &r, &result));
  assert(result.call == &child && stack->n == 4);
  assert(stack->v[3].rule == &parent && stack->v[3].start == saved);
  assert(stack->v[3].word.v == code+2 && !stack->v[3].word.n);
  assert(old[3].word.v == code+1 && old[3].word.n == 1);
  free(stack->v);
}
#endif

/* Run the entire extracted loop with a preallocated stack. Any request
 * for extra space or a non-call action must fail verification. */
static void *unexpected_step(void) {
  assert(0);
  return NULL;
}
#undef k_grow
#define k_grow(old, cap, width) unexpected_step()
#define k_action(a, s, r, out) (unexpected_step() != NULL)
#define k_run_rule visit_only
#include "run_rule.inc"
#undef k_run_rule
#undef k_action
#undef k_grow

/* Complete production loop on two calls to the same leaf. The second
 * call must advance its parent even though it is already cached. */
void check_stack_visit(void) {
  KFrame buffer[4] = {0};
  KMachine a = {.stack = {buffer, 0, 4}};
  KNode pair = {.kind = K_OPEN_PRODUCT}, unit = {.kind = K_OPEN_PRODUCT};
  KWord empty = {0};
  KRule leaf = {.mode = K_VISIT, .x = &unit, .count = 1, .arms = &empty};
  KStep calls[2] = {{.op = K_CALL, .call = &leaf}, {.op = K_CALL, .call = &leaf}};
  KWord body = {calls, 2, 2};
  KRule root = {.mode = K_VISIT, .x = &pair, .count = 1, .arms = &body};
  uint8_t input = 0;
  KRead r = {&input, any_unsigned(), 8, 0};
  __CPROVER_assume(r.pos <= 8);
  unsigned start = r.pos;
  assert(visit_only(&a, &root, &r, NULL));
  assert(r.pos == start && !r.bad && !a.stack.n && a.stack.v == buffer);
  assert(pair.kind == K_PRODUCT && unit.kind == K_PRODUCT && !a.events);
  assert(!root.active && !leaf.active && root.empty && leaf.empty);
  assert(buffer[0].word.v == calls+2 && !buffer[0].word.n && buffer[0].start == start);
  assert(body.v == calls && body.n == 2);
}
#endif
