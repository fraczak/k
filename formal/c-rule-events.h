/* Included only in the temporary, instrumented grammar header. The
 * fixtures stay on one native page. Rebase it without changing the
 * low twelve address bits. No observer allocates in the K arena. */
#include <assert.h>
static KGrammar *watch;
static KPage *page;
static FILE *events;
static unsigned origin;

static unsigned location(const void *p) {
  if (!p) return 0;
  uintptr_t off = (uintptr_t)p - (uintptr_t)page;
  assert(page == k_page && off >= 16 && off < 65536+16);
  return origin + (unsigned)off;
}

static void watch_begin(KGrammar *g) {
  assert(!watch && !events && k_page && !k_page->prev && k_page->left < 65536);
  watch = g;
  page = k_page;
  origin = 4096 + ((uintptr_t)page & 4095);
  events = tmpfile();
  assert(events);
  fprintf(events, "[%u,%zu,[[\"order\"]", origin, 65536-page->left);
}

static void watch_buckets(KGrammar *g) {
  if (g != watch) return;
  fprintf(events, ",[\"buckets\",%u,%u]", g->mask, location(g->buckets));
}

static void watch_relink(KGrammar *g, unsigned i, KRule *r) {
  if (g != watch) return;
  assert(g->rules.v[i] == r);
  fprintf(events, ",[\"relink\",%u,%u]", i, location(r->next));
}

static void watch_head(KGrammar *g, unsigned h, unsigned j) {
  if (g != watch) return;
  fprintf(events, ",[\"head\",%u,%u,%u,%u]", g->mask, h, j, location(g->buckets[h]));
}

static void watch_rule(KGrammar *g, KRule *r) {
  if (g != watch) return;
  assert(r->mode == K_VISIT && !r->y && !r->count && !r->arms && !r->active && !r->empty);
  fprintf(events, ",[\"rule\",%u,%u,%u,%u]", g->rules.n, location(r), location(r->x), location(r->next));
}

static void watch_append(KGrammar *g) {
  if (g != watch) return;
  fprintf(events, ",[\"append\",%u,%u,%u,%u]", location(g->rules.v[g->rules.n-1]),
          location(g->rules.v), g->rules.n, g->rules.cap);
}

static unsigned watched_slot(KRule *r) {
  for (unsigned i = 0; i < watch->rules.n; i++) if (watch->rules.v[i] == r) return i;
  abort();
}

static void watch_arms(KRule *r) {
  if (!watch) return;
  unsigned j = watched_slot(r), n = r->count, a = location(r->arms);
  fprintf(events, ",[\"count\",%u,%u]", j, n);
  if (n) fprintf(events, ",[\"array\",%u,%u,%u]", j, a, n);
  fprintf(events, ",[\"arms\",%u,%u]", j, a);
  for (unsigned k = 0; k < n; k++) {
    KWord w = r->arms[k];
    assert(!w.v && !w.n && !w.cap);
    fprintf(events, ",[\"code\",%u,%u]", j, k);
  }
}

static void watch_call(KWord *w) {
  if (!watch) return;
  for (unsigned j = 0; j < watch->rules.n; j++) {
    KRule *r = watch->rules.v[j];
    for (unsigned k = 0; k < r->count; k++) {
      if (&r->arms[k] != w) continue;
      KStep step = w->v[w->n-1];
      assert(step.op == K_CALL);
      fprintf(events, ",[\"call\",%u,%u,%u,%u,%u,%u]", j, k, watched_slot(step.call),
              location(w->v), w->n, w->cap);
      return;
    }
  }
  abort();
}

static void watch_end(void) {
  assert(watch && page == k_page && !ferror(events));
  fprintf(events, "],%u,%u,%u,%u]", location(watch->buckets), location(watch->rules.v),
          watch->rules.n, watch->rules.cap);
  watch = NULL;
}

static void watch_print(void) {
  printf(",\"stores\":");
  rewind(events);
  int ch;
  while ((ch = fgetc(events)) != EOF) putchar(ch);
  assert(!ferror(events));
  fclose(events);
  events = NULL;
}
