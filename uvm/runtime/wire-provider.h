#ifndef UVM_WIRE_PROVIDER_H
#define UVM_WIRE_PROVIDER_H

#include <stddef.h>
#include <stdint.h>

#define UVM_WIRE_PROVIDER_ABI 1u
#define UVM_WIRE_PROVIDER_CALL "borrowed-wire"

enum {
  UVM_PROVIDER_OK = 0,
  UVM_PROVIDER_FAILED = 1,
  UVM_PROVIDER_DECLINED = 2,
  UVM_PROVIDER_ERROR = 3
};

enum {
  UVM_WIRE_OK = 0,
  UVM_WIRE_FAILED = 1,
  UVM_WIRE_MALFORMED = 2,
  UVM_WIRE_HOST_ERROR = 3
};

typedef struct {
  uint32_t dispatches;
  uint32_t accepted;
  uint32_t fallbacks;
} UVMWireProviderStats;

#ifndef __wasm__
typedef struct UVMWireInstance UVMWireInstance;

/* Callbacks borrow the input frame. On OK, the returned frame must remain
 * readable until the next callback on this instance or until run returns.
 * The runtime validates and copies its payload before continuing. */
typedef int32_t (*UVMWireDispatch)(
  void *context, uint32_t slot, const uint8_t *input, uint32_t input_size,
  const uint8_t **output, uint32_t *output_size);

typedef struct {
  const char *hash;
  const char *input_key;
  const char *output_key;
} UVMWireSlot;

/* A guard returns 1 to admit, 0 to decline, and any other value for a host error. */
typedef int (*UVMWireGuard)(void *context, uint32_t slot, const uint8_t *input, uint32_t size);

typedef struct {
  UVMWireSlot contract;
  const char *id;
  const char *version;
  const char *target;
  uint32_t abi_version;
  const char *calling_convention;
  const char *const *capabilities;
  uint32_t capability_count;
  UVMWireGuard guard;
  UVMWireDispatch invoke;
  void *context;
} UVMWireProvider;

const char *uvm_provider_manifest(void);
const UVMWireSlot *uvm_wire_slots(uint32_t *count);
UVMWireInstance *uvm_wire_instance_new(UVMWireDispatch dispatch, void *context);
/* Match once and copy the ordered bindings. Callback contexts remain host-owned. */
UVMWireInstance *uvm_wire_registry_instance_new(
  const UVMWireProvider *rows, uint32_t row_count,
  const char *const *capabilities, uint32_t capability_count, const char **invalid_field);
void uvm_wire_instance_free(UVMWireInstance *instance);
/* Output remains owned by the instance and is valid until its next run or free. */
int uvm_wire_instance_run(
  UVMWireInstance *instance, const uint8_t *input, uint32_t input_size,
  const uint8_t **output, uint32_t *output_size);
int uvm_wire_instance_run_trusted(
  UVMWireInstance *instance, const uint8_t *input, uint32_t input_size,
  const uint8_t **output, uint32_t *output_size);
UVMWireProviderStats uvm_wire_instance_stats(const UVMWireInstance *instance);
#endif

#endif
