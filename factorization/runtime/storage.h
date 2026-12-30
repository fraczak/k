/* One allocation lifetime per invocation, shared with the Wasm kernel.
 * The native kernels retain their own arenas across server requests. */
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#include <stddef.h>
#include <stdint.h>
#ifndef __wasm__
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#else
static uintptr_t k_top;
#ifdef K_FACTOR_TAPE
void *memset(void *p, int b, size_t n) {
  for (size_t i = 0; i < n; i++) ((uint8_t *)p)[i] = (uint8_t)b;
  return p;
}
void *memcpy(void *p, const void *q, size_t n) {
  for (size_t i = 0; i < n; i++) ((uint8_t *)p)[i] = ((const uint8_t *)q)[i];
  return p;
}
int memcmp(const void *p, const void *q, size_t n) {
  for (size_t i = 0; i < n; i++) {
    int d = ((const uint8_t *)p)[i] - ((const uint8_t *)q)[i];
    if (d) return d;
  }
  return 0;
}
#else
void *memset(void *, int, size_t);
void *memcpy(void *, const void *, size_t);
#endif
#endif

static void k_exhausted(void) {
#ifdef __wasm__
  __builtin_trap();
#else
  fputs("K factor workspace exhausted\n", stderr);
  exit(5);
#endif
}

#ifndef __wasm__
typedef struct KPage { struct KPage *prev; size_t left; uint8_t data[]; } KPage;
static KPage *k_page;
#endif
static void k_reset(void) {
#ifdef __wasm__
  extern uint8_t __heap_base;
  k_top = ((uintptr_t)&__heap_base + 15u) & ~(uintptr_t)15;
#else
  while (k_page) {
    KPage *old = k_page;
    k_page = old->prev;
    free(old);
  }
#endif
}

static void *k_alloc(size_t n, size_t width) {
  if (n > (INT32_MAX - 16u) / width) k_exhausted();
  size_t size = (n * width + 15u) & ~(size_t)15;
  if (!size) return NULL;
#ifdef __wasm__
  if (k_top > UINT32_MAX - 65536u - size) k_exhausted();
  uintptr_t start = k_top;
  k_top += size;
  size_t need = (k_top + 65535u) >> 16, have = __builtin_wasm_memory_size(0);
  if (need > have && __builtin_wasm_memory_grow(0, need - have) == (size_t)-1) k_exhausted();
  return memset((void *)start, 0, size);
#else
  if (!k_page || size > k_page->left) {
    size_t cap = size < 65536u ? 65536u : size;
    KPage *p = calloc(1, sizeof(KPage) + cap);
    if (!p) k_exhausted();
    p->prev = k_page;
    p->left = cap;
    k_page = p;
  }
  k_page->left -= size;
  return k_page->data + k_page->left;
#endif
}

#if defined(__wasm__) && defined(K_FACTOR_TAPE)
/* libc allocation interface for the freestanding kTVM kernel. */
static void *malloc(size_t n) {
  if (n > INT32_MAX - 16u) k_exhausted();
  size_t *base = k_alloc(n + 16u, 1);
  *base = n;
  return (uint8_t *)base + 16;
}
static void *realloc(void *p, size_t n) {
  void *next = malloc(n);
  if (p) {
    size_t old = *(size_t *)((uint8_t *)p - 16);
    memcpy(next, p, old < n ? old : n);
  }
  return next;
}
static void *calloc(size_t n, size_t width) { return k_alloc(n, width); }
static void free(void *p) { (void)p; }
#endif

#define K_NEW(T, n) ((T *)k_alloc((n), sizeof(T)))
#define K_VEC(T) struct { T *v; uint32_t n, cap; }
static void *k_grow(void *old, uint32_t *cap, size_t width) {
  uint32_t n = *cap ? *cap * 2 : 4;
  void *v = k_alloc(n, width);
  if (old) memcpy(v, old, *cap * width);
  *cap = n;
  return v;
}
#define K_ADD(a, ...) do { \
  if ((a).n == (a).cap) (a).v = k_grow((a).v, &(a).cap, sizeof(*(a).v)); \
  (a).v[(a).n++] = (__VA_ARGS__); \
} while (0)
