/* Immutable wire views. All views and their opened constructors live in the
 * input owner's arena, independent of execution checkpoints and compaction. */
typedef struct {
  unsigned char *bytes;
  k_pattern pattern;
} packed_source;

typedef struct {
  k_value value;
  packed_source *source;
  size_t node, begin, end;
  k_value *outer;
} packed_value;

k_view_stats k_rt_view_stats(const k_rt *rt) {
  return rt && rt->packed_storage ? rt->packed_storage->view_stats : (k_view_stats){0};
}

int k_value_is_packed(const k_value *value) {
  return value != NULL && value->kind == K_VALUE_PACKED;
}

typedef struct {
  size_t node, next_edge, previous_start;
} scan_frame;

/* Skip one value without allocating its descendants. Reject a recursive path
 * which revisits the same schema node at the same bit position. */
static int packed_skip(k_pattern *pattern, size_t node, bit_reader *r) {
  scan_frame local[32];
  size_t small_active[32] = {0};
  size_t capacity = 32, depth = 0;
  scan_frame *stack = local;
  size_t *active = pattern->node_count <= 32 ? small_active : calloc(pattern->node_count, sizeof(size_t));
  if (active == NULL) abort();
  for (;;) {
    if (node >= pattern->node_count) break;
    k_pattern_node *type = &pattern->nodes[node];
    size_t start = r->byte_offset * 8 + (size_t)r->bit_offset + 1;
    if (active[node] == start) break;
    if (depth == capacity) {
      capacity *= 2;
      scan_frame *next = malloc(capacity * sizeof(*next));
      if (next == NULL) abort();
      memcpy(next, stack, depth * sizeof(*next));
      if (stack != local) free(stack);
      stack = next;
    }
    stack[depth++] = (scan_frame){node, 0, active[node]};
    active[node] = start;
    if (type->kind == KP_OPEN_UNION || type->kind == KP_CLOSED_UNION) {
      unsigned ordinal = br_read_bits(r, choice_width(type->edge_count));
      if (!r->ok || ordinal >= type->edge_count) break;
      stack[depth - 1].next_edge = type->edge_count;
      node = type->edges[ordinal].target;
      continue;
    }
    if (type->kind != KP_OPEN_PRODUCT && type->kind != KP_CLOSED_PRODUCT) break;
    while (depth > 0) {
      scan_frame *f = &stack[depth - 1];
      type = &pattern->nodes[f->node];
      if (f->next_edge < type->edge_count) {
        node = type->edges[f->next_edge++].target;
        break;
      }
      active[f->node] = f->previous_start;
      depth--;
    }
    if (depth == 0) break;
  }
  if (stack != local) free(stack);
  if (active != small_active) free(active);
  return r->ok && depth == 0 && node < pattern->node_count;
}

static k_value *packed_view(k_rt *storage, packed_source *source, size_t node, size_t begin, size_t end) {
  storage->view_stats.views++;
  packed_value *view = rt_alloc(storage, sizeof(*view));
  *view = (packed_value){.value = {.kind = K_VALUE_PACKED, .rt = storage},
                         .source = source, .node = node, .begin = begin, .end = end};
  return &view->value;
}

static k_value *packed_input(bit_reader *reader, k_pattern *pattern, k_rt *rt) {
  if (!rt || reader->length > (SIZE_MAX - 1) / 8) return NULL;
  size_t begin = reader->byte_offset * 8 + reader->bit_offset;
  if (!packed_skip(pattern, 0, reader)) {
    reader->ok = 0;
    return NULL;
  }
  size_t end = reader->byte_offset * 8 + reader->bit_offset;
  if (!br_zero_padding(reader)) {
    reader->ok = 0;
    return NULL;
  }
  if (!rt->packed_storage) {
    rt->packed_storage = k_rt_new();
    if (!rt->packed_storage) abort();
    rt->packed_storage->holds_views = 1;
  }
  /* A mark taken after decoding must survive a rewind to that mark. */
  if (!rt->blocks) rt_alloc(rt, 1);
  k_rt *storage = rt->packed_storage;
  packed_source *source = rt_alloc(storage, sizeof(*source));
  source->bytes = rt_alloc(storage, reader->length);
  memcpy(source->bytes, reader->bytes, reader->length);
  source->pattern.node_count = pattern->node_count;
  source->pattern.nodes = rt_zalloc(storage, pattern->node_count, sizeof(k_pattern_node));
  for (size_t i = 0; i < pattern->node_count; i++) {
    k_pattern_node *src = &pattern->nodes[i], *dst = &source->pattern.nodes[i];
    *dst = *src;
    dst->edges = rt_zalloc(storage, src->edge_count, sizeof(k_pattern_edge));
    for (size_t j = 0; j < src->edge_count; j++) {
      dst->edges[j] = src->edges[j];
      dst->edges[j].label = rt_memdup_text(storage, src->edges[j].label, src->edges[j].label_length);
    }
  }
  return packed_view(storage, source, 0, begin, end);
}

k_value *k_value_outer(k_value *value) {
  if (!k_value_is_packed(value)) return value;
  packed_value *view = (packed_value *)value;
  if (view->outer) return view->outer;
  value->rt->view_stats.opened++;
  k_pattern *pattern = &view->source->pattern;
  k_pattern_node *node = &pattern->nodes[view->node];
  bit_reader r = {view->source->bytes, (view->end + 7) / 8, view->begin / 8, view->begin % 8, 1};
  if (node->kind == KP_OPEN_UNION || node->kind == KP_CLOSED_UNION) {
    size_t ordinal = br_read_bits(&r, choice_width(node->edge_count));
    k_pattern_edge *edge = &node->edges[ordinal];
    k_value *payload = packed_view(value->rt, view->source, edge->target, r.byte_offset * 8 + r.bit_offset, view->end);
    view->outer = k_variant_borrowed_direct_n(value->rt, edge->label, edge->label_length, payload);
  } else {
    k_value *product = k_product(value->rt, node->edge_count);
    size_t begin = view->begin;
    for (size_t i = 0; i < node->edge_count; i++) {
      k_pattern_edge *edge = &node->edges[i];
      size_t end = view->end;
      if (i + 1 < node->edge_count) {
        if (!packed_skip(pattern, edge->target, &r)) abort(); /* validated immutable source */
        end = r.byte_offset * 8 + r.bit_offset;
      }
      k_value *child = packed_view(value->rt, view->source, edge->target, begin, end);
      product->as.product.fields[i] = (k_field){(char *)edge->label, edge->label_length, child};
      begin = end;
    }
    product->as.product.count = node->edge_count;
    view->outer = product;
  }
  return view->outer;
}

/* Compare the reachable wire layouts, including edge order and cycles.
 * Pairing node identifiers permits different numbering and sharing. */
static int same_wire_layout(k_pattern *a, size_t root_a, k_pattern *b, size_t root_b) {
  typedef struct { size_t a, b; } pair;
  pair local[16] = {{root_a, root_b}};
  pair *pairs = local;
  size_t count = 1, capacity = 16;
  int same = 1;
  for (size_t i = 0; i < count && same; i++) {
    if (pairs[i].a >= a->node_count || pairs[i].b >= b->node_count) { same = 0; break; }
    k_pattern_node *left = &a->nodes[pairs[i].a], *right = &b->nodes[pairs[i].b];
    int product = left->kind == KP_OPEN_PRODUCT || left->kind == KP_CLOSED_PRODUCT;
    int right_product = right->kind == KP_OPEN_PRODUCT || right->kind == KP_CLOSED_PRODUCT;
    if (left->kind == KP_ANY || right->kind == KP_ANY ||
        product != right_product || left->edge_count != right->edge_count) { same = 0; break; }
    for (size_t j = 0; j < left->edge_count; j++) {
      k_pattern_edge l = left->edges[j], r = right->edges[j];
      if (!bytes_equal(l.label, l.label_length, r.label, r.label_length)) { same = 0; break; }
      size_t k = 0;
      while (k < count && (pairs[k].a != l.target || pairs[k].b != r.target)) k++;
      if (k < count) continue;
      if (count == capacity) {
        capacity *= 2;
        pair *more = malloc(capacity * sizeof(*more));
        if (!more) abort();
        memcpy(more, pairs, count * sizeof(*more));
        if (pairs != local) free(pairs);
        pairs = more;
      }
      pairs[count++] = (pair){l.target, r.target};
    }
  }
  if (pairs != local) free(pairs);
  return same;
}

static int write_packed_span(bit_writer *writer, k_pattern *pattern, size_t node, k_value *value) {
  if (!k_value_is_packed(value) || value->rt->views_modified) return 0;
  packed_value *view = (packed_value *)value;
  k_pattern *source = &view->source->pattern;
  if (writer->span_input_pattern != source || writer->span_output_pattern != pattern ||
      writer->span_input_node != view->node || writer->span_output_node != node) {
    if (!same_wire_layout(source, view->node, pattern, node)) return 0;
    writer->span_input_pattern = source;
    writer->span_output_pattern = pattern;
    writer->span_input_node = view->node;
    writer->span_output_node = node;
  }
  value->rt->view_stats.forwarded_bits += view->end - view->begin;
  for (size_t pos = view->begin; pos < view->end; pos++) {
    bw_write_bit(writer, (view->source->bytes[pos / 8] >> (7 - pos % 8)) & 1);
  }
  return 1;
}
