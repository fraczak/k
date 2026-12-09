/* Included after the generated contract and wire-aligned k-wire templates. */
#include <stdlib.h>

struct UVMIeeeMulNative {
  UVMWireProvider row;
  uint8_t output[sizeof(output_template)];
};

static uint64_t wire_bit(const uint8_t *bytes, uint32_t offset) {
  return (bytes[offset >> 3] >> (7u - (offset & 7u))) & 1u;
}

static uint64_t load_be64(const uint8_t *p) {
  return ((uint64_t)p[0] << 56) | ((uint64_t)p[1] << 48) |
         ((uint64_t)p[2] << 40) | ((uint64_t)p[3] << 32) |
         ((uint64_t)p[4] << 24) | ((uint64_t)p[5] << 16) |
         ((uint64_t)p[6] << 8)  | (uint64_t)p[7];
}

static uint64_t read_operand(const uint8_t *bytes, uint32_t offset) {
  const uint8_t *p = bytes + (offset >> 3);
  const uint32_t shift = offset & 7u;
  const uint64_t hi = load_be64(p);
  if (!shift) return hi;
  return (hi << shift) | ((uint64_t)p[8] >> (8u - shift));
}

static void write_operand(uint8_t *bytes, uint32_t offset, uint64_t bits) {
  uint8_t *p = bytes + (offset >> 3);
  const uint32_t shift = offset & 7u;
  const uint64_t hi = shift ? (bits >> shift) : bits;
  p[0] |= (uint8_t)(hi >> 56);
  p[1] |= (uint8_t)(hi >> 48);
  p[2] |= (uint8_t)(hi >> 40);
  p[3] |= (uint8_t)(hi >> 32);
  p[4] |= (uint8_t)(hi >> 24);
  p[5] |= (uint8_t)(hi >> 16);
  p[6] |= (uint8_t)(hi >> 8);
  p[7] |= (uint8_t)hi;
  if (shift) p[8] |= (uint8_t)(bits << (8u - shift));
}

static int32_t invoke(void *context, uint32_t slot, const uint8_t *input, uint32_t size,
                      const uint8_t **output, uint32_t *out_size) {
  (void)slot;
  enum { input_bits = input_header_bits + 128u };
  if (!input || size != (input_bits + 7u) / 8u ||
      memcmp(input, input_header, input_header_bits / 8u) != 0) return UVM_PROVIDER_ERROR;
  for (uint32_t i = input_header_bits & ~7u; i < input_header_bits; i++) {
    if (wire_bit(input, i) != wire_bit(input_header, i)) return UVM_PROVIDER_ERROR;
  }
  for (uint32_t i = input_bits; i < size * 8u; i++) {
    if (wire_bit(input, i)) return UVM_PROVIDER_ERROR;
  }
  const uint64_t bits = uvm_ieee_mul_exact_normal(read_operand(input, input_header_bits),
                                                read_operand(input, input_header_bits + 64u));
  if (!bits) return UVM_PROVIDER_DECLINED;

  UVMIeeeMulNative *provider = context;
  memcpy(provider->output, output_template, sizeof(output_template));
  write_operand(provider->output, result_start, bits);
  *output = provider->output;
  *out_size = sizeof(provider->output);
  return UVM_PROVIDER_OK;
}

UVMIeeeMulNative *uvm_ieee_mul_native_new(void) {
  UVMIeeeMulNative *provider = malloc(sizeof(*provider));
  if (!provider) return NULL;
  provider->row = (UVMWireProvider){
    .contract = contract,
    .id = "k.uvm.ieee/binary64-mul",
    .version = "1",
    .target = "native",
    .abi_version = UVM_WIRE_PROVIDER_ABI,
    .calling_convention = UVM_WIRE_PROVIDER_CALL,
    .invoke = invoke,
    .context = provider
  };
  return provider;
}

const UVMWireProvider *uvm_ieee_mul_native_binding(const UVMIeeeMulNative *provider) {
  return provider ? &provider->row : NULL;
}

void uvm_ieee_mul_native_free(UVMIeeeMulNative *provider) {
  free(provider);
}
