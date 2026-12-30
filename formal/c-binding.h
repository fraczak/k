/* Capture the complete, unminimized result of the production k_bind.
 * Keep the two node-number spaces disjoint. Read the forest independently
 * first, so a faulty k_find cannot act as its own reference. */
static KNode *uncompressed(KNode *x, unsigned limit) {
  while (x->rep) {
    require(limit > 0);
    limit--;
    x = x->rep;
  }
  return x;
}

static unsigned number_of(KGraph g, KNode *x) {
  unsigned i = 0;
  while (i < g.n && g.v[i] != x) i++;
  return i;
}

static void originals(KNode **nodes, View v) {
  for (unsigned i = 0; i < v.n; i++) {
    unsigned id = v.v[i].b->id;
    require(id < v.n && !nodes[id]);
    nodes[id] = v.v[i].a;
  }
}

/* Read the operands before any parent writes. Keep local target numbers
 * separate until each pointer has been checked in its own table. */
static void input_rows(KNode **nodes, unsigned offset, unsigned count) {
  for (unsigned i = 0; i < count; i++) {
    KNode *v = nodes[offset+i];
    require(v && v->id == i && !v->rep && v->kind <= K_OPEN_SUM);
    require(v->edges.n <= v->edges.cap && (v->kind != K_ANY || !v->edges.n));
    comma(offset+i);
    printf("[%u,[", v->kind);
    for (unsigned j = 0; j < v->edges.n; j++) {
      KEdge e = v->edges.v[j];
      require(e.target < count && e.to == nodes[offset+e.target]);
      require(e.label && e.label->chars.n <= e.label->chars.cap);
      require(!j || k_cmp(v->edges.v[j-1].label, e.label) < 0);
      comma(j);
      putchar('['); label(e.label); printf(",%u]", offset+e.target);
    }
    printf("]]");
  }
}

static int binding(KNode *left, KNode *right) {
  unsigned n = source.n + roles.n;
  KNode **nodes = K_NEW(KNode *, n);
  originals(nodes, source);
  originals(nodes + source.n, roles);
  printf("{\"operands\":[");
  input_rows(nodes, 0, source.n);
  input_rows(nodes, source.n, roles.n);
  printf("],\"binding\":");
  if (!k_bind(left, right)) {
    printf("null");
    return 0;
  }

  KNode **roots = K_NEW(KNode *, n);
  KGraph classes = {0};
  for (unsigned i = 0; i < n; i++) {
    roots[i] = uncompressed(nodes[i], n);
    if (number_of(classes, roots[i]) == classes.n) K_ADD(classes, roots[i]);
  }
  printf("{\"projection\":[");
  for (unsigned i = 0; i < n; i++) {
    require(k_find(nodes[i]) == roots[i]);
    comma(i);
    printf("%u", number_of(classes, roots[i]));
  }
  printf("],\"rows\":[");
  for (unsigned i = 0; i < classes.n; i++) {
    KNode *x = classes.v[i];
    comma(i);
    printf("[%u,[", x->kind);
    for (unsigned j = 0; j < x->edges.n; j++) {
      KEdge e = x->edges.v[j];
      unsigned target = number_of(classes, uncompressed(e.to, n));
      require(target < classes.n);
      comma(j);
      putchar('['); label(e.label); printf(",%u]", target);
    }
    printf("]]");
  }
  printf("]}");
  for (unsigned i = 0; i < n; i++) require(uncompressed(nodes[i], n) == roots[i]);
  return 1;
}

static void pair(KRead a, KRead b) {
  KRead rawA = a, rawB = b;
  KNode *x = k_parse(&a, NULL), *y = k_parse(&b, NULL);
  require(x && y);
  source = identify(x, rawA, 0);
  roles = identify(y, rawB, 0);
  if (binding(x, y)) {
    KBits header = {0};
    k_header(k_find(x), &header);
    printf(",\"header\":"); bits(header);
  }
  putchar('}');
  putchar('\n');
  k_reset();
}
