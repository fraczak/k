/*
 * kTVM Standalone Native C99 / LLVM Runtime (`k/ktvm/llvm/runtime.h`)
 *
 * Zero-dependency, strictly iterative operational semantics for concrete `mono`
 * kTVM modules compiled via `clang -O3`:
 *   - Bump arena with 1ns reset + power-of-2 BitDeque buffer free list
 *   - Inline 128-bit + growable BitDeque (with O(1) adopt) & LIFO BitStack
 *   - Shared Moore-minimized schema DFA + resumable DPDA (skip / copy / coerce)
 *   - Native `k-wire` envelope header parser + coinductive equivalence checker
 *     with 16-entry prefix cache (O(headerBytes) memcmp fast path)
 *   - kTVM node steppers (incl. O(1) splice, mux/demux fusion, single-
 *     survivor tee, spec rollback/upstream-abort, after %tok settlement)
 *   - Hot-burst chunk_table (with SWAR bit compression), stack_table, fsm_table
 *   - Built-in `--server` persistent pipe (with K_TRACE=1), `--bench N`, and CLI
 */

#ifndef KTVM_RUNTIME_H
#define KTVM_RUNTIME_H

#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif

#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <time.h>

/* =========================================================================
 * Error & Status Codes
 * ========================================================================= */

enum {
  KTVM_OK             =  0,
  KTVM_ERR_FAILED     = -1,
  KTVM_ERR_QUOTA_STEP = -2,
  KTVM_ERR_QUOTA_NODE = -3,
  KTVM_ERR_QUOTA_MEM  = -4,
  KTVM_ERR_OUT_CAP    = -5,
  KTVM_ERR_MALFORMED  = -6,
  KTVM_ERR_DEADLOCK   = -7,
  KTVM_ERR_SCHEMA     = -8
};

enum {
  CHAN_OPEN     = 0,
  CHAN_CLOSED   = 1,
  CHAN_FAILED   = 2,
  CHAN_RELEASED = 3,
  CHAN_QUEUED   = 4
};

enum {
  NK_SPLICE     = 2,
  NK_COERCE     = 3,
  NK_WRAP       = 4,
  NK_MATCH      = 5,
  NK_DEMUX      = 6,
  NK_MUX        = 7,
  NK_TEE        = 8,
  NK_DRAIN      = 9,
  NK_GATE       = 10,
  NK_SWITCH     = 11,
  NK_SPEC       = 12,
  NK_TAP        = 13,
  NK_SPAWN      = 14,
  NK_KERNEL     = 15
};

enum {
  STEP_OK        = 0,
  STEP_NEED_PULL = 1,
  STEP_YIELDED   = 2,
  STEP_NEED_NODE = 3
};

/* =========================================================================
 * Static Schema / Table / Descriptor Types (emitted by lower-c.mjs)
 * ========================================================================= */

typedef struct {
  int32_t tag_id;
  int32_t target_id;
} KtvmSchemaEdge;

typedef struct {
  int32_t kind;       /* 0 = closed-product, 1 = closed-union */
  int32_t width;      /* choiceWidth(num_edges) for union, 0 for product */
  int32_t num_edges;
  int32_t edges_off;  /* index into KTVM_SCHEMA_EDGES */
} KtvmSchemaNode;

typedef struct {
  const uint8_t *bytes;
  int32_t bit_len;
} KtvmTagWire;

typedef KtvmTagWire KtvmHeaderPreset;

typedef struct KtvmRuntime KtvmRuntime;
typedef struct KtvmScope KtvmScope;
typedef struct KtvmChan KtvmChan;
typedef struct KtvmNode KtvmNode;

typedef void (*KtvmBlockFn)(KtvmRuntime *rt, KtvmScope *sc, void **env);
typedef int  (*KtvmKernelFn)(KtvmRuntime *rt, KtvmNode *n);

typedef struct {
  KtvmBlockFn fn;
  const int32_t *patterns; /* len = num_inspect, -1 = wild, >=0 = tag_id */
} KtvmSwitchArm;

typedef struct {
  int32_t num_inspect;
  int32_t num_arms;
  uint32_t tested_mask;
  const KtvmSwitchArm *arms;
  KtvmBlockFn default_fn;
  const uint8_t *cap_kinds; /* 0=chan, 1=barrier, 2=token */
} KtvmSwitchDesc;

typedef struct {
  int32_t num_in;
  int32_t num_out;
  int32_t num_branches;
  const KtvmBlockFn *branch_fns;
} KtvmSpecDesc;

typedef struct {
  int32_t kind; /* 0=chunk_table, 1=stack_table, 2=fsm_table */
  int32_t num_states;
  int32_t num_in;
  int32_t num_out;
  int32_t raw_bits0;
  int32_t eff_bits0;
  int32_t mask0;
  int32_t raw_bits1;
  int32_t eff_bits1;
  int32_t mask1;
  int32_t out_mode0; /* 0=push, 1=unshift */
  int32_t out_mode1;
  int32_t w_stack;
  int32_t stack_stride;
  int32_t num_entries;
  const uint8_t *entries; /* 16 bytes per entry */
} KtvmTableMeta;

/* Provided by the generated module `.c` file */
extern const KtvmSchemaNode KTVM_SCHEMA_NODES[];
extern const int32_t KTVM_NUM_SCHEMA_NODES;
extern const KtvmSchemaEdge KTVM_SCHEMA_EDGES[];
extern const KtvmTagWire KTVM_TAG_WIRES[];
extern const int32_t KTVM_NUM_TAGS;
extern const int32_t KTVM_IN_SCHEMA_ID;
extern const int32_t KTVM_IN_FIXED_BITS;
extern const int32_t KTVM_OUT_SCHEMA_ID;
extern const KtvmHeaderPreset KTVM_ACCEPTED_IN_HEADERS[];
extern const int32_t KTVM_NUM_ACCEPTED_IN_HEADERS;
extern const uint8_t KTVM_OUT_HDR_BYTES[];
extern const int32_t KTVM_OUT_HDR_BITS;
extern void ktvm_start_entry(KtvmRuntime *rt, KtvmScope *root_sc, KtvmChan *root_in, KtvmChan *root_out);

/* =========================================================================
 * Runtime Arena & Data Structures
 * ========================================================================= */

typedef struct {
  uint32_t *buf;
  int32_t cap_words;
  int32_t len_bits;
  uint32_t inline_buf[4];
} KtvmBitStack;

struct KtvmChan {
  int32_t status;      /* CHAN_OPEN..CHAN_QUEUED */
  int32_t prod_schema;
  int32_t cons_schema;
  int32_t aligned;
  KtvmNode *producer;
  KtvmNode *consumer;
  KtvmScope *scope;
  KtvmChan *scope_next;
  KtvmChan *scope_prev;
  int32_t pin_count;
  uint32_t *buf;
  int32_t cap_words;
  int32_t head;
  int32_t len;
  uint32_t inline_buf[4];
};

enum {
  DPDA_SKIP   = 0,
  DPDA_COPY   = 1,
  DPDA_COERCE = 2
};

typedef struct {
  int32_t frame; /* ints per frame: 1 for skip/copy, 2 for coerce */
  int32_t cap;
  int32_t len;
  int32_t *stk;
  int32_t inline_stk[24];
} KtvmDpda;

typedef struct {
  int32_t pending;
  int32_t failed;
  int32_t settled;
  int32_t refs;
  KtvmNode *first_drain;
} KtvmBarrier;

typedef struct {
  int32_t settled;
  int32_t out_count;
  int32_t refs;
  KtvmChan *outs[];
} KtvmToken;

/* The branch of a spec that runs now */
typedef struct {
  KtvmScope *scope;
  int32_t branch_idx;
  KtvmNode **taps; /* one per input: hands it to the branch and keeps a copy for the next one */
  void **staged;   /* KtvmChan * per output, spliced to it if the branch succeeds */
} KtvmSpecActive;

typedef struct {
  int32_t pc;
  int32_t last_exit;
  int32_t num_stacks;
  int32_t num_outs;
  KtvmBitStack **stacks;
  KtvmChan **unshift_bufs;
  int32_t *regs;
  uint32_t *temps;
} KtvmKernelState;

struct KtvmScope {
  KtvmScope *parent;
  KtvmScope *first_child;
  KtvmScope *next_sibling;
  KtvmScope *prev_sibling;
  KtvmNode *first_node;
  KtvmChan *first_chan;
};

struct KtvmNode {
  int32_t kind;
  int32_t retired; /* 0=live, 1=retired, 2=queued */
  int32_t pin_count;
  KtvmScope *scope;
  KtvmNode *scope_next;
  KtvmNode *scope_prev;
  KtvmNode *bar_next;
  KtvmNode *bar_prev;
  KtvmChan **ins;
  int32_t in_count;
  KtvmChan **outs;
  int32_t out_count;
  int32_t a0, a1;
  KtvmDpda *dpda;
  void *p0;
  void *p1;
  void *p2;
  KtvmChan *inline_chans[4];
};

/* A channel to pull from, or else a node to step */
typedef struct {
  KtvmChan *chan;
  KtvmNode *node;
} KtvmDFrame;

#define KTVM_ARENA_INIT_BYTES (256u * 1024u)
#define KTVM_HDR_CACHE_CAP 16
#define KTVM_SLAB_BUCKETS 17

typedef struct {
  int32_t bucket;
  int32_t live;
  uint64_t _pad;
} KtvmSlabHdr;

typedef struct KtvmArenaBlock {
  struct KtvmArenaBlock *next;
  size_t cap;
  size_t used;
  uint8_t data[];
} KtvmArenaBlock;

typedef struct {
  int16_t fixed_bits; /* >=0 if unconditionally valid fixed-width <=64b, else -1 */
  uint8_t is_loop;    /* 1 if closed-union with <=4 edges, each self-loop+fixed or leaf+fixed */
  uint8_t loop_w;
  uint8_t num_edges;
  uint8_t edge_kind[4]; /* 0 = self-loop, 1 = terminate */
  int16_t edge_skip[4]; /* extra fixed bits after tag */
} KtvmSchemaFast;

struct KtvmRuntime {
  KtvmArenaBlock *arena_head;
  KtvmSchemaFast *schema_fast;

  int32_t max_steps;
  int32_t max_nodes;
  int32_t max_bytes;

  KtvmDFrame *dstack;
  int32_t dstack_cap;

  KtvmHeaderPreset hdr_cache[KTVM_HDR_CACHE_CAP];
  int32_t hdr_cache_len;

  uint8_t *out_buf;
  size_t out_cap;

  /* State of one run: ktvm_reset clears everything from here on */
  KtvmArenaBlock *arena_cur;
  void *slab_fl[KTVM_SLAB_BUCKETS]; /* unified O(1) power-of-2 free list: 16B..1MiB */

  KtvmNode *dead_nodes;
  KtvmChan *dead_chans;
  KtvmScope *dead_scopes;
  int32_t dead_pending;

  int32_t error_code;
  KtvmChan *need_pull;
  KtvmNode *need_step_node;
  int32_t dstack_len;

  int32_t steps;
  int32_t live_nodes;
  int32_t peak_nodes;
  int32_t buf_bytes;
  int32_t peak_bytes;
  int32_t table_lookups;
  int32_t splices;
  int32_t mux_demux_fusions;
  int32_t spec_rollbacks;
  int32_t spec_upstream_aborts;
  int32_t spec_tail_splices;
  int32_t after_settlements;
};

/* For rare work of a hot function with one caller, which would otherwise be inlined and slow the caller down */
#define KTVM_NOINLINE __attribute__((noinline))

/* Doubly-linked lists through the `next` and `prev` fields of their items */
#define KTVM_LIST_PUSH(head, item, next, prev) \
  do { \
    (item)->prev = NULL; \
    (item)->next = (head); \
    if (head) (head)->prev = (item); \
    (head) = (item); \
  } while (0)

#define KTVM_LIST_REMOVE(head, item, next, prev) \
  do { \
    if ((item)->prev) (item)->prev->next = (item)->next; \
    else if ((head) == (item)) (head) = (item)->next; \
    if ((item)->next) (item)->next->prev = (item)->prev; \
    (item)->next = NULL; \
    (item)->prev = NULL; \
  } while (0)

/* =========================================================================
 * 1. Arena, Quotas & Bit Helpers
 * ========================================================================= */

static inline uint32_t ktvm_mask32(int32_t w) {
  if (w <= 0) return 0u;
  if (w >= 32) return 0xffffffffu;
  return (1u << (uint32_t)w) - 1u;
}

static KtvmArenaBlock *ktvm_arena_new_block(size_t cap) {
  KtvmArenaBlock *b = (KtvmArenaBlock *)malloc(sizeof(KtvmArenaBlock) + cap);
  if (!b) return NULL;
  b->next = NULL;
  b->cap = cap;
  b->used = 0;
  return b;
}

/* `base` plus the fixed widths of `n` edges; -1 if one is not fixed or the sum exceeds 64 bits. */
static int32_t ktvm_fixed_width(const KtvmSchemaFast *sf, const KtvmSchemaEdge *ep, int32_t n, int32_t base) {
  int32_t sum = base;
  for (int32_t i = 0; i < n; i++) {
    int32_t width = sf[ep[i].target_id].fixed_bits;
    if (width < 0 || sum + width > 64) return -1;
    sum += width;
  }
  return sum;
}

static int32_t ktvm_fixed_node_width(const KtvmSchemaFast *sf, const KtvmSchemaNode *sn) {
  const KtvmSchemaEdge *ep = &KTVM_SCHEMA_EDGES[sn->edges_off];
  if (sn->kind == 0) return ktvm_fixed_width(sf, ep, sn->num_edges, 0);
  /* A union is fixed if every choice code is in use and all alternatives have the same width */
  if (sn->num_edges <= 0 || sn->width > 16 || sn->num_edges != (1 << sn->width)) return -1;
  for (int32_t i = 1; i < sn->num_edges; i++) {
    if (sf[ep[i].target_id].fixed_bits != sf[ep[0].target_id].fixed_bits) return -1;
  }
  return ktvm_fixed_width(sf, ep, 1, sn->width);
}

/* Detect tail-recursive self-looping union schemas (e.g. bits[], list[ascii], list[float64]) */
static void ktvm_detect_loop(KtvmSchemaFast *sf, int32_t id) {
  const KtvmSchemaNode *sn = &KTVM_SCHEMA_NODES[id];
  if (sn->kind != 1 || sn->width <= 0 || sn->width > 16 || sn->num_edges <= 0 || sn->num_edges > 4) return;
  KtvmSchemaFast fast = { .fixed_bits = -1, .loop_w = (uint8_t)sn->width, .num_edges = (uint8_t)sn->num_edges };
  for (int32_t i = 0; i < sn->num_edges; i++) {
    const KtvmSchemaEdge *edge = &KTVM_SCHEMA_EDGES[sn->edges_off + i];
    /* Either the alternative ends the loop with a fixed width... */
    int32_t end = ktvm_fixed_width(sf, edge, 1, sn->width);
    if (end < 0) {
      /* ...or it returns to this union, perhaps after the fixed-width fields of a product */
      const KtvmSchemaNode *tn = &KTVM_SCHEMA_NODES[edge->target_id];
      const KtvmSchemaEdge *fields = &KTVM_SCHEMA_EDGES[tn->edges_off];
      if (edge->target_id == id) {
        end = sn->width;
      } else if (tn->kind == 0 && tn->num_edges >= 1 && fields[tn->num_edges - 1].target_id == id) {
        end = ktvm_fixed_width(sf, fields, tn->num_edges - 1, sn->width);
      }
      if (end < 0) return;
      fast.is_loop = 1;
    } else {
      fast.edge_kind[i] = 1;
    }
    fast.edge_skip[i] = (int16_t)(end - sn->width);
  }
  if (fast.is_loop) sf[id] = fast;
}

static void ktvm_compute_schema_fast(KtvmRuntime *rt) {
  int32_t n = KTVM_NUM_SCHEMA_NODES;
  KtvmSchemaFast *sf = n > 0 ? (KtvmSchemaFast *)calloc((size_t)n, sizeof(KtvmSchemaFast)) : NULL;
  rt->schema_fast = sf;
  if (!sf) return;
  for (int32_t i = 0; i < n; i++) sf[i].fixed_bits = -1;
  int changed = 1;
  while (changed) {
    changed = 0;
    for (int32_t i = 0; i < n; i++) {
      if (sf[i].fixed_bits >= 0) continue;
      sf[i].fixed_bits = (int16_t)ktvm_fixed_node_width(sf, &KTVM_SCHEMA_NODES[i]);
      if (sf[i].fixed_bits >= 0) changed = 1;
    }
  }
  for (int32_t i = 0; i < n; i++) {
    if (sf[i].fixed_bits < 0) ktvm_detect_loop(sf, i);
  }
}

static void ktvm_init(KtvmRuntime *rt) {
  memset(rt, 0, sizeof(*rt));
  rt->max_steps = 50000000;
  rt->max_nodes = 200000;
  rt->max_bytes = 67108864;
  rt->arena_head = ktvm_arena_new_block(KTVM_ARENA_INIT_BYTES);
  rt->arena_cur = rt->arena_head;
  ktvm_compute_schema_fast(rt);
}

static void ktvm_free_blocks(KtvmArenaBlock *b) {
  while (b) {
    KtvmArenaBlock *next = b->next;
    free(b);
    b = next;
  }
}

static void ktvm_destroy(KtvmRuntime *rt) {
  ktvm_free_blocks(rt->arena_head);
  free(rt->dstack);
  free(rt->schema_fast);
  free(rt->out_buf);
  for (int i = 0; i < rt->hdr_cache_len; i++) free((void *)rt->hdr_cache[i].bytes);
}

static void ktvm_reset(KtvmRuntime *rt) {
  size_t run_state = offsetof(KtvmRuntime, arena_cur);
  memset((char *)rt + run_state, 0, sizeof(*rt) - run_state);
  if (rt->arena_head) {
    ktvm_free_blocks(rt->arena_head->next);
    rt->arena_head->next = NULL;
    rt->arena_head->used = 0;
  }
  rt->arena_cur = rt->arena_head;
}

static inline void *ktvm_alloc_raw(KtvmRuntime *rt, size_t bytes) {
  int32_t b;
  size_t payload_sz;
  if (bytes <= 16u) {
    b = 0;
    payload_sz = 16u;
  } else if (bytes <= (16u << (KTVM_SLAB_BUCKETS - 1))) {
    b = 28 - __builtin_clz((uint32_t)(bytes - 1u));
    payload_sz = (size_t)16u << b;
  } else {
    b = -1;
    payload_sz = (bytes + 15u) & ~(size_t)15u;
  }

  if (b >= 0) {
    void *ptr = rt->slab_fl[b];
    if (__builtin_expect(ptr != NULL, 1)) {
      rt->slab_fl[b] = *(void **)ptr;
      KtvmSlabHdr *hdr = ((KtvmSlabHdr *)ptr) - 1;
      hdr->live = 1;
      return ptr;
    }
  }

  size_t total = sizeof(KtvmSlabHdr) + payload_sz;
  KtvmArenaBlock *blk = rt->arena_cur;
  while (blk && blk->used + total > blk->cap) {
    if (!blk->next) {
      size_t new_cap = blk->cap * 2u;
      if (new_cap < total + 65536u) new_cap = total + 65536u;
      blk->next = ktvm_arena_new_block(new_cap);
      if (!blk->next) {
        if (!rt->error_code) rt->error_code = KTVM_ERR_QUOTA_MEM;
        return NULL;
      }
    }
    blk = blk->next;
  }
  rt->arena_cur = blk;
  KtvmSlabHdr *hdr = (KtvmSlabHdr *)(blk->data + blk->used);
  blk->used += total;
  hdr->bucket = b;
  hdr->live = 1;
  hdr->_pad = 0;
  return (void *)(hdr + 1);
}

static inline void *ktvm_alloc(KtvmRuntime *rt, size_t bytes) {
  void *ptr = ktvm_alloc_raw(rt, bytes);
  if (ptr && bytes > 0) memset(ptr, 0, bytes);
  return ptr;
}

static inline void ktvm_free(KtvmRuntime *rt, void *ptr) {
  if (!ptr) return;
  KtvmSlabHdr *hdr = ((KtvmSlabHdr *)ptr) - 1;
  if (hdr->live != 1) return;
  hdr->live = 0;
  int32_t b = hdr->bucket;
  if (b >= 0 && b < KTVM_SLAB_BUCKETS) {
    *(void **)ptr = rt->slab_fl[b];
    rt->slab_fl[b] = ptr;
  }
}

static inline void ktvm_quota_add_bytes(KtvmRuntime *rt, int32_t delta) {
  int32_t cur = rt->buf_bytes + delta;
  if (cur < 0) cur = 0;
  rt->buf_bytes = cur;
  if (cur > rt->peak_bytes) rt->peak_bytes = cur;
  if (cur > rt->max_bytes && !rt->error_code) rt->error_code = KTVM_ERR_QUOTA_MEM;
}

static inline void ktvm_quota_add_node(KtvmRuntime *rt) {
  int32_t cur = ++rt->live_nodes;
  if (cur > rt->peak_nodes) rt->peak_nodes = cur;
  if (cur > rt->max_nodes && !rt->error_code) rt->error_code = KTVM_ERR_QUOTA_NODE;
}

static inline void ktvm_quota_remove_node(KtvmRuntime *rt) {
  if (rt->live_nodes > 0) rt->live_nodes--;
}

static inline int ktvm_quota_tick_step(KtvmRuntime *rt) {
  int32_t s = ++rt->steps;
  if (s > rt->max_steps) {
    if (!rt->error_code) rt->error_code = KTVM_ERR_QUOTA_STEP;
    return 1;
  }
  return rt->error_code != 0;
}

/* =========================================================================
 * 2. Schema DFA Helpers
 * ========================================================================= */

static inline int32_t ktvm_schema_find_tag(int32_t sid, int32_t tag_id) {
  const KtvmSchemaNode *sn = &KTVM_SCHEMA_NODES[sid];
  const KtvmSchemaEdge *ep = &KTVM_SCHEMA_EDGES[sn->edges_off];
  for (int32_t i = 0; i < sn->num_edges; i++) {
    if (ep[i].tag_id == tag_id) return i;
  }
  return -1;
}

/* =========================================================================
 * 3. BitDeque (Channel) ADT & Channel Reclamation
 * ========================================================================= */

static inline void ktvm_try_queue_chan(KtvmRuntime *rt, KtvmChan *ch) {
  if (ch && ch->status == CHAN_RELEASED && ch->pin_count <= 0 && !ch->producer && !ch->consumer) {
    ch->status = CHAN_QUEUED;
    ch->scope_next = rt->dead_chans;
    rt->dead_chans = ch;
    rt->dead_pending++;
  }
}

static inline void ktvm_chan_pin(KtvmChan *ch) {
  if (ch) ch->pin_count++;
}

static inline void ktvm_chan_unpin(KtvmRuntime *rt, KtvmChan *ch) {
  if (!ch) return;
  ch->pin_count--;
  if (__builtin_expect(ch->pin_count <= 0 && ch->status == CHAN_RELEASED, 0)) ktvm_try_queue_chan(rt, ch);
}

static inline void ktvm_scope_unlink_chan(KtvmChan *ch) {
  if (!ch->scope) return;
  KTVM_LIST_REMOVE(ch->scope->first_chan, ch, scope_next, scope_prev);
  ch->scope = NULL;
}

static inline KtvmChan *ktvm_chan_alloc(KtvmRuntime *rt, KtvmScope *sc, int32_t schema_id) {
  KtvmChan *ch = (KtvmChan *)ktvm_alloc_raw(rt, sizeof(KtvmChan));
  if (__builtin_expect(!ch, 0)) return NULL;
  ch->status = CHAN_OPEN;
  ch->prod_schema = schema_id;
  ch->cons_schema = schema_id;
  ch->aligned = 1;
  ch->producer = NULL;
  ch->consumer = NULL;
  ch->scope = sc;
  ch->scope_next = NULL;
  ch->scope_prev = NULL;
  ch->pin_count = 0;
  ch->buf = ch->inline_buf;
  ch->cap_words = 4;
  ch->head = 0;
  ch->len = 0;
  ktvm_quota_add_bytes(rt, 16);
  if (sc) KTVM_LIST_PUSH(sc->first_chan, ch, scope_next, scope_prev);
  return ch;
}

static inline void ktvm_bd_close(KtvmChan *ch) {
  if (ch && ch->status == CHAN_OPEN) {
    ch->status = CHAN_CLOSED;
    ch->producer = NULL;
  }
}

static inline void ktvm_bd_fail(KtvmChan *ch) {
  if (ch && ch->status == CHAN_OPEN) {
    ch->status = CHAN_FAILED;
    ch->producer = NULL;
  }
}

static inline void ktvm_bd_free_buffer(KtvmRuntime *rt, KtvmChan *ch) {
  ktvm_quota_add_bytes(rt, -(ch->cap_words << 2));
  if (ch->buf != ch->inline_buf) ktvm_free(rt, ch->buf);
}

static inline void ktvm_bd_release(KtvmRuntime *rt, KtvmChan *ch) {
  if (!ch || ch->status >= CHAN_RELEASED) return;
  if (ch->cap_words > 0) ktvm_bd_free_buffer(rt, ch);
  ch->status = CHAN_RELEASED;
  ch->buf = NULL;
  ch->cap_words = 0;
  ch->len = 0;
  ktvm_scope_unlink_chan(ch);
  ktvm_try_queue_chan(rt, ch);
}

/* Reads `w` (1..32) bits at bit `pos` of a ring of `wmask + 1` words, most significant bit first. */
static inline uint32_t ktvm_ring_read(const uint32_t *buf, uint32_t wmask, uint32_t pos, int32_t w) {
  uint32_t wi = pos >> 5;
  int32_t bo = (int32_t)(pos & 31u);
  if (__builtin_expect(bo + w <= 32, 1)) return (buf[wi] >> (32 - bo - w)) & ktvm_mask32(w);
  int32_t lo = bo + w - 32;
  return ((buf[wi] & ktvm_mask32(32 - bo)) << lo) | (buf[(wi + 1u) & wmask] >> (32 - lo));
}

static inline void ktvm_ring_write(uint32_t *buf, uint32_t wmask, uint32_t pos, uint32_t val, int32_t w) {
  uint32_t wi = pos >> 5;
  int32_t bo = (int32_t)(pos & 31u);
  uint32_t v = val & ktvm_mask32(w);
  if (bo + w <= 32) {
    int32_t sh = 32 - bo - w;
    buf[wi] = (buf[wi] & ~(ktvm_mask32(w) << sh)) | (v << sh);
  } else {
    int32_t lo = bo + w - 32;
    uint32_t w1 = (wi + 1u) & wmask;
    buf[wi] = (buf[wi] & ~ktvm_mask32(32 - bo)) | (v >> lo);
    buf[w1] = (buf[w1] & ktvm_mask32(32 - lo)) | (v << (32 - lo));
  }
}

static inline uint32_t ktvm_bd_peek_small_at(const KtvmChan *ch, int32_t bit_off, int32_t w) {
  if (w <= 0) return 0u;
  uint32_t cap_w = (uint32_t)ch->cap_words;
  uint32_t pos = ((uint32_t)ch->head + (uint32_t)bit_off) & ((cap_w << 5) - 1u);
  return ktvm_ring_read(ch->buf, cap_w - 1u, pos, w);
}

/* Bits to copy at once of the `rem` that are left */
static inline int32_t ktvm_chunk(int32_t rem) {
  return rem > 30 ? 30 : rem;
}

/* Words of a buffer that replaces one of `words` words and holds at least `min_bits` bits */
static inline int32_t ktvm_grown_words(int32_t words, int32_t min_bits) {
  words <<= 1;
  if (words < 8) words = 8;
  while ((words << 5) < min_bits) words <<= 1;
  return words;
}

KTVM_NOINLINE static void ktvm_bd_grow(KtvmRuntime *rt, KtvmChan *ch, int32_t min_bits) {
  if (ch->status >= CHAN_RELEASED) return;
  int32_t new_words = ktvm_grown_words(ch->cap_words, min_bits);
  uint32_t *new_buf = (uint32_t *)ktvm_alloc(rt, (size_t)new_words * 4u);
  if (!new_buf) return;
  ktvm_quota_add_bytes(rt, (new_words - ch->cap_words) << 2);

  for (int32_t pos = 0; pos < ch->len; pos += 30) {
    int32_t chunk = ktvm_chunk(ch->len - pos);
    ktvm_ring_write(new_buf, (uint32_t)new_words - 1u, (uint32_t)pos, ktvm_bd_peek_small_at(ch, pos, chunk), chunk);
  }

  if (ch->buf != ch->inline_buf) ktvm_free(rt, ch->buf);
  ch->buf = new_buf;
  ch->cap_words = new_words;
  ch->head = 0;
}

/* Makes room for `bits` more bits; 0 if that fails. */
static inline int ktvm_bd_reserve(KtvmRuntime *rt, KtvmChan *ch, int32_t bits) {
  if (ch->len + bits <= (ch->cap_words << 5)) return 1;
  ktvm_bd_grow(rt, ch, ch->len + bits);
  return !rt->error_code;
}

static inline void ktvm_bd_push_small(KtvmRuntime *rt, KtvmChan *ch, uint32_t val, int32_t w) {
  if (w <= 0 || ch->status >= CHAN_RELEASED || !ktvm_bd_reserve(rt, ch, w)) return;
  uint32_t cap_w = (uint32_t)ch->cap_words;
  uint32_t pos = ((uint32_t)ch->head + (uint32_t)ch->len) & ((cap_w << 5) - 1u);
  ktvm_ring_write(ch->buf, cap_w - 1u, pos, val, w);
  ch->len += w;
}

static inline void ktvm_bd_push_bits(KtvmRuntime *rt, KtvmChan *ch, uint32_t val, int32_t w) {
  if (w <= 30) {
    ktvm_bd_push_small(rt, ch, val, w);
  } else {
    int32_t hi_w = w - 16;
    ktvm_bd_push_small(rt, ch, val >> 16, hi_w);
    ktvm_bd_push_small(rt, ch, val & 0xffffu, 16);
  }
}

static inline void ktvm_bd_unshift_small(KtvmRuntime *rt, KtvmChan *ch, uint32_t val, int32_t w) {
  if (w <= 0 || ch->status >= CHAN_RELEASED || !ktvm_bd_reserve(rt, ch, w)) return;
  uint32_t cap_w = (uint32_t)ch->cap_words;
  uint32_t pos = ((uint32_t)ch->head - (uint32_t)w) & ((cap_w << 5) - 1u);
  ktvm_ring_write(ch->buf, cap_w - 1u, pos, val, w);
  ch->head = (int32_t)pos;
  ch->len += w;
}

static inline void ktvm_bd_unshift_bits(KtvmRuntime *rt, KtvmChan *ch, uint32_t val, int32_t w) {
  if (w <= 30) {
    ktvm_bd_unshift_small(rt, ch, val, w);
  } else {
    int32_t hi_w = w - 16;
    ktvm_bd_unshift_small(rt, ch, val & 0xffffu, 16);
    ktvm_bd_unshift_small(rt, ch, val >> 16, hi_w);
  }
}

static inline uint32_t ktvm_bd_peek_bits_at(const KtvmChan *ch, int32_t bit_off, int32_t w) {
  if (w <= 30) return ktvm_bd_peek_small_at(ch, bit_off, w);
  int32_t hi_w = w - 16;
  return (ktvm_bd_peek_small_at(ch, bit_off, hi_w) << 16) | ktvm_bd_peek_small_at(ch, bit_off + hi_w, 16);
}

static inline uint32_t ktvm_bd_shift_bits(KtvmChan *ch, int32_t w) {
  if (w <= 0) return 0u;
  uint32_t val = ktvm_bd_peek_bits_at(ch, 0, w);
  ch->head = (int32_t)(((uint32_t)ch->head + (uint32_t)w) & (((uint32_t)ch->cap_words << 5) - 1u));
  ch->len -= w;
  return val;
}

/* Moves the first `bits` bits of `src` to the end of `dst`. */
static void ktvm_bd_move_bits(KtvmRuntime *rt, KtvmChan *dst, KtvmChan *src, int32_t bits) {
  if (bits <= 0 || !ktvm_bd_reserve(rt, dst, bits)) return;
  while (bits > 0) {
    int32_t chunk = ktvm_chunk(bits);
    ktvm_bd_push_small(rt, dst, ktvm_bd_shift_bits(src, chunk), chunk);
    bits -= chunk;
  }
}

/* Appends the bits of `src` from `pos` on to `dst`. */
static void ktvm_bd_copy_from(KtvmRuntime *rt, KtvmChan *dst, const KtvmChan *src, int32_t pos) {
  while (pos < src->len && !rt->error_code) {
    int32_t chunk = ktvm_chunk(src->len - pos);
    ktvm_bd_push_small(rt, dst, ktvm_bd_peek_small_at(src, pos, chunk), chunk);
    pos += chunk;
  }
}

/* Moves all bits of `src` in front of those of `dst`. */
static void ktvm_bd_unshift_from_deque(KtvmRuntime *rt, KtvmChan *dst, KtvmChan *src) {
  int32_t rem = src->len;
  if (rem <= 0 || !ktvm_bd_reserve(rt, dst, rem)) return;
  while (rem > 0) {
    int32_t chunk = ktvm_chunk(rem);
    rem -= chunk;
    ktvm_bd_unshift_small(rt, dst, ktvm_bd_peek_small_at(src, rem, chunk), chunk);
  }
  src->head = 0;
  src->len = 0;
}

static inline void ktvm_bd_adopt_buffer(KtvmRuntime *rt, KtvmChan *dst, KtvmChan *src) {
  if (dst->cap_words > 0) ktvm_bd_free_buffer(rt, dst);
  if (src->buf == src->inline_buf) {
    dst->buf = dst->inline_buf;
    memcpy(dst->inline_buf, src->inline_buf, 16);
  } else {
    dst->buf = src->buf;
  }
  dst->cap_words = src->cap_words;
  dst->head = src->head;
  dst->len = src->len;
  src->buf = NULL;
  src->cap_words = 0;
  src->head = 0;
  src->len = 0;
}

/* =========================================================================
 * 4. BitStack ADT
 * ========================================================================= */

static inline KtvmBitStack *ktvm_bs_alloc(KtvmRuntime *rt) {
  KtvmBitStack *st = (KtvmBitStack *)ktvm_alloc(rt, sizeof(KtvmBitStack));
  if (!st) return NULL;
  st->buf = st->inline_buf;
  st->cap_words = 4;
  ktvm_quota_add_bytes(rt, 16);
  return st;
}

static inline void ktvm_bs_free(KtvmRuntime *rt, KtvmBitStack *st) {
  if (!st) return;
  ktvm_quota_add_bytes(rt, -(st->cap_words << 2));
  if (st->buf != st->inline_buf) ktvm_free(rt, st->buf);
  ktvm_free(rt, st);
}

static inline void ktvm_bs_clear(KtvmBitStack *st) {
  st->len_bits = 0;
}

KTVM_NOINLINE static void ktvm_bs_grow(KtvmRuntime *rt, KtvmBitStack *st, int32_t min_bits) {
  int32_t new_words = ktvm_grown_words(st->cap_words, min_bits);
  uint32_t *new_buf = (uint32_t *)ktvm_alloc(rt, (size_t)new_words * 4u);
  if (!new_buf) return;
  ktvm_quota_add_bytes(rt, (new_words - st->cap_words) << 2);
  memcpy(new_buf, st->buf, (size_t)st->cap_words * 4u);
  if (st->buf != st->inline_buf) ktvm_free(rt, st->buf);
  st->buf = new_buf;
  st->cap_words = new_words;
}

static inline void ktvm_bs_push(KtvmRuntime *rt, KtvmBitStack *st, uint32_t val, int32_t w) {
  if (w <= 0) return;
  if (st->len_bits + w > (st->cap_words << 5)) {
    ktvm_bs_grow(rt, st, st->len_bits + w);
    if (rt->error_code) return;
  }
  uint32_t pos = (uint32_t)st->len_bits;
  uint32_t wi = pos >> 5;
  int32_t bo = (int32_t)(pos & 31u);
  uint32_t v = val & ktvm_mask32(w);
  if (bo + w <= 32) {
    st->buf[wi] = (st->buf[wi] & ~(ktvm_mask32(w) << bo)) | (v << bo);
  } else {
    int32_t lo = 32 - bo;
    int32_t hi = w - lo;
    st->buf[wi] = (st->buf[wi] & ~(ktvm_mask32(lo) << bo)) | ((v & ktvm_mask32(lo)) << bo);
    st->buf[wi + 1u] = (st->buf[wi + 1u] & ~ktvm_mask32(hi)) | (v >> lo);
  }
  st->len_bits += w;
}

static inline uint32_t ktvm_bs_peek_top(const KtvmBitStack *st, int32_t w) {
  if (w <= 0 || st->len_bits < w) return 0u;
  uint32_t start = (uint32_t)(st->len_bits - w);
  uint32_t wi = start >> 5;
  int32_t bo = (int32_t)(start & 31u);
  if (bo + w <= 32) return (st->buf[wi] >> bo) & ktvm_mask32(w);
  int32_t lo = 32 - bo;
  int32_t hi = w - lo;
  return ((st->buf[wi] >> bo) & ktvm_mask32(lo)) | ((st->buf[wi + 1u] & ktvm_mask32(hi)) << lo);
}

static inline uint32_t ktvm_bs_pop(KtvmBitStack *st, int32_t w) {
  if (w <= 0) return 0u;
  uint32_t v = ktvm_bs_peek_top(st, w);
  st->len_bits -= w;
  return v;
}

/* =========================================================================
 * 5. Resumable 1-State DPDA (Skip / Copy / Coerce)
 * ========================================================================= */

static KtvmDpda *ktvm_dpda_alloc(KtvmRuntime *rt, int32_t kind, int32_t s0, int32_t s1) {
  KtvmDpda *d = (KtvmDpda *)ktvm_alloc_raw(rt, sizeof(KtvmDpda));
  if (!d) return NULL;
  d->frame = kind == DPDA_COERCE ? 2 : 1;
  d->cap = 24 / d->frame;
  d->len = 1;
  d->stk = d->inline_stk;
  d->stk[0] = s0;
  d->stk[1] = s1;
  return d;
}

static inline void ktvm_dpda_free(KtvmRuntime *rt, KtvmDpda *d) {
  if (!d) return;
  if (d->stk != d->inline_stk) ktvm_free(rt, d->stk);
  ktvm_free(rt, d);
}

static int ktvm_dpda_grow(KtvmRuntime *rt, KtvmDpda *d, int32_t min_cap) {
  int32_t cap = d->cap << 1;
  if (cap < 64 / d->frame) cap = 64 / d->frame;
  while (cap < min_cap) cap <<= 1;
  size_t frame_bytes = (size_t)d->frame * sizeof(int32_t);
  int32_t *stk = (int32_t *)ktvm_alloc_raw(rt, (size_t)cap * frame_bytes);
  if (!stk) return 0;
  memcpy(stk, d->stk, (size_t)d->len * frame_bytes);
  if (d->stk != d->inline_stk) ktvm_free(rt, d->stk);
  d->stk = stk;
  d->cap = cap;
  return 1;
}

/* Returns: 0 = DONE, 1 = NEED_BITS, 2 = FAILED */
static int ktvm_dpda_step_skip_copy(KtvmRuntime *rt, KtvmChan *src, KtvmChan *dst, KtvmDpda *d) {
  const uint32_t *buf = src->buf;
  uint32_t wmask = (uint32_t)src->cap_words - 1u;
  uint32_t bmask = ((uint32_t)src->cap_words << 5) - 1u;
  uint32_t pos = (uint32_t)src->head;
  int32_t avail = src->len;

  int32_t *stk = d->stk;
  int32_t dlen = d->len;
  int32_t dcap = d->cap;
  const KtvmSchemaFast *sfast = rt->schema_fast;
  int res = 0;

  while (dlen > 0) {
    int32_t sid = stk[dlen - 1];
    if (sfast) {
      const KtvmSchemaFast *sf = &sfast[sid];
      int32_t fb = sf->fixed_bits;
      if (fb >= 0) {
        if (fb > avail) { res = 1; break; }
        pos = (pos + (uint32_t)fb) & bmask;
        avail -= fb;
        dlen--;
        continue;
      }
      if (sf->is_loop) {
        int32_t lw = sf->loop_w;
        uint32_t ord;
        do {
          if (lw > avail) { res = 1; goto done; }
          ord = ktvm_ring_read(buf, wmask, pos, lw);
          if (__builtin_expect(ord >= sf->num_edges, 0)) { res = 2; goto done; }
          int32_t step_bits = lw + sf->edge_skip[ord];
          if (step_bits > avail) { res = 1; goto done; }
          pos = (pos + (uint32_t)step_bits) & bmask;
          avail -= step_bits;
        } while (!sf->edge_kind[ord]);
        dlen--;
        continue;
      }
    }
    const KtvmSchemaNode *sn = &KTVM_SCHEMA_NODES[sid];
    const KtvmSchemaEdge *ep = &KTVM_SCHEMA_EDGES[sn->edges_off];
    if (sn->kind == 0) {
      dlen--;
      int32_t ne = sn->num_edges;
      if (__builtin_expect(dlen + ne > dcap, 0)) {
        d->len = dlen;
        if (!ktvm_dpda_grow(rt, d, dlen + ne)) { res = 2; break; }
        stk = d->stk;
        dcap = d->cap;
      }
      for (int32_t i = ne - 1; i >= 0; i--) {
        int32_t tid = ep[i].target_id;
        if (!sfast || sfast[tid].fixed_bits != 0) stk[dlen++] = tid;
      }
    } else {
      int32_t w = sn->width;
      if (w > avail) { res = 1; break; }
      int32_t ord = w > 0 ? (int32_t)ktvm_ring_read(buf, wmask, pos, w) : 0;
      if (ord >= sn->num_edges) { res = 2; break; }
      pos = (pos + (uint32_t)w) & bmask;
      avail -= w;
      stk[dlen - 1] = ep[ord].target_id;
    }
  }

done:
  d->len = dlen;
  if (res == 2) return 2;
  if (dst) {
    ktvm_bd_move_bits(rt, dst, src, src->len - avail);
    if (rt->error_code) return 2;
  } else {
    src->head = (int32_t)pos;
    src->len = avail;
  }
  return res;
}

/* Pushes the choice of `tag_id` in union `sid`; returns the edge taken, or NULL if there is none. */
static inline const KtvmSchemaEdge *ktvm_bd_push_tag(KtvmRuntime *rt, KtvmChan *dst, int32_t sid, int32_t tag_id) {
  int32_t ord = ktvm_schema_find_tag(sid, tag_id);
  if (__builtin_expect(ord < 0, 0)) return NULL;
  const KtvmSchemaNode *sn = &KTVM_SCHEMA_NODES[sid];
  ktvm_bd_push_bits(rt, dst, (uint32_t)ord, sn->width);
  return &KTVM_SCHEMA_EDGES[sn->edges_off + ord];
}

/* The edge of union `sn` that the first bits of `ch` choose, or NULL if there is none. */
static inline const KtvmSchemaEdge *ktvm_bd_peek_tag(const KtvmChan *ch, const KtvmSchemaNode *sn) {
  int32_t ord = (int32_t)ktvm_bd_peek_bits_at(ch, 0, sn->width);
  return ord < sn->num_edges ? &KTVM_SCHEMA_EDGES[sn->edges_off + ord] : NULL;
}

static int ktvm_dpda_step_coerce(KtvmRuntime *rt, KtvmChan *src, KtvmChan *dst, KtvmDpda *d) {
  while (d->len > 0) {
    int32_t *top = &d->stk[(d->len - 1) * 2];
    int32_t d_id = top[1];
    const KtvmSchemaNode *ss = &KTVM_SCHEMA_NODES[top[0]];
    const KtvmSchemaNode *ds = &KTVM_SCHEMA_NODES[d_id];
    if (ss->kind != ds->kind) return 2;
    if (ss->kind == 0) {
      if (ss->num_edges != ds->num_edges) return 2;
      d->len--;
      if (d->len + ss->num_edges > d->cap && !ktvm_dpda_grow(rt, d, d->len + ss->num_edges)) return 2;
      const KtvmSchemaEdge *se = &KTVM_SCHEMA_EDGES[ss->edges_off];
      const KtvmSchemaEdge *de = &KTVM_SCHEMA_EDGES[ds->edges_off];
      for (int32_t i = ss->num_edges - 1; i >= 0; i--) {
        if (se[i].tag_id != de[i].tag_id) return 2;
        d->stk[d->len * 2] = se[i].target_id;
        d->stk[d->len * 2 + 1] = de[i].target_id;
        d->len++;
      }
    } else {
      if (src->len < ss->width) return 1;
      const KtvmSchemaEdge *se = ktvm_bd_peek_tag(src, ss);
      const KtvmSchemaEdge *de = se ? ktvm_bd_push_tag(rt, dst, d_id, se->tag_id) : NULL;
      if (!de || rt->error_code) return 2;
      ktvm_bd_shift_bits(src, ss->width);
      top[0] = se->target_id;
      top[1] = de->target_id;
    }
  }
  return 0;
}

/* =========================================================================
 * 6. Scopes, Nodes, Barriers, Tokens, Reclamation & O(1) Channel Splice
 * ========================================================================= */

static inline void ktvm_try_queue_node(KtvmRuntime *rt, KtvmNode *n) {
  if (n->retired == 1 && n->pin_count <= 0) {
    n->retired = 2;
    n->scope_next = rt->dead_nodes;
    rt->dead_nodes = n;
    rt->dead_pending++;
  }
}

static inline void ktvm_node_unpin(KtvmRuntime *rt, KtvmNode *n) {
  n->pin_count--;
  ktvm_try_queue_node(rt, n);
}

static inline void ktvm_scope_attach(KtvmScope *sc, KtvmScope *parent) {
  sc->parent = parent;
  KTVM_LIST_PUSH(parent->first_child, sc, next_sibling, prev_sibling);
}

static inline void ktvm_scope_detach(KtvmScope *sc) {
  KTVM_LIST_REMOVE(sc->parent->first_child, sc, next_sibling, prev_sibling);
  sc->parent = NULL;
}

static inline KtvmScope *ktvm_scope_create(KtvmRuntime *rt, KtvmScope *parent) {
  KtvmScope *sc = (KtvmScope *)ktvm_alloc(rt, sizeof(KtvmScope));
  if (sc && parent) ktvm_scope_attach(sc, parent);
  return sc;
}

static inline KtvmBarrier *ktvm_barrier_alloc(KtvmRuntime *rt) {
  return (KtvmBarrier *)ktvm_alloc(rt, sizeof(KtvmBarrier));
}

static inline void ktvm_barrier_add_drain(KtvmBarrier *bar, KtvmNode *n) {
  n->p1 = bar;
  if (!bar) return;
  bar->pending++;
  bar->refs++;
  KTVM_LIST_PUSH(bar->first_drain, n, bar_next, bar_prev);
}

static inline void ktvm_barrier_add_gate(KtvmBarrier *bar, KtvmNode *n) {
  n->p0 = bar;
  if (bar) bar->refs++;
}

static inline void ktvm_barrier_unref(KtvmRuntime *rt, KtvmBarrier *bar) {
  if (bar && --bar->refs <= 0) ktvm_free(rt, bar);
}

static inline KtvmToken *ktvm_token_alloc(KtvmRuntime *rt, KtvmChan **outs, int32_t out_count) {
  KtvmToken *tok = (KtvmToken *)ktvm_alloc(rt, sizeof(KtvmToken) + (size_t)out_count * sizeof(KtvmChan *));
  if (!tok) return NULL;
  tok->refs = 1;
  tok->out_count = out_count;
  for (int32_t i = 0; i < out_count; i++) {
    tok->outs[i] = outs[i];
    ktvm_chan_pin(outs[i]);
  }
  return tok;
}

static inline void ktvm_spawn_set_after(KtvmNode *n, KtvmToken *tok) {
  n->p1 = tok;
  if (tok) tok->refs++;
}

static inline void ktvm_token_settle(KtvmRuntime *rt, KtvmToken *tok) {
  tok->settled = 1;
  for (int32_t i = 0; i < tok->out_count; i++) ktvm_chan_unpin(rt, tok->outs[i]);
  tok->out_count = 0;
}

static inline void ktvm_token_unref(KtvmRuntime *rt, KtvmToken *tok) {
  if (!tok || --tok->refs > 0) return;
  ktvm_token_settle(rt, tok);
  ktvm_free(rt, tok);
}

static inline void ktvm_switch_pin_caps(KtvmNode *n) {
  const KtvmSwitchDesc *desc = (const KtvmSwitchDesc *)n->p0;
  void **cap = (void **)n->p2;
  for (int32_t i = 0; i < n->a0; i++) {
    if (!cap[i]) continue;
    if (desc->cap_kinds[i] == 0) ktvm_chan_pin((KtvmChan *)cap[i]);
    else if (desc->cap_kinds[i] == 1) ((KtvmBarrier *)cap[i])->refs++;
    else ((KtvmToken *)cap[i])->refs++;
  }
}

static inline void ktvm_switch_unpin_caps(KtvmRuntime *rt, KtvmNode *n) {
  const KtvmSwitchDesc *desc = (const KtvmSwitchDesc *)n->p0;
  void **cap = (void **)n->p2;
  for (int32_t i = 0; i < n->a0; i++) {
    if (desc->cap_kinds[i] == 0) ktvm_chan_unpin(rt, (KtvmChan *)cap[i]);
    else if (desc->cap_kinds[i] == 1) ktvm_barrier_unref(rt, (KtvmBarrier *)cap[i]);
    else ktvm_token_unref(rt, (KtvmToken *)cap[i]);
  }
}

static inline void ktvm_spec_init_reps(KtvmRuntime *rt, KtvmNode *n, int32_t in_cnt) {
  KtvmChan **reps = (KtvmChan **)ktvm_alloc(rt, (size_t)in_cnt * sizeof(KtvmChan *));
  if (!reps) return;
  for (int32_t i = 0; i < in_cnt; i++) {
    reps[i] = ktvm_chan_alloc(rt, NULL, 0);
    ktvm_chan_pin(reps[i]);
  }
  n->p1 = reps;
}

static inline void ktvm_spec_release_rep(KtvmRuntime *rt, KtvmNode *n, int32_t idx) {
  KtvmChan **reps = (KtvmChan **)n->p1;
  ktvm_chan_unpin(rt, reps[idx]);
  ktvm_bd_release(rt, reps[idx]);
  reps[idx] = NULL;
}

/* Forgets the active branch of `n`, whose scope is destroyed. */
static inline void ktvm_spec_free_active(KtvmRuntime *rt, KtvmNode *n) {
  KtvmSpecActive *ac = (KtvmSpecActive *)n->p2;
  n->p2 = NULL;
  for (int32_t i = 0; i < n->in_count; i++) ktvm_node_unpin(rt, ac->taps[i]);
  for (int32_t i = 0; i < n->out_count; i++) ktvm_chan_unpin(rt, (KtvmChan *)ac->staged[i]);
  ktvm_free(rt, ac);
}

static inline KtvmNode *ktvm_node_alloc(KtvmRuntime *rt, KtvmScope *sc, int32_t kind, int32_t in_cnt, int32_t out_cnt) {
  ktvm_quota_add_node(rt);
  if (__builtin_expect(rt->error_code != 0, 0)) return NULL;
  KtvmNode *n = (KtvmNode *)ktvm_alloc(rt, sizeof(KtvmNode));
  if (__builtin_expect(!n, 0)) return NULL;
  n->kind = kind;
  n->scope = sc;
  n->in_count = in_cnt;
  n->out_count = out_cnt;
  n->ins = n->inline_chans;
  if (__builtin_expect(in_cnt + out_cnt > 4, 0)) {
    n->ins = (KtvmChan **)ktvm_alloc_raw(rt, (size_t)(in_cnt + out_cnt) * sizeof(KtvmChan *));
  }
  n->outs = n->ins + in_cnt;
  if (sc) KTVM_LIST_PUSH(sc->first_node, n, scope_next, scope_prev);
  return n;
}

static inline void ktvm_node_set_in(KtvmNode *n, int32_t idx, KtvmChan *ch) {
  n->ins[idx] = ch;
  if (ch) {
    ch->consumer = n;
    ktvm_chan_pin(ch);
  }
}

static inline void ktvm_node_set_out(KtvmNode *n, int32_t idx, KtvmChan *ch) {
  n->outs[idx] = ch;
  if (ch) {
    ch->producer = n;
    ktvm_chan_pin(ch);
  }
}

static void ktvm_kernel_state_free(KtvmRuntime *rt, KtvmKernelState *ks) {
  if (!ks) return;
  for (int32_t i = 0; i < ks->num_stacks; i++) ktvm_bs_free(rt, ks->stacks[i]);
  for (int32_t i = 0; i < ks->num_outs; i++) ktvm_bd_release(rt, ks->unshift_bufs[i]);
  ktvm_free(rt, ks);
}

static inline void ktvm_retire_node(KtvmRuntime *rt, KtvmNode *n) {
  if (__builtin_expect(n->retired, 0)) return;
  n->retired = 1;
  ktvm_quota_remove_node(rt);
  if (n->kind == NK_KERNEL) ktvm_kernel_state_free(rt, (KtvmKernelState *)n->p1);
  for (int32_t i = 0; i < n->in_count; i++) {
    KtvmChan *ch = n->ins[i];
    if (ch->consumer == n) {
      ch->consumer = NULL;
      ktvm_try_queue_chan(rt, ch);
    }
  }
  for (int32_t i = 0; i < n->out_count; i++) {
    KtvmChan *ch = n->outs[i];
    if (ch->producer == n) {
      ch->producer = NULL;
      ktvm_try_queue_chan(rt, ch);
    }
  }
  if (n->scope) KTVM_LIST_REMOVE(n->scope->first_node, n, scope_next, scope_prev);
  n->scope = NULL;
  if (n->kind == NK_DRAIN && n->p1) KTVM_LIST_REMOVE(((KtvmBarrier *)n->p1)->first_drain, n, bar_next, bar_prev);
  ktvm_try_queue_node(rt, n);
}

static inline void ktvm_free_node(KtvmRuntime *rt, KtvmNode *n) {
  for (int32_t i = 0; i < n->in_count; i++) ktvm_chan_unpin(rt, n->ins[i]);
  for (int32_t i = 0; i < n->out_count; i++) ktvm_chan_unpin(rt, n->outs[i]);
  if (n->ins != n->inline_chans) ktvm_free(rt, n->ins);
  ktvm_dpda_free(rt, n->dpda);
  switch (n->kind) {
    case NK_DRAIN:
      ktvm_barrier_unref(rt, (KtvmBarrier *)n->p1);
      break;
    case NK_GATE:
      ktvm_barrier_unref(rt, (KtvmBarrier *)n->p0);
      break;
    case NK_SWITCH:
      ktvm_switch_unpin_caps(rt, n);
      ktvm_free(rt, n->p1);
      ktvm_free(rt, n->p2);
      break;
    case NK_SPEC:
      for (int32_t i = 0; i < n->in_count; i++) ktvm_spec_release_rep(rt, n, i);
      ktvm_free(rt, n->p1);
      break;
    case NK_SPAWN:
      ktvm_token_unref(rt, (KtvmToken *)n->p1);
      ktvm_token_unref(rt, (KtvmToken *)n->p2);
      break;
    default:
      break;
  }
  ktvm_free(rt, n);
}

static void ktvm_flush_dead(KtvmRuntime *rt) {
  /* Nodes first, because the last use of a channel can go with them */
  while (rt->dead_nodes) {
    KtvmNode *n = rt->dead_nodes;
    rt->dead_nodes = n->scope_next;
    ktvm_free_node(rt, n);
  }
  while (rt->dead_chans) {
    KtvmChan *ch = rt->dead_chans;
    rt->dead_chans = ch->scope_next;
    ktvm_free(rt, ch);
  }
  while (rt->dead_scopes) {
    KtvmScope *sc = rt->dead_scopes;
    rt->dead_scopes = sc->next_sibling;
    ktvm_free(rt, sc);
  }
  rt->dead_pending = 0;
}

/* What a holder of `held` holds when `new_ch` takes the place of `old_ch`. */
static inline KtvmChan *ktvm_rebind(KtvmRuntime *rt, void *held, KtvmChan *old_ch, KtvmChan *new_ch) {
  if (held != old_ch) return (KtvmChan *)held;
  ktvm_chan_unpin(rt, old_ch);
  ktvm_chan_pin(new_ch);
  return new_ch;
}

static void ktvm_rebind_output(KtvmRuntime *rt, KtvmNode *prod, KtvmChan *old_ch, KtvmChan *new_ch) {
  for (int32_t i = 0; i < prod->out_count; i++) prod->outs[i] = ktvm_rebind(rt, prod->outs[i], old_ch, new_ch);
  if (prod->kind == NK_SWITCH) {
    const KtvmSwitchDesc *desc = (const KtvmSwitchDesc *)prod->p0;
    void **cap = (void **)prod->p2;
    for (int32_t i = 0; i < prod->a0; i++) {
      if (desc->cap_kinds[i] == 0) cap[i] = ktvm_rebind(rt, cap[i], old_ch, new_ch);
    }
  }
  if (prod->kind == NK_SPAWN && prod->p2) {
    KtvmToken *tok = (KtvmToken *)prod->p2;
    for (int32_t i = 0; i < tok->out_count; i++) tok->outs[i] = ktvm_rebind(rt, tok->outs[i], old_ch, new_ch);
  }
}

static void ktvm_splice(KtvmRuntime *rt, KtvmChan *src, KtvmChan *dst) {
  if (src == dst) return;
  rt->splices++;
  if (src->status == CHAN_FAILED) {
    ktvm_bd_fail(dst);
  } else {
    if (dst->len > src->len) {
      ktvm_bd_move_bits(rt, dst, src, src->len);
    } else {
      ktvm_bd_unshift_from_deque(rt, src, dst);
      ktvm_bd_adopt_buffer(rt, dst, src);
    }
    dst->prod_schema = src->prod_schema;
    dst->status = src->status;
    dst->producer = src->producer;
    if (src->producer) ktvm_rebind_output(rt, src->producer, src, dst);
  }
  src->producer = NULL;
  src->consumer = NULL;
  ktvm_bd_release(rt, src);
}

static inline void ktvm_eager_const_wrap(KtvmRuntime *rt, KtvmChan *dst, int32_t tag_id) {
  if (__builtin_expect(rt->error_code != 0, 0)) return;
  const KtvmSchemaEdge *edge = ktvm_bd_push_tag(rt, dst, dst->prod_schema, tag_id);
  if (__builtin_expect(!edge, 0)) {
    ktvm_bd_fail(dst);
    return;
  }
  dst->prod_schema = edge->target_id;
  ktvm_bd_close(dst);
}

static inline void ktvm_eager_wrap(KtvmRuntime *rt, KtvmChan *src, KtvmChan *dst, int32_t tag_id) {
  if (__builtin_expect(rt->error_code != 0, 0)) return;
  if (__builtin_expect(!ktvm_bd_push_tag(rt, dst, dst->prod_schema, tag_id), 0)) {
    ktvm_bd_fail(dst);
    ktvm_bd_release(rt, src);
    return;
  }
  ktvm_splice(rt, src, dst);
}

/* Retires all nodes and releases all channels of `root_sc` and of the scopes in it, innermost first. */
static void ktvm_scope_destroy(KtvmRuntime *rt, KtvmScope *root_sc) {
  KtvmScope *sc = root_sc;
  for (;;) {
    while (sc->first_child) sc = sc->first_child;
    while (sc->first_node) {
      KtvmNode *n = sc->first_node;
      if (n->kind == NK_SPEC && n->p2) ktvm_spec_free_active(rt, n);
      ktvm_retire_node(rt, n);
    }
    while (sc->first_chan) {
      KtvmChan *ch = sc->first_chan;
      ch->producer = NULL;
      ch->consumer = NULL;
      ktvm_bd_release(rt, ch);
    }
    KtvmScope *parent = sc->parent;
    if (parent) {
      ktvm_scope_detach(sc);
      sc->next_sibling = rt->dead_scopes;
      rt->dead_scopes = sc;
      rt->dead_pending++;
    }
    if (sc == root_sc) return;
    sc = parent;
  }
}

static inline KtvmNode *ktvm_emit_kernel(
  KtvmRuntime *rt, KtvmScope *sc, KtvmKernelFn fn,
  int32_t in_cnt, int32_t out_cnt,
  int32_t num_regs, int32_t num_stacks, int32_t num_temps, const int32_t *reg_inits
) {
  KtvmNode *n = ktvm_node_alloc(rt, sc, NK_KERNEL, in_cnt, out_cnt);
  if (!n) return NULL;
  /* The arrays follow the state itself, those of pointers first */
  size_t pointers = (size_t)(num_stacks + out_cnt) * sizeof(void *);
  size_t words = (size_t)(num_regs + num_temps) * sizeof(uint32_t);
  KtvmKernelState *ks = (KtvmKernelState *)ktvm_alloc(rt, sizeof(KtvmKernelState) + pointers + words);
  n->p0 = (void *)fn;
  n->p1 = ks;
  if (!ks) return n;
  ks->num_stacks = num_stacks;
  ks->num_outs = out_cnt;
  ks->stacks = (KtvmBitStack **)(ks + 1);
  ks->unshift_bufs = (KtvmChan **)(ks->stacks + num_stacks);
  ks->regs = (int32_t *)(ks->unshift_bufs + out_cnt);
  ks->temps = (uint32_t *)(ks->regs + num_regs);
  for (int32_t i = 0; i < num_stacks; i++) ks->stacks[i] = ktvm_bs_alloc(rt);
  if (num_regs > 0) memcpy(ks->regs, reg_inits, (size_t)num_regs * sizeof(int32_t));
  return n;
}

static inline void ktvm_kernel_unshift_bits(KtvmRuntime *rt, KtvmNode *n, int32_t out_idx, uint32_t bits, int32_t w) {
  KtvmKernelState *ks = (KtvmKernelState *)n->p1;
  if (!ks->unshift_bufs[out_idx]) ks->unshift_bufs[out_idx] = ktvm_chan_alloc(rt, NULL, 0);
  ktvm_bd_unshift_bits(rt, ks->unshift_bufs[out_idx], bits, w);
}

static inline void ktvm_kernel_flush_unshift(KtvmRuntime *rt, KtvmNode *n, int32_t out_idx) {
  KtvmKernelState *ks = (KtvmKernelState *)n->p1;
  KtvmChan *ub = ks->unshift_bufs[out_idx];
  if (!ub) return;
  ks->unshift_bufs[out_idx] = NULL;
  KtvmChan *dst = n->outs[out_idx];
  if (dst->len == 0) ktvm_bd_adopt_buffer(rt, dst, ub);
  else ktvm_bd_move_bits(rt, dst, ub, ub->len);
  ktvm_bd_release(rt, ub);
}

/* The next three functions end a step of any node `n`, not only of kernels. */

static inline int ktvm_k_retire(KtvmRuntime *rt, KtvmNode *n) {
  for (int32_t i = 0; i < n->in_count; i++) ktvm_bd_release(rt, n->ins[i]);
  ktvm_retire_node(rt, n);
  return STEP_OK;
}

static int ktvm_k_fail(KtvmRuntime *rt, KtvmNode *n) {
  for (int32_t i = 0; i < n->out_count; i++) {
    if (n->outs[i]->producer == n) ktvm_bd_fail(n->outs[i]);
  }
  return ktvm_k_retire(rt, n);
}

static inline int ktvm_pull(KtvmRuntime *rt, KtvmChan *ch) {
  rt->need_pull = ch;
  return STEP_NEED_PULL;
}

/*
 * Runs the DPDA of `n` from `src` to `dst`; it starts with the schemas `s0` and `s1`.
 * Returns: 0 = done, 1 = needs more of `src`, 2 = failed.
 */
static int ktvm_run_dpda(
  KtvmRuntime *rt, KtvmNode *n, int32_t kind, int32_t s0, int32_t s1, KtvmChan *src, KtvmChan *dst
) {
  if (src->status == CHAN_FAILED) return 2;
  if (!n->dpda) n->dpda = ktvm_dpda_alloc(rt, kind, s0, s1);
  if (!n->dpda) return 2;
  int res = kind == DPDA_COERCE
    ? ktvm_dpda_step_coerce(rt, src, dst, n->dpda)
    : ktvm_dpda_step_skip_copy(rt, src, dst, n->dpda);
  if (res == 2) return 2;
  /* Skipping ends only when `src` is closed (critical for 0-bit unit channels!) */
  if (res == 1 || kind == DPDA_SKIP) {
    if (src->status == CHAN_OPEN) return ktvm_pull(rt, src);
    if (res == 1 || src->len > 0) return 2;
  }
  ktvm_dpda_free(rt, n->dpda);
  n->dpda = NULL;
  return 0;
}

static int ktvm_k_drain_guard(KtvmRuntime *rt, KtvmNode *n, int32_t in_idx, int32_t sid) {
  KtvmChan *ch = n->ins[in_idx];
  int res = ktvm_run_dpda(rt, n, DPDA_SKIP, sid, 0, ch, NULL);
  if (res == 0) {
    ch->consumer = NULL;
    ktvm_bd_release(rt, ch);
  }
  return res;
}

static int ktvm_k_dpda_copy(KtvmRuntime *rt, KtvmNode *n, int32_t in_idx, int32_t out_idx, int32_t sid) {
  return ktvm_run_dpda(rt, n, DPDA_COPY, sid, 0, n->ins[in_idx], n->outs[out_idx]);
}

static int ktvm_k_dpda_coerce(KtvmRuntime *rt, KtvmNode *n, int32_t in_idx, int32_t out_idx, int32_t s_sid, int32_t d_sid) {
  return ktvm_run_dpda(rt, n, DPDA_COERCE, s_sid, d_sid, n->ins[in_idx], n->outs[out_idx]);
}

static inline void ktvm_k_splice(KtvmRuntime *rt, KtvmNode *n, int32_t in_idx, int32_t out_idx) {
  ktvm_kernel_flush_unshift(rt, n, out_idx);
  ktvm_splice(rt, n->ins[in_idx], n->outs[out_idx]);
}

static inline void ktvm_k_close(KtvmRuntime *rt, KtvmNode *n, int32_t out_idx) {
  ktvm_kernel_flush_unshift(rt, n, out_idx);
  ktvm_bd_close(n->outs[out_idx]);
}

/* =========================================================================
 * 7. Hot-Burst Table Steppers (chunk_table, stack_table, fsm_table)
 * ========================================================================= */

static inline uint32_t ktvm_compress_bits(uint32_t val, int32_t width, uint32_t mask) {
  uint32_t out = 0;
  int32_t bit_pos = 0;
  for (int32_t i = 0; i < width; i++) {
    if ((mask >> i) & 1u) {
      if ((val >> i) & 1u) out |= (1u << bit_pos);
      bit_pos++;
    }
  }
  return out;
}

static inline uint32_t ktvm_load_u32_le(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

/*
 * The table steppers return: 0=stay/yield, 1=need_pull, 2=goto_short, 3=goto_exit(ks->last_exit), 4=fail.
 * Bytes of an entry: kind (0=stay, 1=exit, 2=short, 3=fail), next state or exit, two shift widths, two
 * output widths, two unused, two output words.
 */

/* 0 if `ch` holds `bits` bits, else what the stepper returns */
static inline int ktvm_table_await(KtvmRuntime *rt, KtvmChan *ch, int32_t bits) {
  if (ch->status == CHAN_FAILED) return 4;
  if (ch->len >= bits) return 0;
  return ch->status == CHAN_OPEN ? ktvm_pull(rt, ch) : 2;
}

/* Puts output `which` of entry `e` out through `out_idx`, which is `out`; 0 if that exceeds the quota. */
static inline int ktvm_table_emit(
  KtvmRuntime *rt, KtvmNode *n, const uint8_t *e, int which, KtvmChan *out, int32_t out_idx, int32_t mode
) {
  int32_t w = e[4 + which];
  if (w == 0) return 1;
  uint32_t bits = ktvm_load_u32_le(e + 8 + 4 * which);
  if (mode) ktvm_kernel_unshift_bits(rt, n, out_idx, bits, w);
  else ktvm_bd_push_bits(rt, out, bits, w);
  return !rt->error_code;
}

static inline uint32_t ktvm_table_input(const KtvmChan *ch, int32_t bits, int32_t mask) {
  uint32_t raw = ktvm_bd_peek_bits_at(ch, 0, bits);
  return mask >= 0 ? ktvm_compress_bits(raw, bits, (uint32_t)mask) : raw;
}

static int ktvm_exec_chunk_table_step(
  KtvmRuntime *rt, KtvmNode *n, const KtvmTableMeta *tm,
  int32_t reg_idx, int32_t in0, int32_t in1, int32_t out0, int32_t out1
) {
  KtvmKernelState *ks = (KtvmKernelState *)n->p1;
  KtvmChan *ch0 = n->ins[in0];
  KtvmChan *ch1 = (tm->num_in >= 2) ? n->ins[in1] : NULL;
  KtvmChan *o0 = (tm->num_out >= 1) ? n->outs[out0] : NULL;
  KtvmChan *o1 = (tm->num_out >= 2) ? n->outs[out1] : NULL;

  for (int burst = 0; burst < 64; burst++) {
    if (ch1 && ch1->status == CHAN_FAILED) return 4;
    int wait = ktvm_table_await(rt, ch0, tm->raw_bits0);
    if (!wait && ch1) wait = ktvm_table_await(rt, ch1, tm->raw_bits1);
    if (wait) return wait;
    uint32_t idx = (reg_idx >= 0) ? (uint32_t)ks->regs[reg_idx] : 0u;
    idx = (idx << tm->eff_bits0) | ktvm_table_input(ch0, tm->raw_bits0, tm->mask0);
    if (ch1) idx = (idx << tm->eff_bits1) | ktvm_table_input(ch1, tm->raw_bits1, tm->mask1);
    rt->table_lookups++;
    const uint8_t *e = tm->entries + ((size_t)idx << 4);
    if (e[0] == 2) return 2;
    if (e[0] == 3) return 4;

    ktvm_bd_shift_bits(ch0, e[2]);
    if (ch1) ktvm_bd_shift_bits(ch1, e[3]);
    if (o0 && !ktvm_table_emit(rt, n, e, 0, o0, out0, tm->out_mode0)) return 4;
    if (o1 && !ktvm_table_emit(rt, n, e, 1, o1, out1, tm->out_mode1)) return 4;

    if (e[0] == 1 || tm->kind == 2) {
      ks->last_exit = e[1];
      return 3;
    }
    if (reg_idx >= 0) ks->regs[reg_idx] = e[1];
    if (o0 && !tm->out_mode0 && o0->len >= 256) return 0;
  }
  return 0;
}

static int ktvm_exec_stack_table_step(
  KtvmRuntime *rt, KtvmNode *n, const KtvmTableMeta *tm,
  int32_t reg_idx, int32_t in0, int32_t stk_idx, int32_t out0
) {
  KtvmKernelState *ks = (KtvmKernelState *)n->p1;
  KtvmChan *ch0 = n->ins[in0];
  KtvmBitStack *st = ks->stacks[stk_idx];
  KtvmChan *o0 = n->outs[out0];

  for (int burst = 0; burst < 64; burst++) {
    int wait = ktvm_table_await(rt, ch0, tm->raw_bits0);
    if (wait) return wait;
    int32_t d = st->len_bits < tm->w_stack ? st->len_bits : tm->w_stack;
    uint32_t st_code = tm->mask0 == 1 ? (uint32_t)d : ((1u << d) - 1u) + ktvm_bs_peek_top(st, d);
    uint32_t idx = (reg_idx >= 0) ? (uint32_t)ks->regs[reg_idx] : 0u;
    idx = (idx << tm->raw_bits0) | ktvm_bd_peek_bits_at(ch0, 0, tm->raw_bits0);
    idx = idx * (uint32_t)tm->stack_stride + st_code;
    rt->table_lookups++;
    const uint8_t *e = tm->entries + ((size_t)idx << 4);
    if (e[0] == 2) return 2;
    if (e[0] == 3) return 4;

    /* The second shift width is that of the stack, and the first output goes there */
    ktvm_bd_shift_bits(ch0, e[2]);
    ktvm_bs_pop(st, e[3]);
    ktvm_bs_push(rt, st, ktvm_load_u32_le(e + 8), e[4]);
    if (rt->error_code || !ktvm_table_emit(rt, n, e, 1, o0, out0, tm->out_mode0)) return 4;
    if (e[0] == 1) {
      ks->last_exit = e[1];
      return 3;
    }
    if (reg_idx >= 0) ks->regs[reg_idx] = e[1];
    if (!tm->out_mode0 && o0->len >= 256) return 0;
  }
  return 0;
}

static int ktvm_exec_fsm_table_step(
  KtvmRuntime *rt, KtvmNode *n, const KtvmTableMeta *tm,
  int32_t in0, int32_t out0, int32_t out1
) {
  return ktvm_exec_chunk_table_step(rt, n, tm, -1, in0, 0, out0, out1);
}

/* =========================================================================
 * 8. kTVM Node Steppers
 * ========================================================================= */

/* Ends `n` by letting `dst` continue with all that `src` holds and still gets. */
static int ktvm_forward(KtvmRuntime *rt, KtvmNode *n, KtvmChan *src, KtvmChan *dst) {
  ktvm_retire_node(rt, n);
  ktvm_splice(rt, src, dst);
  return STEP_OK;
}

static int ktvm_step_coerce(KtvmRuntime *rt, KtvmNode *n) {
  KtvmChan *src = n->ins[0];
  KtvmChan *dst = n->outs[0];
  if (n->a0 == n->a1 && src->status != CHAN_FAILED) return ktvm_forward(rt, n, src, dst);
  int res = ktvm_run_dpda(rt, n, DPDA_COERCE, n->a0, n->a1, src, dst);
  if (res == 1) return STEP_NEED_PULL;
  if (res == 2) return ktvm_k_fail(rt, n);
  ktvm_bd_close(dst);
  return ktvm_k_retire(rt, n);
}

static int ktvm_step_wrap(KtvmRuntime *rt, KtvmNode *n) {
  KtvmChan *dst = n->outs[0];
  if (!ktvm_bd_push_tag(rt, dst, dst->prod_schema, n->a0)) return ktvm_k_fail(rt, n);
  return ktvm_forward(rt, n, n->ins[0], dst);
}

/*
 * Reads the next choice of `ch` into `*edge` without taking it.
 * Returns: 0 = done, 1 = needs more of `ch`, 2 = there is no valid choice.
 */
static int ktvm_peek_choice(KtvmRuntime *rt, KtvmChan *ch, const KtvmSchemaEdge **edge) {
  const KtvmSchemaNode *sn = &KTVM_SCHEMA_NODES[ch->cons_schema];
  if (ch->status == CHAN_FAILED || sn->kind != 1) return 2;
  if (ch->len < sn->width) return ch->status == CHAN_OPEN ? ktvm_pull(rt, ch) : 2;
  *edge = ktvm_bd_peek_tag(ch, sn);
  return *edge ? 0 : 2;
}

static int ktvm_step_match(KtvmRuntime *rt, KtvmNode *n) {
  KtvmChan *src = n->ins[0];
  const KtvmSchemaEdge *edge;
  int res = ktvm_peek_choice(rt, src, &edge);
  if (res == 1) return STEP_NEED_PULL;
  if (res == 2 || edge->tag_id != n->a0) return ktvm_k_fail(rt, n);
  ktvm_bd_shift_bits(src, KTVM_SCHEMA_NODES[src->cons_schema].width);
  src->cons_schema = edge->target_id;
  return ktvm_forward(rt, n, src, n->outs[0]);
}

/* Whether `demux` takes apart, unread, what `mux` puts together into `ch` */
static int ktvm_can_fuse(const KtvmNode *mux, const KtvmNode *demux, const KtvmChan *ch) {
  return mux->a1 == 0 && demux->a1 == 0 && ch->len == 0 && ch->aligned &&
    mux->scope == demux->scope && mux->in_count == demux->out_count &&
    mux->a0 == demux->a0 && ch->cons_schema == mux->a0;
}

/* O(1) same-scope MUX -> DEMUX bundle fusion! */
static int ktvm_fuse(KtvmRuntime *rt, KtvmNode *mux, KtvmNode *demux, KtvmChan *ch) {
  rt->mux_demux_fusions++;
  ktvm_retire_node(rt, mux);
  ktvm_retire_node(rt, demux);
  ktvm_bd_release(rt, ch);
  for (int32_t i = 0; i < mux->in_count; i++) ktvm_splice(rt, mux->ins[i], demux->outs[i]);
  return STEP_OK;
}

static int ktvm_step_demux(KtvmRuntime *rt, KtvmNode *n) {
  KtvmChan *src = n->ins[0];
  if (src->status == CHAN_FAILED) return ktvm_k_fail(rt, n);
  KtvmNode *mux = src->producer;
  if (mux && mux->kind == NK_MUX && !n->dpda && ktvm_can_fuse(mux, n, src)) return ktvm_fuse(rt, mux, n, src);
  const KtvmSchemaEdge *ep = &KTVM_SCHEMA_EDGES[KTVM_SCHEMA_NODES[n->a0].edges_off];
  for (; n->a1 < n->out_count; n->a1++) {
    KtvmChan *out_ch = n->outs[n->a1];
    int32_t sid = ep[n->a1].target_id;
    if (n->a1 == n->out_count - 1) {
      src->cons_schema = sid;
      return ktvm_forward(rt, n, src, out_ch);
    }
    int res = ktvm_run_dpda(rt, n, DPDA_COPY, sid, 0, src, out_ch);
    if (res == 1) return STEP_NEED_PULL;
    if (res == 2) return ktvm_k_fail(rt, n);
    ktvm_bd_close(out_ch);
  }
  return ktvm_k_retire(rt, n);
}

static int ktvm_step_mux(KtvmRuntime *rt, KtvmNode *n) {
  KtvmChan *dst = n->outs[0];
  KtvmNode *demux = dst->consumer;
  /* Zero-copy strict symmetric MUX -> DEMUX fusion:
   * Settle non-tail inputs 0..in_count-2 in-place (preventing O(N^1.585) lazy thunk
   * buildup), then splice all fields in O(1) without DPDA bit-copying! */
  if (demux && demux->kind == NK_DEMUX && ktvm_can_fuse(n, demux, dst) &&
      (n->in_count == 0 || demux->outs[0]->len == 0)) {
    for (int32_t i = 0; i < n->in_count - 1; i++) {
      if (n->ins[i]->status == CHAN_OPEN) return ktvm_pull(rt, n->ins[i]);
      if (n->ins[i]->status == CHAN_FAILED) return ktvm_k_fail(rt, n);
    }
    return ktvm_fuse(rt, n, demux, dst);
  }
  for (; n->a1 < n->in_count; n->a1++) {
    KtvmChan *in_ch = n->ins[n->a1];
    if (in_ch->status == CHAN_FAILED) return ktvm_k_fail(rt, n);
    if (n->a1 == n->in_count - 1) return ktvm_forward(rt, n, in_ch, dst);
    ktvm_bd_move_bits(rt, dst, in_ch, in_ch->len);
    if (in_ch->status == CHAN_OPEN) return ktvm_pull(rt, in_ch);
    ktvm_bd_release(rt, in_ch);
  }
  ktvm_bd_close(dst);
  return ktvm_k_retire(rt, n);
}

static int ktvm_step_tee(KtvmRuntime *rt, KtvmNode *n) {
  KtvmChan *src = n->ins[0];
  int32_t alive_cnt = 0;
  KtvmChan *last_alive = NULL;
  for (int32_t i = 0; i < n->out_count; i++) {
    if (n->outs[i]->status == CHAN_OPEN) {
      alive_cnt++;
      last_alive = n->outs[i];
    }
  }
  if (alive_cnt == 0) return ktvm_k_retire(rt, n);
  if (alive_cnt == 1) return ktvm_forward(rt, n, src, last_alive);
  if (src->status == CHAN_FAILED) return ktvm_k_fail(rt, n);
  while (src->len > 0) {
    int32_t chunk = ktvm_chunk(src->len);
    uint32_t bits = ktvm_bd_shift_bits(src, chunk);
    for (int32_t i = 0; i < n->out_count; i++) {
      if (n->outs[i]->status == CHAN_OPEN) ktvm_bd_push_small(rt, n->outs[i], bits, chunk);
      if (rt->error_code) return STEP_OK;
    }
  }
  if (src->status == CHAN_OPEN) return ktvm_pull(rt, src);
  for (int32_t i = 0; i < n->out_count; i++) ktvm_bd_close(n->outs[i]);
  return ktvm_k_retire(rt, n);
}

static int ktvm_step_drain(KtvmRuntime *rt, KtvmNode *n) {
  KtvmBarrier *bar = (KtvmBarrier *)n->p1;
  int res = ktvm_run_dpda(rt, n, DPDA_SKIP, n->a0, 0, n->ins[0], NULL);
  if (res == 1) return STEP_NEED_PULL;
  if (bar) {
    if (res == 2) bar->failed = 1;
    bar->pending--;
    if (bar->pending == 0) bar->settled = 1;
  }
  return ktvm_k_retire(rt, n);
}

static int ktvm_step_gate(KtvmRuntime *rt, KtvmNode *n) {
  KtvmBarrier *bar = (KtvmBarrier *)n->p0;
  if (bar->failed) return ktvm_k_fail(rt, n);
  if (!bar->settled && bar->first_drain) {
    rt->need_step_node = bar->first_drain;
    return STEP_NEED_NODE;
  }
  bar->settled = 1;
  return ktvm_forward(rt, n, n->ins[0], n->outs[0]);
}

static int ktvm_step_switch(KtvmRuntime *rt, KtvmNode *n) {
  const KtvmSwitchDesc *desc = (const KtvmSwitchDesc *)n->p0;
  KtvmChan **insp = (KtvmChan **)n->p1;
  int32_t tags[32]; /* of the inputs that an arm tests */

  for (int32_t j = 0; j < desc->num_inspect; j++) {
    if (!(desc->tested_mask & (1u << (uint32_t)j))) continue;
    const KtvmSchemaEdge *edge;
    int res = ktvm_peek_choice(rt, insp[j], &edge);
    if (res == 1) return STEP_NEED_PULL;
    if (res == 2) return ktvm_k_fail(rt, n);
    tags[j] = edge->tag_id;
  }

  KtvmBlockFn chosen = desc->default_fn;
  for (int32_t a = 0; a < desc->num_arms; a++) {
    const int32_t *patterns = desc->arms[a].patterns;
    int32_t j = 0;
    while (j < desc->num_inspect && (patterns[j] < 0 || patterns[j] == tags[j])) j++;
    if (j == desc->num_inspect) {
      chosen = desc->arms[a].fn;
      break;
    }
  }
  if (!chosen) return ktvm_k_fail(rt, n);

  KtvmScope *sc = n->scope;
  ktvm_retire_node(rt, n);
  chosen(rt, sc, (void **)n->p2);
  return STEP_OK;
}

static int ktvm_step_tap(KtvmRuntime *rt, KtvmNode *n) {
  KtvmChan *orig = (KtvmChan *)n->p0;
  KtvmChan *rep = (KtvmChan *)n->p1;
  KtvmChan *dst = n->outs[0];

  if (n->a0 == rep->len) {
    if (orig->status == CHAN_FAILED) return ktvm_k_fail(rt, n);
    if (orig->len == 0) {
      if (orig->status == CHAN_OPEN) return ktvm_pull(rt, orig);
      ktvm_bd_close(dst);
      return ktvm_k_retire(rt, n);
    }
    ktvm_bd_move_bits(rt, rep, orig, orig->len);
  }
  ktvm_bd_copy_from(rt, dst, rep, n->a0);
  n->a0 = rep->len;
  return STEP_OK;
}

/* Replaces `n` by the nodes that `fn` makes for its inputs and outputs. */
static void ktvm_expand_node(KtvmRuntime *rt, KtvmNode *n, KtvmBlockFn fn) {
  void *stack_env[32];
  int32_t total = n->in_count + n->out_count;
  void **env = total <= 32 ? stack_env : (void **)ktvm_alloc(rt, (size_t)total * sizeof(void *));
  if (!env) return;
  for (int32_t i = 0; i < n->in_count; i++) env[i] = n->ins[i];
  for (int32_t i = 0; i < n->out_count; i++) env[n->in_count + i] = n->outs[i];
  KtvmScope *sc = n->scope;
  ktvm_retire_node(rt, n);
  fn(rt, sc, env);
  if (env != stack_env) ktvm_free(rt, env);
}

static int ktvm_fail_spec(KtvmRuntime *rt, KtvmNode *n) {
  for (int32_t i = 0; i < n->in_count; i++) ktvm_spec_release_rep(rt, n, i);
  return ktvm_k_fail(rt, n);
}

static int ktvm_start_spec_branch(KtvmRuntime *rt, KtvmNode *n, int32_t b_idx) {
  const KtvmSpecDesc *desc = (const KtvmSpecDesc *)n->p0;
  KtvmChan **reps = (KtvmChan **)n->p1;
  int32_t in_cnt = n->in_count, out_cnt = n->out_count;

  /* Last-branch O(1) tail splice! */
  if (b_idx == desc->num_branches - 1) {
    rt->spec_tail_splices++;
    for (int32_t i = 0; i < in_cnt; i++) {
      ktvm_bd_unshift_from_deque(rt, n->ins[i], reps[i]);
      ktvm_spec_release_rep(rt, n, i);
    }
    ktvm_expand_node(rt, n, desc->branch_fns[b_idx]);
    return STEP_OK;
  }

  KtvmScope *br_sc = ktvm_scope_create(rt, n->scope);
  KtvmSpecActive *ac = (KtvmSpecActive *)ktvm_alloc(rt, sizeof(KtvmSpecActive) + (size_t)(2 * in_cnt + out_cnt) * sizeof(void *));
  void **env = (void **)(ac + 1);
  ac->scope = br_sc;
  ac->branch_idx = b_idx;
  ac->staged = env + in_cnt;
  ac->taps = (KtvmNode **)(ac->staged + out_cnt);
  for (int32_t i = 0; i < in_cnt; i++) {
    env[i] = ktvm_chan_alloc(rt, br_sc, n->ins[i]->cons_schema);
    KtvmNode *tap = ktvm_node_alloc(rt, br_sc, NK_TAP, 0, 1);
    tap->p0 = n->ins[i];
    tap->p1 = reps[i];
    ktvm_node_set_out(tap, 0, (KtvmChan *)env[i]);
    tap->pin_count++;
    ac->taps[i] = tap;
  }
  for (int32_t i = 0; i < out_cnt; i++) {
    KtvmChan *staged = ktvm_chan_alloc(rt, br_sc, n->outs[i]->prod_schema);
    ktvm_chan_pin(staged);
    ac->staged[i] = staged;
  }
  n->p2 = ac;
  desc->branch_fns[b_idx](rt, br_sc, env);
  return STEP_OK;
}

static void ktvm_end_spec_branch(KtvmRuntime *rt, KtvmNode *n) {
  ktvm_scope_destroy(rt, ((KtvmSpecActive *)n->p2)->scope);
  ktvm_spec_free_active(rt, n);
}

static int ktvm_commit_spec(KtvmRuntime *rt, KtvmNode *n) {
  KtvmSpecActive *ac = (KtvmSpecActive *)n->p2;
  KtvmScope *parent_sc = n->scope;
  ktvm_retire_node(rt, n);
  for (int32_t i = 0; i < n->in_count; i++) {
    KtvmNode *tap = ac->taps[i];
    if (tap->retired) {
      ktvm_bd_release(rt, n->ins[i]);
    } else {
      ktvm_bd_copy_from(rt, tap->outs[0], (KtvmChan *)tap->p1, tap->a0);
      ktvm_forward(rt, tap, n->ins[i], tap->outs[0]);
    }
    ktvm_spec_release_rep(rt, n, i);
  }
  for (int32_t i = 0; i < n->out_count; i++) {
    KtvmChan *staged = (KtvmChan *)ac->staged[i];
    ktvm_scope_unlink_chan(staged);
    ktvm_splice(rt, staged, n->outs[i]);
  }
  while (ac->scope->first_child) {
    KtvmScope *child = ac->scope->first_child;
    ktvm_scope_detach(child);
    ktvm_scope_attach(child, parent_sc);
  }
  ktvm_end_spec_branch(rt, n);
  return STEP_OK;
}

static int ktvm_step_spec(KtvmRuntime *rt, KtvmNode *n) {
  KtvmSpecActive *ac = (KtvmSpecActive *)n->p2;
  if (!ac) {
    if (((const KtvmSpecDesc *)n->p0)->num_branches == 0) return ktvm_fail_spec(rt, n);
    return ktvm_start_spec_branch(rt, n, 0);
  }

  /* Rule 1: Upstream input failure aborts immediately without trying next branch */
  for (int32_t i = 0; i < n->in_count; i++) {
    if (n->ins[i]->status == CHAN_FAILED) {
      rt->spec_upstream_aborts++;
      ktvm_end_spec_branch(rt, n);
      return ktvm_fail_spec(rt, n);
    }
  }

  /* Rule 2: Local branch failure -> rollback & advance to next branch (the last one is never active) */
  KtvmChan *first_open = NULL;
  for (int32_t i = 0; i < n->out_count; i++) {
    KtvmChan *staged = (KtvmChan *)ac->staged[i];
    if (staged->status == CHAN_FAILED) {
      int32_t next_b = ac->branch_idx + 1;
      rt->spec_rollbacks++;
      ktvm_end_spec_branch(rt, n);
      return ktvm_start_spec_branch(rt, n, next_b);
    }
    if (staged->status == CHAN_OPEN && !first_open) first_open = staged;
  }

  /* Rule 3: All staged outputs CLOSED -> commit & splice! */
  return first_open ? ktvm_pull(rt, first_open) : ktvm_commit_spec(rt, n);
}

static int ktvm_step_spawn(KtvmRuntime *rt, KtvmNode *n) {
  KtvmToken *after_tok = (KtvmToken *)n->p1;
  if (after_tok && !after_tok->settled) {
    for (int32_t i = 0; i < after_tok->out_count; i++) {
      if (after_tok->outs[i]->status == CHAN_OPEN) return ktvm_pull(rt, after_tok->outs[i]);
    }
    ktvm_token_settle(rt, after_tok);
    rt->after_settlements++;
  }
  ktvm_expand_node(rt, n, (KtvmBlockFn)n->p0);
  return STEP_OK;
}

static inline int ktvm_step_node(KtvmRuntime *rt, KtvmNode *n) {
  if (ktvm_quota_tick_step(rt)) return STEP_OK;
  switch (n->kind) {
    case NK_SPLICE:     return ktvm_forward(rt, n, n->ins[0], n->outs[0]);
    case NK_COERCE:     return ktvm_step_coerce(rt, n);
    case NK_WRAP:       return ktvm_step_wrap(rt, n);
    case NK_MATCH:      return ktvm_step_match(rt, n);
    case NK_DEMUX:      return ktvm_step_demux(rt, n);
    case NK_MUX:        return ktvm_step_mux(rt, n);
    case NK_TEE:        return ktvm_step_tee(rt, n);
    case NK_DRAIN:      return ktvm_step_drain(rt, n);
    case NK_GATE:       return ktvm_step_gate(rt, n);
    case NK_SWITCH:     return ktvm_step_switch(rt, n);
    case NK_SPEC:       return ktvm_step_spec(rt, n);
    case NK_TAP:        return ktvm_step_tap(rt, n);
    case NK_SPAWN:      return ktvm_step_spawn(rt, n);
    case NK_KERNEL:     return ((KtvmKernelFn)n->p0)(rt, n);
    default: return STEP_OK;
  }
}

/* =========================================================================
 * 9. Strictly Iterative Demand-Driven Pull Scheduler
 * ========================================================================= */

/* Room for one more item after `len` items of `size` bytes in the growing array `items` */
static inline void *ktvm_grow_array(void *items, int32_t len, int32_t *cap, size_t size) {
  if (len < *cap) return items;
  *cap = *cap ? *cap << 1 : 256;
  return realloc(items, (size_t)*cap * size);
}

static inline void ktvm_dstack_push(KtvmRuntime *rt, KtvmChan *ch, KtvmNode *n) {
  if (__builtin_expect(rt->dstack_len == rt->dstack_cap, 0)) {
    rt->dstack = (KtvmDFrame *)ktvm_grow_array(rt->dstack, rt->dstack_len, &rt->dstack_cap, sizeof(KtvmDFrame));
  }
  rt->dstack[rt->dstack_len++] = (KtvmDFrame){ ch, n };
  if (ch) ktvm_chan_pin(ch);
  else n->pin_count++;
}

/* Lets the producer of `ch` run until there is more in `ch`. */
static inline void ktvm_dstack_pull(KtvmRuntime *rt, KtvmChan *ch) {
  if (ch->status == CHAN_OPEN && !ch->producer) rt->error_code = KTVM_ERR_DEADLOCK;
  else ktvm_dstack_push(rt, ch, NULL);
}

static inline void ktvm_dstack_pop(KtvmRuntime *rt) {
  KtvmDFrame f = rt->dstack[--rt->dstack_len];
  if (f.chan) ktvm_chan_unpin(rt, f.chan);
  else ktvm_node_unpin(rt, f.node);
}

KTVM_NOINLINE static void ktvm_drive_to_completion(KtvmRuntime *rt, KtvmChan *root_out) {
  while (!rt->error_code && root_out->status == CHAN_OPEN) {
    ktvm_dstack_pull(rt, root_out);
    while (!rt->error_code && rt->dstack_len > 0) {
      if (__builtin_expect(rt->dead_pending >= 32, 0)) ktvm_flush_dead(rt);

      KtvmDFrame top = rt->dstack[rt->dstack_len - 1];
      KtvmChan *ch = top.chan;
      KtvmNode *target = top.node;
      if (ch) target = ch->status == CHAN_OPEN ? ch->producer : NULL;
      if (!target || target->retired) {
        ktvm_dstack_pop(rt);
        continue;
      }

      int outcome = ktvm_step_node(rt, target);
      if (rt->error_code) return;
      if (outcome == STEP_NEED_PULL) ktvm_dstack_pull(rt, rt->need_pull);
      else if (outcome == STEP_NEED_NODE) ktvm_dstack_push(rt, NULL, rt->need_step_node);
      else if (outcome == STEP_YIELDED || (ch && ch->len > 0 && rt->dstack_len > 1)) ktvm_dstack_pop(rt);
    }
  }
  ktvm_flush_dead(rt);
}

/* =========================================================================
 * 10. Wire Framing, Bulk Byte I/O & General Native k-wire Header Verifier
 * ========================================================================= */

/* Bit reader over raw bytes; `end` is the position after the last bit */
typedef struct {
  const uint8_t *bytes;
  int32_t end;
  int32_t pos;
} KtvmBitReader;

static inline int ktvm_br_read(KtvmBitReader *br, int32_t w, uint32_t *out) {
  if (br->pos + w > br->end) return 0;
  uint64_t bytes = 0;
  int32_t end = br->pos + w;
  int32_t end_byte = (end + 7) >> 3;
  for (int32_t i = br->pos >> 3; i < end_byte; i++) bytes = (bytes << 8) | br->bytes[i];
  *out = (uint32_t)(bytes >> ((end_byte << 3) - end)) & ktvm_mask32(w);
  br->pos = end;
  return 1;
}

/* Reads up to 24 bits; returns how many. */
static inline int32_t ktvm_br_read_chunk(KtvmBitReader *br, uint32_t *out) {
  int32_t w = br->end - br->pos < 24 ? br->end - br->pos : 24;
  ktvm_br_read(br, w, out);
  return w;
}

static void ktvm_bd_load_bytes_at(KtvmRuntime *rt, KtvmChan *ch, const uint8_t *bytes, int32_t bit_off, int32_t total_bits) {
  if (!ktvm_bd_reserve(rt, ch, total_bits)) return;
  KtvmBitReader br = { bytes, bit_off + total_bits, bit_off };
  while (br.pos < br.end) {
    uint32_t bits;
    int32_t w = ktvm_br_read_chunk(&br, &bits);
    ktvm_bd_push_small(rt, ch, bits, w);
  }
}

/* Moves all bits of `ch` to `rt->out_buf`; returns the number of bytes. */
static int32_t ktvm_bd_store_padded_bytes(KtvmRuntime *rt, KtvmChan *ch) {
  int32_t n_bytes = (ch->len + 7) >> 3;
  if ((size_t)n_bytes > rt->out_cap) {
    size_t nc = rt->out_cap ? rt->out_cap : 65536u;
    while (nc < (size_t)n_bytes) nc <<= 1;
    uint8_t *nb = (uint8_t *)realloc(rt->out_buf, nc);
    if (!nb) return KTVM_ERR_OUT_CAP;
    rt->out_buf = nb;
    rt->out_cap = nc;
  }
  uint8_t *out = rt->out_buf;
  while (ch->len >= 8) *out++ = (uint8_t)ktvm_bd_shift_bits(ch, 8);
  if (ch->len > 0) {
    int32_t rem = ch->len;
    *out = (uint8_t)(ktvm_bd_shift_bits(ch, rem) << (8 - rem));
  }
  return n_bytes;
}

static inline int ktvm_matches_prefix(const uint8_t *wire, size_t wire_len, const uint8_t *hdr, int32_t hdr_bits) {
  if ((int64_t)wire_len * 8 < (int64_t)hdr_bits) return 0;
  int32_t full = hdr_bits >> 3;
  int32_t rem = hdr_bits & 7;
  if (memcmp(wire, hdr, (size_t)full) != 0) return 0;
  return rem == 0 || ((wire[full] ^ hdr[full]) >> (8 - rem)) == 0;
}

/* Bits of the header among `num` known ones that `wire` starts with; 0 if there is none. */
static int32_t ktvm_find_header(const KtvmHeaderPreset *known, int32_t num, const uint8_t *wire, size_t wire_len) {
  for (int32_t i = 0; i < num; i++) {
    if (ktvm_matches_prefix(wire, wire_len, known[i].bytes, known[i].bit_len)) return known[i].bit_len;
  }
  return 0;
}

/* The six kinds of characters: a fixed part, and a choice with its own payload widths and the bits after it */
static const struct {
  uint8_t fixed_bits;
  uint8_t choice_bits;
  uint8_t num_choices;
  uint8_t rest_bits[8];
} KTVM_CHAR_KINDS[6] = {
  {  7, 0, 1, { 0 } },                              /* ascii */
  {  0, 3, 8, { 11, 15, 15, 11, 8, 9, 9, 9 } },     /* bmp_common: hi (tag + payload), lo (8 bits) */
  {  0, 2, 3, { 12, 11, 8 } },                      /* bmp_private_use: hi (tag + payload), lo (8 bits) */
  { 11, 0, 1, { 0 } },                              /* plane0 */
  { 16, 0, 1, { 0 } },                              /* supplementary_plane1 */
  { 16, 2, 4, { 1, 2, 3, 0 } }                      /* supplementary_planes2_16: lo, mid (8 bits each), plane */
};

/* Skip one Unicode string (`CORE_PATTERN_PROPERTY_LIST` state 7) */
static int ktvm_br_skip_kstring(KtvmBitReader *br) {
  uint32_t nil, kind, choice, bits;
  for (;;) {
    if (!ktvm_br_read(br, 1, &nil)) return 0;
    if (nil) return 1;
    if (!ktvm_br_read(br, 3, &kind) || kind >= 6) return 0;
    if (!ktvm_br_read(br, KTVM_CHAR_KINDS[kind].fixed_bits, &bits)) return 0;
    if (!ktvm_br_read(br, KTVM_CHAR_KINDS[kind].choice_bits, &choice)) return 0;
    if (choice >= KTVM_CHAR_KINDS[kind].num_choices) return 0;
    if (!ktvm_br_read(br, KTVM_CHAR_KINDS[kind].rest_bits[choice], &bits)) return 0;
  }
}

typedef struct {
  int32_t label_off;
  int32_t label_bits;
  int32_t target;
} KtvmParsedEdge;

typedef struct {
  int32_t kind; /* 0=prod, 1=union, -1=any */
  int32_t edge_off;
  int32_t num_edges;
} KtvmParsedNode;

typedef struct {
  KtvmParsedNode *nodes;
  KtvmParsedEdge *edges;
  int32_t num_nodes, node_cap;
  int32_t num_edges, edge_cap;
} KtvmParsedPattern;

/* Reads a label and a target: bits[] LSB-first natural index (0=00, 1=01, _=10) */
static int ktvm_parse_edge(KtvmBitReader *br, KtvmParsedEdge *edge) {
  edge->label_off = br->pos;
  if (!ktvm_br_skip_kstring(br)) return 0;
  edge->label_bits = br->pos - edge->label_off;
  edge->target = 0;
  for (int32_t shift = 0; ; shift++) {
    uint32_t v;
    if (!ktvm_br_read(br, 2, &v) || v >= 3) return 0;
    if (v == 2) return 1;
    if (shift < 30) edge->target |= (int32_t)(v << shift);
  }
}

/* Reads the nodes of a k-wire pattern header; 0 if it is malformed. */
static int ktvm_parse_pattern(KtvmBitReader *br, KtvmParsedPattern *pat) {
  static const int8_t kinds[5] = { -1, 0, 1, 0, 1 };
  uint32_t nil, v;
  for (;;) {
    if (!ktvm_br_read(br, 1, &nil)) return 0;
    if (nil) return pat->num_nodes > 0;
    if (!ktvm_br_read(br, 3, &v) || v >= 5) return 0;
    KtvmParsedNode node = { kinds[v], pat->num_edges, 0 };
    while (node.kind >= 0) {
      if (!ktvm_br_read(br, 1, &nil)) return 0;
      if (nil) break;
      pat->edges = (KtvmParsedEdge *)ktvm_grow_array(pat->edges, pat->num_edges, &pat->edge_cap, sizeof(KtvmParsedEdge));
      if (!ktvm_parse_edge(br, &pat->edges[pat->num_edges++])) return 0;
      node.num_edges++;
    }
    pat->nodes = (KtvmParsedNode *)ktvm_grow_array(pat->nodes, pat->num_nodes, &pat->node_cap, sizeof(KtvmParsedNode));
    pat->nodes[pat->num_nodes++] = node;
  }
}

static int ktvm_label_matches(const uint8_t *wire, const KtvmParsedEdge *edge, int32_t tag_id) {
  const KtvmTagWire *tag = &KTVM_TAG_WIRES[tag_id];
  if (edge->label_bits != tag->bit_len) return 0;
  KtvmBitReader ra = { wire, edge->label_off + edge->label_bits, edge->label_off };
  KtvmBitReader rb = { tag->bytes, tag->bit_len, 0 };
  while (rb.pos < rb.end) {
    uint32_t va, vb;
    ktvm_br_read_chunk(&ra, &va);
    ktvm_br_read_chunk(&rb, &vb);
    if (va != vb) return 0;
  }
  return 1;
}

typedef struct {
  int32_t parsed;
  int32_t schema;
} KtvmNodePair;

/* Coinductive bisimulation equivalence check of `pat` against KTVM_IN_SCHEMA_ID, with the edges in the same order */
static int ktvm_pattern_matches(const uint8_t *wire, const KtvmParsedPattern *pat) {
  size_t S = (size_t)KTVM_NUM_SCHEMA_NODES;
  uint8_t *visited = (uint8_t *)calloc((size_t)pat->num_nodes * S, 1);
  int32_t cap = 0, len = 1;
  KtvmNodePair *queue = (KtvmNodePair *)ktvm_grow_array(NULL, 0, &cap, sizeof(KtvmNodePair));
  queue[0] = (KtvmNodePair){ 0, KTVM_IN_SCHEMA_ID };
  visited[KTVM_IN_SCHEMA_ID] = 1;
  int equiv = 1;
  while (equiv && len > 0) {
    KtvmNodePair pair = queue[--len];
    const KtvmParsedNode *pnode = &pat->nodes[pair.parsed];
    const KtvmSchemaNode *snode = &KTVM_SCHEMA_NODES[pair.schema];
    equiv = pnode->kind == snode->kind && pnode->num_edges == snode->num_edges;
    for (int32_t i = 0; equiv && i < pnode->num_edges; i++) {
      const KtvmParsedEdge *pe = &pat->edges[pnode->edge_off + i];
      const KtvmSchemaEdge *se = &KTVM_SCHEMA_EDGES[snode->edges_off + i];
      equiv = pe->target < pat->num_nodes && ktvm_label_matches(wire, pe, se->tag_id);
      if (!equiv) break;
      uint8_t *seen = &visited[(size_t)pe->target * S + (size_t)se->target_id];
      if (*seen) continue;
      *seen = 1;
      queue = (KtvmNodePair *)ktvm_grow_array(queue, len, &cap, sizeof(KtvmNodePair));
      queue[len++] = (KtvmNodePair){ pe->target, se->target_id };
    }
  }
  free(visited);
  free(queue);
  return equiv;
}

/*
 * Parse arbitrary k-wire header prefix and prove coinductive equivalence +
 * identical edge ordering against `KTVM_IN_SCHEMA_ID`.
 * Returns `headerBitLen > 0` on match, `KTVM_ERR_SCHEMA` on incompatible schema,
 * or `KTVM_ERR_MALFORMED` on corrupt header.
 */
static int32_t ktvm_parse_and_verify_header(KtvmRuntime *rt, const uint8_t *wire, size_t wire_len) {
  /* 1. Fast path: compile-time accepted headers (canonical + original inputPattern) */
  int32_t bits = ktvm_find_header(KTVM_ACCEPTED_IN_HEADERS, KTVM_NUM_ACCEPTED_IN_HEADERS, wire, wire_len);
  /* 2. Runtime verified-header cache */
  if (bits == 0) bits = ktvm_find_header(rt->hdr_cache, rt->hdr_cache_len, wire, wire_len);
  if (bits > 0) return bits;

  /* 3. General iterative k-wire pattern header parser */
  KtvmBitReader br = { wire, (int32_t)(wire_len * 8u), 0 };
  KtvmParsedPattern pat = { 0 };
  int32_t status = KTVM_ERR_MALFORMED;
  if (ktvm_parse_pattern(&br, &pat)) status = ktvm_pattern_matches(wire, &pat) ? br.pos : KTVM_ERR_SCHEMA;
  free(pat.nodes);
  free(pat.edges);
  if (status < 0 || rt->hdr_cache_len == KTVM_HDR_CACHE_CAP) return status;

  /* Cache verified header prefix */
  size_t h_bytes = (size_t)((br.pos + 7) >> 3);
  uint8_t *copy = (uint8_t *)malloc(h_bytes);
  if (copy) {
    memcpy(copy, wire, h_bytes);
    rt->hdr_cache[rt->hdr_cache_len++] = (KtvmHeaderPreset){ copy, br.pos };
  }
  return status;
}

typedef struct {
  int64_t decode_ns;
  int64_t eval_ns;
  int64_t encode_ns;
} KtvmRunTiming;

static inline int64_t ktvm_now_ns(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

/* Reads the value that follows the header at `hdr_bits` into `root_in`. */
static int32_t ktvm_load_input(KtvmRuntime *rt, KtvmChan *root_in, const uint8_t *in_wire, size_t in_len, int32_t hdr_bits, int trusted) {
  int32_t payload_bits = (int32_t)(in_len * 8u) - hdr_bits;
  if (trusted && KTVM_IN_FIXED_BITS >= 0) {
    if (payload_bits < KTVM_IN_FIXED_BITS) return KTVM_ERR_MALFORMED;
    ktvm_bd_load_bytes_at(rt, root_in, in_wire, hdr_bits, KTVM_IN_FIXED_BITS);
    return rt->error_code;
  }
  KtvmChan *raw_ch = ktvm_chan_alloc(rt, NULL, KTVM_IN_SCHEMA_ID);
  ktvm_bd_load_bytes_at(rt, raw_ch, in_wire, hdr_bits, payload_bits);
  if (rt->error_code) return rt->error_code;

  KtvmDpda *dpda = ktvm_dpda_alloc(rt, DPDA_COPY, KTVM_IN_SCHEMA_ID, 0);
  int dres = ktvm_dpda_step_skip_copy(rt, raw_ch, root_in, dpda);
  ktvm_dpda_free(rt, dpda);
  if (dres != 0) return KTVM_ERR_MALFORMED;
  /* Only zero bits may fill the last byte */
  if (!trusted && (raw_ch->len >= 8 || ktvm_bd_shift_bits(raw_ch, raw_ch->len) != 0)) return KTVM_ERR_MALFORMED;
  ktvm_bd_release(rt, raw_ch);
  return KTVM_OK;
}

/* Runs the entry on `in_wire`; returns the length of the wire in `rt->out_buf`, or an error code. */
static int32_t ktvm_run_wire(KtvmRuntime *rt, const uint8_t *in_wire, size_t in_len, KtvmRunTiming *timing, int trusted) {
  int64_t t0 = timing ? ktvm_now_ns() : 0;
  ktvm_reset(rt);

  int32_t hdr_bits = ktvm_parse_and_verify_header(rt, in_wire, in_len);
  if (hdr_bits < 0) return hdr_bits;

  KtvmScope *root_sc = ktvm_scope_create(rt, NULL);
  KtvmChan *root_in = ktvm_chan_alloc(rt, root_sc, KTVM_IN_SCHEMA_ID);
  if (rt->error_code) return rt->error_code;
  int32_t status = ktvm_load_input(rt, root_in, in_wire, in_len, hdr_bits, trusted);
  if (status < 0) return status;
  ktvm_bd_close(root_in);

  KtvmChan *root_out = ktvm_chan_alloc(rt, NULL, KTVM_OUT_SCHEMA_ID);
  if (rt->error_code) return rt->error_code;

  int64_t t1 = timing ? ktvm_now_ns() : 0;
  ktvm_start_entry(rt, root_sc, root_in, root_out);
  ktvm_drive_to_completion(rt, root_out);
  if (rt->error_code) return rt->error_code;
  if (root_out->status == CHAN_FAILED) return KTVM_ERR_FAILED;
  int64_t t2 = timing ? ktvm_now_ns() : 0;

  KtvmChan *framed = ktvm_chan_alloc(rt, NULL, 0);
  ktvm_bd_load_bytes_at(rt, framed, KTVM_OUT_HDR_BYTES, 0, KTVM_OUT_HDR_BITS);
  ktvm_bd_move_bits(rt, framed, root_out, root_out->len);
  int32_t out_len = ktvm_bd_store_padded_bytes(rt, framed);
  if (timing) *timing = (KtvmRunTiming){ t1 - t0, t2 - t1, ktvm_now_ns() - t2 };
  return out_len;
}

/* =========================================================================
 * 11. CLI / Persistent `--server` / `--bench` Driver
 * ========================================================================= */

static int ktvm_report_error(int32_t code) {
  fprintf(stderr, "KTVM_ERROR code=%d\n", code);
  return code == KTVM_ERR_FAILED ? 1 : 2;
}

/* Answers requests from stdin, each a 4-byte big-endian length (highest bit: trusted) and a wire. */
static int ktvm_serve(KtvmRuntime *rt, int trusted) {
  const char *trace_env = getenv("K_TRACE");
  int trace = (trace_env && trace_env[0] == '1');
  uint8_t *in_buf = NULL;
  size_t in_cap = 0;
  int exit_code = 0;

  for (;;) {
    uint8_t hdr4[4];
    int64_t t_req0 = trace ? ktvm_now_ns() : 0;
    if (fread(hdr4, 1, 4, stdin) < 4) break;
    int req_trusted = trusted || hdr4[0] >= 0x80;
    size_t in_len = ((size_t)(hdr4[0] & 0x7f) << 24) | ((size_t)hdr4[1] << 16) | ((size_t)hdr4[2] << 8) | hdr4[3];
    if (in_len > in_cap) {
      in_cap = in_len + 4096u;
      in_buf = (uint8_t *)realloc(in_buf, in_cap);
    }
    if (fread(in_buf, 1, in_len, stdin) < in_len) break;
    int64_t t_ipc_in = trace ? ktvm_now_ns() : 0;

    KtvmRunTiming tm = { 0, 0, 0 };
    int32_t out_len = ktvm_run_wire(rt, in_buf, in_len, trace ? &tm : NULL, req_trusted);
    if (out_len < 0) {
      exit_code = ktvm_report_error(out_len);
      break;
    }

    int64_t t_w0 = trace ? ktvm_now_ns() : 0;
    for (int shift = 24; shift >= 0; shift -= 8) putchar((out_len >> shift) & 0xff);
    fwrite(rt->out_buf, 1, (size_t)out_len, stdout);
    fflush(stdout);
    if (trace) {
      int64_t t_w1 = ktvm_now_ns();
      fprintf(stderr,
        "K_TRACE_PHASES backend=ktvm-llvm ipc_read_ns=%lld decode_ns=%lld flat_in_ns=0 eval_ns=%lld flat_out_ns=0 encode_ns=%lld ipc_write_ns=%lld total_ns=%lld\n",
        (long long)(t_ipc_in - t_req0), (long long)tm.decode_ns, (long long)tm.eval_ns,
        (long long)tm.encode_ns, (long long)(t_w1 - t_w0), (long long)(t_w1 - t_req0));
    }
  }
  free(in_buf);
  return exit_code;
}

static uint8_t *ktvm_read_all_stdin(size_t *len_out) {
  size_t cap = 4096, len = 0;
  uint8_t *buf = (uint8_t *)malloc(cap);
  if (!buf) return NULL;
  for (;;) {
    if (len == cap) {
      cap <<= 1;
      buf = (uint8_t *)realloc(buf, cap);
      if (!buf) return NULL;
    }
    size_t r = fread(buf + len, 1, cap - len, stdin);
    len += r;
    if (r == 0) break;
  }
  *len_out = len;
  return buf;
}

static int ktvm_bench(KtvmRuntime *rt, const uint8_t *in_buf, size_t in_len, int trusted, int calls) {
  /* Warmup */
  int32_t chk = ktvm_run_wire(rt, in_buf, in_len, NULL, trusted);
  if (chk < 0) {
    ktvm_report_error(chk);
    return 2;
  }
  int64_t t0 = ktvm_now_ns();
  for (int c = 0; c < calls; c++) ktvm_run_wire(rt, in_buf, in_len, NULL, trusted);
  int64_t dt = ktvm_now_ns() - t0;
  fprintf(stderr, "K_KTVM_BENCH calls=%d total_ns=%lld per_call_ns=%.2f\n",
          calls, (long long)dt, (double)dt / (double)calls);
  return 0;
}

static int ktvm_run_once(KtvmRuntime *rt, const uint8_t *in_buf, size_t in_len, int trusted, int print_telemetry) {
  int32_t out_len = ktvm_run_wire(rt, in_buf, in_len, NULL, trusted);
  if (print_telemetry) {
    fprintf(stderr,
      "KTVM_TELEMETRY steps=%d peak_nodes=%d peak_bytes=%d table_lookups=%d splices=%d mux_demux_fusions=%d spec_rollbacks=%d spec_upstream_aborts=%d spec_tail_splices=%d after_settlements=%d\n",
      rt->steps, rt->peak_nodes, rt->peak_bytes, rt->table_lookups, rt->splices,
      rt->mux_demux_fusions, rt->spec_rollbacks, rt->spec_upstream_aborts,
      rt->spec_tail_splices, rt->after_settlements);
  }
  if (out_len < 0) return ktvm_report_error(out_len);
  fwrite(rt->out_buf, 1, (size_t)out_len, stdout);
  fflush(stdout);
  return 0;
}

int main(int argc, char **argv) {
  KtvmRuntime rt;
  ktvm_init(&rt);

  int server_mode = 0;
  int bench_calls = 0;
  int print_telemetry = 0;
  int trusted = 0;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--server") == 0) server_mode = 1;
    else if (strcmp(argv[i], "--trusted") == 0) trusted = 1;
    else if (strcmp(argv[i], "--telemetry") == 0) print_telemetry = 1;
    else if (strcmp(argv[i], "--bench") == 0 && i + 1 < argc) bench_calls = atoi(argv[++i]);
    else if (strcmp(argv[i], "--max-steps") == 0 && i + 1 < argc) rt.max_steps = atoi(argv[++i]);
    else if (strcmp(argv[i], "--max-nodes") == 0 && i + 1 < argc) rt.max_nodes = atoi(argv[++i]);
    else if (strcmp(argv[i], "--max-bytes") == 0 && i + 1 < argc) rt.max_bytes = atoi(argv[++i]);
  }

  int exit_code = 2;
  if (server_mode) {
    exit_code = ktvm_serve(&rt, trusted);
  } else {
    size_t in_len = 0;
    uint8_t *in_buf = ktvm_read_all_stdin(&in_len);
    if (in_buf && bench_calls > 0) exit_code = ktvm_bench(&rt, in_buf, in_len, trusted, bench_calls);
    else if (in_buf) exit_code = ktvm_run_once(&rt, in_buf, in_len, trusted, print_telemetry);
    free(in_buf);
  }
  ktvm_destroy(&rt);
  return exit_code;
}

#endif /* KTVM_RUNTIME_H */
