/* The core pattern[] header. Keep the spelling of each Unicode label for
 * writing, and compare decoded scalar sequences (UTF-8 order) for binding. */
typedef struct { const uint8_t *p; uint32_t pos, end; int bad; } KRead;
typedef struct { uint8_t *v; uint32_t n, cap; } KBits;

static uint32_t k_get(KRead *r, unsigned w) {
  if (w > r->end - r->pos) { r->bad = 1; return 0; }
  uint32_t n = 0;
  while (w--) {
    uint32_t i = r->pos++;
    n = (n << 1) | ((r->p[i >> 3] >> (7 - (i & 7))) & 1);
  }
  return n;
}
static int k_padding(KRead r) {
  return !r.bad && r.end - r.pos < 8 && !k_get(&r, r.end - r.pos);
}
static void k_put(KBits *b, uint32_t n, unsigned w) {
  if (b->n > INT32_MAX - w) k_exhausted();
  while (w) {
    uint32_t i = b->n++;
    if ((i >> 3) == b->cap) b->v = k_grow(b->v, &b->cap, 1);
    b->v[i >> 3] |= ((n >> --w) & 1u) << (7 - (i & 7));
  }
}
static void k_copy(KBits *b, KRead r) {
  while (r.pos < r.end) {
    unsigned w = r.end - r.pos > 24 ? 24 : r.end - r.pos;
    k_put(b, k_get(&r, w), w);
  }
}
static unsigned k_width(uint32_t n) {
  return n < 2 ? 0 : 32 - __builtin_clz(n - 1);
}
static uint32_t k_nat(KRead *r, int canonical) {
  uint32_t n = 0, last = 1;
  for (unsigned shift = 0; !r->bad; shift++) {
    unsigned d = k_get(r, 2);
    if (d == 2) {
      if (canonical && !last) r->bad = 1;
      return n;
    }
    if (d > 1 || (d && shift >= 31)) { r->bad = 1; break; }
    if (d) n |= 1u << shift;
    last = d;
  }
  return 0;
}
static void k_write_nat(KBits *b, uint32_t n) {
  for (; n; n >>= 1) k_put(b, n & 1, 2);
  k_put(b, 2, 2);
}

typedef struct { KRead raw; K_VEC(uint32_t) chars; } KLabel;
static unsigned k_digits(KRead *r, unsigned width) {
  unsigned x = 0;
  for (unsigned i = 0; i < width; i++) {
    /* Field order in bits11 is 0,1,10,2,...,9. */
    unsigned j = width != 11 || i < 2 ? i : i == 2 ? 10 : i - 1;
    x |= k_get(r, 1) << j;
  }
  return x;
}
static unsigned k_scalar(KRead *r) {
  static const unsigned base[] = {8,16,128,208,249,250,252,254,224,240,248};
  static const unsigned width[] = {3,7,7,3,0,1,1,1,4,3,0};
  unsigned tag = k_get(r, 3);
  if (!tag) return k_digits(r, 7);
  if (tag == 3) {
    unsigned x = k_digits(r, 11);
    if (x < 128) r->bad = 1;
    return x;
  }
  if (tag == 1 || tag == 2) {
    unsigned i = tag == 1 ? k_get(r, 3) : 8 + k_get(r, 2);
    if (i > 10) { r->bad = 1; return 0; }
    unsigned hi = base[i] + k_digits(r, width[i]);
    if ((i == 1 && hi > 127) || (i == 2 && hi > 207)) r->bad = 1;
    return (hi << 8) + k_digits(r, 8);
  }
  if (tag > 5) { r->bad = 1; return 0; }
  unsigned x = k_digits(r, 8);
  x |= k_digits(r, 8) << 8;
  unsigned plane = 1;
  if (tag == 5) {
    unsigned i = k_get(r, 2);
    plane = i == 3 ? 16 : (1u << (i + 1)) + k_digits(r, i + 1);
  }
  return (plane << 16) + x;
}
static int k_cmp(const KLabel *a, const KLabel *b) {
  for (uint32_t i = 0; i < a->chars.n && i < b->chars.n; i++) {
    if (a->chars.v[i] != b->chars.v[i]) return (int)a->chars.v[i] - (int)b->chars.v[i];
  }
  return (int)a->chars.n - (int)b->chars.n;
}

enum { K_ANY, K_PRODUCT, K_SUM, K_OPEN_PRODUCT, K_OPEN_SUM };
typedef struct KNode KNode;
typedef struct { KLabel *label; uint32_t target; KNode *to; } KEdge;
typedef K_VEC(KEdge) KEdges;
struct KNode {
  unsigned kind;
  KEdges edges;
  KNode *rep;
  uint32_t id;
};
typedef K_VEC(KNode *) KGraph;

static KNode *k_parse(KRead *r, int *has_open_products) {
  KGraph nodes = {0};
  while (!k_get(r, 1) && !r->bad) {
    KNode *v = K_NEW(KNode, 1);
    v->kind = k_get(r, 3);
    if (v->kind > K_OPEN_SUM) return NULL;
    if (has_open_products && v->kind == K_OPEN_PRODUCT) *has_open_products = 1;
    v->id = nodes.n;
    K_ADD(nodes, v);
    if (v->kind == K_ANY) continue;
    while (!k_get(r, 1) && !r->bad) {
      KLabel *s = K_NEW(KLabel, 1);
      s->raw = *r;
      while (!k_get(r, 1) && !r->bad) K_ADD(s->chars, k_scalar(r));
      s->raw.end = r->pos;
      if (v->edges.n && k_cmp(v->edges.v[v->edges.n-1].label, s) >= 0) return NULL;
      unsigned target = k_nat(r, 0);
      K_ADD(v->edges, (KEdge){s, target, NULL});
    }
  }
  if (!nodes.n || r->bad) return NULL;
  for (unsigned i = 0; i < nodes.n; i++) {
    KEdges e = nodes.v[i]->edges;
    for (unsigned j = 0; j < e.n; j++) {
      if (e.v[j].target >= nodes.n) return NULL;
      e.v[j].to = nodes.v[e.v[j].target];
    }
  }
  return nodes.v[0];
}

static int k_edge(KNode *node, KLabel *s) {
  uint32_t lo = 0, hi = node->edges.n;
  while (lo < hi) {
    uint32_t mid = lo + (hi - lo) / 2;
    int cmp = k_cmp(node->edges.v[mid].label, s);
    if (!cmp) return (int)mid;
    if (cmp < 0) lo = mid + 1;
    else hi = mid;
  }
  return -1;
}
