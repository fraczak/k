/* Internal schema-directed transfer between a live uVM and its embedding.
 * A variant contributes its ordinal, a product contributes its fields, and a
 * foreign leaf contributes a request lease or a staged export index. */

extern const int32_t UVM_LIVE_IN, UVM_LIVE_OUT;
extern const uint32_t UVM_LIVE_TYPES[];
#ifdef UVM_LIVE_SUSPENDABLE
static UVal uvm_eval_live_start(UVMRuntime *rt, UVal input);
static UVal uvm_eval_live_resume(UVMRuntime *rt, int status, const uint64_t *words, uint32_t count, UScratchMark scratch);
#else
static UVal uvm_eval_live(UVMRuntime *rt, UVal input);
#endif

#ifdef __wasm__
__attribute__((import_module("uvm"), import_name("live_claim")))
extern int uvm_host_live_claim(uint64_t lease, uint32_t type);
__attribute__((import_module("uvm"), import_name("live_drop")))
extern int uvm_host_live_drop(uint64_t lease);
__attribute__((import_module("uvm"), import_name("live_stage")))
extern int uvm_host_live_stage(uint64_t lease, uint32_t type, uint64_t *out);
__attribute__((import_module("uvm"), import_name("live_invoke")))
extern int uvm_host_live_invoke(
  uint32_t slot, const uint64_t *words, uint32_t count,
  const uint64_t **out, uint32_t *out_count);
#endif

static int uvm_claim_live_lease(UVMRuntime *rt, uint64_t lease, uint32_t type) {
#ifdef __wasm__
  (void)rt;
  return uvm_host_live_claim(lease, type);
#else
  return rt->live_leases.claim(rt->live_request, lease, type);
#endif
}

static void uvm_release_live_lease(UVMRuntime *rt, uint64_t lease) {
#ifdef __wasm__
  if (!uvm_host_live_drop(lease)) rt->live_fault = 1;
#else
  if (!rt->live_leases.drop(rt->live_request, lease)) rt->live_fault = 1;
#endif
}

static int uvm_stage_live_lease(UVMRuntime *rt, const UForeignNode *node, uint64_t *out) {
#ifdef __wasm__
  (void)rt;
  return uvm_host_live_stage(node->lease, node->type, out);
#else
  return rt->live_leases.stage(rt->live_request, node->lease, node->type, out);
#endif
}

typedef struct {
  void *data;
  uint32_t count;
  uint32_t cap;
} ULiveVector;

typedef struct {
  int32_t schema;
  union {
    UVal value;
    UVal *destination;
  } item;
} ULiveTask;

static int uvm_live_push(UVMRuntime *rt, ULiveVector *vector, size_t stride, const void *item) {
  if (vector->count == vector->cap) {
    uint32_t cap = vector->cap ? vector->cap * 2u : 32u;
    if (cap <= vector->cap || cap > UINT32_MAX / stride) return 0;
    void *next = uvm_scratch_alloc(rt, cap * stride);
    if (vector->count) memcpy(next, vector->data, vector->count * stride);
    vector->data = next;
    vector->cap = cap;
  }
  memcpy((uint8_t *)vector->data + vector->count * stride, item, stride);
  vector->count++;
  return 1;
}

static UHeapNode *uvm_live_node(UVMRuntime *rt, uint16_t tag, uint32_t arity) {
  UHeapNode *node = (UHeapNode *)uvm_obj_alloc(rt, sizeof(*node) + (size_t)arity * sizeof(UVal), tag);
  node->arity = arity;
  memset(node->fields, 0, (size_t)arity * sizeof(UVal));
  rt->stat_heap_allocs++;
  return node;
}

static UVal uvm_live_decode(UVMRuntime *rt, const uint64_t *words, uint32_t count, int32_t root) {
  UVal value = UVAL_FAIL;
  ULiveVector pending = {0};
  ULiveTask first = { .schema = root, .item.destination = &value };
  if (!uvm_live_push(rt, &pending, sizeof(first), &first)) return UVAL_FAIL;
  uint32_t index = 0u;
  while (pending.count) {
    const ULiveTask task = ((ULiveTask *)pending.data)[--pending.count];
    const USchema *shape = &UVM_SCHEMAS[task.schema];
    const USchemaEdge *edges = UVM_SCHEMA_EDGES + shape->edges_off;
    if (shape->kind == 2u) {
      if (index == count) goto invalid;
      uint64_t lease = words[index++];
      uint32_t type = UVM_LIVE_TYPES[task.schema];
      if (!lease || !uvm_claim_live_lease(rt, lease, type)) goto invalid;
      UForeignNode *node = (UForeignNode *)uvm_obj_alloc(rt, sizeof(*node), UOBJ_FOREIGN);
      node->lease = lease;
      node->type = type;
      rt->stat_heap_allocs++;
      *task.item.destination = (UVal)(uintptr_t)node;
    } else if (shape->kind == 1u) {
      if (index == count || words[index] >= (uint32_t)shape->num_edges) goto invalid;
      uint32_t tag = (uint32_t)words[index++];
      UHeapNode *node = uvm_live_node(rt, (uint16_t)tag, 1u);
      *task.item.destination = (UVal)(uintptr_t)node;
      ULiveTask child = { .schema = edges[tag].target, .item.destination = &node->fields[0] };
      if (!uvm_live_push(rt, &pending, sizeof(child), &child)) goto invalid;
    } else if (shape->num_edges) {
      UHeapNode *node = uvm_live_node(rt, UOBJ_TUPLE, (uint32_t)shape->num_edges);
      *task.item.destination = (UVal)(uintptr_t)node;
      for (int32_t i = shape->num_edges; i > 0; i--) {
        ULiveTask child = { .schema = edges[i - 1].target, .item.destination = &node->fields[i - 1] };
        if (!uvm_live_push(rt, &pending, sizeof(child), &child)) goto invalid;
      }
    } else {
      *task.item.destination = UVAL_UNIT;
    }
  }
  if (index == count) return value;
invalid:
  uval_drop(rt, value);
  return UVAL_FAIL;
}

static int uvm_live_encode(
  UVMRuntime *rt, UVal value, int32_t root, int stage, ULiveVector *words
) {
  ULiveVector pending = {0};
  ULiveTask first = { .schema = root, .item.value = value };
  if (!uvm_live_push(rt, &pending, sizeof(first), &first)) return 0;
  while (pending.count) {
    const ULiveTask task = ((ULiveTask *)pending.data)[--pending.count];
    const USchema *shape = &UVM_SCHEMAS[task.schema];
    const USchemaEdge *edges = UVM_SCHEMA_EDGES + shape->edges_off;
    UVal current = task.item.value;
    if (shape->kind == 0u && shape->num_edges == 0) {
      if (current != UVAL_UNIT) return 0;
      continue;
    }
    if (!current || (current & 3u) != UTAG_HEAP) return 0;
    const UHeapNode *node = (const UHeapNode *)(uintptr_t)current;
    if (shape->kind == 2u) {
      const UForeignNode *foreign = (const UForeignNode *)node;
      if (node->hdr.tag != UOBJ_FOREIGN || foreign->type != UVM_LIVE_TYPES[task.schema]) return 0;
      uint64_t word = foreign->lease;
      if (stage && !uvm_stage_live_lease(rt, foreign, &word)) return 0;
      if (!uvm_live_push(rt, words, sizeof(word), &word)) return 0;
    } else if (shape->kind == 1u) {
      uint64_t tag = node->hdr.tag;
      if (tag >= (uint32_t)shape->num_edges || node->arity != 1u) return 0;
      if (!uvm_live_push(rt, words, sizeof(tag), &tag)) return 0;
      ULiveTask child = { .schema = edges[tag].target, .item.value = node->fields[0] };
      if (!uvm_live_push(rt, &pending, sizeof(child), &child)) return 0;
    } else {
      if (node->hdr.tag != UOBJ_TUPLE || node->arity != (uint32_t)shape->num_edges) return 0;
      for (int32_t i = shape->num_edges; i > 0; i--) {
        ULiveTask child = { .schema = edges[i - 1].target, .item.value = node->fields[i - 1] };
        if (!uvm_live_push(rt, &pending, sizeof(child), &child)) return 0;
      }
    }
  }
  return 1;
}

/* Borrows the input. An OK provider transfers fresh request leases in its result. */
static UVal uvm_call_live_import(
  UVMRuntime *rt, uint32_t slot, UVal input, int32_t input_schema, int32_t output_schema, int may_suspend
) {
  UScratchMark scratch = uvm_scratch_mark(rt);
  ULiveVector words = {0};
  const uint64_t *output = NULL;
  uint32_t count = 0u;
  UVal result = UVAL_FAIL;
  int status = UVM_LIVE_HOST_ERROR;
  if (uvm_live_encode(rt, input, input_schema, 0, &words)) {
    rt->live_dispatching = 1;
#ifdef __wasm__
    status = uvm_host_live_invoke(slot, words.data, words.count, &output, &count);
#else
    UVMLiveBinding *provider = &rt->live_bindings[slot];
    status = provider->invoke(provider->binding, rt->live_request, words.data, words.count, &output, &count);
#endif
    rt->live_dispatching = 0;
    if (status == UVM_LIVE_OK && (!count || output)) result = uvm_live_decode(rt, output, count, output_schema);
  }
  if (status == UVM_LIVE_WAIT && may_suspend && !output && !count && !rt->live_fault) rt->live_waiting = 1;
  else if (!result && (status != UVM_LIVE_FAILED || output || count)) rt->live_fault = 1;
  uvm_scratch_restore(rt, scratch);
  return result;
}

static uint64_t *uvm_live_alloc_words(UVMRuntime *rt, uint32_t count) {
  // Offsets and sizes in the guest ABI are 32-bit byte quantities.
  if (count > UINT32_MAX / sizeof(uint64_t)) return NULL;
  return (uint64_t *)uvm_scratch_alloc(rt, (size_t)count * sizeof(uint64_t));
}

static uint64_t *uvm_prepare_live(UVMRuntime *rt, uint32_t count) {
  uvm_prepare_runtime(rt, 0u);
  rt->live_fault = 0;
  rt->live_dispatching = 0;
  rt->live_waiting = 0;
  rt->live_output = NULL;
  rt->live_output_count = 0;
  rt->live_input = uvm_live_alloc_words(rt, count);
  rt->live_input_count = count;
  return rt->live_input;
}

static int uvm_finish_live(UVMRuntime *rt, UVal result) {
  if (rt->live_waiting) return UVM_LIVE_WAIT;
  if (!result) return rt->live_fault ? UVM_LIVE_HOST_ERROR : UVM_LIVE_FAILED;
  ULiveVector words = {0};
  int valid = !rt->live_fault && uvm_live_encode(rt, result, UVM_LIVE_OUT, 1, &words);
  uval_drop(rt, result);
  if (!valid || rt->live_fault) return UVM_LIVE_HOST_ERROR;
  rt->live_output = words.data;
  rt->live_output_count = words.count;
  return UVM_LIVE_OK;
}

static int uvm_run_live(UVMRuntime *rt) {
  UScratchMark scratch = uvm_scratch_mark(rt);
  UVal input = uvm_live_decode(rt, rt->live_input, rt->live_input_count, UVM_LIVE_IN);
  uvm_scratch_restore(rt, scratch);
  if (!input) return rt->live_fault ? UVM_LIVE_HOST_ERROR : UVM_LIVE_INVALID;
#ifdef UVM_LIVE_SUSPENDABLE
  UVal result = uvm_eval_live_start(rt, input); // consumes input
#else
  UVal result = uvm_eval_live(rt, input);
  uval_drop(rt, input);
#endif
  return uvm_finish_live(rt, result);
}

static int uvm_valid_completion(int status, uint32_t count) {
  return status == UVM_LIVE_OK || ((status == UVM_LIVE_FAILED || status == UVM_LIVE_HOST_ERROR) && !count);
}

static int uvm_resume_live(UVMRuntime *rt, int status, const uint64_t *words, uint32_t count, UScratchMark scratch) {
  rt->live_waiting = 0;
#ifdef UVM_LIVE_SUSPENDABLE
  return uvm_finish_live(rt, uvm_eval_live_resume(rt, status, words, count, scratch));
#else
  (void)status; (void)words; (void)count; (void)scratch;
  return UVM_LIVE_HOST_ERROR;
#endif
}

static void uvm_discard_live(UVMRuntime *rt) {
  uvm_reset_arenas(rt);
  rt->live_input = NULL;
  rt->live_output = NULL;
  rt->live_input_count = 0;
  rt->live_output_count = 0;
  rt->live_dispatching = 0;
  rt->live_waiting = 0;
#ifdef UVM_LIVE_SUSPENDABLE
  rt->live_continuation = NULL;
#endif
}

#ifdef __wasm__
enum { ULIVE_IDLE = 0, ULIVE_PREPARED, ULIVE_RUNNING, ULIVE_WAITING };

uint64_t *uvm_live_prepare(uint32_t count) {
  if (G_RT.live_phase != ULIVE_IDLE) return NULL;
  uint64_t *words = uvm_prepare_live(&G_RT, count);
  if (words) G_RT.live_phase = ULIVE_PREPARED;
  return words;
}
uint64_t *uvm_live_transfer_alloc(uint32_t count) {
  return G_RT.live_dispatching ? uvm_live_alloc_words(&G_RT, count) : NULL;
}
int uvm_live_execute(void) {
  if (G_RT.live_phase != ULIVE_PREPARED) return UVM_LIVE_INVALID;
  G_RT.live_phase = ULIVE_RUNNING;
  int status = uvm_run_live(&G_RT);
  G_RT.live_phase = status == UVM_LIVE_WAIT ? ULIVE_WAITING : ULIVE_IDLE;
  return status;
}
uint64_t *uvm_live_resume_prepare(uint32_t count) {
  if (G_RT.live_phase != ULIVE_WAITING || G_RT.live_resume_words) return NULL;
  G_RT.live_resume_mark = uvm_scratch_mark(&G_RT);
  G_RT.live_resume_words = uvm_live_alloc_words(&G_RT, count);
  G_RT.live_resume_capacity = count;
  return G_RT.live_resume_words;
}
int uvm_live_resume(int status, uint32_t count) {
  if (G_RT.live_phase != ULIVE_WAITING || !uvm_valid_completion(status, count) ||
      (count && (!G_RT.live_resume_words || count > G_RT.live_resume_capacity))) return UVM_LIVE_INVALID;
  G_RT.live_phase = ULIVE_RUNNING;
  const uint64_t *words = G_RT.live_resume_words;
  UScratchMark scratch = words ? G_RT.live_resume_mark : uvm_scratch_mark(&G_RT);
  G_RT.live_resume_words = NULL;
  int next = uvm_resume_live(&G_RT, status, words, count, scratch);
  G_RT.live_phase = next == UVM_LIVE_WAIT ? ULIVE_WAITING : ULIVE_IDLE;
  return next;
}
int uvm_live_cancel(void) {
  if (G_RT.live_phase != ULIVE_WAITING) return 0;
  G_RT.live_resume_words = NULL;
  uvm_discard_live(&G_RT);
  G_RT.live_phase = ULIVE_IDLE;
  return 1;
}
const uint64_t *uvm_live_output(void) { return G_RT.live_output; }
uint32_t uvm_live_output_count(void) { return G_RT.live_output_count; }
#else
#include <stdatomic.h>

UVMLiveInstance *uvm_live_instance_new(
  const UVMLiveLeaseOps *leases, const UVMLiveBinding *bindings, uint32_t count
) {
  if (!leases || leases->abi_version != UVM_LIVE_ABI_VERSION ||
      !leases->claim || !leases->drop || !leases->stage || !leases->abort || (count && !bindings)) return NULL;
  uint32_t needed = 0u;
  const UVMLiveContract *contracts = uvm_live_contracts(&needed);
  UVMLiveBinding *selected = (UVMLiveBinding *)calloc(needed ? needed : 1u, sizeof(*selected));
  if (!selected) return NULL;
  for (uint32_t i = 0; i < needed; i++) {
    for (uint32_t j = 0; j < count; j++) {
      const UVMLiveBinding *binding = &bindings[j];
      const UVMLiveContract *match = &binding->contract;
      if (!binding->invoke || !match->id || !match->input || !match->output ||
          strcmp(contracts[i].id, match->id) || strcmp(contracts[i].input, match->input) ||
          strcmp(contracts[i].output, match->output) || contracts[i].may_suspend != match->may_suspend) continue;
      if (selected[i].invoke) {
        free(selected);
        return NULL;
      }
      selected[i] = *binding;
    }
    if (!selected[i].invoke) {
      free(selected);
      return NULL;
    }
  }
  UVMLiveInstance *instance = (UVMLiveInstance *)calloc(1, sizeof(*instance));
  if (!instance) {
    free(selected);
    return NULL;
  }
  instance->live_leases = *leases;
  instance->live_bindings = selected;
  return instance;
}

void uvm_live_instance_free(UVMLiveInstance *instance) {
  if (!instance || instance->live_active) return;
  uvm_free_chunks(instance->heap.chunks);
  uvm_free_chunks(instance->scratch.chunks);
  free(instance->live_bindings);
  free(instance);
}

void uvm_live_instance_set_max_bytes(UVMLiveInstance *instance, size_t limit) {
  if (instance && !instance->live_active) instance->arena_max_bytes = limit;
}

int32_t uvm_live_instance_objects(const UVMLiveInstance *instance) {
  return instance->live_rc_objects;
}

static void uvm_live_abort(UVMLiveInstance *instance) {
  instance->live_generation = 0;
  uvm_discard_live(instance);
  instance->live_leases.abort(instance->live_request);
  instance->live_active = 0;
  instance->live_request = NULL;
}

static int uvm_live_return(
  UVMLiveInstance *instance, int status, const uint64_t **output, uint32_t *count, UVMLiveTicket *next
) {
  if (status == UVM_LIVE_WAIT && next) {
    static atomic_uint_fast64_t sequence = 1u;
    uint_fast64_t id = atomic_load(&sequence);
    while (id != UINT64_MAX && !atomic_compare_exchange_weak(&sequence, &id, id + 1u)) {}
    if (id != UINT64_MAX) {
      instance->live_generation = id;
      *next = (UVMLiveTicket){ instance, id };
      return status;
    }
  }
  if (status == UVM_LIVE_WAIT) status = UVM_LIVE_HOST_ERROR;
  if (status == UVM_LIVE_OK) {
    *output = instance->live_output;
    *count = instance->live_output_count;
    instance->live_active = 0;
    instance->live_request = NULL;
  } else {
    uvm_live_abort(instance);
  }
  return status;
}

int uvm_live_instance_start(
  UVMLiveInstance *instance, void *request, const uint64_t *input, uint32_t count,
  const uint64_t **output, uint32_t *output_count, UVMLiveTicket *next
) {
  if (!instance || instance->live_active || !output || !output_count) return UVM_LIVE_HOST_ERROR;
  *output = NULL;
  *output_count = 0u;
  if (next) *next = (UVMLiveTicket){0};
  instance->live_request = request;
  instance->live_active = 1;
  if (setjmp(instance->live_allocation_failure)) {
    uvm_live_abort(instance);
    return UVM_LIVE_HOST_ERROR;
  }
  int status = UVM_LIVE_INVALID;
  if (!count || input) {
    uint64_t *words = uvm_prepare_live(instance, count);
    if (words) {
      if (count) memcpy(words, input, (size_t)count * sizeof(*words));
      status = uvm_run_live(instance);
    }
  }
  return uvm_live_return(instance, status, output, output_count, next);
}

int uvm_live_instance_run(
  UVMLiveInstance *instance, void *request, const uint64_t *input, uint32_t count,
  const uint64_t **output, uint32_t *output_count
) {
  return uvm_live_instance_start(instance, request, input, count, output, output_count, NULL);
}

static int uvm_live_ticket_matches(UVMLiveInstance *instance, UVMLiveTicket ticket) {
  return instance && instance->live_active && instance->live_waiting &&
    instance == ticket.instance && ticket.generation && instance->live_generation == ticket.generation;
}

int uvm_live_instance_resume(
  UVMLiveInstance *instance, UVMLiveTicket ticket, int status, const uint64_t *result, uint32_t count,
  const uint64_t **output, uint32_t *output_count, UVMLiveTicket *next
) {
  if (!uvm_live_ticket_matches(instance, ticket) || !output || !output_count ||
      !uvm_valid_completion(status, count) || (count && !result)) return UVM_LIVE_INVALID;
  instance->live_generation = 0;
  *output = NULL;
  *output_count = 0u;
  if (next) *next = (UVMLiveTicket){0};
  if (setjmp(instance->live_allocation_failure)) {
    uvm_live_abort(instance);
    return UVM_LIVE_HOST_ERROR;
  }
  UScratchMark scratch = uvm_scratch_mark(instance);
  return uvm_live_return(instance, uvm_resume_live(instance, status, result, count, scratch), output, output_count, next);
}

int uvm_live_instance_cancel(UVMLiveInstance *instance, UVMLiveTicket ticket) {
  if (!uvm_live_ticket_matches(instance, ticket)) return 0;
  uvm_live_abort(instance);
  return 1;
}
#endif
