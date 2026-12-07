#ifndef UVM_IEEE_MUL_H
#define UVM_IEEE_MUL_H

#include <stdint.h>

#ifndef __wasm__
#include <float.h>
#include <string.h>
#define UVM_BIT_COPY memcpy
#else
#define UVM_BIT_COPY __builtin_memcpy
#endif

/* Zero denotes a decline. Every admitted product has a nonzero exponent. */
static inline uint64_t uvm_ieee_mul_exact_normal(uint64_t x, uint64_t y) {
#if defined(__wasm__) || (FLT_RADIX == 2 && DBL_MANT_DIG == 53 && DBL_MAX_EXP == 1024 && DBL_MIN_EXP == -1021)
  if (sizeof(double) != sizeof(uint64_t)) return 0;
#ifndef __wasm__
  const double one = 1.0;
  uint64_t one_bits;
  UVM_BIT_COPY(&one_bits, &one, sizeof(one_bits));
  if (one_bits != UINT64_C(0x3ff0000000000000)) return 0;
#endif
  const uint64_t fraction_mask = UINT64_C(0x000fffffffffffff);
  const int32_t ex = (int32_t)((x >> 52) & 2047u);
  const int32_t ey = (int32_t)((y >> 52) & 2047u);
  const int32_t er = ex + ey - 1023;
  if (((x | y) & fraction_mask) || ex < 1 || ex > 2046 || ey < 1 || ey > 2046 || er < 1 || er > 2046) return 0;

  double a, b;
  UVM_BIT_COPY(&a, &x, sizeof(a));
  UVM_BIT_COPY(&b, &y, sizeof(b));
  const double product = a * b;
  uint64_t result;
  UVM_BIT_COPY(&result, &product, sizeof(result));
  return result;
#else
  (void)x;
  (void)y;
  return 0;
#endif
}

#undef UVM_BIT_COPY
#endif
