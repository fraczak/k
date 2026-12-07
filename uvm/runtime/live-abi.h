#ifndef UVM_LIVE_ABI_H
#define UVM_LIVE_ABI_H

#include <stdint.h>

#define UVM_LIVE_ABI_VERSION 1u

enum {
  UVM_LIVE_OK = 0,
  UVM_LIVE_FAILED = 1,
  UVM_LIVE_INVALID = 2,
  UVM_LIVE_HOST_ERROR = 3,
  UVM_LIVE_WAIT = 4
};

#ifndef __wasm__
#include <stddef.h>
#include <setjmp.h>

typedef struct UVMWireInstance UVMLiveInstance;

typedef struct {
  uint32_t abi_version;
  int (*claim)(void *request, uint64_t lease, uint32_t type);
  int (*drop)(void *request, uint64_t lease);
  int (*stage)(void *request, uint64_t lease, uint32_t type, uint64_t *export_index);
  void (*abort)(void *request);
} UVMLiveLeaseOps;

typedef struct {
  const char *id;
  const char *input;
  const char *output;
  int may_suspend;
} UVMLiveContract;

typedef int (*UVMLiveInvoke)(
  void *binding, void *request, const uint64_t *arguments, uint32_t argument_count,
  const uint64_t **result, uint32_t *result_count);

typedef struct {
  UVMLiveContract contract;
  UVMLiveInvoke invoke;
  void *binding;
} UVMLiveBinding;

typedef struct {
  const UVMLiveInstance *instance;
  uint64_t generation;
} UVMLiveTicket;

const char *uvm_live_manifest(void);
const char *uvm_live_type(uint32_t index);
const UVMLiveContract *uvm_live_contracts(uint32_t *count);
UVMLiveInstance *uvm_live_instance_new(
  const UVMLiveLeaseOps *leases, const UVMLiveBinding *bindings, uint32_t count);
void uvm_live_instance_free(UVMLiveInstance *instance);
void uvm_live_instance_set_max_bytes(UVMLiveInstance *instance, size_t limit);
/* The input contains request-owned leases. On success, the embedding validates
 * and commits the staged export indices in the returned, instance-owned words.
 * On failure, the embedding's abort callback runs before this function returns. */
int uvm_live_instance_run(
  UVMLiveInstance *instance, void *request, const uint64_t *input, uint32_t count,
  const uint64_t **output, uint32_t *output_count);
/* Only a suspending contract can return WAIT, with no result words. Start and
 * resume return a new ticket on WAIT. Resume or cancel consumes a valid ticket
 * once. A rejected ticket leaves the active request untouched. */
int uvm_live_instance_start(
  UVMLiveInstance *instance, void *request, const uint64_t *input, uint32_t count,
  const uint64_t **output, uint32_t *output_count, UVMLiveTicket *next);
int uvm_live_instance_resume(
  UVMLiveInstance *instance, UVMLiveTicket ticket, int status, const uint64_t *result, uint32_t count,
  const uint64_t **output, uint32_t *output_count, UVMLiveTicket *next);
int uvm_live_instance_cancel(UVMLiveInstance *instance, UVMLiveTicket ticket);
int32_t uvm_live_instance_objects(const UVMLiveInstance *instance);
#endif

#endif
