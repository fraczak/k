#include "krt.h"
#include <assert.h>
#include <stdlib.h>
#include <string.h>

extern k_result k_main(k_rt *, k_value *);

int main(void) {
  k_rt *inputs = k_rt_new(), *run = k_rt_new();
  k_wire_input in = k_read_packed_envelope(stdin, inputs);
  assert(in.value && k_value_is_packed(in.value));
  assert(k_rt_view_stats(inputs).views == 1 && k_rt_view_stats(inputs).opened == 0);
  k_result result = k_main(run, in.value);
  assert(result.status == K_STATUS_OK && !k_value_is_packed(result.value));
  k_value *elements[24], *cell = in.value;
  for (size_t i = 0; i < 24; i++) {
    k_value *pair = k_variant_payload(cell);
    elements[i] = k_product_get(pair, "car");
    assert(k_value_is_packed(elements[i]));
    cell = k_product_get(pair, "cdr");
  }
  cell = result.value;
  for (size_t i = 24; i > 0; i--) {
    k_value *pair = k_variant_payload(cell);
    assert(k_product_get(pair, "car") == elements[i - 1]);
    cell = k_product_get(pair, "cdr");
  }
  assert(k_variant_tag_matches(cell, "nil", 3));
  k_view_stats before = k_rt_view_stats(inputs);
  assert(before.opened == 2 * 24 + 1);
  size_t length;
  unsigned char *output = k_encode_wire_as(in.pattern, result.value, &length);
  assert(output && fwrite(output, 1, length, stdout) == length);
  assert(k_rt_view_stats(inputs).opened == before.opened);
  assert(k_rt_view_stats(inputs).forwarded_bits >= 24 * 64);
  free(output);

  // Supply the same logical list with constructed products in another slot
  // order. The compiler's predicted field index is only a hint.
  k_value *shuffled = k_variant(inputs, "nil", k_unit(inputs));
  for (size_t i = 24; i > 0; i--) {
    k_value *pair = k_product(inputs, 2);
    k_product_set(pair, "cdr", shuffled);
    k_product_set(pair, "car", elements[i - 1]);
    shuffled = k_variant(inputs, "cons", pair);
  }
  k_result reordered = k_main(run, shuffled);
  assert(reordered.status == K_STATUS_OK && k_equal(reordered.value, result.value));

  // Decode with the legacy C interface and run the very same compiled entry.
  unsigned char *original = k_encode_wire_as(in.pattern, in.value, &length);
  k_wire_input eager = k_decode_wire_envelope(original, length, inputs);
  assert(original);
  // Keep an unopened view beyond the lifetime of its caller-owned frame.
  k_wire_input retained = k_decode_packed_envelope(original, length, inputs);
  k_value *root = retained.value;
  k_wire_input_free(retained);
  free(original);
  assert(k_variant_tag_matches(root, "cons", 4));
  assert(k_product_get(k_variant_payload(root), "car"));
  assert(eager.value && !k_value_is_packed(eager.value));
  k_result again = k_main(run, eager.value);
  assert(again.status == K_STATUS_OK && k_equal(again.value, result.value));
  k_wire_input_free(eager);

  // Adding a tag before "end" changes its ordinal. A raw span copy would
  // silently change the terminator into another recursive data constructor.
  k_pattern_edge edges[] = {{"a", 1, 0}, {"b", 1, 0}, {"c", 1, 0}, {"end", 3, 1}};
  k_pattern_node nodes[] = {{KP_CLOSED_UNION, 4, edges}, {KP_CLOSED_PRODUCT, 0, NULL}};
  k_pattern widened = {2, nodes};
  unsigned char *reencoded = k_encode_wire_as(&widened, elements[0], &length);
  assert(reencoded);
  k_wire_input decoded = k_decode_wire_envelope(reencoded, length, inputs);
  free(reencoded);
  assert(decoded.value && k_equal(decoded.value, elements[0]));
  k_wire_input_free(decoded);

  // The caller may release the parsed envelope and the original input bytes.
  k_wire_input_free(in);
  assert(k_variant_tag_matches(elements[0], "b", 1));
  k_rt_free(run);
  k_rt_free(inputs);
  return 0;
}
