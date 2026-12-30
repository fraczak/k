/* A rule reads one fixed-width ordinal and selects a word of actions
 * and calls. This groups the binary productions of the simple grammar.
 * A single arm consumes no bits. A missing arm rejects the payload. */
enum KMode { K_VISIT, K_SCAN, K_PRE, K_POST, K_RECODE };
enum KOp {
  K_CALL, K_EMIT, K_BEGIN, K_END, K_ROW, K_FIELD, K_SAVE_ROW,
  K_LOOKUP, K_OPEN, K_GAP, K_FILL, K_REJECT
};
typedef struct KRule KRule;
typedef struct {
  enum KOp op;
  KRule *call;
  KNode *role, *node;
  KLabel *label;
  unsigned value, width;
} KStep;
typedef K_VEC(KStep) KWord;
struct KRule {
  enum KMode mode;
  KNode *x, *y;
  unsigned count, active, empty;
  KWord *arms;
  KRule *next;
};
typedef struct {
  K_VEC(KRule *) rules;
  KRule **buckets;
  unsigned built, mask;
} KGrammar;

static unsigned k_hash_rule(enum KMode mode, KNode *x, KNode *y) {
  return ((uintptr_t)x >> 4) * 2654435761u + ((uintptr_t)y >> 4) * 16777619u + mode;
}
static KRule *k_rule(KGrammar *g, enum KMode mode, KNode *x, KNode *y) {
  if (!g->mask || g->rules.n > g->mask) {
    g->mask = g->mask ? 2*g->mask + 1 : 15;
    g->buckets = K_NEW(KRule *, g->mask + 1);
    for (unsigned i = 0; i < g->rules.n; i++) {
      KRule *p = g->rules.v[i];
      unsigned h = k_hash_rule(p->mode, p->x, p->y) & g->mask;
      p->next = g->buckets[h];
      g->buckets[h] = p;
    }
  }
  unsigned h = k_hash_rule(mode, x, y) & g->mask;
  for (KRule *r = g->buckets[h]; r; r = r->next) {
    if (r->mode == mode && r->x == x && r->y == y) return r;
  }
  KRule *r = K_NEW(KRule, 1);
  *r = (KRule){.mode = mode, .x = x, .y = y, .next = g->buckets[h]};
  g->buckets[h] = r;
  K_ADD(g->rules, r);
  return r;
}
static void k_call(KWord *w, KRule *r) {
  K_ADD(*w, (KStep){.op = K_CALL, .call = r});
}
static void k_emit(KWord *w, unsigned index, unsigned n) {
  if (n > 1) K_ADD(*w, (KStep){.op = K_EMIT, .value = index, .width = k_width(n)});
}
static KWord *k_arms(KRule *r, unsigned count) {
  r->count = count;
  return r->arms = K_NEW(KWord, count);
}

/* x is the source of p or the original output role of q. y is the input
 * role of p or the unified destination of q. Scans have no second node. */
static void k_define(KGrammar *g, KRule *r) {
  KNode *x = r->x, *y = r->y;
  enum KMode m = r->mode;
  int post = m == K_POST, pre = m == K_PRE;
  if (post && (!y->kind || y->kind == K_OPEN_PRODUCT)) return;
  if (pre && !y->kind) {
    KWord *w = k_arms(r, 1);
    K_ADD(*w, (KStep){.op = K_BEGIN, .role = y, .node = x});
    k_call(w, k_rule(g, K_SCAN, x, NULL));
    K_ADD(*w, (KStep){.op = K_END});
    return;
  }
  if (post && !x->kind) {
    KWord *w = k_arms(r, 1);
    K_ADD(*w, (KStep){.op = K_LOOKUP, .role = x, .node = y});
    return;
  }
  if (!x->kind || (x->kind == K_OPEN_PRODUCT && !post && m != K_VISIT)) return;
  if (y && (x->kind & 1) != (y->kind & 1)) return;
  if (x->kind == K_SUM || x->kind == K_OPEN_SUM) {
    unsigned count = x->edges.n + (post && x->kind == K_OPEN_SUM);
    KWord *arms = k_arms(r, count);
    for (unsigned i = 0; i < x->edges.n; i++) {
      KEdge e = x->edges.v[i];
      KWord *w = &arms[i];
      if (!y) {
        k_call(w, k_rule(g, m, e.to, NULL));
        continue;
      }
      int j = k_edge(y, e.label);
      if (j >= 0) {
        k_emit(w, j, y->edges.n + (pre && y->kind == K_OPEN_SUM));
        KNode *child = y->edges.v[j].to;
        k_call(w, k_rule(g, m, e.to, pre ? child : k_find(child)));
      } else if (pre && y->kind == K_OPEN_SUM) {
        k_emit(w, y->edges.n, y->edges.n + 1);
        /* Save the original tag too. Rewind only the start of the span. */
        K_ADD(*w, (KStep){.op = K_BEGIN, .role = y, .node = x, .width = k_width(count)});
        k_call(w, k_rule(g, K_SCAN, e.to, NULL));
        K_ADD(*w, (KStep){.op = K_END});
      } else K_ADD(*w, (KStep){.op = K_REJECT});
    }
    if (count > x->edges.n)
      K_ADD(arms[count-1], (KStep){.op = K_LOOKUP, .role = x, .node = y});
    return;
  }

  KWord *w = k_arms(r, 1);
  KNode *role = post ? x : y;
  int row = (pre || post) && role->kind == K_OPEN_PRODUCT;
  if (row) K_ADD(*w, (KStep){.op = post ? K_OPEN : K_ROW});
  KEdges fields = post ? y->edges : x->edges;
  if (m == K_RECODE && fields.n != y->edges.n) { r->count = 0; return; }
  for (unsigned i = 0; i < fields.n; i++) {
    KEdge e = fields.v[i];
    if (!y) { k_call(w, k_rule(g, m, e.to, NULL)); continue; }
    int j = k_edge(role, e.label);
    if (j >= 0) {
      KNode *child = role->edges.v[j].to;
      if (post) k_call(w, k_rule(g, m, child, k_find(e.to)));
      else k_call(w, k_rule(g, m, e.to, pre ? child : k_find(child)));
    } else if (!row) {
      r->count = 0;
      return;
    } else if (pre) {
      K_ADD(*w, (KStep){.op = K_FIELD, .label = e.label, .node = e.to});
      k_call(w, k_rule(g, K_SCAN, e.to, NULL));
      K_ADD(*w, (KStep){.op = K_END});
    } else K_ADD(*w, (KStep){.op = K_GAP, .label = e.label, .node = k_find(e.to)});
  }
  if (row) K_ADD(*w, (KStep){.op = post ? K_FILL : K_SAVE_ROW, .role = role});
}

static KRule *k_build(KGrammar *g, enum KMode m, KNode *x, KNode *y) {
  KRule *root = k_rule(g, m, x, y);
  while (g->built < g->rules.n) k_define(g, g->rules.v[g->built++]);
  return root;
}
