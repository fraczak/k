/*
 * UVM Standalone C11 Runtime (`uvm/runtime/uvm_runtime.h`).
 *
 * Targets both hosted POSIX (`clang -std=c11 -O3`) and freestanding WebAssembly
 * (`clang -std=c11 -O3 --target=wasm32 -ffreestanding -nostdlib`).
 *
 * Core representation (`UVal`, 64-bit word):
 *   - `00` (`0`)       : `UVAL_FAIL` (`0ULL`) or 8B-aligned `UHeapNode *` (refcounted)
 *   - `01` (`1`)       : `TAG_SPAN`  `(start31 << 33) | (end31 << 2) | 1` (unboxed input slice)
 *   - `10` (`2`)       : `TAG_PACKED` `(uintptr_t)UPackedSlice * | 2` (refcounted bit-slice)
 *   - `11` (`3`)       : `TAG_IMM`   `bits56_msb | (len6 << 2) | 3` (unboxed <= 56 wire bits)
 */

#ifndef UVM_RUNTIME_H
#define UVM_RUNTIME_H

#include <stddef.h>
#include <stdint.h>

#ifdef __wasm__
/* Freestanding wasm32 memory & string primitives (also satisfies implicit LLVM calls) */
void *memcpy(void *dst, const void *src, size_t n) {
  uint8_t *d = (uint8_t *)dst;
  const uint8_t *s = (const uint8_t *)src;
  while (n >= 8) {
    __builtin_memcpy(d, s, 8);
    d += 8;
    s += 8;
    n -= 8;
  }
  while (n--) *d++ = *s++;
  return dst;
}

void *memset(void *dst, int c, size_t n) {
  uint8_t *d = (uint8_t *)dst;
  uint8_t b = (uint8_t)c;
  uint64_t w = (uint64_t)b * 0x0101010101010101ULL;
  while (n >= 8) {
    __builtin_memcpy(d, &w, 8);
    d += 8;
    n -= 8;
  }
  while (n--) *d++ = b;
  return dst;
}

int memcmp(const void *a, const void *b, size_t n) {
  const uint8_t *pa = (const uint8_t *)a;
  const uint8_t *pb = (const uint8_t *)b;
  for (size_t i = 0; i < n; i++) {
    if (pa[i] != pb[i]) return (int)pa[i] - (int)pb[i];
  }
  return 0;
}

static inline void uvm_trap(const char *msg) {
  (void)msg;
  __builtin_trap();
}
#else
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static inline void uvm_trap(const char *msg) {
  fprintf(stderr, "uvm panic: %s\n", msg);
  exit(5);
}
#endif

/* =========================================================================
 * 1. Value Word (`UVal`), Object Headers, and Static Schema / Table Descriptors
 * ========================================================================= */

typedef uint64_t UVal;

#define UVAL_FAIL     0ULL
#define UTAG_HEAP     0ULL
#define UTAG_SPAN     1ULL
#define UTAG_PACKED   2ULL
#define UTAG_IMM      3ULL
#define UVAL_UNIT     3ULL /* TAG_IMM, len = 0 */
#define UVM_SPAN_MAX_BIT  0x7FFFFFFFu
#define UVM_SPAN_LAZY_END UVM_SPAN_MAX_BIT

#define UOBJ_TUPLE        0xFFFFu
#define UOBJ_PACKED_SLICE 0xFFFEu
#define UOBJ_PACKED_BUF   0xFFFDu
#define UOBJ_FUSED_FLAG   0x8000u
#ifdef UVM_LIVE_VALUES
#define UOBJ_FOREIGN      0xFFFCu
#endif

#define UREPR_IMM    0u
#define UREPR_PACKED 1u
#define UREPR_STRUCT 2u

typedef struct {
  uint32_t rc;
  uint16_t size_cls; /* pool index (0..UVM_NUM_POOLS-1), or 0xFFFF if oversized chunk */
  uint16_t tag;      /* UOBJ_TUPLE, UOBJ_PACKED_*, ord, or (ord | UOBJ_FUSED_FLAG) */
} UObjHeader;

typedef struct {
  UObjHeader hdr;
  uint32_t arity;
  uint32_t _pad;
  UVal fields[];
} UHeapNode;

#ifdef UVM_LIVE_VALUES
typedef struct {
  UObjHeader hdr;
  uint64_t lease;
  uint32_t type;
} UForeignNode;
#endif

typedef struct {
  UObjHeader hdr;
  uint32_t cap_bytes; /* usable payload bytes (excluding 16 trailing guard bytes) */
  uint32_t _pad;
  uint8_t data[];
} UPackedBuf;

typedef struct {
  UObjHeader hdr;
  UPackedBuf *buf;
  uint32_t start_bit;
  uint32_t end_bit;
} UPackedSlice;

typedef struct {
  int32_t tag_id;
  int32_t target;
} USchemaEdge;

typedef struct {
  uint8_t kind;          /* 0 = product, 1 = union, 2 = foreign in a live artifact */
  uint8_t repr;          /* UREPR_IMM, UREPR_PACKED, UREPR_STRUCT */
  uint8_t width;         /* union choice width in bits (0..32) */
  uint8_t needs_split;   /* 1 if variable-width product splits are cached at ingress */
  uint8_t is_bit_chain;  /* 1 if fast self-looping bit-chain union */
  uint8_t self_mask;     /* ordinal bitmask looping to self */
  uint8_t unit_mask;     /* ordinal bitmask exiting to unit */
  uint8_t _pad;
  int32_t num_edges;
  int32_t edges_off;
  int32_t fixed_bits;    /* >= 0 if constant bit-width, else -1 */
} USchema;

typedef struct {
  const uint8_t *bytes;
  int32_t bit_len;
} UWireBlob;

typedef struct {
  int32_t kind; /* 0 = chunk_table, 1 = stack_table, 2 = fsm_table */
  int32_t num_states;
  int32_t num_in;
  int32_t num_out;
  int32_t raw_bits0;
  int32_t eff_bits0;
  int32_t mask0;
  int32_t raw_bits1;
  int32_t eff_bits1;
  int32_t mask1;
  int32_t out_mode0; /* 0 = push, 1 = unshift */
  int32_t out_mode1;
  int32_t w_stack;
  int32_t stack_stride;
  int32_t num_entries;
  const uint8_t *entries; /* 16 bytes per entry */
} UTableMeta;

/* Symbols supplied by generated C translation unit */
extern const USchemaEdge UVM_SCHEMA_EDGES[];
extern const USchema UVM_SCHEMAS[];
extern const int32_t UVM_NUM_SCHEMAS;
extern const int32_t UVM_IN_SCHEMA_ID;
extern const int32_t UVM_OUT_SCHEMA_ID;
extern const UWireBlob UVM_TAG_WIRES[];
extern const int32_t UVM_NUM_TAGS;
extern const uint8_t UVM_IN_HDR_BYTES[];
extern const int32_t UVM_IN_HDR_BITS;
extern const uint8_t UVM_OUT_HDR_BYTES[];
extern const int32_t UVM_OUT_HDR_BITS;

/* =========================================================================
 * 2. Runtime Arena, Size-Class LIFO Pools, and Perceus RC Primitives
 * ========================================================================= */

#define UVM_SPLIT_CACHE_BITS 16u
#define UVM_SPLIT_CACHE_SIZE (1u << UVM_SPLIT_CACHE_BITS)
#define UVM_SPLIT_CACHE_MASK (UVM_SPLIT_CACHE_SIZE - 1u)
#define UVM_NUM_POOLS        20u

typedef struct UChunk {
  struct UChunk *next;
  size_t cap;
  size_t used;
} UChunk;

typedef struct {
  UChunk *chunk;
  size_t used;
} UScratchMark;

typedef struct UFreeSlot {
  struct UFreeSlot *next;
} UFreeSlot;

typedef struct {
  uint64_t key;
  uint32_t end_bit;
  uint32_t epoch;
} USplitEntry;

typedef struct {
  int32_t resume_pc;
  int32_t caller_base;
  int32_t out_slot;
  int32_t _pad;
} UContFrame;

typedef struct {
  int32_t fail_pc;
  uint32_t cont_depth;
  uint32_t val_top;
  uint32_t frame_base;
  int32_t slot_lo;
  int32_t slot_hi;
} USpecFrame;

typedef struct UVMWireInstance {
  /* Reusable chunked memory arena (persists across warm invocations) */
  UChunk *chunks;
  UChunk *cur_chunk;
  UFreeSlot *pools[UVM_NUM_POOLS];

  /* Scratch arena for per-run buffers (input/output/stacks) */
  UChunk *scratch_chunks;
  UChunk *cur_scratch;

  /* Input & output wire buffers */
  uint8_t *input;
  uint32_t input_bytes;
  uint32_t payload_start;
  uint32_t payload_end;
  uint8_t *output;
  uint32_t output_bytes;

#ifdef UVM_WIRE_PROVIDERS
  UVMWireProviderStats provider_stats;
  int provider_fault;
  int provider_active;
#ifndef __wasm__
  UVMWireDispatch provider_dispatch;
  void *provider_context;
  void (*provider_context_free)(void *);
  int instance_running;
#endif
#endif

#ifdef UVM_LIVE_VALUES
  uint64_t *live_input;
  const uint64_t *live_output;
  uint32_t live_input_count;
  uint32_t live_output_count;
  int live_fault;
  int live_dispatching;
  int live_waiting;
#ifdef UVM_LIVE_SUSPENDABLE
  void *live_continuation;
#endif
#ifdef __wasm__
  int live_phase;
  uint32_t live_resume_capacity;
  uint64_t *live_resume_words;
  UScratchMark live_resume_mark;
#endif
#ifndef __wasm__
  UVMLiveLeaseOps live_leases;
  UVMLiveBinding *live_bindings;
  void *live_request;
  jmp_buf live_allocation_failure;
  int live_active;
  uint64_t live_generation;
#endif
#endif

  /* Ingress selective split cache (epoch-invalidated in O(1)) */
  USplitEntry *split_cache;
  uint32_t split_epoch;

  /* Reusable iterative auxiliary stacks */
  UVal *drop_stack;
  uint32_t drop_cap;
  void *scan_stack;
  uint32_t scan_cap;
  uint32_t *active_bit;
  uint32_t active_cap;
  void *emit_stack;
  uint32_t emit_cap;

  /* Continuation & value stacks for CONT_STACK procedures */
  UVal *val_stack;
  uint32_t val_cap;
  uint32_t val_top;
  UContFrame *cont_stack;
  uint32_t cont_cap;
  uint32_t cont_top;
  USpecFrame *spec_stack;
  uint32_t spec_cap;
  uint32_t spec_top;

  /* Diagnostic & verification counters */
  uint32_t stat_heap_allocs;
  uint32_t stat_heap_reuses;
  uint32_t stat_packed_allocs;
  uint32_t stat_split_hits;
  uint32_t stat_cont_pushes;
  uint32_t stat_kernel_calls;
  int32_t  live_rc_objects;
  size_t   arena_reserved_bytes;
  size_t   arena_max_bytes;
} UVMRuntime;

#ifdef UVM_LIVE_VALUES
static void uvm_release_live_lease(UVMRuntime *rt, uint64_t lease);
#endif

static UVMRuntime G_RT;

void uvm_set_max_bytes(size_t limit) {
  G_RT.arena_max_bytes = limit;
}

static UChunk *uvm_raw_alloc_chunk(UVMRuntime *rt, size_t min_cap) {
  size_t cap = min_cap > 65536u ? ((min_cap + 4095u) & ~(size_t)4095u) : 65536u;
  size_t total = sizeof(UChunk) + 16u + cap;
#ifdef __wasm__
  (void)rt;
#ifdef K_FACTOR_STRUCTURAL
  UChunk *ch = (UChunk *)k_alloc(total, 1);
#else
  extern unsigned char __heap_base;
  static uintptr_t wasm_top = 0;
  if (!wasm_top) wasm_top = ((uintptr_t)&__heap_base + 15u) & ~(uintptr_t)15u;
  if (total > UINT32_MAX - wasm_top - 65536u) uvm_trap("wasm arena overflow");
  uintptr_t end = (wasm_top + total + 15u) & ~(uintptr_t)15u;
  size_t cur_pages = __builtin_wasm_memory_size(0);
  size_t req_pages = (end + 65535u) >> 16;
  if (req_pages > cur_pages) {
    if (__builtin_wasm_memory_grow(0, req_pages - cur_pages) == (size_t)-1) {
      uvm_trap("wasm memory.grow failed");
    }
  }
  UChunk *ch = (UChunk *)wasm_top;
  wasm_top = end;
#endif
  rt->arena_reserved_bytes += total;
#else
  if (rt->arena_max_bytes && (rt->arena_reserved_bytes > rt->arena_max_bytes || total > rt->arena_max_bytes - rt->arena_reserved_bytes)) {
#ifdef UVM_LIVE_VALUES
    if (rt->live_active) longjmp(rt->live_allocation_failure, 1);
#endif
    uvm_trap("arena byte limit exceeded");
  }
  UChunk *ch = (UChunk *)malloc(total);
  if (!ch) {
#ifdef UVM_LIVE_VALUES
    if (rt->live_active) longjmp(rt->live_allocation_failure, 1);
#endif
    uvm_trap("malloc failed");
  }
  rt->arena_reserved_bytes += total;
#endif
  ch->next = NULL;
  ch->cap = cap;
  ch->used = 0;
  return ch;
}

static inline uint8_t *uvm_chunk_base(UChunk *ch) {
  return (uint8_t *)(((uintptr_t)(ch + 1) + 15u) & ~(uintptr_t)15u);
}

static void *uvm_arena_alloc_from(UVMRuntime *rt, UChunk **head_p, UChunk **cur_p, size_t size) {
  size = (size + 15u) & ~(size_t)15u;
  if (size == 0) size = 16u;
  UChunk *cur = *cur_p;
  if (!cur) {
    if (!*head_p) *head_p = uvm_raw_alloc_chunk(rt, size);
    cur = *head_p;
    *cur_p = cur;
  }
  while (cur->cap - cur->used < size) {
    if (!cur->next) {
      cur->next = uvm_raw_alloc_chunk(rt, size);
    }
    cur = cur->next;
    *cur_p = cur;
  }
  void *ptr = uvm_chunk_base(cur) + cur->used;
  cur->used += size;
  return ptr;
}

static inline void *uvm_scratch_alloc(UVMRuntime *rt, size_t size) {
  return uvm_arena_alloc_from(rt, &rt->scratch_chunks, &rt->cur_scratch, size);
}

static inline UScratchMark uvm_scratch_mark(const UVMRuntime *rt) {
  return (UScratchMark){ rt->cur_scratch, rt->cur_scratch ? rt->cur_scratch->used : 0u };
}

static inline void uvm_scratch_restore(UVMRuntime *rt, UScratchMark m) {
  if (!m.chunk) {
    for (UChunk *c = rt->scratch_chunks; c; c = c->next) c->used = 0u;
    rt->cur_scratch = NULL;
  } else {
    m.chunk->used = m.used;
    for (UChunk *c = m.chunk->next; c; c = c->next) c->used = 0u;
    rt->cur_scratch = m.chunk;
  }
}

/* Pool size classes:
 *   0: 16B, 1: 24B->32B, 2: 32B, 3: 48B, 4: 64B, 5: 96B, 6: 128B,
 *   7..19: 256B .. 1MB powers of two */
static const uint32_t UVM_POOL_BYTES[UVM_NUM_POOLS] = {
  16u, 32u, 48u, 64u, 96u, 128u, 192u, 256u,
  512u, 1024u, 2048u, 4096u, 8192u, 16384u, 32768u, 65536u,
  131072u, 262144u, 524288u, 1048576u
};

static inline uint16_t uvm_size_class(size_t bytes) {
  if (bytes <= 64u) {
    if (bytes <= 16u) return 0;
    if (bytes <= 32u) return 1;
    if (bytes <= 48u) return 2;
    return 3;
  }
  if (bytes <= 256u) {
    if (bytes <= 96u) return 4;
    if (bytes <= 128u) return 5;
    if (bytes <= 192u) return 6;
    return 7;
  }
  for (uint16_t i = 8; i < UVM_NUM_POOLS; i++) {
    if (bytes <= UVM_POOL_BYTES[i]) return i;
  }
  return 0xFFFFu;
}

static inline void *uvm_obj_alloc(UVMRuntime *rt, size_t bytes, uint16_t tag) {
  uint16_t cls = uvm_size_class(bytes);
  UObjHeader *hdr;
  if (cls < UVM_NUM_POOLS && rt->pools[cls]) {
    UFreeSlot *slot = rt->pools[cls];
    rt->pools[cls] = slot->next;
    rt->stat_heap_reuses++;
    hdr = (UObjHeader *)slot;
  } else {
    size_t alloc_sz = cls < UVM_NUM_POOLS ? UVM_POOL_BYTES[cls] : ((bytes + 15u) & ~(size_t)15u);
    hdr = (UObjHeader *)uvm_arena_alloc_from(rt, &rt->chunks, &rt->cur_chunk, alloc_sz);
  }
  hdr->rc = 1u;
  hdr->size_cls = cls;
  hdr->tag = tag;
  rt->live_rc_objects++;
  return hdr;
}

static inline void uvm_obj_free_raw(UVMRuntime *rt, UObjHeader *hdr) {
  rt->live_rc_objects--;
  uint16_t cls = hdr->size_cls;
  if (cls < UVM_NUM_POOLS) {
    UFreeSlot *slot = (UFreeSlot *)hdr;
    slot->next = rt->pools[cls];
    rt->pools[cls] = slot;
  }
}

static inline int uvm_is_rc(UVal v) {
  return ((v & 1ULL) == 0ULL) && (v != 0ULL);
}

static inline UVal uval_dup(UVal v) {
  if (((v & 1ULL) == 0ULL) && (v != 0ULL)) {
    UObjHeader *hdr = (UObjHeader *)(uintptr_t)(v & ~(uint64_t)3ULL);
    hdr->rc++;
  }
  return v;
}

static inline UVal uvm_move(UVal *slot) {
  UVal v = *slot;
  *slot = 0ULL;
  return v;
}

static void uvm_push_drop_work(UVMRuntime *rt, uint32_t *sp, UVal v) {
  if (*sp == rt->drop_cap) {
    uint32_t ncap = rt->drop_cap ? rt->drop_cap * 2u : 256u;
    UVal *next = (UVal *)uvm_arena_alloc_from(rt, &rt->chunks, &rt->cur_chunk, (size_t)ncap * sizeof(UVal));
    if (*sp > 0) memcpy(next, rt->drop_stack, (size_t)(*sp) * sizeof(UVal));
    rt->drop_stack = next;
    rt->drop_cap = ncap;
  }
  rt->drop_stack[(*sp)++] = v;
}

/* Iterative tail-chasing Perceus drop (O(1) host call stack on deep lists/trees) */
static void uval_drop_slow(UVMRuntime *rt, UVal cur) {
  uint32_t sp = 0;
  for (;;) {
    while (((cur & 1ULL) == 0ULL) && (cur != 0ULL)) {
      UObjHeader *hdr = (UObjHeader *)(uintptr_t)(cur & ~(uint64_t)3ULL);
      if (--hdr->rc != 0u) break;

      if ((cur & 3ULL) == UTAG_PACKED) {
        UPackedSlice *ps = (UPackedSlice *)hdr;
        UPackedBuf *buf = ps->buf;
        uvm_obj_free_raw(rt, hdr);
        if (--buf->hdr.rc == 0u) {
          uvm_obj_free_raw(rt, &buf->hdr);
        }
        break;
      }

#ifdef UVM_LIVE_VALUES
      if (hdr->tag == UOBJ_FOREIGN) {
        uint64_t lease = ((UForeignNode *)hdr)->lease;
        uvm_obj_free_raw(rt, hdr);
        uvm_release_live_lease(rt, lease);
        break;
      }
#endif

      /* TAG_HEAP (`UHeapNode`) */
      UHeapNode *hn = (UHeapNode *)hdr;
      uint32_t arity = hn->arity;
      if (arity == 0u) {
        uvm_obj_free_raw(rt, hdr);
        break;
      }
      /* Push children 0..arity-2 to worklist; chase final child `arity - 1` iteratively! */
      for (uint32_t i = 0; i + 1u < arity; i++) {
        UVal ch = hn->fields[i];
        if (((ch & 1ULL) == 0ULL) && (ch != 0ULL)) {
          uvm_push_drop_work(rt, &sp, ch);
        }
      }
      UVal last = hn->fields[arity - 1u];
      uvm_obj_free_raw(rt, hdr);
      cur = last;
    }
    if (sp == 0u) return;
    cur = rt->drop_stack[--sp];
  }
}

static inline void uval_drop(UVMRuntime *rt, UVal v) {
  if (((v & 1ULL) == 0ULL) && (v != 0ULL)) {
    UObjHeader *hdr = (UObjHeader *)(uintptr_t)(v & ~(uint64_t)3ULL);
    if (hdr->rc > 1u) {
      hdr->rc--;
      return;
    }
    uval_drop_slow(rt, v);
  }
}

static inline void uvm_drop_slot(UVMRuntime *rt, UVal *slot) {
  UVal v = *slot;
  if (v) {
    *slot = 0ULL;
    uval_drop(rt, v);
  }
}

/* =========================================================================
 * 3. 64-Bit Big-Endian SWAR Bitstream Primitives
 * ========================================================================= */

static inline uint64_t uvm_load_be64(const uint8_t *p) {
  uint64_t w;
  memcpy(&w, p, 8);
#if defined(__BYTE_ORDER__) && (__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__)
  return __builtin_bswap64(w);
#elif defined(__wasm__)
  return __builtin_bswap64(w);
#else
  return w;
#endif
}

static inline void uvm_store_be64(uint8_t *p, uint64_t v) {
#if defined(__BYTE_ORDER__) && (__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__)
  v = __builtin_bswap64(v);
#elif defined(__wasm__)
  v = __builtin_bswap64(v);
#endif
  memcpy(p, &v, 8);
}

/* Reads 64 bits starting at `bit_pos`, MSB-aligned at bit 63.
 * Requires >= 9 guard bytes past `(bit_pos >> 3)` (guaranteed on all UVM buffers!). */
static inline uint64_t uvm_peek_msb64(const uint8_t *bytes, uint32_t bit_pos) {
  const uint8_t *p = bytes + (bit_pos >> 3);
  uint32_t sh = bit_pos & 7u;
  uint64_t hi = uvm_load_be64(p);
  return sh ? ((hi << sh) | ((uint64_t)p[8] >> (8u - sh))) : hi;
}

static inline uint32_t uvm_peek_u32(const uint8_t *bytes, uint32_t bit_pos, uint32_t w) {
  if (w == 0u) return 0u;
  return (uint32_t)(uvm_peek_msb64(bytes, bit_pos) >> (64u - w));
}

static inline UVal uvm_make_span(uint32_t start_bit, uint32_t end_bit) {
  return ((uint64_t)start_bit << 33) | ((uint64_t)end_bit << 2) | UTAG_SPAN;
}

static inline uint32_t uvm_span_start(UVal v) {
  return (uint32_t)(v >> 33);
}

static inline uint32_t uvm_span_end(UVal v) {
  return (uint32_t)((v >> 2) & UVM_SPAN_MAX_BIT);
}

static inline UVal uvm_make_imm(uint64_t bits_msb, uint32_t len) {
  if (len == 0u) return UVAL_UNIT;
  uint64_t mask = (~0ULL) << (64u - len);
  return (bits_msb & mask) | ((uint64_t)len << 2) | UTAG_IMM;
}

static inline UVal uvm_make_imm_from_bytes(const uint8_t *bytes, uint32_t start_bit, uint32_t len) {
  if (len == 0u) return UVAL_UNIT;
  return uvm_make_imm(uvm_peek_msb64(bytes, start_bit), len);
}

static inline uint32_t uvm_imm_len(UVal v) {
  return (uint32_t)((v >> 2) & 0x3Fu);
}

static inline uint64_t uvm_imm_bits_msb(UVal v) {
  return v & ~0xFFULL;
}

static inline void uvm_write_bits_at(uint8_t *bytes, uint32_t bit_pos, uint64_t bits_msb, uint32_t w) {
  if (w == 0u) return;
  uint8_t *p = bytes + (bit_pos >> 3);
  uint32_t sh = bit_pos & 7u;
  if (sh + w <= 64u) {
    uint64_t cur = uvm_load_be64(p);
    uint64_t mask = ((w == 64u) ? ~0ULL : (((1ULL << w) - 1ULL) << (64u - w))) >> sh;
    cur = (cur & ~mask) | ((bits_msb >> sh) & mask);
    uvm_store_be64(p, cur);
  } else {
    uint32_t w1 = 64u - sh;
    uvm_write_bits_at(bytes, bit_pos, bits_msb, w1);
    uvm_write_bits_at(bytes, bit_pos + w1, bits_msb << w1, w - w1);
  }
}

typedef struct {
  uint8_t *buf;
  uint32_t cap_bytes;
  uint32_t byte_pos;
  uint64_t acc;
  uint32_t acc_bits;
} UBitWriter;

static void uvm_bw_init(UVMRuntime *rt, UBitWriter *bw, uint32_t init_cap) {
  uint32_t cap = init_cap < 128u ? 128u : init_cap;
  bw->buf = (uint8_t *)uvm_scratch_alloc(rt, (size_t)cap + 24u);
  bw->cap_bytes = cap;
  bw->byte_pos = 0u;
  bw->acc = 0ULL;
  bw->acc_bits = 0u;
}

static void uvm_bw_grow(UVMRuntime *rt, UBitWriter *bw, uint32_t min_cap) {
  uint32_t ncap = bw->cap_bytes * 2u;
  while (ncap < min_cap) ncap *= 2u;
  uint8_t *nbuf = (uint8_t *)uvm_scratch_alloc(rt, (size_t)ncap + 24u);
  if (bw->byte_pos > 0u) memcpy(nbuf, bw->buf, bw->byte_pos);
  bw->buf = nbuf;
  bw->cap_bytes = ncap;
}

static inline void uvm_bw_write_msb(UVMRuntime *rt, UBitWriter *bw, uint64_t bits_msb, uint32_t w) {
  if (w == 0u) return;
  bits_msb &= (~0ULL << (64u - w));
  uint32_t ab = bw->acc_bits;
  bw->acc |= (bits_msb >> ab);
  if (ab + w >= 64u) {
    if (bw->byte_pos + 16u > bw->cap_bytes) uvm_bw_grow(rt, bw, bw->byte_pos + 64u);
    uvm_store_be64(bw->buf + bw->byte_pos, bw->acc);
    bw->byte_pos += 8u;
    uint32_t rem = (ab + w) - 64u;
    bw->acc = rem ? (bits_msb << (w - rem)) : 0ULL;
    bw->acc_bits = rem;
  } else {
    bw->acc_bits = ab + w;
  }
}

static inline void uvm_bw_write_u32(UVMRuntime *rt, UBitWriter *bw, uint32_t val, uint32_t w) {
  if (w == 0u) return;
  uvm_bw_write_msb(rt, bw, (uint64_t)val << (64u - w), w);
}

static void uvm_bw_copy_bits(UVMRuntime *rt, UBitWriter *bw, const uint8_t *src, uint32_t start, uint32_t end) {
  uint32_t len = end - start;
  if (len == 0u) return;
  /* Fast byte-aligned bulk memcpy when writer and source share bit alignment */
  if (len >= 128u && ((bw->acc_bits & 7u) == (start & 7u))) {
    uint32_t align_rem = (8u - (start & 7u)) & 7u;
    if (align_rem > 0u) {
      uvm_bw_write_msb(rt, bw, uvm_peek_msb64(src, start), align_rem);
      start += align_rem;
      len -= align_rem;
    }
    /* Flush partial whole bytes in `bw->acc` */
    while (bw->acc_bits >= 8u) {
      if (bw->byte_pos + 16u > bw->cap_bytes) uvm_bw_grow(rt, bw, bw->byte_pos + 64u);
      bw->buf[bw->byte_pos++] = (uint8_t)(bw->acc >> 56);
      bw->acc <<= 8;
      bw->acc_bits -= 8u;
    }
    uint32_t nbytes = len >> 3;
    if (bw->byte_pos + nbytes + 16u > bw->cap_bytes) {
      uvm_bw_grow(rt, bw, bw->byte_pos + nbytes + 64u);
    }
    memcpy(bw->buf + bw->byte_pos, src + (start >> 3), nbytes);
    bw->byte_pos += nbytes;
    start += (nbytes << 3);
    len &= 7u;
  }
  while (len >= 56u) {
    uvm_bw_write_msb(rt, bw, uvm_peek_msb64(src, start), 56u);
    start += 56u;
    len -= 56u;
  }
  if (len > 0u) {
    uvm_bw_write_msb(rt, bw, uvm_peek_msb64(src, start), len);
  }
}

static uint32_t uvm_bw_finish_bytes(UVMRuntime *rt, UBitWriter *bw) {
  uint32_t total_bits = (bw->byte_pos << 3) + bw->acc_bits;
  if (bw->acc_bits > 0u) {
    uint32_t extra_bytes = (bw->acc_bits + 7u) >> 3;
    if (bw->byte_pos + extra_bytes + 16u > bw->cap_bytes) {
      uvm_bw_grow(rt, bw, bw->byte_pos + extra_bytes + 32u);
    }
    uvm_store_be64(bw->buf + bw->byte_pos, bw->acc);
    bw->byte_pos += extra_bytes;
    bw->acc = 0ULL;
    bw->acc_bits = 0u;
  }
  memset(bw->buf + bw->byte_pos, 0, 16u);
  return total_bits;
}

/* =========================================================================
 * 4. Packed Bit-Buffer (`TAG_PACKED`) Allocation & Zero-Copy Slicing
 * ========================================================================= */

#define UVM_PACKED_HEADROOM_BITS 256u /* 32 bytes front headroom for O(1) in-place wrap */
#define UVM_PACKED_GUARD_BYTES   16u

static UPackedBuf *uvm_packed_buf_alloc(UVMRuntime *rt, uint32_t payload_bytes) {
  size_t total = sizeof(UPackedBuf) + payload_bytes + UVM_PACKED_GUARD_BYTES;
  UPackedBuf *pb = (UPackedBuf *)uvm_obj_alloc(rt, total, UOBJ_PACKED_BUF);
  pb->cap_bytes = payload_bytes;
  memset(pb->data + payload_bytes, 0, UVM_PACKED_GUARD_BYTES);
  rt->stat_packed_allocs++;
  return pb;
}

static inline UVal uvm_make_packed_slice_adopt(UVMRuntime *rt, UPackedBuf *pb, uint32_t start_bit, uint32_t end_bit) {
  UPackedSlice *ps = (UPackedSlice *)uvm_obj_alloc(rt, sizeof(UPackedSlice), UOBJ_PACKED_SLICE);
  ps->buf = pb; /* adopts caller's rc=1 reference on `pb` */
  ps->start_bit = start_bit;
  ps->end_bit = end_bit;
  return ((UVal)(uintptr_t)ps) | UTAG_PACKED;
}

static inline UVal uvm_make_packed_slice_share(UVMRuntime *rt, UPackedBuf *pb, uint32_t start_bit, uint32_t end_bit) {
  pb->hdr.rc++;
  return uvm_make_packed_slice_adopt(rt, pb, start_bit, end_bit);
}

/* =========================================================================
 * 5. Header Verification, Ingress Validation, Split Cache & Word-Fast Skip
 * ========================================================================= */

static inline void uvm_split_record(UVMRuntime *rt, uint32_t start_bit, int32_t sid, uint32_t end_bit) {
  uint64_t key = (((uint64_t)start_bit << 32) | (uint32_t)sid) + 1ULL;
  uint32_t h = (uint32_t)((key * 0x9E3779B97F4A7C15ULL) >> (64u - UVM_SPLIT_CACHE_BITS));
  uint32_t epoch = rt->split_epoch;
  for (uint32_t probe = 0; probe < 4u; probe++) {
    USplitEntry *e = &rt->split_cache[(h + probe) & UVM_SPLIT_CACHE_MASK];
    if (e->epoch != epoch || e->key == key) {
      e->key = key;
      e->end_bit = end_bit;
      e->epoch = epoch;
      return;
    }
  }
}

static inline int uvm_split_lookup(UVMRuntime *rt, uint32_t start_bit, int32_t sid, uint32_t *end_out) {
  uint64_t key = (((uint64_t)start_bit << 32) | (uint32_t)sid) + 1ULL;
  uint32_t h = (uint32_t)((key * 0x9E3779B97F4A7C15ULL) >> (64u - UVM_SPLIT_CACHE_BITS));
  uint32_t epoch = rt->split_epoch;
  for (uint32_t probe = 0; probe < 4u; probe++) {
    const USplitEntry *e = &rt->split_cache[(h + probe) & UVM_SPLIT_CACHE_MASK];
    if (e->epoch != epoch) return 0;
    if (e->key == key) {
      *end_out = e->end_bit;
      rt->stat_split_hits++;
      return 1;
    }
  }
  return 0;
}

typedef struct {
  int32_t sid;
  int32_t edge_idx;
  uint32_t prev_active;
  uint32_t start_bit;
  uint8_t record_split;
  uint8_t parent_split;
} UScanFrame;

/* Only the compiled schema's header can bypass the structural comparison. */
static int32_t uvm_verify_input_header(UVMRuntime *rt) {
  uint32_t in_bits = rt->input_bytes * 8u;
  uint32_t hb = (uint32_t)UVM_IN_HDR_BITS;
  if (in_bits >= hb) {
    uint32_t full_bytes = hb >> 3;
    uint32_t rem = hb & 7u;
    uint8_t mask = (uint8_t)(0xFFu << (8u - rem));
    if (memcmp(rt->input, UVM_IN_HDR_BYTES, full_bytes) == 0 &&
        (rem == 0u || (rt->input[full_bytes] & mask) == (UVM_IN_HDR_BYTES[full_bytes] & mask))) {
      return (int32_t)hb;
    }
  }

  /* General fallback: parse `pattern[]` wire header and verify bisimulation with `UVM_IN_SCHEMA_ID`! */
  /* `pattern[] = list[< any, closed-product: list[edge], closed-union: list[edge], open-... >]` */
  typedef struct { int32_t tag_id; int32_t target; } HEdge;
  typedef struct { uint8_t kind; int32_t count; int32_t off; } HNode;
  uint32_t pos = 0u;
  uint32_t nodes_cap = 32u, nodes_len = 0u;
  uint32_t edges_cap = 64u, edges_len = 0u;
  HNode *nodes = (HNode *)uvm_scratch_alloc(rt, nodes_cap * sizeof(HNode));
  HEdge *edges = (HEdge *)uvm_scratch_alloc(rt, edges_cap * sizeof(HEdge));

  for (;;) {
    if (pos + 1u > in_bits) return -1;
    uint32_t ltag = uvm_peek_u32(rt->input, pos, 1u);
    pos += 1u;
    if (ltag == 1u) break; /* nil (alphabetical: cons=0, nil=1) */
    if (pos + 3u > in_bits) return -1;
    uint32_t kord = uvm_peek_u32(rt->input, pos, 3u);
    pos += 3u;
    /* core.k pattern node union tags: 0=any, 1=closed-product, 2=closed-union, 3=open-product, 4=open-union */
    if (kord < 1u || kord > 4u) return -1;
    /* Open wire witnesses have the same layout when their listed edges match. */
    uint8_t nkind = (kord == 2u || kord == 4u) ? 1u : 0u;
    int32_t e_off = (int32_t)edges_len;
    int32_t e_cnt = 0;

    for (;;) {
      if (pos + 1u > in_bits) return -1;
      uint32_t etag = uvm_peek_u32(rt->input, pos, 1u);
      pos += 1u;
      if (etag == 1u) break; /* nil */

      /* Match interned tag wire encoding at `pos` */
      uint32_t label_start = pos;
      /* Skip `string[] = list[unicode[]]` in `CORE_PATTERN_PROPERTY_LIST` to find exact end of label */
      for (;;) {
        if (pos + 1u > in_bits) return -1;
        uint32_t stag = uvm_peek_u32(rt->input, pos, 1u);
        pos += 1u;
        if (stag == 1u) break; /* nil */
        if (pos + 3u > in_bits) return -1;
        uint32_t uord = uvm_peek_u32(rt->input, pos, 3u);
        pos += 3u;
        if (uord == 0u) {
          if (pos + 7u > in_bits) return -1;
          pos += 7u;
        } else if (uord == 1u) {
          if (pos + 3u > in_bits) return -1;
          uint32_t hord = uvm_peek_u32(rt->input, pos, 3u);
          pos += 3u;
          uint32_t hbits = (hord == 0u || hord == 3u) ? 3u
                         : (hord == 1u || hord == 2u) ? 7u
                         : (hord == 4u) ? 0u : 1u;
          if (pos + hbits + 8u > in_bits) return -1;
          pos += hbits + 8u;
        } else if (uord == 2u) {
          if (pos + 2u > in_bits) return -1;
          uint32_t hord = uvm_peek_u32(rt->input, pos, 2u);
          pos += 2u;
          if (hord > 2u) return -1;
          uint32_t hbits = (hord == 0u) ? 4u : (hord == 1u ? 3u : 0u);
          if (pos + hbits + 8u > in_bits) return -1;
          pos += hbits + 8u;
        } else if (uord == 3u) {
          if (pos + 11u > in_bits) return -1;
          pos += 11u;
        } else if (uord == 4u) {
          if (pos + 16u > in_bits) return -1;
          pos += 16u;
        } else if (uord == 5u) {
          if (pos + 18u > in_bits) return -1;
          pos += 16u;
          uint32_t pord = uvm_peek_u32(rt->input, pos, 2u);
          pos += 2u;
          uint32_t pbits = (pord == 0u) ? 1u : (pord == 1u ? 2u : (pord == 2u ? 3u : 0u));
          if (pos + pbits > in_bits) return -1;
          pos += pbits;
        } else {
          return -1;
        }
      }
      uint32_t label_bits = pos - label_start;
      int32_t matched_tid = -1;
      for (int32_t t = 0; t < UVM_NUM_TAGS; t++) {
        if ((uint32_t)UVM_TAG_WIRES[t].bit_len != label_bits) continue;
        uint32_t fb = label_bits >> 3;
        int eq = 1;
        for (uint32_t bi = 0; bi < fb; bi++) {
          if (uvm_peek_u32(rt->input, label_start + (bi << 3), 8u) != UVM_TAG_WIRES[t].bytes[bi]) { eq = 0; break; }
        }
        if (eq && (label_bits & 7u)) {
          uint32_t rb = label_bits & 7u;
          if (uvm_peek_u32(rt->input, label_start + (fb << 3), rb) != (uint32_t)(UVM_TAG_WIRES[t].bytes[fb] >> (8u - rb))) eq = 0;
        }
        if (eq) { matched_tid = t; break; }
      }

      /* Target index: `bits[]` (`0`=00, `1`=01, `_`=10) LSB-first! */
      uint32_t tgt = 0u, tshift = 0u;
      for (;;) {
        if (pos + 2u > in_bits) return -1;
        uint32_t d = uvm_peek_u32(rt->input, pos, 2u);
        pos += 2u;
        if (d == 2u) break;
        if (d > 1u || tshift >= 30u) return -1;
        tgt |= (d << tshift);
        tshift++;
      }

      if (edges_len == edges_cap) {
        uint32_t ncap = edges_cap * 2u;
        HEdge *ne = (HEdge *)uvm_scratch_alloc(rt, ncap * sizeof(HEdge));
        memcpy(ne, edges, edges_len * sizeof(HEdge));
        edges = ne;
        edges_cap = ncap;
      }
      edges[edges_len++] = (HEdge){ matched_tid, (int32_t)tgt };
      e_cnt++;
    }

    if (nodes_len == nodes_cap) {
      uint32_t ncap = nodes_cap * 2u;
      HNode *nn = (HNode *)uvm_scratch_alloc(rt, ncap * sizeof(HNode));
      memcpy(nn, nodes, nodes_len * sizeof(HNode));
      nodes = nn;
      nodes_cap = ncap;
    }
    nodes[nodes_len++] = (HNode){ nkind, e_cnt, e_off };
  }

  if (nodes_len == 0u) return -1;
  for (uint32_t i = 0; i < edges_len; i++) {
    if (edges[i].tag_id < 0 || (uint32_t)edges[i].target >= nodes_len) return -1;
  }

  /* Coinductive bisimulation check between `(nodes, 0)` and `(UVM_SCHEMAS, UVM_IN_SCHEMA_ID)` */
  size_t pair_words = (((size_t)nodes_len * (size_t)UVM_NUM_SCHEMAS) + 63u) >> 6;
  uint64_t *visited = (uint64_t *)uvm_scratch_alloc(rt, pair_words * sizeof(uint64_t));
  memset(visited, 0, pair_words * sizeof(uint64_t));
  typedef struct { int32_t a; int32_t b; } HPair;
  uint32_t qcap = 64u, qlen = 0u;
  HPair *queue = (HPair *)uvm_scratch_alloc(rt, qcap * sizeof(HPair));
  queue[qlen++] = (HPair){ 0, UVM_IN_SCHEMA_ID };
  visited[UVM_IN_SCHEMA_ID >> 6] |= (1ULL << (UVM_IN_SCHEMA_ID & 63));

  while (qlen > 0u) {
    HPair cur = queue[--qlen];
    const HNode *hn = &nodes[cur.a];
    const USchema *sn = &UVM_SCHEMAS[cur.b];
    if (hn->kind != sn->kind || hn->count != sn->num_edges) return -1;
    for (int32_t i = 0; i < hn->count; i++) {
      const HEdge *he = &edges[hn->off + i];
      const USchemaEdge *se = &UVM_SCHEMA_EDGES[sn->edges_off + i];
      if (he->tag_id != se->tag_id) return -1;
      size_t pidx = (size_t)he->target * (size_t)UVM_NUM_SCHEMAS + (size_t)se->target;
      if (!(visited[pidx >> 6] & (1ULL << (pidx & 63u)))) {
        visited[pidx >> 6] |= (1ULL << (pidx & 63u));
        if (qlen == qcap) {
          uint32_t ncap = qcap * 2u;
          HPair *nq = (HPair *)uvm_scratch_alloc(rt, ncap * sizeof(HPair));
          memcpy(nq, queue, qlen * sizeof(HPair));
          queue = nq;
          qcap = ncap;
        }
        queue[qlen++] = (HPair){ he->target, se->target };
      }
    }
  }

  return (int32_t)pos;
}

/* Word-fast schema scan:
 *   - `validate == 1`: validates all choice ordinals, detects 0-bit cycles, and populates
 *     `rt->split_cache` on `needs_split` product edges.
 *   - `validate == 2`: validates a separate frame without populating the split cache.
 *   - `validate == 0`: skips an already-validated payload in `bytes` at maximum speed! */
static uint32_t uvm_scan_payload(UVMRuntime *rt, const uint8_t *bytes, uint32_t bit, uint32_t bit_limit, int32_t root_sid, int validate) {
  if (!validate) {
    int32_t fb = UVM_SCHEMAS[root_sid].fixed_bits;
    if (fb >= 0) return bit + (uint32_t)fb;
  }

  if (validate && rt->active_cap < (uint32_t)UVM_NUM_SCHEMAS) {
    uint32_t ncap = (uint32_t)UVM_NUM_SCHEMAS + 16u;
    rt->active_bit = (uint32_t *)uvm_arena_alloc_from(rt, &rt->chunks, &rt->cur_chunk, (size_t)ncap * sizeof(uint32_t));
    rt->active_cap = ncap;
    for (uint32_t i = 0; i < ncap; i++) rt->active_bit[i] = UINT32_MAX;
  }

  UScanFrame *stk = (UScanFrame *)rt->scan_stack;
  uint32_t depth = 0u;
  int32_t sid = root_sid;
  uint8_t rec_split = 0u;

  for (;;) {
    const USchema *sn = &UVM_SCHEMAS[sid];

    if (!validate && sn->fixed_bits >= 0) {
      bit += (uint32_t)sn->fixed_bits;
    } else if (sn->is_bit_chain && !rec_split) {
      /* Tight register loop for `bits[]`-like self-looping bit chains! */
      uint32_t w = sn->width;
      uint32_t smask = sn->self_mask;
      uint32_t umask = sn->unit_mask;
      for (;;) {
        if (bit + w > bit_limit) goto fail;
        uint32_t ord = uvm_peek_u32(bytes, bit, w);
        bit += w;
        uint32_t bit_flag = 1u << ord;
        if (smask & bit_flag) continue;
        if (umask & bit_flag) break;
        goto fail;
      }
    } else if (sn->kind == 1u) {
      /* Union */
      if (validate && rt->active_bit[sid] == bit) goto fail;
      uint32_t w = sn->width;
      if (bit + w > bit_limit) goto fail;
      uint32_t ord = w ? uvm_peek_u32(bytes, bit, w) : 0u;
      if ((int32_t)ord >= sn->num_edges) goto fail;

      if (!validate && !rec_split) {
        /* Tail-step directly into union arm without pushing a ScanFrame! */
        bit += w;
        sid = UVM_SCHEMA_EDGES[sn->edges_off + (int32_t)ord].target;
        continue;
      }

      if (depth == rt->scan_cap) {
        uint32_t ncap = rt->scan_cap ? rt->scan_cap * 2u : 256u;
        UScanFrame *next = (UScanFrame *)uvm_arena_alloc_from(rt, &rt->chunks, &rt->cur_chunk, (size_t)ncap * sizeof(UScanFrame));
        if (depth > 0u) memcpy(next, stk, (size_t)depth * sizeof(UScanFrame));
        rt->scan_stack = stk = next;
        rt->scan_cap = ncap;
      }
      uint32_t prev = validate ? rt->active_bit[sid] : UINT32_MAX;
      if (validate) rt->active_bit[sid] = bit;
      stk[depth++] = (UScanFrame){ sid, sn->num_edges, prev, bit, rec_split, 0u };
      bit += w;
      sid = UVM_SCHEMA_EDGES[sn->edges_off + (int32_t)ord].target;
      rec_split = 0u;
      continue;
    } else {
      /* Product */
      if (sn->num_edges > 0) {
        if (validate && rt->active_bit[sid] == bit) goto fail;
        if (depth == rt->scan_cap) {
          uint32_t ncap = rt->scan_cap ? rt->scan_cap * 2u : 256u;
          UScanFrame *next = (UScanFrame *)uvm_arena_alloc_from(rt, &rt->chunks, &rt->cur_chunk, (size_t)ncap * sizeof(UScanFrame));
          if (depth > 0u) memcpy(next, stk, (size_t)depth * sizeof(UScanFrame));
          rt->scan_stack = stk = next;
          rt->scan_cap = ncap;
        }
        uint32_t prev = validate ? rt->active_bit[sid] : UINT32_MAX;
        if (validate) rt->active_bit[sid] = bit;
        uint8_t psplit = validate == 1 ? sn->needs_split : 0u;
        int32_t c0 = UVM_SCHEMA_EDGES[sn->edges_off].target;
        uint8_t c0_rec = (psplit && sn->num_edges > 1 && UVM_SCHEMAS[c0].fixed_bits < 0) ? 1u : 0u;
        stk[depth++] = (UScanFrame){ sid, 1, prev, bit, rec_split, psplit };
        sid = c0;
        rec_split = c0_rec;
        continue;
      }
    }

    /* Unwind completed frames */
    while (depth > 0u) {
      UScanFrame *top = &stk[depth - 1u];
      const USchema *psn = &UVM_SCHEMAS[top->sid];
      if (top->edge_idx < psn->num_edges) {
        int32_t idx = top->edge_idx++;
        int32_t csid = UVM_SCHEMA_EDGES[psn->edges_off + idx].target;
        sid = csid;
        rec_split = (top->parent_split && (idx + 1 < psn->num_edges) && UVM_SCHEMAS[csid].fixed_bits < 0) ? 1u : 0u;
        goto next_iter;
      }
      if (validate) {
        rt->active_bit[top->sid] = top->prev_active;
        if (top->record_split) {
          uvm_split_record(rt, top->start_bit, top->sid, bit);
        }
      }
      depth--;
    }
    return bit;
  next_iter:;
  }

fail:
  if (validate) {
    while (depth > 0u) {
      UScanFrame *top = &stk[--depth];
      rt->active_bit[top->sid] = top->prev_active;
    }
  }
  return UINT32_MAX;
}

static inline uint32_t uvm_split_lookup_or_scan(UVMRuntime *rt, uint32_t start_bit, int32_t csid) {
  int32_t fb = UVM_SCHEMAS[csid].fixed_bits;
  if (fb >= 0) {
    uint32_t end_bit = start_bit + (uint32_t)fb;
    return end_bit <= rt->payload_end ? end_bit : rt->payload_end;
  }
  uint32_t end_bit;
  if (uvm_split_lookup(rt, start_bit, csid, &end_bit)) return end_bit;
  end_bit = uvm_scan_payload(rt, rt->input, start_bit, rt->payload_end, csid, 0);
  if (end_bit == UINT32_MAX) end_bit = rt->payload_end;
  uvm_split_record(rt, start_bit, csid, end_bit);
  return end_bit;
}

static inline uint32_t uvm_resolve_span_end(UVMRuntime *rt, uint32_t start_bit, uint32_t end_bit, int32_t sid) {
  if (__builtin_expect(end_bit != UVM_SPAN_LAZY_END, 1)) return end_bit;
  return uvm_split_lookup_or_scan(rt, start_bit, sid);
}

/* Scan length of variable-width schema inside an in-register `TAG_IMM` (`<= 56` bits) */
static uint32_t uvm_scan_imm_len(uint64_t bits_msb, int32_t root_sid) {
  int32_t fb = UVM_SCHEMAS[root_sid].fixed_bits;
  if (fb >= 0) return (uint32_t)fb;
  int32_t stk_sid[32];
  int32_t stk_idx[32];
  int sp = 0;
  uint32_t consumed = 0u;
  int32_t sid = root_sid;

  for (;;) {
    const USchema *sn = &UVM_SCHEMAS[sid];
    if (sn->fixed_bits >= 0) {
      consumed += (uint32_t)sn->fixed_bits;
    } else if (sn->kind == 1u) {
      uint32_t w = sn->width;
      uint32_t ord = w ? (uint32_t)(((bits_msb << consumed) >> (64u - w))) : 0u;
      consumed += w;
      sid = UVM_SCHEMA_EDGES[sn->edges_off + (int32_t)ord].target;
      continue;
    } else if (sn->num_edges > 0) {
      stk_sid[sp] = sid;
      stk_idx[sp] = 1;
      sp++;
      sid = UVM_SCHEMA_EDGES[sn->edges_off].target;
      continue;
    }
    while (sp > 0) {
      int32_t psid = stk_sid[sp - 1];
      const USchema *psn = &UVM_SCHEMAS[psid];
      if (stk_idx[sp - 1] < psn->num_edges) {
        sid = UVM_SCHEMA_EDGES[psn->edges_off + (stk_idx[sp - 1]++)].target;
        goto next_imm;
      }
      sp--;
    }
    return consumed;
  next_imm:;
  }
}

/* =========================================================================
 * 6. Core `UVal` Algebraic Operations (`peek`, `wrap`, `match`, `mux`, `demux`)
 * ========================================================================= */

static inline UVal uvm_slice_to_val(
  UVMRuntime *rt, const uint8_t *bytes, int is_input, UPackedBuf *pbuf,
  uint32_t start_bit, uint32_t end_bit, int32_t target_sid
) {
  if (UVM_SCHEMAS[target_sid].repr == UREPR_IMM) {
    uint32_t actual_end = is_input
      ? uvm_resolve_span_end(rt, start_bit, end_bit, target_sid)
      : end_bit;
    return uvm_make_imm_from_bytes(bytes, start_bit, actual_end - start_bit);
  }
  if (is_input) {
    int32_t fb = UVM_SCHEMAS[target_sid].fixed_bits;
    if (end_bit == UVM_SPAN_LAZY_END && fb >= 0) {
      end_bit = start_bit + (uint32_t)fb;
      if (end_bit > rt->payload_end) end_bit = rt->payload_end;
    }
    return uvm_make_span(start_bit, end_bit);
  }
  return uvm_make_packed_slice_share(rt, pbuf, start_bit, end_bit);
}

static inline uint32_t uvm_peek_tag_ord(UVMRuntime *rt, UVal v, int32_t union_sid) {
  uint32_t w = UVM_SCHEMAS[union_sid].width;
  if (w == 0u) return 0u;
  uint64_t low = v & 3ULL;
  if (low == UTAG_IMM) {
    return (uint32_t)(v >> (64u - w));
  }
  if (low == UTAG_HEAP) {
    const UHeapNode *hn = (const UHeapNode *)(uintptr_t)v;
    return (uint32_t)(hn->hdr.tag & 0x7FFFu);
  }
  if (low == UTAG_SPAN) {
    return uvm_peek_u32(rt->input, uvm_span_start(v), w);
  }
  const UPackedSlice *ps = (const UPackedSlice *)(uintptr_t)(v & ~(uint64_t)3ULL);
  return uvm_peek_u32(ps->buf->data, ps->start_bit, w);
}

/* Consumes `child` and wraps under `ord` of `union_sid` */
static UVal uvm_wrap(UVMRuntime *rt, UVal child, int32_t union_sid, uint32_t ord) {
  const USchema *sn = &UVM_SCHEMAS[union_sid];
  uint32_t w = sn->width;

  if (sn->repr == UREPR_IMM) {
    uint32_t clen = uvm_imm_len(child);
    uint64_t cbits = uvm_imm_bits_msb(child);
    uint64_t nbits = w ? (((uint64_t)ord << (64u - w)) | (cbits >> w)) : cbits;
    return uvm_make_imm(nbits, clen + w);
  }

  if (sn->repr == UREPR_PACKED) {
    uint64_t clow = child & 3ULL;
    if (clow == UTAG_IMM) {
      uint32_t clen = uvm_imm_len(child);
      uint64_t cbits = uvm_imm_bits_msb(child);
      if (clen + w <= 56u) {
        uint64_t nbits = w ? (((uint64_t)ord << (64u - w)) | (cbits >> w)) : cbits;
        return uvm_make_imm(nbits, clen + w);
      }
      /* Spill from TAG_IMM to TAG_PACKED with 256-bit front headroom! */
      uint32_t total_bits = clen + w;
      uint32_t cap_bytes = (UVM_PACKED_HEADROOM_BITS + total_bits + 63u) >> 3;
      UPackedBuf *pb = uvm_packed_buf_alloc(rt, cap_bytes);
      uint32_t sbit = UVM_PACKED_HEADROOM_BITS;
      memset(pb->data, 0, cap_bytes);
      if (w > 0u) uvm_write_bits_at(pb->data, sbit, (uint64_t)ord << (64u - w), w);
      if (clen > 0u) uvm_write_bits_at(pb->data, sbit + w, cbits, clen);
      return uvm_make_packed_slice_adopt(rt, pb, sbit, sbit + total_bits);
    }

    if (clow == UTAG_PACKED) {
      UPackedSlice *ps = (UPackedSlice *)(uintptr_t)(child & ~(uint64_t)3ULL);
      if (w == 0u) return child;
      /* O(1) in-place prepend when unique owner and headroom available! */
      if (ps->hdr.rc == 1u && ps->buf->hdr.rc == 1u && ps->start_bit >= w) {
        ps->start_bit -= w;
        uvm_write_bits_at(ps->buf->data, ps->start_bit, (uint64_t)ord << (64u - w), w);
        return child;
      }
      uint32_t clen = ps->end_bit - ps->start_bit;
      uint32_t total_bits = clen + w;
      uint32_t headroom = UVM_PACKED_HEADROOM_BITS;
      uint32_t cap_bytes = (headroom + total_bits + 63u) >> 3;
      UPackedBuf *pb = uvm_packed_buf_alloc(rt, cap_bytes);
      memset(pb->data, 0, ((headroom + w + 63u) >> 3));
      uvm_write_bits_at(pb->data, headroom, (uint64_t)ord << (64u - w), w);
      /* Word-copy `clen` bits to `headroom + w` */
      uint32_t dst_pos = headroom + w, src_pos = ps->start_bit, rem = clen;
      while (rem >= 56u) {
        uvm_write_bits_at(pb->data, dst_pos, uvm_peek_msb64(ps->buf->data, src_pos), 56u);
        dst_pos += 56u;
        src_pos += 56u;
        rem -= 56u;
      }
      if (rem > 0u) uvm_write_bits_at(pb->data, dst_pos, uvm_peek_msb64(ps->buf->data, src_pos), rem);
      uval_drop(rt, child);
      return uvm_make_packed_slice_adopt(rt, pb, headroom, headroom + total_bits);
    }

    if (clow == UTAG_SPAN) {
      int32_t child_sid = UVM_SCHEMA_EDGES[sn->edges_off + (int32_t)ord].target;
      uint32_t s = uvm_span_start(child);
      uint32_t e = uvm_resolve_span_end(rt, s, uvm_span_end(child), child_sid);
      uint32_t clen = e - s;
      if (clen + w <= 56u) {
        uint64_t cbits = clen ? uvm_peek_msb64(rt->input, s) : 0ULL;
        uint64_t nbits = w ? (((uint64_t)ord << (64u - w)) | (cbits >> w)) : cbits;
        return uvm_make_imm(nbits, clen + w);
      }
      if (w == 0u) return child;
      uint32_t total_bits = clen + w;
      uint32_t headroom = UVM_PACKED_HEADROOM_BITS;
      uint32_t cap_bytes = (headroom + total_bits + 63u) >> 3;
      UPackedBuf *pb = uvm_packed_buf_alloc(rt, cap_bytes);
      memset(pb->data, 0, ((headroom + w + 63u) >> 3));
      uvm_write_bits_at(pb->data, headroom, (uint64_t)ord << (64u - w), w);
      uint32_t dst_pos = headroom + w, src_pos = s, rem = clen;
      while (rem >= 56u) {
        uvm_write_bits_at(pb->data, dst_pos, uvm_peek_msb64(rt->input, src_pos), 56u);
        dst_pos += 56u;
        src_pos += 56u;
        rem -= 56u;
      }
      if (rem > 0u) uvm_write_bits_at(pb->data, dst_pos, uvm_peek_msb64(rt->input, src_pos), rem);
      return uvm_make_packed_slice_adopt(rt, pb, headroom, headroom + total_bits);
    }
  }

  /* STRUCT representation: allocate 1-field UHeapNode (24B -> 32B pool) */
  UHeapNode *hn = (UHeapNode *)uvm_obj_alloc(rt, sizeof(UHeapNode) + sizeof(UVal), (uint16_t)ord);
  hn->arity = 1u;
  hn->fields[0] = child;
  rt->stat_heap_allocs++;
  return (UVal)(uintptr_t)hn;
}

/* Consumes `v`, checks `ord == expected_ord`, returns payload under `target_sid` (or `UVAL_FAIL`) */
static UVal uvm_match(UVMRuntime *rt, UVal v, int32_t union_sid, uint32_t expected_ord, int32_t target_sid) {
  if (uvm_peek_tag_ord(rt, v, union_sid) != expected_ord) {
    uval_drop(rt, v);
    return UVAL_FAIL;
  }
  uint32_t w = UVM_SCHEMAS[union_sid].width;
  uint64_t low = v & 3ULL;

  if (low == UTAG_IMM) {
    uint32_t len = uvm_imm_len(v);
    uint64_t bits = uvm_imm_bits_msb(v);
    return uvm_make_imm(w ? (bits << w) : bits, len - w);
  }

  if (low == UTAG_SPAN) {
    uint32_t s = uvm_span_start(v) + w;
    if (s > rt->payload_end) s = rt->payload_end;
    uint32_t e = uvm_span_end(v);
    return uvm_slice_to_val(rt, rt->input, 1, NULL, s, e, target_sid);
  }

  if (low == UTAG_PACKED) {
    UPackedSlice *ps = (UPackedSlice *)(uintptr_t)(v & ~(uint64_t)3ULL);
    uint32_t ns = ps->start_bit + w;
    uint32_t ne = ps->end_bit;
    if (UVM_SCHEMAS[target_sid].repr == UREPR_IMM) {
      UVal imm = uvm_make_imm_from_bytes(ps->buf->data, ns, ne - ns);
      uval_drop(rt, v);
      return imm;
    }
    if (ps->hdr.rc == 1u) {
      ps->start_bit = ns;
      return v;
    }
    UVal shared = uvm_make_packed_slice_share(rt, ps->buf, ns, ne);
    ps->hdr.rc--;
    return shared;
  }

  /* TAG_HEAP */
  UHeapNode *hn = (UHeapNode *)(uintptr_t)v;
  if (!(hn->hdr.tag & UOBJ_FUSED_FLAG)) {
    UVal child = hn->fields[0];
    if (hn->hdr.rc == 1u) {
      uvm_obj_free_raw(rt, &hn->hdr);
      return child;
    }
    hn->hdr.rc--;
    return uval_dup(child);
  }

  /* Standalone match on a fused variant-tuple (`tag = ord | UOBJ_FUSED_FLAG`) */
  if (hn->hdr.rc == 1u) {
    hn->hdr.tag = UOBJ_TUPLE;
    return v;
  }
  uint32_t m = hn->arity;
  UHeapNode *copy = (UHeapNode *)uvm_obj_alloc(rt, sizeof(UHeapNode) + (size_t)m * sizeof(UVal), UOBJ_TUPLE);
  copy->arity = m;
  for (uint32_t i = 0; i < m; i++) copy->fields[i] = uval_dup(hn->fields[i]);
  hn->hdr.rc--;
  rt->stat_heap_allocs++;
  return (UVal)(uintptr_t)copy;
}

static inline UVal uvm_mux(UVMRuntime *rt, int32_t prod_sid, uint32_t count, const UVal *fields) {
  if (count == 0u) return UVAL_UNIT;
  const USchema *sn = &UVM_SCHEMAS[prod_sid];
  if (sn->repr == UREPR_IMM) {
    uint64_t acc = 0ULL;
    uint32_t len = 0u;
    for (uint32_t i = 0; i < count; i++) {
      uint32_t flen = uvm_imm_len(fields[i]);
      if (flen > 0u) {
        acc |= (uvm_imm_bits_msb(fields[i]) >> len);
        len += flen;
      }
    }
    return uvm_make_imm(acc, len);
  }

  UHeapNode *hn = (UHeapNode *)uvm_obj_alloc(rt, sizeof(UHeapNode) + (size_t)count * sizeof(UVal), UOBJ_TUPLE);
  hn->arity = count;
  for (uint32_t i = 0; i < count; i++) hn->fields[i] = fields[i];
  rt->stat_heap_allocs++;
  return (UVal)(uintptr_t)hn;
}

static inline UVal uvm_wrap_mux(UVMRuntime *rt, uint32_t ord, uint32_t count, const UVal *fields) {
  UHeapNode *hn = (UHeapNode *)uvm_obj_alloc(
    rt, sizeof(UHeapNode) + (size_t)count * sizeof(UVal), (uint16_t)(ord | UOBJ_FUSED_FLAG)
  );
  hn->arity = count;
  for (uint32_t i = 0; i < count; i++) hn->fields[i] = fields[i];
  rt->stat_heap_allocs++;
  return (UVal)(uintptr_t)hn;
}

static void uvm_demux_slow(UVMRuntime *rt, UVal v, int32_t prod_sid, uint32_t count, UVal *out_fields) {
  uint64_t low = v & 3ULL;
  const USchema *sn = &UVM_SCHEMAS[prod_sid];
  const USchemaEdge *edges = &UVM_SCHEMA_EDGES[sn->edges_off];

  if (low == UTAG_IMM) {
    uint64_t rem_bits = uvm_imm_bits_msb(v);
    for (uint32_t i = 0; i < count; i++) {
      int32_t csid = edges[i].target;
      uint32_t flen = uvm_scan_imm_len(rem_bits, csid);
      out_fields[i] = uvm_make_imm(rem_bits, flen);
      rem_bits = (flen >= 64u) ? 0ULL : (rem_bits << flen);
    }
    return;
  }

  int is_span = (low == UTAG_SPAN);
  const UPackedSlice *ps = is_span ? NULL : (const UPackedSlice *)(uintptr_t)(v & ~(uint64_t)3ULL);
  const uint8_t *bytes = is_span ? rt->input : ps->buf->data;
  UPackedBuf *pbuf = is_span ? NULL : ps->buf;
  uint32_t cur = is_span ? uvm_span_start(v) : ps->start_bit;
  uint32_t end = is_span ? uvm_span_end(v) : ps->end_bit;

  for (uint32_t i = 0; i < count; i++) {
    int32_t csid = edges[i].target;
    uint32_t fend;
    if (i + 1u == count) {
      fend = end;
    } else if (UVM_SCHEMAS[csid].fixed_bits >= 0) {
      fend = cur + (uint32_t)UVM_SCHEMAS[csid].fixed_bits;
      if (is_span && fend > rt->payload_end) fend = rt->payload_end;
    } else if (is_span) {
      fend = uvm_split_lookup_or_scan(rt, cur, csid);
    } else {
      fend = uvm_scan_payload(rt, bytes, cur, end, csid, 0);
    }
    out_fields[i] = uvm_slice_to_val(rt, bytes, is_span, pbuf, cur, fend, csid);
    cur = fend;
  }
  if (!is_span) uval_drop(rt, v);
}

static inline void uvm_demux(UVMRuntime *rt, UVal v, int32_t prod_sid, uint32_t count, UVal *out_fields) {
  if (count == 0u) {
    uval_drop(rt, v);
    return;
  }
  if ((v & 3ULL) == UTAG_HEAP) {
    UHeapNode *hn = (UHeapNode *)(uintptr_t)v;
    if (hn->hdr.rc == 1u) {
      for (uint32_t i = 0; i < count; i++) out_fields[i] = hn->fields[i];
      uvm_obj_free_raw(rt, &hn->hdr);
    } else {
      hn->hdr.rc--;
      for (uint32_t i = 0; i < count; i++) out_fields[i] = uval_dup(hn->fields[i]);
    }
    return;
  }
  uvm_demux_slow(rt, v, prod_sid, count, out_fields);
}

static int uvm_match_demux_slow(
  UVMRuntime *rt, UVal v, int32_t union_sid, uint32_t expected_ord,
  int32_t prod_sid, uint32_t count, UVal *out_fields
) {
  UVal prod = uvm_match(rt, v, union_sid, expected_ord, prod_sid);
  if (!prod) return 0;
  uvm_demux(rt, prod, prod_sid, count, out_fields);
  return 1;
}

static inline int uvm_match_demux(
  UVMRuntime *rt, UVal v, int32_t union_sid, uint32_t expected_ord,
  int32_t prod_sid, uint32_t count, UVal *out_fields
) {
  if (__builtin_expect((v & 3ULL) == UTAG_HEAP, 1)) {
    UHeapNode *hn = (UHeapNode *)(uintptr_t)v;
    uint32_t tag = hn->hdr.tag;
    if ((tag & 0x7FFFu) != expected_ord) {
      uval_drop(rt, v);
      return 0;
    }
    if (__builtin_expect((tag & UOBJ_FUSED_FLAG) != 0u, 1)) {
      if (__builtin_expect(hn->hdr.rc == 1u, 1)) {
        for (uint32_t i = 0; i < count; i++) out_fields[i] = hn->fields[i];
        uvm_obj_free_raw(rt, &hn->hdr);
      } else {
        hn->hdr.rc--;
        for (uint32_t i = 0; i < count; i++) out_fields[i] = uval_dup(hn->fields[i]);
      }
      return 1;
    }
  }
  return uvm_match_demux_slow(rt, v, union_sid, expected_ord, prod_sid, count, out_fields);
}

/* =========================================================================
 * 7. Iterative Output Wire Serialization (`uvm_emit_val_to_bw`) & Coerce
 * ========================================================================= */

typedef struct {
  UVal val;
  int32_t sid;
  uint8_t drop_on_pop;
} UEmitItem;

static void uvm_emit_val_to_bw(UVMRuntime *rt, UBitWriter *bw, UVal root_val, int32_t root_sid, int consume_root) {
  UEmitItem *stk = (UEmitItem *)rt->emit_stack;
  uint32_t sp = 0u;
  UVal cur = root_val;
  int32_t sid = root_sid;
  int own = consume_root;

  for (;;) {
    uint64_t low = cur & 3ULL;
    if (low == UTAG_IMM) {
      uvm_bw_write_msb(rt, bw, uvm_imm_bits_msb(cur), uvm_imm_len(cur));
    } else if (low == UTAG_SPAN) {
      uint32_t s = uvm_span_start(cur);
      uint32_t e = uvm_resolve_span_end(rt, s, uvm_span_end(cur), sid);
      uvm_bw_copy_bits(rt, bw, rt->input, s, e);
    } else if (low == UTAG_PACKED) {
      const UPackedSlice *ps = (const UPackedSlice *)(uintptr_t)(cur & ~(uint64_t)3ULL);
      uvm_bw_copy_bits(rt, bw, ps->buf->data, ps->start_bit, ps->end_bit);
      if (own) uval_drop(rt, cur);
    } else {
      /* TAG_HEAP */
      UHeapNode *hn = (UHeapNode *)(uintptr_t)cur;
      const USchema *sn = &UVM_SCHEMAS[sid];
      if (sn->kind == 1u) {
        uint32_t ord = (uint32_t)(hn->hdr.tag & 0x7FFFu);
        if (sn->width > 0u) uvm_bw_write_u32(rt, bw, ord, sn->width);
        int32_t csid = UVM_SCHEMA_EDGES[sn->edges_off + (int32_t)ord].target;

        if (!(hn->hdr.tag & UOBJ_FUSED_FLAG)) {
          UVal child = hn->fields[0];
          if (own) {
            if (hn->hdr.rc == 1u) {
              uvm_obj_free_raw(rt, &hn->hdr);
            } else {
              hn->hdr.rc--;
              own = 0;
            }
          }
          cur = child;
          sid = csid;
          continue;
        }
        /* Fused variant-tuple: step directly into product fields of `csid`! */
        sid = csid;
        sn = &UVM_SCHEMAS[sid];
      }

      /* Product `UHeapNode` (or unwrapped fused variant-tuple) */
      uint32_t m = hn->arity;
      if (m == 0u) {
        if (own) uval_drop(rt, cur);
      } else {
        int free_now = (own && hn->hdr.rc == 1u);
        int child_own = own;
        if (own && !free_now) {
          hn->hdr.rc--;
          child_own = 0;
        }
        const USchemaEdge *edges = &UVM_SCHEMA_EDGES[sn->edges_off];
        /* Push fields `m - 1` down to `1` onto `emit_stack`, tail-loop on field `0`! */
        if (sp + m > rt->emit_cap) {
          uint32_t ncap = rt->emit_cap ? rt->emit_cap * 2u : 256u;
          while (ncap < sp + m) ncap *= 2u;
          UEmitItem *next = (UEmitItem *)uvm_arena_alloc_from(rt, &rt->chunks, &rt->cur_chunk, (size_t)ncap * sizeof(UEmitItem));
          if (sp > 0u) memcpy(next, stk, (size_t)sp * sizeof(UEmitItem));
          rt->emit_stack = stk = next;
          rt->emit_cap = ncap;
        }
        for (uint32_t i = m - 1u; i >= 1u; i--) {
          stk[sp++] = (UEmitItem){ hn->fields[i], edges[i].target, (uint8_t)child_own };
        }
        UVal first = hn->fields[0];
        int32_t first_sid = edges[0].target;
        if (free_now) uvm_obj_free_raw(rt, &hn->hdr);
        cur = first;
        sid = first_sid;
        own = child_own;
        continue;
      }
    }

    if (sp == 0u) return;
    UEmitItem nxt = stk[--sp];
    cur = nxt.val;
    sid = nxt.sid;
    own = nxt.drop_on_pop;
  }
}

/* Structural subtype/representation coercion `src_sid -> dst_sid` (consumes `v`) */
static UVal uvm_coerce(UVMRuntime *rt, UVal v, int32_t src_sid, int32_t dst_sid) {
  if (src_sid == dst_sid) return v;
  const USchema *ssn = &UVM_SCHEMAS[src_sid];
  const USchema *dsn = &UVM_SCHEMAS[dst_sid];
  if (ssn->kind != dsn->kind) {
    uval_drop(rt, v);
    return UVAL_FAIL;
  }
  if (ssn->kind == 1u) {
    uint32_t sord = uvm_peek_tag_ord(rt, v, src_sid);
    if ((int32_t)sord >= ssn->num_edges) {
      uval_drop(rt, v);
      return UVAL_FAIL;
    }
    const USchemaEdge *sedge = &UVM_SCHEMA_EDGES[ssn->edges_off + (int32_t)sord];
    int32_t dord = -1;
    int32_t dtarget = -1;
    for (int32_t j = 0; j < dsn->num_edges; j++) {
      const USchemaEdge *dedge = &UVM_SCHEMA_EDGES[dsn->edges_off + j];
      if (dedge->tag_id == sedge->tag_id) {
        dord = j;
        dtarget = dedge->target;
        break;
      }
    }
    if (dord < 0) {
      uval_drop(rt, v);
      return UVAL_FAIL;
    }
    UVal payload = uvm_match(rt, v, src_sid, sord, sedge->target);
    if (!payload) return UVAL_FAIL;
    UVal coerced = uvm_coerce(rt, payload, sedge->target, dtarget);
    if (!coerced) return UVAL_FAIL;
    return uvm_wrap(rt, coerced, dst_sid, (uint32_t)dord);
  }

  /* Product coercion */
  if (ssn->num_edges != dsn->num_edges) {
    uval_drop(rt, v);
    return UVAL_FAIL;
  }
  uint32_t m = (uint32_t)ssn->num_edges;
  if (m == 0u) {
    uval_drop(rt, v);
    return UVAL_UNIT;
  }
  UVal stack_fields[16];
  UVal *fbuf = m <= 16u ? stack_fields : (UVal *)uvm_scratch_alloc(rt, (size_t)m * sizeof(UVal));
  uvm_demux(rt, v, src_sid, m, fbuf);
  for (uint32_t i = 0; i < m; i++) {
    int32_t st = UVM_SCHEMA_EDGES[ssn->edges_off + i].target;
    int32_t dt = UVM_SCHEMA_EDGES[dsn->edges_off + i].target;
    if (st != dt) {
      UVal cf = uvm_coerce(rt, fbuf[i], st, dt);
      if (!cf) {
        for (uint32_t j = i + 1u; j < m; j++) uval_drop(rt, fbuf[j]);
        return UVAL_FAIL;
      }
      fbuf[i] = cf;
    }
  }
  return uvm_mux(rt, dst_sid, m, fbuf);
}

/* =========================================================================
 * 8. Synchronous `@kernel` Bit-Slice Cursors, Output Builders & MWTR Tables
 * ========================================================================= */

typedef struct {
  UVal orig_val;
  const uint8_t *bytes;
  UPackedBuf *pbuf; /* non-NULL if backed by TAG_PACKED */
  int is_input;     /* 1 if backed by rt->input (TAG_SPAN) */
  uint32_t pos;
  uint32_t end;
  uint64_t imm_word; /* big-endian scratch word if orig_val was TAG_IMM */
  uint8_t imm_bytes[24];
} UKernIn;

typedef struct {
  UBitWriter push_bw;
  int has_push;

  uint8_t *unsh_buf;
  uint32_t unsh_cap_bytes;
  uint32_t unsh_start;
  uint32_t unsh_end;

  UVal final_val;
  int closed;
} UKernOut;

typedef struct {
  uint8_t *buf;
  uint32_t cap_bytes;
  uint32_t len_bits;
  uint8_t inline_buf[32];
} UKernStack;

static inline void uvm_kin_init(UVMRuntime *rt, UKernIn *ki, UVal v, int32_t sid) {
  ki->orig_val = v;
  uint64_t low = v & 3ULL;
  if (low == UTAG_IMM) {
    uint32_t len = uvm_imm_len(v);
    memset(ki->imm_bytes, 0, sizeof(ki->imm_bytes));
    uvm_store_be64(ki->imm_bytes, uvm_imm_bits_msb(v));
    ki->bytes = ki->imm_bytes;
    ki->pbuf = NULL;
    ki->is_input = 0;
    ki->pos = 0u;
    ki->end = len;
  } else if (low == UTAG_SPAN) {
    uint32_t s = uvm_span_start(v);
    ki->bytes = rt->input;
    ki->pbuf = NULL;
    ki->is_input = 1;
    ki->pos = s;
    ki->end = uvm_resolve_span_end(rt, s, uvm_span_end(v), sid);
  } else if (low == UTAG_PACKED) {
    UPackedSlice *ps = (UPackedSlice *)(uintptr_t)(v & ~(uint64_t)3ULL);
    ki->bytes = ps->buf->data;
    ki->pbuf = ps->buf;
    ki->is_input = 0;
    ki->pos = ps->start_bit;
    ki->end = ps->end_bit;
  } else {
    /* Fallback: serialize STRUCT UVal into a scratch bit-buffer */
    UBitWriter bw;
    uvm_bw_init(rt, &bw, 128u);
    uvm_emit_val_to_bw(rt, &bw, v, sid, 0);
    uint32_t nbits = uvm_bw_finish_bytes(rt, &bw);
    ki->bytes = bw.buf;
    ki->pbuf = NULL;
    ki->is_input = 0;
    ki->pos = 0u;
    ki->end = nbits;
  }
}

static inline void uvm_kout_init(UKernOut *ko) {
  ko->has_push = 0;
  ko->unsh_buf = NULL;
  ko->unsh_cap_bytes = 0u;
  ko->unsh_start = 0u;
  ko->unsh_end = 0u;
  ko->final_val = UVAL_FAIL;
  ko->closed = 0;
}

static inline void uvm_kout_push_bits(UVMRuntime *rt, UKernOut *ko, uint32_t word, uint32_t w) {
  if (w == 0u) return;
  if (!ko->has_push) {
    uvm_bw_init(rt, &ko->push_bw, 128u);
    ko->has_push = 1;
  }
  uvm_bw_write_u32(rt, &ko->push_bw, word, w);
}

static void uvm_kout_unshift_bits(UVMRuntime *rt, UKernOut *ko, uint32_t word, uint32_t w) {
  if (w == 0u) return;
  if (!ko->unsh_buf) {
    uint32_t cap = 256u;
    ko->unsh_buf = (uint8_t *)uvm_scratch_alloc(rt, (size_t)cap + 24u);
    memset(ko->unsh_buf, 0, cap + 24u);
    ko->unsh_cap_bytes = cap;
    ko->unsh_start = (cap - 16u) * 8u; /* leave 128 bits tail room for small tail splice! */
    ko->unsh_end = ko->unsh_start;
  } else if (ko->unsh_start < w) {
    uint32_t old_cap = ko->unsh_cap_bytes;
    uint32_t new_cap = old_cap * 2u;
    while ((new_cap - old_cap) * 8u < w + 256u) new_cap *= 2u;
    uint8_t *nbuf = (uint8_t *)uvm_scratch_alloc(rt, (size_t)new_cap + 24u);
    uint32_t delta_bytes = new_cap - old_cap;
    memset(nbuf, 0, delta_bytes);
    memcpy(nbuf + delta_bytes, ko->unsh_buf, old_cap);
    memset(nbuf + new_cap, 0, 24u);
    ko->unsh_buf = nbuf;
    ko->unsh_cap_bytes = new_cap;
    ko->unsh_start += delta_bytes * 8u;
    ko->unsh_end += delta_bytes * 8u;
  }
  ko->unsh_start -= w;
  uvm_write_bits_at(ko->unsh_buf, ko->unsh_start, (uint64_t)word << (64u - w), w);
}

static UVal uvm_raw_bits_to_val(UVMRuntime *rt, const uint8_t *bytes, uint32_t start, uint32_t end, int32_t out_sid) {
  uint32_t len = end - start;
  if (len <= 56u) {
    return uvm_make_imm_from_bytes(bytes, start, len);
  }
  uint32_t headroom = UVM_PACKED_HEADROOM_BITS;
  uint32_t cap_bytes = (headroom + len + 63u) >> 3;
  UPackedBuf *pb = uvm_packed_buf_alloc(rt, cap_bytes);
  memset(pb->data, 0, headroom >> 3);
  if ((start & 7u) == 0u) {
    uint32_t nbytes = (len + 7u) >> 3;
    memcpy(pb->data + (headroom >> 3), bytes + (start >> 3), nbytes);
  } else {
    uint32_t dpos = headroom, spos = start, rem = len;
    while (rem >= 56u) {
      uvm_write_bits_at(pb->data, dpos, uvm_peek_msb64(bytes, spos), 56u);
      dpos += 56u;
      spos += 56u;
      rem -= 56u;
    }
    if (rem > 0u) uvm_write_bits_at(pb->data, dpos, uvm_peek_msb64(bytes, spos), rem);
  }
  (void)out_sid;
  return uvm_make_packed_slice_adopt(rt, pb, headroom, headroom + len);
}

static void uvm_kout_finalize(UVMRuntime *rt, UKernOut *ko, UKernIn *spliced_in, int32_t out_sid) {
  if (ko->closed) return;
  ko->closed = 1;

  uint32_t push_len = ko->has_push ? ((ko->push_bw.byte_pos << 3) + ko->push_bw.acc_bits) : 0u;
  uint32_t unsh_len = ko->unsh_end - ko->unsh_start;
  uint32_t tail_len = spliced_in ? (spliced_in->end - spliced_in->pos) : 0u;
  uint32_t total = push_len + unsh_len + tail_len;

  /* Case 1: Pure zero-copy splice (`push_len == 0 && unsh_len == 0`)! */
  if (push_len == 0u && unsh_len == 0u && spliced_in) {
    if (total <= 56u) {
      ko->final_val = uvm_make_imm_from_bytes(spliced_in->bytes, spliced_in->pos, total);
      return;
    }
    if (spliced_in->is_input) {
      ko->final_val = uvm_make_span(spliced_in->pos, spliced_in->end);
      return;
    }
    if (spliced_in->pbuf) {
      ko->final_val = uvm_make_packed_slice_share(rt, spliced_in->pbuf, spliced_in->pos, spliced_in->end);
      return;
    }
    ko->final_val = uvm_raw_bits_to_val(rt, spliced_in->bytes, spliced_in->pos, spliced_in->end, out_sid);
    return;
  }

  /* Case 2: Only unshift + tiny tail (e.g. `_lsb_add` unshifting sum bits onto 2-bit `|_`)! */
  if (push_len == 0u && unsh_len > 0u) {
    if (tail_len == 0u) {
      ko->final_val = uvm_raw_bits_to_val(rt, ko->unsh_buf, ko->unsh_start, ko->unsh_end, out_sid);
      return;
    }
    if (tail_len <= 56u && (ko->unsh_end + tail_len <= ko->unsh_cap_bytes * 8u)) {
      uvm_write_bits_at(ko->unsh_buf, ko->unsh_end, uvm_peek_msb64(spliced_in->bytes, spliced_in->pos), tail_len);
      ko->unsh_end += tail_len;
      ko->final_val = uvm_raw_bits_to_val(rt, ko->unsh_buf, ko->unsh_start, ko->unsh_end, out_sid);
      return;
    }
  }

  /* Case 3: Small prefix pushed ahead of a unique TAG_PACKED buffer with headroom! */
  if (unsh_len == 0u && push_len > 0u && push_len <= 56u && spliced_in && spliced_in->pbuf &&
      (spliced_in->orig_val & 3ULL) == UTAG_PACKED) {
    UPackedSlice *ps = (UPackedSlice *)(uintptr_t)(spliced_in->orig_val & ~(uint64_t)3ULL);
    if (ps->hdr.rc == 1u && ps->buf->hdr.rc == 1u && spliced_in->pos >= push_len && total > 56u) {
      uvm_bw_finish_bytes(rt, &ko->push_bw);
      uint32_t new_start = spliced_in->pos - push_len;
      uvm_write_bits_at(ps->buf->data, new_start, uvm_peek_msb64(ko->push_bw.buf, 0u), push_len);
      ko->final_val = uvm_make_packed_slice_share(rt, ps->buf, new_start, spliced_in->end);
      return;
    }
  }

  /* Case 4: General concatenation into `ko->push_bw` */
  if (!ko->has_push) {
    uvm_bw_init(rt, &ko->push_bw, ((total + 7u) >> 3) + 32u);
    ko->has_push = 1;
  }
  if (unsh_len > 0u) {
    uvm_bw_copy_bits(rt, &ko->push_bw, ko->unsh_buf, ko->unsh_start, ko->unsh_end);
  }
  if (tail_len > 0u) {
    uvm_bw_copy_bits(rt, &ko->push_bw, spliced_in->bytes, spliced_in->pos, spliced_in->end);
  }
  uint32_t final_bits = uvm_bw_finish_bytes(rt, &ko->push_bw);
  ko->final_val = uvm_raw_bits_to_val(rt, ko->push_bw.buf, 0u, final_bits, out_sid);
}

static inline void uvm_kout_handoff_adopt(UVMRuntime *rt, UKernOut *ko, UVal tail_val, int32_t out_sid) {
  if (!ko->has_push && ko->unsh_end == ko->unsh_start) {
    ko->final_val = tail_val;
    ko->closed = 1;
    return;
  }
  UKernIn hki;
  uvm_kin_init(rt, &hki, tail_val, out_sid);
  uvm_kout_finalize(rt, ko, &hki, out_sid);
  uval_drop(rt, tail_val);
}

static UVal uvm_kslice_remaining(UVMRuntime *rt, const UKernIn *ki, int32_t sid) {
  uint32_t len = ki->end - ki->pos;
  if (len <= 56u || UVM_SCHEMAS[sid].repr == UREPR_IMM) {
    return uvm_make_imm_from_bytes(ki->bytes, ki->pos, len);
  }
  if (ki->is_input) {
    return uvm_make_span(ki->pos, ki->end);
  }
  if (ki->pbuf) {
    return uvm_make_packed_slice_share(rt, ki->pbuf, ki->pos, ki->end);
  }
  return uvm_raw_bits_to_val(rt, ki->bytes, ki->pos, ki->end, sid);
}

/* Kernel LIFO bit-stack helpers (`stack s : bits`) */
static inline void uvm_kstack_init(UKernStack *ks) {
  ks->buf = ks->inline_buf;
  ks->cap_bytes = sizeof(ks->inline_buf);
  ks->len_bits = 0u;
  memset(ks->inline_buf, 0, sizeof(ks->inline_buf));
}

static inline void uvm_kstack_push(UVMRuntime *rt, UKernStack *ks, uint32_t word, uint32_t w) {
  if (w == 0u) return;
  if (((ks->len_bits + w + 7u) >> 3) + 16u > ks->cap_bytes) {
    uint32_t ncap = ks->cap_bytes * 2u;
    while (((ks->len_bits + w + 7u) >> 3) + 16u > ncap) ncap *= 2u;
    uint8_t *nbuf = (uint8_t *)uvm_scratch_alloc(rt, (size_t)ncap + 16u);
    memset(nbuf, 0, ncap + 16u);
    memcpy(nbuf, ks->buf, (ks->len_bits + 7u) >> 3);
    ks->buf = nbuf;
    ks->cap_bytes = ncap;
  }
  /* Push `w` LSBs of `word` MSB-first onto top (`ks->len_bits`) */
  uvm_write_bits_at(ks->buf, ks->len_bits, (uint64_t)word << (64u - w), w);
  ks->len_bits += w;
}

static inline uint32_t uvm_kstack_peek_top(const UKernStack *ks, uint32_t d) {
  /* Top bit is at `ks->len_bits - 1`; `ktvm_bs_peek_top` places top-most bit at MSB of `d`-bit result! */
  uint32_t res = 0u;
  for (uint32_t i = 0; i < d; i++) {
    uint32_t bpos = ks->len_bits - 1u - i;
    uint32_t bit = (ks->buf[bpos >> 3] >> (7u - (bpos & 7u))) & 1u;
    res = (res << 1) | bit;
  }
  return res;
}

static inline uint32_t uvm_kstack_pop(UKernStack *ks, uint32_t w) {
  uint32_t res = uvm_kstack_peek_top(ks, w);
  ks->len_bits -= w;
  return res;
}

/* Synchronous MWTR table loops!
 * Returns: 2 = goto short fallback, 3 = goto exit (`*exit_out`), 4 = fail */
static inline uint32_t uvm_compress_bits(uint32_t val, int32_t width, uint32_t mask) {
  uint32_t out = 0u;
  int32_t bit_pos = 0;
  for (int32_t i = 0; i < width; i++) {
    if ((mask >> i) & 1u) {
      if ((val >> i) & 1u) out |= (1u << bit_pos);
      bit_pos++;
    }
  }
  return out;
}

static inline uint32_t uvm_load_u32_le(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static int uvm_exec_chunk_table(
  UVMRuntime *rt, const UTableMeta *tm, int32_t *q_reg,
  UKernIn *in0, UKernIn *in1, UKernOut *out0, UKernOut *out1, int32_t *exit_out
) {
  int32_t q = q_reg ? *q_reg : 0;
  const uint32_t raw0 = (uint32_t)tm->raw_bits0;
  const uint32_t raw1 = (uint32_t)tm->raw_bits1;

  for (;;) {
    if (in0->end - in0->pos < raw0) {
      if (q_reg) *q_reg = q;
      return 2;
    }
    if (in1 && (in1->end - in1->pos < raw1)) {
      if (q_reg) *q_reg = q;
      return 2;
    }
    uint32_t r0 = raw0 ? uvm_peek_u32(in0->bytes, in0->pos, raw0) : 0u;
    if (tm->mask0 >= 0) r0 = uvm_compress_bits(r0, tm->raw_bits0, (uint32_t)tm->mask0);
    uint32_t idx = ((uint32_t)q << tm->eff_bits0) | r0;
    if (in1) {
      uint32_t r1 = raw1 ? uvm_peek_u32(in1->bytes, in1->pos, raw1) : 0u;
      if (tm->mask1 >= 0) r1 = uvm_compress_bits(r1, tm->raw_bits1, (uint32_t)tm->mask1);
      idx = (idx << tm->eff_bits1) | r1;
    }
    const uint8_t *e = tm->entries + ((size_t)idx << 4);
    uint8_t kcode = e[0];
    if (kcode == 2u) {
      if (q_reg) *q_reg = q;
      return 2;
    }
    if (kcode == 3u) return 4;

    in0->pos += e[2];
    if (in1) in1->pos += e[3];

    if (out0 && e[4] > 0u) {
      uint32_t ew0 = uvm_load_u32_le(e + 8);
      if (tm->out_mode0) uvm_kout_unshift_bits(rt, out0, ew0, e[4]);
      else uvm_kout_push_bits(rt, out0, ew0, e[4]);
    }
    if (out1 && e[5] > 0u) {
      uint32_t ew1 = uvm_load_u32_le(e + 12);
      if (tm->out_mode1) uvm_kout_unshift_bits(rt, out1, ew1, e[5]);
      else uvm_kout_push_bits(rt, out1, ew1, e[5]);
    }

    if (kcode == 1u) {
      if (q_reg) *q_reg = q;
      *exit_out = e[1];
      return 3;
    }
    q = e[1];
  }
}

static int uvm_exec_stack_table(
  UVMRuntime *rt, const UTableMeta *tm, int32_t *q_reg,
  UKernIn *in0, UKernStack *st, UKernOut *out0, int32_t *exit_out
) {
  int32_t q = q_reg ? *q_reg : 0;
  const uint32_t raw0 = (uint32_t)tm->raw_bits0;

  for (;;) {
    if (in0->end - in0->pos < raw0) {
      if (q_reg) *q_reg = q;
      return 2;
    }
    uint32_t sb = raw0 ? uvm_peek_u32(in0->bytes, in0->pos, raw0) : 0u;
    uint32_t d = st->len_bits < (uint32_t)tm->w_stack ? st->len_bits : (uint32_t)tm->w_stack;
    uint32_t st_code = 0u;
    if (tm->mask0 == 1) {
      st_code = d;
    } else if (d > 0u) {
      st_code = ((1u << d) - 1u) + uvm_kstack_peek_top(st, d);
    }
    uint32_t idx = ((((uint32_t)q << raw0) | sb) * (uint32_t)tm->stack_stride) + st_code;
    const uint8_t *e = tm->entries + ((size_t)idx << 4);
    uint8_t kcode = e[0];
    if (kcode == 2u) {
      if (q_reg) *q_reg = q;
      return 2;
    }
    if (kcode == 3u) return 4;

    in0->pos += e[2];
    if (e[3] > 0u) uvm_kstack_pop(st, e[3]);
    if (e[4] > 0u) uvm_kstack_push(rt, st, uvm_load_u32_le(e + 8), e[4]);
    if (e[5] > 0u) {
      uint32_t ew = uvm_load_u32_le(e + 12);
      if (tm->out_mode0) uvm_kout_unshift_bits(rt, out0, ew, e[5]);
      else uvm_kout_push_bits(rt, out0, ew, e[5]);
    }
    if (kcode == 1u) {
      if (q_reg) *q_reg = q;
      *exit_out = e[1];
      return 3;
    }
    q = e[1];
  }
}

static int uvm_exec_fsm_table(
  UVMRuntime *rt, const UTableMeta *tm, UKernIn *in0,
  UKernOut *out0, UKernOut *out1, int32_t *exit_out
) {
  const uint32_t raw0 = (uint32_t)tm->raw_bits0;
  if (in0->end - in0->pos < raw0) return 2;
  uint32_t idx = raw0 ? uvm_peek_u32(in0->bytes, in0->pos, raw0) : 0u;
  const uint8_t *e = tm->entries + ((size_t)idx << 4);
  uint8_t kcode = e[0];
  if (kcode == 2u) return 2;
  if (kcode == 3u) return 4;

  in0->pos += e[2];
  if (out0 && e[4] > 0u) uvm_kout_push_bits(rt, out0, uvm_load_u32_le(e + 8), e[4]);
  if (out1 && e[5] > 0u) uvm_kout_push_bits(rt, out1, uvm_load_u32_le(e + 12), e[5]);
  *exit_out = e[1];
  return 3;
}

/* =========================================================================
 * 9. Continuation & Speculation Stack Helpers + External Entry Lifecycle
 * ========================================================================= */

static void uvm_ensure_val_stack(UVMRuntime *rt, uint32_t needed) {
  if (needed <= rt->val_cap) return;
  uint32_t ncap = rt->val_cap ? rt->val_cap * 2u : 512u;
  while (ncap < needed) ncap *= 2u;
  UVal *next = (UVal *)uvm_arena_alloc_from(rt, &rt->chunks, &rt->cur_chunk, (size_t)ncap * sizeof(UVal));
  if (rt->val_top > 0u) memcpy(next, rt->val_stack, (size_t)rt->val_top * sizeof(UVal));
  rt->val_stack = next;
  rt->val_cap = ncap;
}

static inline void uvm_push_cont(UVMRuntime *rt, int32_t resume_pc, uint32_t caller_base, int32_t out_slot) {
  if (rt->cont_top == rt->cont_cap) {
    uint32_t ncap = rt->cont_cap ? rt->cont_cap * 2u : 256u;
    UContFrame *next = (UContFrame *)uvm_arena_alloc_from(rt, &rt->chunks, &rt->cur_chunk, (size_t)ncap * sizeof(UContFrame));
    if (rt->cont_top > 0u) memcpy(next, rt->cont_stack, (size_t)rt->cont_top * sizeof(UContFrame));
    rt->cont_stack = next;
    rt->cont_cap = ncap;
  }
  rt->cont_stack[rt->cont_top++] = (UContFrame){ resume_pc, (int32_t)caller_base, out_slot, 0 };
  rt->stat_cont_pushes++;
}

static inline void uvm_push_spec(
  UVMRuntime *rt, int32_t fail_pc, uint32_t cont_depth, uint32_t val_top,
  uint32_t frame_base, int32_t slot_lo, int32_t slot_hi
) {
  if (rt->spec_top == rt->spec_cap) {
    uint32_t ncap = rt->spec_cap ? rt->spec_cap * 2u : 64u;
    USpecFrame *next = (USpecFrame *)uvm_arena_alloc_from(rt, &rt->chunks, &rt->cur_chunk, (size_t)ncap * sizeof(USpecFrame));
    if (rt->spec_top > 0u) memcpy(next, rt->spec_stack, (size_t)rt->spec_top * sizeof(USpecFrame));
    rt->spec_stack = next;
    rt->spec_cap = ncap;
  }
  rt->spec_stack[rt->spec_top++] = (USpecFrame){ fail_pc, cont_depth, val_top, frame_base, slot_lo, slot_hi };
}

#ifndef UVM_LIVE_VALUES
/* Generated wire entry evaluator */
static UVal uvm_eval_entry(UVMRuntime *rt, UVal root_in);
#endif

#ifdef UVM_WIRE_PROVIDERS
#ifdef __wasm__
__attribute__((import_module("uvm"), import_name("wire_dispatch")))
extern int32_t uvm_host_wire_dispatch(
  uint32_t slot, const uint8_t *input, uint32_t input_size,
  const uint8_t **output, uint32_t *output_size);

uint8_t *uvm_provider_alloc(uint32_t size) {
  if (!G_RT.provider_active || size > UVM_SPAN_MAX_BIT / 8u) return NULL;
  return (uint8_t *)uvm_scratch_alloc(&G_RT, (size_t)size + 24u);
}

uint32_t uvm_provider_dispatches(void) { return G_RT.provider_stats.dispatches; }
uint32_t uvm_provider_accepted(void) { return G_RT.provider_stats.accepted; }
uint32_t uvm_provider_fallbacks(void) { return G_RT.provider_stats.fallbacks; }
#endif

static UVal uvm_read_provider_output(
  UVMRuntime *rt, const uint8_t *raw, uint32_t size,
  const uint8_t *header, uint32_t header_bits, int32_t sid
) {
  if (!raw || size > UVM_SPAN_MAX_BIT / 8u || size * 8u < header_bits) return UVAL_FAIL;
  uint32_t full = header_bits >> 3;
  uint32_t rem = header_bits & 7u;
  uint8_t mask = (uint8_t)(0xffu << (8u - rem));
  if (memcmp(raw, header, full) != 0 ||
      (rem != 0u && (raw[full] & mask) != (header[full] & mask))) return UVAL_FAIL;

  /* The bit reader needs a guard, including for host-owned frames. */
  uint8_t *bytes = (uint8_t *)uvm_scratch_alloc(rt, (size_t)size + 24u);
  memcpy(bytes, raw, size);
  memset(bytes + size, 0, 24u);
  uint32_t limit = size * 8u;
  uint32_t end = uvm_scan_payload(rt, bytes, header_bits, limit, sid, 2);
  if (end == UINT32_MAX || limit - end >= 8u ||
      uvm_peek_u32(bytes, end, limit - end) != 0u) return UVAL_FAIL;
  return uvm_raw_bits_to_val(rt, bytes, header_bits, end, sid);
}

static int32_t uvm_try_wire_provider(
  UVMRuntime *rt, uint32_t slot, UVal value,
  const uint8_t *in_header, uint32_t in_bits, int32_t in_sid,
  const uint8_t *out_header, uint32_t out_bits, int32_t out_sid, UVal *result
) {
  if (rt->provider_fault) return UVM_PROVIDER_ERROR;
  rt->provider_stats.dispatches++;
#ifndef __wasm__
  if (!rt->provider_dispatch) {
    rt->provider_stats.fallbacks++;
    return UVM_PROVIDER_DECLINED;
  }
#endif
  UScratchMark mark = uvm_scratch_mark(rt);
  UBitWriter input;
  uvm_bw_init(rt, &input, 256u);
  uvm_bw_copy_bits(rt, &input, in_header, 0u, in_bits);
  uvm_emit_val_to_bw(rt, &input, value, in_sid, 0);
  uint32_t input_size = (uvm_bw_finish_bytes(rt, &input) + 7u) >> 3;
  const uint8_t *output = NULL;
  uint32_t output_size = 0u;
  rt->provider_active = 1;
#ifdef __wasm__
  int32_t status = uvm_host_wire_dispatch(slot, input.buf, input_size, &output, &output_size);
#else
  int32_t status = rt->provider_dispatch(
    rt->provider_context, slot, input.buf, input_size, &output, &output_size
  );
#endif
  rt->provider_active = 0;
  if (status == UVM_PROVIDER_OK) {
    *result = uvm_read_provider_output(rt, output, output_size, out_header, out_bits, out_sid);
    if (!*result) status = UVM_PROVIDER_ERROR;
  }
  uvm_scratch_restore(rt, mark);
  switch (status) {
    case UVM_PROVIDER_OK:
    case UVM_PROVIDER_FAILED:
      rt->provider_stats.accepted++;
      return status;
    case UVM_PROVIDER_DECLINED:
      rt->provider_stats.fallbacks++;
      return status;
    default:
      rt->provider_fault = 1;
      return UVM_PROVIDER_ERROR;
  }
}
#endif

static void uvm_reset_arenas(UVMRuntime *rt) {
  /* Bump storage and freelists are reused between complete requests. */
  for (UChunk *c = rt->chunks; c; c = c->next) c->used = 0u;
  rt->cur_chunk = NULL;
  for (uint32_t i = 0; i < UVM_NUM_POOLS; i++) rt->pools[i] = NULL;

  for (UChunk *c = rt->scratch_chunks; c; c = c->next) c->used = 0u;
  rt->cur_scratch = NULL;

  rt->drop_stack = NULL;
  rt->drop_cap = 0u;
  rt->scan_stack = NULL;
  rt->scan_cap = 0u;
  rt->active_bit = NULL;
  rt->active_cap = 0u;
  rt->emit_stack = NULL;
  rt->emit_cap = 0u;
  rt->val_stack = NULL;
  rt->val_cap = 0u;
  rt->val_top = 0u;
  rt->cont_stack = NULL;
  rt->cont_cap = 0u;
  rt->cont_top = 0u;
  rt->spec_stack = NULL;
  rt->spec_cap = 0u;
  rt->spec_top = 0u;
  rt->live_rc_objects = 0;
}

static uint8_t *uvm_prepare_runtime(UVMRuntime *rt, uint32_t size) {
  /* Every absolute input bit offset must fit in a span endpoint. */
  if (size > UVM_SPAN_MAX_BIT / 8u) return NULL;
  uvm_reset_arenas(rt);

#ifndef UVM_LIVE_VALUES
  if (!rt->split_cache) {
    /* Allocate persistent 64K-entry split cache once outside resettable chunks */
    size_t sc_bytes = (size_t)UVM_SPLIT_CACHE_SIZE * sizeof(USplitEntry);
#ifdef __wasm__
    UChunk *sc_ch = uvm_raw_alloc_chunk(rt, sc_bytes);
    rt->split_cache = (USplitEntry *)uvm_chunk_base(sc_ch);
#else
    rt->split_cache = (USplitEntry *)calloc(UVM_SPLIT_CACHE_SIZE, sizeof(USplitEntry));
    if (!rt->split_cache) uvm_trap("split_cache calloc failed");
    rt->arena_reserved_bytes += sc_bytes;
#endif
    memset(rt->split_cache, 0, sc_bytes);
    rt->split_epoch = 1u;
  } else {
    rt->split_epoch++;
    if (rt->split_epoch == 0u) {
      memset(rt->split_cache, 0, (size_t)UVM_SPLIT_CACHE_SIZE * sizeof(USplitEntry));
      rt->split_epoch = 1u;
    }
  }
#endif

  rt->stat_heap_allocs = 0u;
  rt->stat_heap_reuses = 0u;
  rt->stat_packed_allocs = 0u;
  rt->stat_split_hits = 0u;
  rt->stat_cont_pushes = 0u;
  rt->stat_kernel_calls = 0u;
#ifdef UVM_WIRE_PROVIDERS
  rt->provider_stats = (UVMWireProviderStats){ 0u, 0u, 0u };
  rt->provider_fault = 0;
  rt->provider_active = 0;
#endif

  rt->input_bytes = size;
  rt->input = (uint8_t *)uvm_scratch_alloc(rt, (size_t)size + 24u);
  memset(rt->input + size, 0, 24u);
  return rt->input;
}

#ifndef UVM_LIVE_VALUES
uint8_t *uvm_prepare(uint32_t size) { return uvm_prepare_runtime(&G_RT, size); }

/* Status codes:
 *   0 = OK (`uvm_output()` / `uvm_output_size()` contain complete k-wire frame)
 *   1 = FAILED (ordinary K partial failure `⊥`)
 *   2 = MALFORMED (invalid k-wire header, invalid union tag, truncation, or nonzero pad bits)
 *   3 = HOST_ERROR (a hosted provider failed at the boundary) */
static int uvm_run_runtime(UVMRuntime *rt, int trusted) {
  int32_t hdr_bits = uvm_verify_input_header(rt);
  if (hdr_bits < 0) return 2;

  uint32_t in_total_bits = rt->input_bytes * 8u;
  uint32_t end_bit;
  uint32_t payload_end;
  if (!trusted) {
    end_bit = uvm_scan_payload(rt, rt->input, (uint32_t)hdr_bits, in_total_bits, UVM_IN_SCHEMA_ID, 1);
    if (end_bit == UINT32_MAX || in_total_bits - end_bit >= 8u) return 2;
    uint32_t pad_bits = in_total_bits - end_bit;
    if (pad_bits > 0u && uvm_peek_u32(rt->input, end_bit, pad_bits) != 0u) return 2;
    payload_end = end_bit;
  } else {
    int32_t fb = UVM_SCHEMAS[UVM_IN_SCHEMA_ID].fixed_bits;
    if (fb >= 0) {
      end_bit = (uint32_t)hdr_bits + (uint32_t)fb;
      if (end_bit > in_total_bits) return 2;
      payload_end = end_bit;
    } else {
      end_bit = UVM_SPAN_LAZY_END;
      payload_end = in_total_bits;
    }
  }

  rt->payload_start = (uint32_t)hdr_bits;
  rt->payload_end = payload_end;

  UVal root_in = uvm_slice_to_val(rt, rt->input, 1, NULL, (uint32_t)hdr_bits, end_bit, UVM_IN_SCHEMA_ID);
  UVal result = uvm_eval_entry(rt, root_in);
#ifdef UVM_WIRE_PROVIDERS
  if (rt->provider_fault) {
    uval_drop(rt, result);
    return UVM_WIRE_HOST_ERROR;
  }
#endif
  if (result == UVAL_FAIL) return 1;

  UBitWriter out_bw;
  uint32_t est_cap = rt->input_bytes > 256u ? rt->input_bytes : 256u;
  uvm_bw_init(rt, &out_bw, est_cap + (uint32_t)((UVM_OUT_HDR_BITS + 7) >> 3) + 32u);
  uvm_bw_copy_bits(rt, &out_bw, UVM_OUT_HDR_BYTES, 0u, (uint32_t)UVM_OUT_HDR_BITS);
  uvm_emit_val_to_bw(rt, &out_bw, result, UVM_OUT_SCHEMA_ID, 1);
  uint32_t out_bits = uvm_bw_finish_bytes(rt, &out_bw);

  rt->output = out_bw.buf;
  rt->output_bytes = (out_bits + 7u) >> 3;
  return 0;
}

int uvm_run(void) { return uvm_run_runtime(&G_RT, 0); }
int uvm_run_trusted(void) { return uvm_run_runtime(&G_RT, 1); }
#endif

#if !defined(__wasm__) && (defined(UVM_WIRE_PROVIDERS) || defined(UVM_LIVE_VALUES))
static void uvm_free_chunks(UChunk *chunk) {
  while (chunk) {
    UChunk *next = chunk->next;
    free(chunk);
    chunk = next;
  }
}
#endif

#if defined(UVM_WIRE_PROVIDERS) && !defined(__wasm__)
typedef struct {
  UVMWireGuard guard;
  UVMWireDispatch invoke;
  void *context;
} UBoundWireProvider;

typedef struct {
  UBoundWireProvider *providers;
  uint32_t count;
} UBoundWireSlot;

typedef struct {
  UBoundWireSlot *slots;
  uint32_t count;
} UBoundWireRegistry;

UVMWireInstance *uvm_wire_instance_new(UVMWireDispatch dispatch, void *context) {
  UVMRuntime *rt = (UVMRuntime *)calloc(1u, sizeof(UVMRuntime));
  if (rt) {
    rt->provider_dispatch = dispatch;
    rt->provider_context = context;
  }
  return rt;
}

static int uvm_nonempty(const char *text) { return text && text[0]; }

static const char *uvm_check_wire_provider(const UVMWireProvider *row) {
  static const char alphabet[] = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz";
  const char *hash = row->contract.hash;
  if (!hash || hash[0] != '@' || strlen(hash) != 45u || strspn(hash + 1, alphabet) != 44u) return "hash";
  if (!uvm_nonempty(row->contract.input_key)) return "input layout";
  if (!uvm_nonempty(row->contract.output_key)) return "output layout";
  if (!uvm_nonempty(row->id)) return "implementation ID";
  if (!uvm_nonempty(row->version)) return "implementation version";
  if (!row->target || (strcmp(row->target, "native") && strcmp(row->target, "wasm"))) return "target";
  if (!row->abi_version) return "ABI version";
  if (!uvm_nonempty(row->calling_convention)) return "calling convention";
  for (uint32_t i = 0; i < row->capability_count; i++) {
    if (!row->capabilities || !uvm_nonempty(row->capabilities[i])) return "capabilities";
  }
  if (!row->invoke) return "implementation callback";
  return NULL;
}

static int uvm_wire_provider_matches(
  const UVMWireSlot *slot, const UVMWireProvider *row,
  const char *const *capabilities, uint32_t capability_count
) {
  if (row->abi_version != UVM_WIRE_PROVIDER_ABI || strcmp(row->target, "native") ||
      strcmp(row->calling_convention, UVM_WIRE_PROVIDER_CALL) ||
      strcmp(row->contract.hash, slot->hash) || strcmp(row->contract.input_key, slot->input_key) ||
      strcmp(row->contract.output_key, slot->output_key)) return 0;
  for (uint32_t i = 0; i < row->capability_count; i++) {
    uint32_t j = 0u;
    while (j < capability_count && strcmp(row->capabilities[i], capabilities[j])) j++;
    if (j == capability_count) return 0;
  }
  return 1;
}

static void uvm_free_wire_registry(void *context) {
  UBoundWireRegistry *registry = (UBoundWireRegistry *)context;
  for (uint32_t i = 0; i < registry->count; i++) free(registry->slots[i].providers);
  free(registry->slots);
  free(registry);
}

static int32_t uvm_dispatch_wire_registry(
  void *context, uint32_t slot, const uint8_t *input, uint32_t size,
  const uint8_t **output, uint32_t *output_size
) {
  const UBoundWireRegistry *registry = (const UBoundWireRegistry *)context;
  if (slot >= registry->count) return UVM_PROVIDER_ERROR;
  const UBoundWireSlot *bound = &registry->slots[slot];
  for (uint32_t i = 0; i < bound->count; i++) {
    const UBoundWireProvider *provider = &bound->providers[i];
    if (provider->guard) {
      int admitted = provider->guard(provider->context, slot, input, size);
      if (admitted == 0) continue;
      if (admitted != 1) return UVM_PROVIDER_ERROR;
    }
    *output = NULL;
    *output_size = 0u;
    int32_t status = provider->invoke(provider->context, slot, input, size, output, output_size);
    if (status != UVM_PROVIDER_DECLINED) return status;
  }
  return UVM_PROVIDER_DECLINED;
}

UVMWireInstance *uvm_wire_registry_instance_new(
  const UVMWireProvider *rows, uint32_t row_count,
  const char *const *capabilities, uint32_t capability_count, const char **invalid_field
) {
  const char *error = NULL;
  if (row_count && !rows) error = "registry";
  for (uint32_t i = 0; !error && i < row_count; i++) error = uvm_check_wire_provider(&rows[i]);
  for (uint32_t i = 0; !error && i < capability_count; i++) {
    if (!capabilities || !uvm_nonempty(capabilities[i])) error = "host capabilities";
  }
  if (invalid_field) *invalid_field = error;
  if (error) return NULL;
  if (!row_count) {
    UVMWireInstance *instance = uvm_wire_instance_new(NULL, NULL);
    if (!instance && invalid_field) *invalid_field = "allocation";
    return instance;
  }

  UBoundWireRegistry *registry = (UBoundWireRegistry *)calloc(1u, sizeof(UBoundWireRegistry));
  if (!registry) goto allocation_failed;
  uint32_t slot_count;
  const UVMWireSlot *slots = uvm_wire_slots(&slot_count);
  registry->slots = (UBoundWireSlot *)calloc(slot_count, sizeof(UBoundWireSlot));
  if (!registry->slots) goto allocation_failed;
  registry->count = slot_count;
  for (uint32_t i = 0; i < slot_count; i++) {
    UBoundWireSlot *bound = &registry->slots[i];
    for (uint32_t j = 0; j < row_count; j++) {
      if (uvm_wire_provider_matches(&slots[i], &rows[j], capabilities, capability_count)) bound->count++;
    }
    if (!bound->count) continue;
    bound->providers = (UBoundWireProvider *)calloc(bound->count, sizeof(UBoundWireProvider));
    if (!bound->providers) goto allocation_failed;
    uint32_t next = 0u;
    for (uint32_t j = 0; j < row_count; j++) {
      const UVMWireProvider *row = &rows[j];
      if (uvm_wire_provider_matches(&slots[i], row, capabilities, capability_count)) {
        bound->providers[next++] = (UBoundWireProvider){ row->guard, row->invoke, row->context };
      }
    }
  }
  UVMWireInstance *instance = uvm_wire_instance_new(uvm_dispatch_wire_registry, registry);
  if (!instance) goto allocation_failed;
  instance->provider_context_free = uvm_free_wire_registry;
  return instance;

allocation_failed:
  if (registry) uvm_free_wire_registry(registry);
  if (invalid_field) *invalid_field = "allocation";
  return NULL;
}

void uvm_wire_instance_free(UVMWireInstance *instance) {
  if (!instance || instance->instance_running) return;
  uvm_free_chunks(instance->chunks);
  uvm_free_chunks(instance->scratch_chunks);
  free(instance->split_cache);
  if (instance->provider_context_free) instance->provider_context_free(instance->provider_context);
  free(instance);
}

static int uvm_wire_instance_run_mode(
  UVMWireInstance *instance, const uint8_t *input, uint32_t input_size,
  const uint8_t **output, uint32_t *output_size, int trusted
) {
  if (!instance || instance->instance_running || !output || !output_size) return UVM_WIRE_HOST_ERROR;
  *output = NULL;
  *output_size = 0u;
  if (input_size && !input) return UVM_WIRE_MALFORMED;
  uint8_t *buffer = uvm_prepare_runtime(instance, input_size);
  if (!buffer) return UVM_WIRE_MALFORMED;
  if (input_size) memcpy(buffer, input, input_size);
  instance->instance_running = 1;
  int status = uvm_run_runtime(instance, trusted);
  instance->instance_running = 0;
  if (status == UVM_WIRE_OK) {
    *output = instance->output;
    *output_size = instance->output_bytes;
  }
  return status;
}

int uvm_wire_instance_run(
  UVMWireInstance *instance, const uint8_t *input, uint32_t input_size,
  const uint8_t **output, uint32_t *output_size
) {
  return uvm_wire_instance_run_mode(instance, input, input_size, output, output_size, 0);
}

int uvm_wire_instance_run_trusted(
  UVMWireInstance *instance, const uint8_t *input, uint32_t input_size,
  const uint8_t **output, uint32_t *output_size
) {
  return uvm_wire_instance_run_mode(instance, input, input_size, output, output_size, 1);
}

UVMWireProviderStats uvm_wire_instance_stats(const UVMWireInstance *instance) {
  return instance->provider_stats;
}
#endif

uint8_t *uvm_output(void) { return G_RT.output; }
uint32_t uvm_output_size(void) { return G_RT.output_bytes; }
uint32_t uvm_stat_heap_allocs(void) { return G_RT.stat_heap_allocs; }
uint32_t uvm_stat_heap_reuses(void) { return G_RT.stat_heap_reuses; }
uint32_t uvm_stat_packed_allocs(void) { return G_RT.stat_packed_allocs; }
uint32_t uvm_stat_split_hits(void) { return G_RT.stat_split_hits; }
uint32_t uvm_stat_cont_pushes(void) { return G_RT.stat_cont_pushes; }
uint32_t uvm_stat_kernel_calls(void) { return G_RT.stat_kernel_calls; }
int32_t  uvm_live_rc_objects(void) { return G_RT.live_rc_objects; }

#endif /* UVM_RUNTIME_H */
