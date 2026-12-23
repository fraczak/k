#include "krt.h"

#include <stddef.h>
#include <stdlib.h>
#include <string.h>

enum {
  K_ARENA_BLOCK_SIZE = 4194304
};

/* Generated code uses these numbers and the offsets in `k_value` and `k_field`, see kvm2llvm.mjs. */
typedef enum {
  K_VALUE_PRODUCT = 1,
  K_VALUE_VARIANT,
  K_VALUE_FORWARDED = 99
} k_value_kind;

typedef struct {
  char *label;
  size_t label_length;
  k_value *value;
} k_field;

typedef struct k_arena_block {
  struct k_arena_block *next;
  size_t used;
  size_t capacity;
  unsigned char data[];
} k_arena_block;

struct k_value {
  k_value_kind kind;
  k_rt *rt;
  union {
    struct {
      size_t count;
      size_t capacity;
      k_field *fields;
    } product;
    struct {
      char *tag;
      size_t tag_length;
      k_value *payload;
    } variant;
  } as;
};

struct k_rt {
  k_arena_block *blocks;
  k_value *unit_cache;
  k_value *bit0_cache;
  k_value *bit1_cache;
  int has_reusable_blocks;
  k_arena_block *spare_blocks; // freed by a compaction and kept for the next one
};

static size_t align_size(size_t size) {
  size_t alignment = sizeof(max_align_t);
  return (size + alignment - 1) & ~(alignment - 1);
}

static k_arena_block *reuse_arena_block(k_rt *rt, size_t size) {
  if (!rt->has_reusable_blocks || rt->blocks == NULL) return NULL;
  rt->has_reusable_blocks = 0;
  for (k_arena_block **link = &rt->blocks->next; *link != NULL; link = &(*link)->next) {
    k_arena_block *block = *link;
    if (block->used != 0) continue;
    rt->has_reusable_blocks = 1;
    if (block->capacity < size) continue;
    *link = block->next;
    block->next = rt->blocks;
    rt->blocks = block;
    return block;
  }
  return NULL;
}

static k_arena_block *take_block(k_arena_block **list) {
  k_arena_block *block = *list;
  if (block != NULL) *list = block->next;
  return block;
}

static void *rt_alloc(k_rt *rt, size_t size) {
  if (rt == NULL) return NULL;
  size = align_size(size == 0 ? 1 : size);
  k_arena_block *block = rt->blocks;
  if (block == NULL || block->capacity - block->used < size) {
    block = reuse_arena_block(rt, size);
    if (block == NULL) {
      size_t capacity = size > K_ARENA_BLOCK_SIZE ? size : K_ARENA_BLOCK_SIZE;
      if (capacity == K_ARENA_BLOCK_SIZE) block = take_block(&rt->spare_blocks);
      if (block == NULL) block = malloc(sizeof(k_arena_block) + capacity);
      if (block == NULL) {
        fprintf(stderr, "kVM: could not allocate a %zu-byte arena block\n", capacity);
        abort();
      }
      block->next = rt->blocks;
      block->used = 0;
      block->capacity = capacity;
      rt->blocks = block;
    }
  }
  void *ptr = block->data + block->used;
  block->used += size;
  return ptr;
}

void *k_rt_alloc(k_rt *rt, size_t size) {
  return rt_alloc(rt, size);
}

static char *copy_text(char *copy, const char *text, size_t length) {
  if (copy == NULL) abort();
  if (length > 0) memcpy(copy, text, length);
  copy[length] = 0;
  return copy;
}

static char *rt_memdup_text(k_rt *rt, const char *text, size_t length) {
  return copy_text(rt_alloc(rt, length + 1), text, length);
}

static int bytes_equal(const char *a, size_t a_length, const char *b, size_t b_length) {
  if (a_length != b_length) return 0;
  if (a == b) return 1;
  return a_length == 0 || memcmp(a, b, a_length) == 0;
}

static int numeric_label_index(const char *label, size_t label_length, size_t *out) {
  if (label == NULL || label_length == 0) return 0;
  size_t value = 0;
  for (size_t i = 0; i < label_length; i++) {
    unsigned char ch = (unsigned char)label[i];
    if (ch < '0' || ch > '9') return 0;
    size_t digit = (size_t)(ch - '0');
    if (value > (((size_t)-1) - digit) / 10) return 0;
    value = value * 10 + digit;
  }
  *out = value;
  return 1;
}

static k_value *alloc_product_value(k_rt *rt, size_t count) {
  if (rt == NULL) return NULL;
  size_t header_size = align_size(sizeof(k_value));
  if (count > (((size_t)-1) - header_size) / sizeof(k_field)) abort();
  size_t fields_size = count * sizeof(k_field);
  unsigned char *memory = rt_alloc(rt, header_size + fields_size);
  k_value *product = (k_value *)memory;
  product->kind = K_VALUE_PRODUCT;
  product->rt = rt;
  product->as.product.count = 0;
  product->as.product.capacity = count;
  product->as.product.fields = count == 0 ? NULL : (k_field *)(memory + header_size);
  if (count > 0) memset(product->as.product.fields, 0, fields_size);
  return product;
}

static k_value *alloc_variant_value(k_rt *rt, const char *tag, size_t tag_length, k_value *payload) {
  if (rt == NULL || tag == NULL) return NULL;
  k_value *variant = rt_alloc(rt, sizeof(k_value));
  variant->kind = K_VALUE_VARIANT;
  variant->rt = rt;
  variant->as.variant.tag = (char *)tag;
  variant->as.variant.tag_length = tag_length;
  variant->as.variant.payload = payload;
  return variant;
}

k_rt *k_rt_new(void) {
  return calloc(1, sizeof(k_rt));
}

static void forget_cached_values(k_rt *rt) {
  rt->unit_cache = NULL;
  rt->bit0_cache = NULL;
  rt->bit1_cache = NULL;
}

void k_rt_reset(k_rt *rt) {
  k_rt_rewind(rt, (k_rt_checkpoint){0});
}

k_rt_checkpoint k_rt_mark(k_rt *rt) {
  k_rt_checkpoint mark = {0, 0};
  if (rt == NULL || rt->blocks == NULL) return mark;
  mark.block = rt->blocks;
  mark.used = rt->blocks->used;
  return mark;
}

void k_rt_rewind(k_rt *rt, k_rt_checkpoint mark) {
  if (rt == NULL) return;
  k_arena_block *block = rt->blocks;
  rt->has_reusable_blocks = block != NULL && block != mark.block && block->next != NULL;
  for (; block != NULL && block != mark.block; block = block->next) block->used = 0;
  if (block != NULL) block->used = mark.used;
  forget_cached_values(rt);
}

static int is_after_mark(k_rt *rt, const void *ptr, k_rt_checkpoint mark) {
  if (rt == NULL || ptr == NULL) return 0;
  const uintptr_t p = (uintptr_t)ptr;
  for (k_arena_block *b = rt->blocks; b != NULL; b = b->next) {
    const size_t start = b == mark.block ? mark.used : 0;
    if (p >= (uintptr_t)(b->data + start) && p < (uintptr_t)(b->data + b->capacity)) return 1;
    if (b == mark.block) break;
  }
  return 0;
}

static size_t bytes_since_mark(k_rt *rt, k_rt_checkpoint mark) {
  size_t total = 0;
  k_arena_block *block = rt->blocks;
  for (; block != NULL && block != mark.block; block = block->next) total += block->used;
  return block != NULL && block->used > mark.used ? total + block->used - mark.used : total;
}

/* The staging arena grows by adding blocks. Forwarding pointers and
 * addresses into already copied values remain valid as it grows. */
static k_value *copy_value(k_rt *rt, k_value *root, k_rt *staging, k_rt_checkpoint mark) {
  if (!is_after_mark(rt, root, mark)) return root;
  if (root->kind == K_VALUE_FORWARDED) return root->as.variant.payload;

  if (root->kind == K_VALUE_VARIANT) {
    k_value *result = NULL;
    k_value **link = &result;
    k_value *curr = root;
    // Copy consecutive variants without using a C stack frame for every tag.
    while (is_after_mark(rt, curr, mark) && curr->kind == K_VALUE_VARIANT) {
      k_value *copy = rt_alloc(staging, sizeof(*copy));
      *copy = *curr;
      const char *tag = curr->as.variant.tag;
      size_t length = curr->as.variant.tag_length;
      if (is_after_mark(rt, tag, mark)) copy->as.variant.tag = rt_memdup_text(staging, tag, length);

      size_t raw_size = 0;
      if (tag != NULL) {
        if (bytes_equal(tag, length, "Float64", 7)) raw_size = sizeof(double);
        else if (bytes_equal(tag, length, "Int32", 5)) raw_size = sizeof(int32_t);
      }
      k_value *payload = curr->as.variant.payload;
      *link = copy;
      curr->kind = K_VALUE_FORWARDED;
      curr->as.variant.payload = copy;
      if (raw_size) {
        if (is_after_mark(rt, payload, mark)) {
          void *raw = rt_alloc(staging, raw_size);
          memcpy(raw, payload, raw_size);
          copy->as.variant.payload = raw;
        }
        return result;
      }
      curr = payload;
      link = &copy->as.variant.payload;
    }
    *link = copy_value(rt, curr, staging, mark);
    return result;
  }

  const size_t count = root->as.product.count;
  const k_field *fields = root->as.product.fields;
  k_value *copy = alloc_product_value(staging, count);
  copy->rt = rt;
  copy->kind = root->kind;
  copy->as.product.count = count;
  root->kind = K_VALUE_FORWARDED;
  root->as.variant.payload = copy;
  for (size_t i = 0; i < count; i++) {
    k_field *field = &copy->as.product.fields[i];
    *field = fields[i];
    if (is_after_mark(rt, field->label, mark)) {
      field->label = rt_memdup_text(staging, field->label, field->label_length);
    }
    field->value = copy_value(rt, field->value, staging, mark);
  }
  return copy;
}

/*
 * Drops the blocks after `mark`. Those of the standard size are kept for the next compaction, because
 * malloc may give them back to the system each time. The newest comes first: the least of it is written,
 * so that using it again touches the least memory.
 */
static void rt_rewind_and_free(k_rt *rt, k_rt_checkpoint mark) {
  k_arena_block **link = &rt->spare_blocks;
  while (rt->blocks != NULL && rt->blocks != mark.block) {
    k_arena_block *block = take_block(&rt->blocks);
    if (block->capacity == K_ARENA_BLOCK_SIZE) {
      block->next = *link;
      *link = block;
      link = &block->next;
    } else {
      free(block);
    }
  }
  if (rt->blocks != NULL) rt->blocks->used = mark.used;
  forget_cached_values(rt);
  rt->has_reusable_blocks = 0;
}

k_value *k_rt_compact(k_rt *rt, k_value *root, k_rt_tail_mark *tm) {
  if (rt == NULL || root == NULL || tm == NULL) return root;

  if (bytes_since_mark(rt, tm->last_mark) < K_ARENA_BLOCK_SIZE) return root;

  if (!is_after_mark(rt, root, tm->base_mark)) {
    rt_rewind_and_free(rt, tm->base_mark);
    tm->last_mark = tm->base_mark;
    return root;
  }

  k_rt staging = {.spare_blocks = rt->spare_blocks};
  k_value *new_root = copy_value(rt, root, &staging, tm->base_mark);

  rt->spare_blocks = staging.spare_blocks;
  rt_rewind_and_free(rt, tm->base_mark);

  // Keep the copied values at their existing addresses after adopting the blocks.
  k_arena_block **old_head = &staging.blocks;
  while (*old_head != NULL) old_head = &(*old_head)->next;
  *old_head = rt->blocks;
  rt->blocks = staging.blocks;
  tm->last_mark = k_rt_mark(rt);
  return new_root;
}

void k_rt_free(k_rt *rt) {
  if (rt == NULL) return;
  rt_rewind_and_free(rt, (k_rt_checkpoint){0});
  while (rt->spare_blocks != NULL) free(take_block(&rt->spare_blocks));
  free(rt);
}

k_value *k_unit(k_rt *rt) {
  if (rt == NULL) return NULL;
  if (rt->unit_cache == NULL) rt->unit_cache = alloc_product_value(rt, 0);
  return rt->unit_cache;
}

static k_value *k_bit(k_rt *rt, int bit) {
  if (rt == NULL) return NULL;
  k_value **cache = bit ? &rt->bit1_cache : &rt->bit0_cache;
  if (*cache == NULL) *cache = alloc_variant_value(rt, bit ? "1" : "0", 1, k_unit(rt));
  return *cache;
}

k_value *k_bit0(k_rt *rt) {
  return k_bit(rt, 0);
}

k_value *k_bit1(k_rt *rt) {
  return k_bit(rt, 1);
}

k_value *k_product(k_rt *rt, size_t count) {
  return alloc_product_value(rt, count);
}

/* The field `label` of `product`. It is looked for first at index `hint`. */
static k_field *find_field(k_value *product, size_t hint, const char *label, size_t label_length) {
  k_field *fields = product->as.product.fields;
  size_t count = product->as.product.count;
  if (hint < count && bytes_equal(fields[hint].label, fields[hint].label_length, label, label_length)) return &fields[hint];
  for (size_t i = 0; i < count; i++) {
    if (bytes_equal(fields[i].label, fields[i].label_length, label, label_length)) return &fields[i];
  }
  return NULL;
}

k_value *k_product_get_n(k_value *product, const char *label, size_t label_length) {
  if (product == NULL || product->kind != K_VALUE_PRODUCT || label == NULL) return NULL;
  size_t index = 0;
  numeric_label_index(label, label_length, &index);
  k_field *field = find_field(product, index, label, label_length);
  return field == NULL ? NULL : field->value;
}

void k_product_set_at(k_value *product, size_t index, const char *label, size_t label_length, k_value *value) {
  if (product == NULL || product->kind != K_VALUE_PRODUCT || label == NULL || index >= product->as.product.capacity) return;
  k_field *field = &product->as.product.fields[index];
  field->label = (char *)label;
  field->label_length = label_length;
  field->value = value;
  if (index >= product->as.product.count) product->as.product.count = index + 1;
}

k_value *k_product_get_at(k_value *product, size_t index) {
  if (product == NULL || product->kind != K_VALUE_PRODUCT || index >= product->as.product.count) return NULL;
  return product->as.product.fields[index].value;
}

static void k_product_set_internal(k_value *product, const char *label, size_t label_length, k_value *value, int borrow_label) {
  if (product == NULL || product->kind != K_VALUE_PRODUCT || label == NULL) return;
  size_t count = product->as.product.count;
  size_t capacity = product->as.product.capacity;
  size_t index = 0;
  int is_next = numeric_label_index(label, label_length, &index) && index == count && index < capacity;
  k_field *field = is_next ? NULL : find_field(product, index, label, label_length);
  if (field == NULL) {
    if (count == capacity) {
      k_value *grown = alloc_product_value(product->rt, capacity == 0 ? 1 : capacity * 2);
      if (count > 0) memcpy(grown->as.product.fields, product->as.product.fields, count * sizeof(k_field));
      product->as.product.fields = grown->as.product.fields;
      product->as.product.capacity = grown->as.product.capacity;
    }
    field = &product->as.product.fields[product->as.product.count++];
    field->label = borrow_label ? (char *)label : rt_memdup_text(product->rt, label, label_length);
    field->label_length = label_length;
  }
  field->value = value;
}

void k_product_set_n(k_value *product, const char *label, size_t label_length, k_value *value) {
  k_product_set_internal(product, label, label_length, value, 0);
}

void k_product_set_borrowed_n(k_value *product, const char *label, size_t label_length, k_value *value) {
  k_product_set_internal(product, label, label_length, value, 1);
}

void k_product_set(k_value *product, const char *label, k_value *value) {
  if (label == NULL) return;
  k_product_set_n(product, label, strlen(label), value);
}

k_value *k_product_get(k_value *product, const char *label) {
  if (label == NULL) return NULL;
  return k_product_get_n(product, label, strlen(label));
}

static int is_empty_product(k_value *value) {
  return value != NULL && value->kind == K_VALUE_PRODUCT && value->as.product.count == 0;
}

static k_value *k_variant_internal(k_rt *rt, const char *tag, size_t tag_length, k_value *payload, int borrow_tag) {
  if (rt == NULL || tag == NULL) return NULL;
  if (tag_length == 1 && (tag[0] == '0' || tag[0] == '1') && is_empty_product(payload)) return k_bit(rt, tag[0] == '1');
  return alloc_variant_value(rt, borrow_tag ? tag : rt_memdup_text(rt, tag, tag_length), tag_length, payload);
}

k_value *k_variant_n(k_rt *rt, const char *tag, size_t tag_length, k_value *payload) {
  return k_variant_internal(rt, tag, tag_length, payload, 0);
}

k_value *k_variant_borrowed_n(k_rt *rt, const char *tag, size_t tag_length, k_value *payload) {
  return k_variant_internal(rt, tag, tag_length, payload, 1);
}

k_value *k_variant_borrowed_direct_n(k_rt *rt, const char *tag, size_t tag_length, k_value *payload) {
  return alloc_variant_value(rt, tag, tag_length, payload);
}

k_value *k_variant_unit_borrowed_n(k_rt *rt, const char *tag, size_t tag_length) {
  return k_variant_internal(rt, tag, tag_length, k_unit(rt), 1);
}

k_value *k_variant(k_rt *rt, const char *tag, k_value *payload) {
  if (tag == NULL) return NULL;
  return k_variant_n(rt, tag, strlen(tag), payload);
}

const char *k_variant_tag(k_value *value) {
  if (value == NULL || value->kind != K_VALUE_VARIANT) return NULL;
  return value->as.variant.tag;
}

size_t k_variant_tag_length(k_value *value) {
  if (value == NULL || value->kind != K_VALUE_VARIANT) return 0;
  return value->as.variant.tag_length;
}

int k_variant_tag_matches(k_value *value, const char *tag, size_t tag_length) {
  if (value == NULL || value->kind != K_VALUE_VARIANT || tag == NULL) return 0;
  return bytes_equal(value->as.variant.tag, value->as.variant.tag_length, tag, tag_length);
}

k_value *k_variant_payload(k_value *value) {
  if (value == NULL || value->kind != K_VALUE_VARIANT) return NULL;
  return value->as.variant.payload;
}

int k_equal(k_value *a, k_value *b) {
  if (a == b) return 1;
  if (a == NULL || b == NULL) return 0;
  if (a->kind != b->kind) return 0;

  if (a->kind == K_VALUE_VARIANT) {
    return k_variant_tag_matches(b, a->as.variant.tag, a->as.variant.tag_length) &&
      k_equal(a->as.variant.payload, b->as.variant.payload);
  }

  if (a->kind != K_VALUE_PRODUCT || a->as.product.count != b->as.product.count) return 0;
  for (size_t i = 0; i < a->as.product.count; i++) {
    k_field *field = &a->as.product.fields[i];
    if (!k_equal(field->value, k_product_get_n(b, field->label, field->label_length))) return 0;
  }
  return 1;
}

static void print_json_string_n(FILE *out, const char *text, size_t length) {
  static const char escaped[] = "\"\\\b\f\n\r\t";
  static const char letters[] = "\"\\bfnrt";
  fputc('"', out);
  for (size_t i = 0; i < length; i++) {
    unsigned char ch = (unsigned char)text[i];
    const char *found = ch == 0 ? NULL : strchr(escaped, ch);
    if (found != NULL) fprintf(out, "\\%c", letters[found - escaped]);
    else if (ch < 0x20) fprintf(out, "\\u%04x", ch);
    else fputc(ch, out);
  }
  fputc('"', out);
}

void k_print_json(FILE *out, k_value *value) {
  if (value == NULL) {
    fputs("null", out);
    return;
  }

  if (value->kind == K_VALUE_PRODUCT) {
    fputc('{', out);
    for (size_t i = 0; i < value->as.product.count; i++) {
      if (i > 0) fputc(',', out);
      print_json_string_n(out, value->as.product.fields[i].label, value->as.product.fields[i].label_length);
      fputc(':', out);
      k_print_json(out, value->as.product.fields[i].value);
    }
    fputc('}', out);
    return;
  }

  if (value->kind == K_VALUE_VARIANT) {
    if (is_empty_product(value->as.variant.payload)) {
      print_json_string_n(out, value->as.variant.tag, value->as.variant.tag_length);
      return;
    }
    fputc('{', out);
    print_json_string_n(out, value->as.variant.tag, value->as.variant.tag_length);
    fputc(':', out);
    k_print_json(out, value->as.variant.payload);
    fputc('}', out);
  }
}

typedef struct {
  const unsigned char *bytes;
  size_t length;
  size_t byte_offset;
  int bit_offset;
  int ok;
} bit_reader;

typedef struct {
  unsigned char *bytes;
  size_t length;
  size_t capacity;
  unsigned char current;
  int bit_count;
  int ok;
} bit_writer;

static int is_product_kind(int kind) {
  return kind == KP_OPEN_PRODUCT || kind == KP_CLOSED_PRODUCT;
}

static int choice_width(size_t cardinality) {
  int width = 0;
  for (size_t last = cardinality == 0 ? 0 : cardinality - 1; last > 0; last >>= 1) width++;
  return width;
}

static int br_read_bit(bit_reader *reader) {
  if (!reader->ok || reader->byte_offset >= reader->length) {
    reader->ok = 0;
    return 0;
  }
  int bit = (reader->bytes[reader->byte_offset] >> (7 - reader->bit_offset)) & 1;
  reader->bit_offset++;
  if (reader->bit_offset == 8) {
    reader->byte_offset++;
    reader->bit_offset = 0;
  }
  return bit;
}

static unsigned br_read_bits(bit_reader *reader, int width) {
  unsigned value = 0;
  for (int i = 0; i < width; i++) {
    value = (value << 1) | (unsigned)br_read_bit(reader);
  }
  return value;
}

/* The ordinal of one of `cardinality` choices; the reader fails if there is no such choice. */
static size_t br_read_choice(bit_reader *reader, size_t cardinality) {
  size_t ordinal = br_read_bits(reader, choice_width(cardinality));
  if (ordinal >= cardinality) reader->ok = 0;
  return reader->ok ? ordinal : 0;
}

/* A number whose lowest bit comes first */
static unsigned br_read_low_first(bit_reader *reader, int width) {
  unsigned value = 0;
  for (int i = 0; i < width; i++) value |= (unsigned)br_read_bit(reader) << i;
  return value;
}

static int br_zero_padding(bit_reader *reader) {
  while (reader->byte_offset < reader->length) {
    if (br_read_bit(reader) != 0) return 0;
  }
  return reader->ok;
}

static void bw_write_bit(bit_writer *writer, int bit) {
  if (!writer->ok) return;
  writer->current = (unsigned char)((writer->current << 1) | (bit ? 1 : 0));
  writer->bit_count++;
  if (writer->bit_count != 8) return;
  if (writer->length == writer->capacity) {
    size_t capacity = writer->capacity == 0 ? 64 : writer->capacity * 2;
    unsigned char *bytes = realloc(writer->bytes, capacity);
    if (bytes == NULL) {
      writer->ok = 0;
      return;
    }
    writer->bytes = bytes;
    writer->capacity = capacity;
  }
  writer->bytes[writer->length++] = writer->current;
  writer->current = 0;
  writer->bit_count = 0;
}

static void bw_write_bits(bit_writer *writer, unsigned value, int width) {
  for (int i = width - 1; i >= 0; i--) {
    bw_write_bit(writer, (value >> i) & 1);
  }
}

static void bw_write_low_first(bit_writer *writer, unsigned value, int width) {
  for (int i = 0; i < width; i++) bw_write_bit(writer, (value >> i) & 1);
}

static void bw_flush(bit_writer *writer) {
  while (writer->ok && writer->bit_count != 0) bw_write_bit(writer, 0);
}

static k_value *decode_node(bit_reader *reader, k_pattern *pattern, size_t node_id, k_rt *rt) {
  if (node_id >= pattern->node_count || pattern->nodes[node_id].kind == KP_ANY) reader->ok = 0;
  if (!reader->ok) return NULL;
  k_pattern_node *node = &pattern->nodes[node_id];
  if (is_product_kind(node->kind)) {
    k_value *product = k_product(rt, node->edge_count);
    if (product == NULL) reader->ok = 0;
    for (size_t i = 0; i < node->edge_count && reader->ok; i++) {
      k_value *child = decode_node(reader, pattern, node->edges[i].target, rt);
      k_product_set_at(product, i, node->edges[i].label, node->edges[i].label_length, child);
    }
    return product;
  }
  size_t ordinal = br_read_choice(reader, node->edge_count);
  if (!reader->ok) return NULL;
  k_pattern_edge *edge = &node->edges[ordinal];
  k_value *payload = decode_node(reader, pattern, edge->target, rt);
  return reader->ok ? k_variant_borrowed_n(rt, edge->label, edge->label_length, payload) : NULL;
}

/* A wire starts with its pattern as a value of `@core pattern`: a list of nodes, each a choice of
 * five kinds (in the order below) and, but for `any`, a list of edges with a label and a target. */
static const int NODE_KINDS[] = {KP_ANY, KP_CLOSED_PRODUCT, KP_CLOSED_UNION, KP_OPEN_PRODUCT, KP_OPEN_UNION};

enum { LIST_CONS, LIST_NIL };

/* Labels are lists of characters of six kinds. The kinds of a high byte or a plane are ranges:
 * the first number, and the number of bits that count from there. */
enum { CHAR_ASCII, CHAR_BMP_COMMON, CHAR_BMP_PRIVATE_USE, CHAR_PLANE0, CHAR_PLANE1, CHAR_PLANES2_16, CHAR_KIND_COUNT };

typedef struct {
  unsigned first;
  int width;
} k_range;

static const k_range BMP_COMMON_HI[] = {{0x08, 3}, {0x10, 7}, {0x80, 7}, {0xd0, 3}, {0xf9, 0}, {0xfa, 1}, {0xfc, 1}, {0xfe, 1}};
static const k_range BMP_PRIVATE_HI[] = {{0xe0, 4}, {0xf0, 3}, {0xf8, 0}};
static const k_range PLANES2_16[] = {{2, 1}, {4, 2}, {8, 3}, {16, 0}};

#define COUNT_OF(items) (sizeof(items) / sizeof((items)[0]))

static unsigned read_range(bit_reader *reader, const k_range *ranges, size_t count) {
  const k_range *range = &ranges[br_read_choice(reader, count)];
  return range->first + br_read_low_first(reader, range->width);
}

static void write_range(bit_writer *writer, const k_range *ranges, size_t count, unsigned value) {
  size_t ordinal = count - 1;
  while (ranges[ordinal].first > value) ordinal--;
  bw_write_bits(writer, (unsigned)ordinal, choice_width(count));
  bw_write_low_first(writer, value - ranges[ordinal].first, ranges[ordinal].width);
}

static unsigned read_codepoint(bit_reader *reader) {
  size_t kind = br_read_choice(reader, CHAR_KIND_COUNT);
  if (kind == CHAR_ASCII) return br_read_low_first(reader, 7);
  if (kind == CHAR_PLANE0) {
    unsigned bits = br_read_low_first(reader, 11); /* bit 10 comes third: labels are sorted as text */
    return (bits & 3U) | ((bits & 4U) << 8) | ((bits >> 1) & 0x3fcU);
  }
  if (kind == CHAR_BMP_COMMON || kind == CHAR_BMP_PRIVATE_USE) {
    unsigned hi = kind == CHAR_BMP_COMMON ?
      read_range(reader, BMP_COMMON_HI, COUNT_OF(BMP_COMMON_HI)) :
      read_range(reader, BMP_PRIVATE_HI, COUNT_OF(BMP_PRIVATE_HI));
    return (hi << 8) | br_read_low_first(reader, 8);
  }
  unsigned low = br_read_low_first(reader, 8);
  low |= br_read_low_first(reader, 8) << 8;
  return low | ((kind == CHAR_PLANE1 ? 1U : read_range(reader, PLANES2_16, COUNT_OF(PLANES2_16))) << 16);
}

static void write_codepoint(bit_writer *writer, unsigned cp) {
  if (cp <= 0x7fU) {
    bw_write_bits(writer, CHAR_ASCII, 3);
    bw_write_low_first(writer, cp, 7);
  } else if (cp <= 0x7ffU) {
    bw_write_bits(writer, CHAR_PLANE0, 3);
    bw_write_low_first(writer, (cp & 3U) | ((cp >> 8) & 4U) | ((cp & 0x3fcU) << 1), 11);
  } else if (cp <= 0xffffU) {
    int is_private = cp >= 0xe000U && cp <= 0xf8ffU;
    bw_write_bits(writer, is_private ? CHAR_BMP_PRIVATE_USE : CHAR_BMP_COMMON, 3);
    if (is_private) write_range(writer, BMP_PRIVATE_HI, COUNT_OF(BMP_PRIVATE_HI), cp >> 8);
    else write_range(writer, BMP_COMMON_HI, COUNT_OF(BMP_COMMON_HI), cp >> 8);
    bw_write_low_first(writer, cp, 8);
  } else {
    bw_write_bits(writer, cp <= 0x1ffffU ? CHAR_PLANE1 : CHAR_PLANES2_16, 3);
    bw_write_low_first(writer, cp, 16);
    if (cp > 0x1ffffU) write_range(writer, PLANES2_16, COUNT_OF(PLANES2_16), cp >> 16);
  }
}

static int is_scalar_value(unsigned cp) {
  return cp <= 0x10ffffU && (cp < 0xd800U || cp > 0xdfffU);
}

/* Appends `cp` to `text`, which has room for four more bytes; returns the new end. */
static char *utf8_append(char *text, unsigned cp) {
  int extra = (cp > 0x7fU) + (cp > 0x7ffU) + (cp > 0xffffU);
  unsigned mark = extra == 0 ? 0U : (0xff00U >> (extra + 1)) & 0xffU;
  *text++ = (char)(mark | (cp >> (6 * extra)));
  while (extra-- > 0) *text++ = (char)(0x80U | ((cp >> (6 * extra)) & 0x3fU));
  return text;
}

static int utf8_next_codepoint(const unsigned char **cursor, const unsigned char *end, unsigned *out) {
  static const unsigned smallest[] = {0, 0x80U, 0x800U, 0x10000U};
  const unsigned char *p = *cursor;
  unsigned cp = *p++;
  int extra = 0;
  if (cp >= 0x80U) {
    while (cp & (0x40U >> extra)) extra++;
    if (extra == 0 || extra > 3) return 0;
    cp &= 0x3fU >> extra;
  }
  for (int i = 0; i < extra; i++) {
    if (p == end || (*p & 0xc0U) != 0x80U) return 0;
    cp = (cp << 6) | (*p++ & 0x3fU);
  }
  if (cp < smallest[extra] || !is_scalar_value(cp)) return 0;
  *out = cp;
  *cursor = p;
  return 1;
}

static void *grow_array(void *items, size_t count, size_t size) {
  void *grown = realloc(items, count * size);
  if (grown == NULL) abort();
  return grown;
}

static void read_edge(bit_reader *reader, k_pattern_edge *edge) {
  size_t capacity = 16;
  char *label = grow_array(NULL, capacity, 1);
  char *end = label;
  while (br_read_choice(reader, 2) == LIST_CONS && reader->ok) {
    unsigned cp = read_codepoint(reader);
    if (!is_scalar_value(cp)) reader->ok = 0;
    size_t length = (size_t)(end - label);
    if (length + 5 > capacity) {
      capacity *= 2;
      label = grow_array(label, capacity, 1);
    }
    end = utf8_append(label + length, cp);
  }
  *end = 0;
  edge->label = label;
  edge->label_length = (size_t)(end - label);
  /* The target is a list of digits that ends with `_`, the lowest first. */
  size_t digit;
  int place = 0;
  while ((digit = br_read_choice(reader, 3)) != 2 && reader->ok) {
    if (place < 32) edge->target |= digit << place++;
  }
}

static void free_pattern(k_pattern *pattern) {
  if (pattern == NULL) return;
  for (size_t i = 0; i < pattern->node_count; i++) {
    for (size_t j = 0; j < pattern->nodes[i].edge_count; j++) {
      free((void *)pattern->nodes[i].edges[j].label);
    }
    free(pattern->nodes[i].edges);
  }
  free(pattern->nodes);
  free(pattern);
}

static k_pattern_node *append_node(k_pattern *pattern, int kind) {
  pattern->nodes = grow_array(pattern->nodes, pattern->node_count + 1, sizeof(k_pattern_node));
  pattern->nodes[pattern->node_count] = (k_pattern_node){kind, 0, NULL};
  return &pattern->nodes[pattern->node_count++];
}

static k_pattern_edge *append_edge(k_pattern_node *node) {
  node->edges = grow_array(node->edges, node->edge_count + 1, sizeof(k_pattern_edge));
  node->edges[node->edge_count] = (k_pattern_edge){NULL, 0, 0};
  return &node->edges[node->edge_count++];
}

static k_pattern *new_pattern(void) {
  k_pattern *pattern = calloc(1, sizeof(k_pattern));
  if (pattern == NULL) abort();
  return pattern;
}

static k_pattern *read_pattern(bit_reader *reader) {
  k_pattern *pattern = new_pattern();
  while (br_read_choice(reader, 2) == LIST_CONS && reader->ok) {
    k_pattern_node *node = append_node(pattern, NODE_KINDS[br_read_choice(reader, COUNT_OF(NODE_KINDS))]);
    while (node->kind != KP_ANY && br_read_choice(reader, 2) == LIST_CONS && reader->ok) {
      read_edge(reader, append_edge(node));
    }
  }
  return pattern;
}

static void write_label(bit_writer *writer, const k_pattern_edge *edge) {
  const unsigned char *cursor = (const unsigned char *)edge->label;
  const unsigned char *end = cursor + edge->label_length;
  while (cursor < end) {
    unsigned cp = 0;
    if (!utf8_next_codepoint(&cursor, end, &cp)) {
      writer->ok = 0;
      return;
    }
    bw_write_bit(writer, LIST_CONS);
    write_codepoint(writer, cp);
  }
  bw_write_bit(writer, LIST_NIL);
}

static void write_pattern(bit_writer *writer, const k_pattern *pattern) {
  for (size_t i = 0; i < pattern->node_count; i++) {
    const k_pattern_node *node = &pattern->nodes[i];
    unsigned kind = 0;
    while (kind < COUNT_OF(NODE_KINDS) && NODE_KINDS[kind] != node->kind) kind++;
    if (kind == COUNT_OF(NODE_KINDS)) writer->ok = 0;
    bw_write_bit(writer, LIST_CONS);
    bw_write_bits(writer, kind, choice_width(COUNT_OF(NODE_KINDS)));
    if (node->kind == KP_ANY) continue;
    for (size_t j = 0; j < node->edge_count; j++) {
      bw_write_bit(writer, LIST_CONS);
      write_label(writer, &node->edges[j]);
      for (unsigned target = (unsigned)node->edges[j].target; target > 0; target >>= 1) {
        bw_write_bits(writer, target & 1U, 2);
      }
      bw_write_bits(writer, 2, 2);
    }
    bw_write_bit(writer, LIST_NIL);
  }
  bw_write_bit(writer, LIST_NIL);
}

static unsigned char *read_all(FILE *in, size_t *out_length) {
  size_t capacity = 4096;
  size_t length = 0;
  unsigned char *bytes = malloc(capacity);
  if (bytes == NULL) abort();
  for (;;) {
    if (length == capacity) {
      capacity *= 2;
      unsigned char *grown = realloc(bytes, capacity);
      if (grown == NULL) abort();
      bytes = grown;
    }
    size_t n = fread(bytes + length, 1, capacity - length, in);
    length += n;
    if (n == 0) break;
  }
  if (ferror(in)) {
    free(bytes);
    return NULL;
  }
  *out_length = length;
  return bytes;
}

k_wire_input k_decode_wire_envelope_ex(const unsigned char *bytes, size_t length, k_rt *rt, int trusted) {
  k_wire_input result = {NULL, NULL};
  if (bytes == NULL) return result;

  bit_reader reader = {bytes, length, 0, 0, 1};
  k_pattern *pattern = read_pattern(&reader);
  k_value *value = decode_node(&reader, pattern, 0, rt);
  if (!reader.ok || (!trusted && !br_zero_padding(&reader))) {
    free_pattern(pattern);
    return result;
  }
  result.value = value;
  result.pattern = pattern;
  return result;
}

k_wire_input k_decode_wire_envelope(const unsigned char *bytes, size_t length, k_rt *rt) {
  return k_decode_wire_envelope_ex(bytes, length, rt, 0);
}

k_wire_input k_read_wire_envelope_ex(FILE *in, k_rt *rt, int trusted) {
  k_wire_input result = {NULL, NULL};
  size_t length = 0;
  unsigned char *bytes = read_all(in, &length);
  if (bytes == NULL) return result;
  result = k_decode_wire_envelope_ex(bytes, length, rt, trusted);
  free(bytes);
  return result;
}

k_wire_input k_read_wire_envelope(FILE *in, k_rt *rt) {
  return k_read_wire_envelope_ex(in, rt, 0);
}

void k_wire_input_free(k_wire_input input) {
  free_pattern(input.pattern);
}

k_value *k_read_wire_ex(FILE *in, k_rt *rt, int trusted) {
  k_wire_input input = k_read_wire_envelope_ex(in, rt, trusted);
  k_value *value = input.value;
  k_wire_input_free(input);
  return value;
}

k_value *k_read_wire(FILE *in, k_rt *rt) {
  return k_read_wire_ex(in, rt, 0);
}

static int patterns_match(k_pattern *a, k_pattern *b, int same_openness) {
  if (a == b) return 1;
  if (a == NULL || b == NULL || a->node_count != b->node_count) return 0;
  for (size_t i = 0; i < a->node_count; i++) {
    k_pattern_node *left = &a->nodes[i];
    k_pattern_node *right = &b->nodes[i];
    int same_shape = is_product_kind(left->kind) == is_product_kind(right->kind) &&
      (left->kind == KP_ANY) == (right->kind == KP_ANY);
    if (same_openness ? left->kind != right->kind : !same_shape) return 0;
    if (left->edge_count != right->edge_count) return 0;
    for (size_t j = 0; j < left->edge_count; j++) {
      const k_pattern_edge *edge = &left->edges[j];
      const k_pattern_edge *other = &right->edges[j];
      if (edge->target != other->target) return 0;
      if (!bytes_equal(edge->label, edge->label_length, other->label, other->label_length)) return 0;
    }
  }
  return 1;
}

int k_pattern_compatible(k_pattern *a, k_pattern *b) {
  return patterns_match(a, b, 0);
}

int k_pattern_equal(k_pattern *a, k_pattern *b) {
  return patterns_match(a, b, 1);
}

static int wire_prefix_matches(const unsigned char *bytes, size_t length, const k_wire_prefix *prefix) {
  if (bytes == NULL || prefix == NULL || !prefix->ok || length < prefix->length) return 0;
  if (prefix->length > 0 && memcmp(bytes, prefix->bytes, prefix->length) != 0) return 0;
  if (prefix->bit_count == 0) return 1;
  if (length == prefix->length) return 0;
  unsigned char mask = (unsigned char)(0xffU << (8 - prefix->bit_count));
  unsigned char expected = (unsigned char)(prefix->current << (8 - prefix->bit_count));
  return (bytes[prefix->length] & mask) == expected;
}

k_value *k_decode_wire_value_with_prefix_ex(const unsigned char *bytes, size_t length, k_wire_prefix *prefix, k_pattern *pattern, k_rt *rt, int trusted) {
  if (!wire_prefix_matches(bytes, length, prefix)) return NULL;
  bit_reader reader = {bytes, length, prefix->length, prefix->bit_count, 1};
  k_value *value = decode_node(&reader, pattern, 0, rt);
  if (!reader.ok || (!trusted && !br_zero_padding(&reader))) return NULL;
  return value;
}

k_value *k_decode_wire_value_with_prefix(const unsigned char *bytes, size_t length, k_wire_prefix *prefix, k_pattern *pattern, k_rt *rt) {
  return k_decode_wire_value_with_prefix_ex(bytes, length, prefix, pattern, rt, 0);
}

static void encode_node(bit_writer *writer, k_pattern *pattern, size_t node_id, k_value *value) {
  if (node_id >= pattern->node_count || value == NULL) writer->ok = 0;
  if (!writer->ok) return;
  k_pattern_node *node = &pattern->nodes[node_id];
  if (is_product_kind(node->kind) && value->kind == K_VALUE_PRODUCT) {
    for (size_t i = 0; i < node->edge_count; i++) {
      k_field *field = find_field(value, i, node->edges[i].label, node->edges[i].label_length);
      encode_node(writer, pattern, node->edges[i].target, field == NULL ? NULL : field->value);
    }
    return;
  }
  size_t ordinal = 0;
  while (ordinal < node->edge_count && !k_variant_tag_matches(value, node->edges[ordinal].label, node->edges[ordinal].label_length)) ordinal++;
  if (node->kind == KP_ANY || is_product_kind(node->kind) || ordinal == node->edge_count) {
    writer->ok = 0;
    return;
  }
  bw_write_bits(writer, (unsigned)ordinal, choice_width(node->edge_count));
  encode_node(writer, pattern, node->edges[ordinal].target, value->as.variant.payload);
}

static int compare_fields(const void *a, const void *b) {
  const k_field *fa = (const k_field *)a;
  const k_field *fb = (const k_field *)b;
  size_t min_length = fa->label_length < fb->label_length ? fa->label_length : fb->label_length;
  int cmp = min_length == 0 ? 0 : memcmp(fa->label, fb->label, min_length);
  if (cmp != 0) return cmp;
  return (fa->label_length > fb->label_length) - (fa->label_length < fb->label_length);
}

/* Appends the node of `value` and all below it; returns its index. */
static size_t derive_pattern_node(k_pattern *pattern, k_value *value) {
  size_t node_id = pattern->node_count;
  int is_product = value->kind == K_VALUE_PRODUCT;
  append_node(pattern, is_product ? KP_CLOSED_PRODUCT : KP_OPEN_UNION);
  k_field variant = {value->as.variant.tag, value->as.variant.tag_length, value->as.variant.payload};
  size_t count = is_product ? value->as.product.count : 1;
  if (count == 0) return node_id;
  k_field *fields = grow_array(NULL, count, sizeof(k_field));
  memcpy(fields, is_product ? value->as.product.fields : &variant, count * sizeof(k_field));
  qsort(fields, count, sizeof(k_field), compare_fields);
  for (size_t i = 0; i < count; i++) {
    size_t target = derive_pattern_node(pattern, fields[i].value);
    k_pattern_edge *edge = append_edge(&pattern->nodes[node_id]);
    edge->label = copy_text(malloc(fields[i].label_length + 1), fields[i].label, fields[i].label_length);
    edge->label_length = fields[i].label_length;
    edge->target = target;
  }
  free(fields);
  return node_id;
}

static k_pattern *derive_pattern(k_value *value) {
  k_pattern *pattern = new_pattern();
  derive_pattern_node(pattern, value);
  return pattern;
}

k_wire_prefix k_wire_prefix_for_pattern(k_pattern *pattern) {
  k_wire_prefix prefix = {NULL, 0, 0, 0, 0};
  bit_writer writer = {NULL, 0, 0, 0, 0, 1};
  write_pattern(&writer, pattern);
  if (!writer.ok) {
    free(writer.bytes);
    return prefix;
  }
  return (k_wire_prefix){writer.bytes, writer.length, writer.current, writer.bit_count, 1};
}

void k_wire_prefix_free(k_wire_prefix prefix) {
  free(prefix.bytes);
}

unsigned char *k_encode_wire_as_with_prefix(k_wire_prefix *prefix, k_pattern *pattern, k_value *value, size_t *out_length) {
  if (out_length != NULL) *out_length = 0;
  if (prefix == NULL || !prefix->ok) return NULL;
  size_t capacity = prefix->length + 64;
  unsigned char *bytes = malloc(capacity);
  if (bytes == NULL) abort();
  if (prefix->length > 0) memcpy(bytes, prefix->bytes, prefix->length);
  bit_writer writer = {bytes, prefix->length, capacity, prefix->current, prefix->bit_count, 1};
  encode_node(&writer, pattern, 0, value);
  bw_flush(&writer);
  if (!writer.ok) {
    free(writer.bytes);
    return NULL;
  }
  if (out_length != NULL) *out_length = writer.length;
  return writer.bytes;
}

unsigned char *k_encode_wire_as(k_pattern *pattern, k_value *value, size_t *out_length) {
  k_wire_prefix prefix = k_wire_prefix_for_pattern(pattern);
  unsigned char *bytes = k_encode_wire_as_with_prefix(&prefix, pattern, value, out_length);
  k_wire_prefix_free(prefix);
  return bytes;
}

unsigned char *k_encode_wire(k_value *value, size_t *out_length) {
  k_pattern *pattern = derive_pattern(value);
  unsigned char *bytes = k_encode_wire_as(pattern, value, out_length);
  free_pattern(pattern);
  return bytes;
}

int k_write_wire_as(FILE *out, k_pattern *pattern, k_value *value) {
  size_t length = 0;
  unsigned char *bytes = k_encode_wire_as(pattern, value, &length);
  int ok = bytes != NULL && fwrite(bytes, 1, length, out) == length;
  free(bytes);
  return ok;
}

int k_write_wire(FILE *out, k_value *value) {
  k_pattern *pattern = derive_pattern(value);
  int ok = k_write_wire_as(out, pattern, value);
  free_pattern(pattern);
  return ok;
}
