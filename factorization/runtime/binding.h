/* Keep source ordinals and signature roles intact. Only the output layout
 * follows representative links. The output port initially has no constraint. */
typedef struct { KNode *a, *b; } KPair;
static KNode *k_find(KNode *x) {
  while (x->rep) {
    if (x->rep->rep) x->rep = x->rep->rep;
    x = x->rep;
  }
  return x;
}
static int k_bind(KNode *input, KNode *role) {
  K_VEC(KPair) work = {0};
  K_ADD(work, (KPair){input, role});
  while (work.n) {
    KPair p = work.v[--work.n];
    KNode *a = k_find(p.a), *b = k_find(p.b);
    if (a == b) continue;
    if (!a->kind) { a->rep = b; continue; }
    if (!b->kind) { b->rep = a; continue; }
    if ((a->kind & 1) != (b->kind & 1)) return 0;
    KNode *c = K_NEW(KNode, 1);
    c->kind = a->kind < b->kind ? a->kind : b->kind;
    a->rep = b->rep = c;
    KEdges x = a->edges, y = b->edges;
    unsigned i = 0, j = 0;
    while (i < x.n || j < y.n) {
      int cmp = i == x.n ? 1 : j == y.n ? -1 : k_cmp(x.v[i].label, y.v[j].label);
      if (!cmp) K_ADD(work, (KPair){x.v[i].to, y.v[j].to});
      if ((cmp < 0 && b->kind <= K_SUM) || (cmp > 0 && a->kind <= K_SUM)) return 0;
      K_ADD(c->edges, cmp <= 0 ? x.v[i] : y.v[j]);
      i += cmp <= 0;
      j += cmp >= 0;
    }
  }
  return 1;
}

/* Minimize by successive partition refinement. Never identify distinct
 * open nodes. The class numbers are local to each refinement pass. */
static int k_same(KNode *a, KNode *b, uint32_t *classes) {
  if (a->kind != b->kind || a->edges.n != b->edges.n ||
      (a->kind != K_PRODUCT && a->kind != K_SUM)) return 0;
  for (unsigned i = 0; i < a->edges.n; i++) {
    KEdge x = a->edges.v[i], y = b->edges.v[i];
    if (k_cmp(x.label, y.label) || classes[k_find(x.to)->id] != classes[k_find(y.to)->id]) return 0;
  }
  return 1;
}

static void k_header(KNode *root, KBits *b) {
  KGraph graph = {0}, stack = {0};
  K_ADD(stack, root);
  while (stack.n) {
    KNode *v = k_find(stack.v[--stack.n]);
    if (v->id < graph.n && graph.v[v->id] == v) continue;
    v->id = graph.n;
    K_ADD(graph, v);
    for (unsigned j = v->edges.n; j; j--) K_ADD(stack, v->edges.v[j-1].to);
  }

  uint32_t *classes = K_NEW(uint32_t, graph.n), *next = K_NEW(uint32_t, graph.n);
  KNode **reps = K_NEW(KNode *, graph.n);
  uint32_t *heads = K_NEW(uint32_t, graph.n), *links = K_NEW(uint32_t, graph.n);
  unsigned count = 0;
  for (;;) {
    unsigned old = count;
    count = 0;
    memset(heads, 0, graph.n * sizeof(*heads));
    for (unsigned i = 0; i < graph.n; i++) {
      KNode *v = graph.v[i];
      uint32_t hash = v->kind;
      if (v->kind != K_SUM && v->kind != K_PRODUCT) hash += i;
      for (unsigned j = 0; j < v->edges.n; j++) {
        KEdge e = v->edges.v[j];
        hash = hash * 31u + classes[k_find(e.to)->id];
        for (unsigned l = 0; l < e.label->chars.n; l++) hash = hash * 31u + e.label->chars.v[l];
      }
      unsigned slot = hash % graph.n, h = heads[slot];
      while (h && !k_same(v, reps[h-1], classes)) h = links[h-1];
      if (!h) {
        links[count] = heads[slot];
        reps[count] = v;
        heads[slot] = h = ++count;
      }
      next[i] = h-1;
    }
    uint32_t *swap = classes; classes = next; next = swap;
    if (count == old || count == graph.n) break;
  }
  /* Number the quotient itself. An alias of an active ancestor can
   * otherwise visit a later sibling before the ancestor's DFS returns.
   * Reuse the node vector and the inactive refinement buffer. */
  KNode **order = graph.v;
  uint32_t *number = next;
  for (unsigned i = 0; i < count; i++) number[i] = UINT32_MAX;
  unsigned seen = 0;
  K_ADD(stack, root);
  while (stack.n) {
    unsigned c = classes[k_find(stack.v[--stack.n])->id];
    if (number[c] != UINT32_MAX) continue;
    KNode *v = reps[c];
    number[c] = seen;
    order[seen++] = v;
    for (unsigned j = v->edges.n; j; j--) K_ADD(stack, v->edges.v[j-1].to);
  }
  for (unsigned i = 0; i < seen; i++) {
    KNode *v = order[i];
    k_put(b, v->kind, 4); /* cons followed by the three-bit kind */
    if (v->kind == K_ANY) continue;
    for (unsigned j = 0; j < v->edges.n; j++) {
      KEdge e = v->edges.v[j];
      k_put(b, 0, 1);
      k_copy(b, e.label->raw);
      k_write_nat(b, number[classes[k_find(e.to)->id]]);
    }
    k_put(b, 1, 1);
  }
  k_put(b, 1, 1);
}
