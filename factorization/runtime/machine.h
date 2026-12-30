/* The two machines share a per-frame table. A row is one handle even
 * when the remainder is empty. Each use of a span starts a fresh reader. */
typedef struct { KLabel *label; KNode *node; KRead slice; } KSpan;
typedef K_VEC(KSpan *) KFields;
typedef struct {
  KNode *role;
  KSpan *span;
  KFields fields;
} KEntry;
typedef struct {
  KStep step;
  KSpan *span;
} KWrite;
typedef struct { K_VEC(uint32_t) gaps; KFields fields; } KRow;
typedef struct { KRule *rule; KWord word; unsigned start, events; } KFrame;
typedef K_VEC(KFrame) KStack;
typedef struct {
  K_VEC(KEntry) entries;
  K_VEC(KRow) rows;
  K_VEC(KWrite) writes;
  KSpan *span;
  KStack stack;
  unsigned events, post;
} KMachine;

static int k_action(KMachine *a, KStep s, KRead *r, KBits *out) {
  KRow *row = a->rows.n ? &a->rows.v[a->rows.n-1] : NULL;
  switch (s.op) {
    case K_EMIT:
      if (a->post) K_ADD(a->writes, (KWrite){s, NULL});
      else k_put(out, s.value, s.width);
      break;
    case K_BEGIN: case K_FIELD:
      a->span = K_NEW(KSpan, 1);
      *a->span = (KSpan){s.label, s.node, *r};
      a->span->slice.pos -= s.width;
      if (s.op == K_FIELD) {
        K_ADD(row->fields, a->span);
      } else {
        k_write_nat(out, a->entries.n);
        K_ADD(a->entries, (KEntry){.role = s.role, .span = a->span});
      }
      break;
    case K_END:
      a->span->slice.end = r->pos;
      a->span = NULL;
      break;
    case K_ROW: case K_OPEN:
      K_ADD(a->rows, (KRow){0});
      break;
    case K_SAVE_ROW:
      k_write_nat(out, a->entries.n);
      K_ADD(a->entries, (KEntry){.role = s.role, .fields = row->fields});
      a->rows.n--;
      break;
    case K_GAP:
      K_ADD(row->gaps, a->writes.n);
      K_ADD(a->writes, (KWrite){s, NULL});
      break;
    case K_LOOKUP: case K_FILL: {
      unsigned id = k_nat(r, 1);
      if (r->bad || id >= a->entries.n) return 0;
      KEntry e = a->entries.v[id];
      if (e.role != s.role) return 0;
      if (s.op == K_LOOKUP) {
        if (!e.span) return 0;
        K_ADD(a->writes, (KWrite){s, e.span});
      } else {
        if (e.span || e.fields.n != row->gaps.n) return 0;
        for (unsigned i = 0; i < e.fields.n; i++) {
          KWrite *w = &a->writes.v[row->gaps.v[i]];
          if (k_cmp(w->step.label, e.fields.v[i]->label)) return 0;
          w->span = e.fields.v[i];
        }
        a->rows.n--;
      }
      break;
    }
    default: return 0;
  }
  return 1;
}

/* Each frame retains the rest of one production. Reentering a rule at
 * the same bit position would require an infinite zero-bit derivation.
 * Memoize only successful expansions with neither reads nor actions. */
static int k_run_rule(KMachine *a, KRule *root, KRead *r, KBits *out) {
  KRule *call = root;
  KStack *stack = &a->stack;
  while (call || stack->n) {
    if (call) {
      KRule *p = call;
      call = NULL;
      if (p->empty) continue;
      if (p->active == r->pos+1 || !p->count) return 0;
      if (p->mode == K_VISIT && p->x->kind == K_OPEN_PRODUCT) p->x->kind = K_PRODUCT;
      unsigned start = r->pos;
      p->active = start + 1;
      unsigned tag = k_get(r, k_width(p->count));
      if (r->bad || tag >= p->count) return 0;
      K_ADD(*stack, (KFrame){p, p->arms[tag], start, a->events});
      continue;
    }
    KFrame *f = &stack->v[stack->n-1];
    if (!f->word.n) {
      f->rule->active = 0;
      f->rule->empty = f->start == r->pos && f->events == a->events;
      stack->n--;
      continue;
    }
    KStep s = *f->word.v++;
    f->word.n--;
    if (s.op == K_CALL) call = s.call;
    else {
      a->events++;
      if (!k_action(a, s, r, out)) return 0;
    }
  }
  return !a->span && !a->rows.n;
}

/* Output actions defer writes until all trailing row handles have filled
 * their gaps. Recode bounded slices by label, never by the old ordinal. */
static int k_resolve(KMachine *a, KBits *out) {
  KGrammar copies = {0};
  for (unsigned i = 0; i < a->writes.n; i++) {
    KWrite w = a->writes.v[i];
    if (w.step.op == K_EMIT) k_put(out, w.step.value, w.step.width);
    else {
      if (!w.span) return 0;
      KRead r = w.span->slice;
      KRule *rule = k_build(&copies, K_RECODE, w.span->node, w.step.node);
      if (!k_run_rule(a, rule, &r, out) || r.pos != r.end) return 0;
    }
  }
  return 1;
}
