#include "krt.h"
#include <assert.h>

int main(void) {
  k_rt *rt = k_rt_new();
  assert(rt);
  k_value *tail = k_unit(rt);
  k_rt_checkpoint base_mark = k_rt_mark(rt);

  const size_t depth = 180000;
  k_value *chain = tail;
  for (size_t i = 0; i < depth; i++) {
    chain = k_variant_borrowed_direct_n(rt, "next", 4, chain);
  }
  k_value *pair = k_product(rt, 2);
  k_product_set(pair, "left", chain);
  k_product_set(pair, "right", chain);

  // The retained graph is larger than the allocation since the tail mark.
  k_rt_tail_mark mark = {base_mark, k_rt_mark(rt)};
  assert(k_rt_alloc(rt, 4 * 1024 * 1024));
  pair = k_rt_compact(rt, pair, &mark);

  chain = k_product_get(pair, "left");
  assert(chain && chain == k_product_get(pair, "right"));
  for (size_t i = 0; i < depth; i++) {
    assert(k_variant_tag_matches(chain, "next", 4));
    chain = k_variant_payload(chain);
  }
  assert(chain == tail);
  k_rt_free(rt);
  return 0;
}
