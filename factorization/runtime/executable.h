/* The closed engine sees only its own two wire headers. */
#ifdef K_FACTOR_TAPE
#define K_INPUT_HEADER KTVM_ACCEPTED_IN_HEADERS[0].bytes
#define K_INPUT_BITS KTVM_ACCEPTED_IN_HEADERS[0].bit_len
#define K_OUTPUT_BITS KTVM_OUT_HDR_BITS
typedef struct { KtvmRuntime *rt; KtvmRunTiming *timing; int32_t error; } KEngine;
#else
#define K_INPUT_HEADER UVM_IN_HDR_BYTES
#define K_INPUT_BITS UVM_IN_HDR_BITS
#define K_OUTPUT_BITS UVM_OUT_HDR_BITS
typedef struct { int unused; } KEngine;
#endif
static int k_factor(KEngine *engine, KBits input, KRead *result) {
  uint32_t len = (input.n + 7) / 8;
#ifdef K_FACTOR_TAPE
  uint8_t *data = NULL;
  size_t cap = 0;
  int32_t n = ktvm_run_wire(engine->rt, input.v, len, &data, &cap, engine->timing, 0);
  if (n < 0) {
    engine->error = n;
    free(data);
    return n == KTVM_ERR_FAILED ? 1 : 2;
  }
  result->p = memcpy(k_alloc(n, 1), data, n);
  free(data);
#else
  (void)engine;
  uint8_t *p = uvm_prepare(len);
  if (!p) return 2;
  memcpy(p, input.v, len);
  int status = uvm_run();
  if (status) return status;
  uint32_t n = uvm_output_size();
  result->p = uvm_output();
#endif
  if (n > INT32_MAX / 8 || n * 8u < (uint32_t)K_OUTPUT_BITS) return 2;
  result->pos = K_OUTPUT_BITS;
  result->end = n * 8u;
  return 0;
}

static unsigned k_in_count, k_out_count, k_handle_count;
uint32_t k_input_rules(void) { return k_in_count; }
uint32_t k_output_rules(void) { return k_out_count; }
uint32_t k_handles(void) { return k_handle_count; }

typedef struct {
  KRule *pre, *post;
  KNode *dest; /* NULL when the canonical result header is precomputed. */
} KBoundary;

#ifdef K_CLOSED_GRAMMARS
/* An exact prefix witnesses the precomputed binding. Payload bits may
 * share the last header byte. Equivalent spellings take the general path. */
static int k_closed_prefix(KRead *input) {
  unsigned bytes = k_closed_input_bits / 8, rest = k_closed_input_bits % 8;
  if (input->end < k_closed_input_bits || memcmp(input->p, k_closed_input, bytes)) return 0;
  if (rest && (input->p[bytes] ^ k_closed_input[bytes]) >> (8 - rest)) return 0;
  input->pos = k_closed_input_bits;
  return 1;
}

static void k_reset_rules(KRule *rules, unsigned n) {
  /* A rejected frame can leave active recursion markers behind. */
  for (unsigned i = 0; i < n; i++) rules[i].active = rules[i].empty = 0;
}
#endif

static int k_boundary(KBoundary *plan, KRead *input, KMachine *machine) {
#ifdef K_CLOSED_GRAMMARS
  if (k_closed_prefix(input)) {
    k_in_count = sizeof(k_pre) / sizeof(*k_pre);
    k_out_count = sizeof(k_post) / sizeof(*k_post);
    k_reset_rules(k_pre, k_in_count);
    k_reset_rules(k_post, k_out_count);
    *plan = (KBoundary){k_pre, k_post, NULL};
    return 0;
  }
#endif
  KRead signature = {k_signature, 0, sizeof(k_signature)*8, 0};
  int has_open_products = 0;
  KNode *src = k_parse(input, &has_open_products);
  KNode *sig = k_parse(&signature, NULL);
  if (!src || !sig || sig->edges.n != 2) return 2;
  KNode *left = sig->edges.v[0].to, *right = sig->edges.v[1].to;

  /* Fix only the products the payload visits, before imposing equations. */
  KGrammar pre = {0}, post = {0};
  if (has_open_products) {
    KGrammar visit = {0};
    KRead witness = *input;
    if (!k_run_rule(machine, k_build(&visit, K_VISIT, src, NULL), &witness, NULL)) return 2;
  }
#ifdef K_FIXED_PATTERN
  KBits actual = {0};
  k_header(src, &actual);
  if ((actual.n + 7)/8 != sizeof(k_fixed) || memcmp(actual.v, k_fixed, sizeof(k_fixed))) return 2;
#endif
  if (!k_bind(src, left)) return 2;
  KNode *dest = k_find(right);
  plan->pre = k_build(&pre, K_PRE, src, left);
  plan->post = k_build(&post, K_POST, right, dest);
  k_in_count = pre.rules.n;
  k_out_count = post.rules.n;

  plan->dest = dest;
  return 0;
}

static int k_execute(KEngine *engine, const uint8_t *data, size_t size, int trusted, KBits *out) {
  k_in_count = k_out_count = k_handle_count = 0;
  if (size > INT32_MAX / 8) return 2;
  KRead input = {data, 0, (uint32_t)size * 8, 0};
  KMachine machine = {0};
  KBoundary plan;
  if (k_boundary(&plan, &input, &machine)) return 2;
  KBits closed = {0};
  k_copy(&closed, (KRead){K_INPUT_HEADER, 0, K_INPUT_BITS, 0});
  if (!k_run_rule(&machine, plan.pre, &input, &closed) || (!trusted && !k_padding(input))) return 2;
  k_handle_count = machine.entries.n;
#ifndef __wasm__
  if (getenv("K_TRACE_FACTOR"))
    fprintf(stderr, "K_FACTOR input_rules=%u output_rules=%u handles=%u precompiled=%d\n",
            k_in_count, k_out_count, k_handle_count, plan.dest == NULL);
#endif
  KRead result = {0};
  int status = k_factor(engine, closed, &result);
  if (status) return status;
#ifdef K_CLOSED_GRAMMARS
  if (!plan.dest) k_copy(out, (KRead){k_closed_output, 0, k_closed_output_bits, 0});
  else
#endif
    k_header(plan.dest, out);
  machine.post = 1;
  if (!k_run_rule(&machine, plan.post, &result, out) || !k_padding(result)) return 2;
  machine.post = 0;
  return k_resolve(&machine, out) ? 0 : 2;
}

#if defined(K_FACTOR_TAPE) && !defined(__wasm__)
/* The regular kTVM CLI, server and benchmark all enter here. */
static int32_t ktvm_run_envelope(KtvmRuntime *rt, const uint8_t *data, size_t size,
                                 uint8_t **output, size_t *cap, KtvmRunTiming *tm, int trusted) {
  KEngine engine = {rt, tm, 0};
  KBits out = {0};
  int status = k_execute(&engine, data, size, trusted, &out);
  int32_t n = (out.n + 7) / 8;
  if (!status) {
    if (*cap < (size_t)n) {
      uint8_t *p = realloc(*output, n);
      if (!p) k_exhausted();
      *output = p;
      *cap = n;
    }
    memcpy(*output, out.v, n);
  }
  k_reset();
  if (engine.error) return engine.error;
  return status ? KTVM_ERR_MALFORMED : n;
}
#else
/* Each prepare invalidates the previous result, including on rejection. */
static uint8_t *k_input;
static uint32_t k_size;
static KBits k_result;
uint8_t *k_prepare(uint32_t size) {
  k_reset();
  k_result = (KBits){0};
  k_input = NULL;
  if (size > INT32_MAX / 8) return NULL;
  k_size = size;
  return k_input = K_NEW(uint8_t, size + 1);
}
static int k_invoke(int trusted) {
  if (!k_input) return 2;
  KEngine engine = {0};
#ifdef K_FACTOR_TAPE
  KtvmRuntime rt;
  ktvm_init(&rt);
  engine.rt = &rt;
#elif defined(__wasm__)
  /* The split table contains offsets, never pointers. Keep it below
   * __heap_base, outside the frame arena. uvm_prepare advances its
   * epoch and clears the entries only when that counter wraps. */
  static USplitEntry splits[UVM_SPLIT_CACHE_SIZE];
  uint32_t epoch = G_RT.split_epoch;
  memset(&G_RT, 0, sizeof(G_RT));
  G_RT.split_cache = splits;
  G_RT.split_epoch = epoch;
#endif
  int status = k_execute(&engine, k_input, k_size, trusted, &k_result);
  k_input = NULL;
  if (status) k_result = (KBits){0};
  return status;
}
int k_run(void) { return k_invoke(0); }
int k_run_trusted(void) { return k_invoke(1); }
uint8_t *k_output(void) { return k_result.v; }
uint32_t k_output_size(void) { return (k_result.n + 7) / 8; }
#endif
