/* Included after the generated contract and k-wire bit tables. */
#include <stdlib.h>

struct UVMIeeeMulNative {
  UVMWireProvider row;
  uint8_t output[sizeof(output_template)];
};

static uint64_t wire_bit(const uint8_t *bytes, uint32_t offset) {
  return (bytes[offset >> 3] >> (7u - (offset & 7u))) & 1u;
}

static uint64_t read_operand(const uint8_t *bytes, uint32_t offset) {
  uint64_t bits = 0;
  for (uint32_t i = 0; i < 64u; i++) bits |= wire_bit(bytes, offset + i) << input_order[i];
  return bits;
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
  for (uint32_t i = 0; i < 64u; i++) {
    const uint32_t offset = result_start + i;
    provider->output[offset >> 3] |= ((bits >> output_order[i]) & 1u) << (7u - (offset & 7u));
  }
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
