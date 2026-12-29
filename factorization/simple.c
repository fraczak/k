/* C11 template for the generated simple grammars. All offsets count bits.
   The caller owns the input throughout the call. A nonzero emit result
   interrupts the execution immediately. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

enum { K_DONE, K_MEMORY, K_INTERRUPT, K_INVALID, K_REJECT };

typedef struct {
  uint32_t *data;
  size_t len, cap;
} k_stack;

static inline int k_push(k_stack *s, const uint32_t *ids, size_t count) {
  const size_t max = SIZE_MAX / sizeof(*ids);
  if (count > max - s->len) return 0;
  size_t need = s->len + count;
  if (need > s->cap) {
    size_t cap = s->cap ? s->cap : 64;
    while (cap < need) cap = cap > max / 2 ? max : cap * 2;
    uint32_t *data = realloc(s->data, cap * sizeof(*ids));
    if (!data) return 0;
    s->cap = cap;
    s->data = data;
  }
  memcpy(s->data + s->len, ids, count * sizeof(*ids));
  s->len = need;
  return 1;
}

#define STOP(code) do { result = (code); goto finish; } while (0)
#define REJECT(i) STOP(K_REJECT + (int64_t)(i))
#define PUSH(ids) do { \
  if (!k_push(&stack, ids, sizeof(ids) / sizeof(*ids))) STOP(K_MEMORY); \
} while (0)
#define EMIT(i) do { if (emit(ctx, i)) STOP(K_INTERRUPT); } while (0)

/* Return K_DONE with the first unread position, or an error code. The
   output on rejection is the action prefix up to the failing instruction. */
int64_t k_simple(uint32_t entry, const uint8_t *wire, size_t bytes, size_t *pos,
                 int (*emit)(void *, uint32_t), void *ctx) {
  if (bytes > SIZE_MAX / 8 || *pos > bytes * 8) return K_INVALID;
  const size_t limit = bytes * 8;
  k_stack stack = {0};
  int64_t result = K_DONE;
  /* A constant grammar may have no reads, pushes or emissions. */
  (void)wire; (void)limit; (void)emit; (void)ctx; (void)k_push;
  switch (entry) {
      /* STARTS */
      default: STOP(K_INVALID);
  }
  while (stack.len) {
    switch (stack.data[--stack.len]) {
      /* INSTRUCTIONS */
      default: STOP(K_INVALID);
    }
  }
finish:
  free(stack.data);
  return result;
}

#undef STOP
#undef REJECT
#undef PUSH
#undef EMIT
