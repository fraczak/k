#include <assert.h>
#include <string.h>
#include "live-session.h"

static const char *image_type = "image.example/Image@1";
static const char *buffer_type = "image.example/Buffer@1";
static uint32_t disposed = 0;
static int invalid_stage = 0;
static int large_dimensions = 0;

static void dispose(void *value) {
  (void)value;
  disposed++;
}

static int staged(void *request, uint64_t lease, uint32_t type, uint64_t *out) {
  if (!uvm_live_request_ops()->stage(request, lease, type, out)) return 0;
  return !invalid_stage;
}

static int dimensions(
  void *binding, void *r, const uint64_t *args, uint32_t count,
  const uint64_t **result, uint32_t *out_count
) {
  void *data = NULL;
  assert(count == 1 && uvm_live_request_borrow(r, args[0], image_type, &data));
  const int *size = data;
  assert(size[0] == 4 && size[1] == 2);
  uint32_t *calls = binding;
  ++*calls;
  if (large_dimensions) {
    static uint64_t large[4098];
    large[4096] = 1u;
    large[4097] = 1u;
    *result = large;
    *out_count = sizeof(large) / sizeof(*large);
    return UVM_LIVE_OK;
  }
  static const uint64_t out[] = { 0, 0, 1, 0, 0, 0, 0, 1 };
  *result = out;
  *out_count = sizeof(out) / sizeof(*out);
  return UVM_LIVE_OK;
}

static int run(
  UVMLiveInstance *vm, UVMLiveSession *session, UVMLiveRef ref, uint64_t flag, UVMLiveRef *published
) {
  UVMLiveRequest *request = uvm_live_request_begin(session);
  assert(request);
  /* The boundary tests deliberately supply the wrong type in one call. */
  uint64_t lease = uvm_live_request_acquire(request, ref, NULL);
  const uint64_t tokens[] = { flag, lease };
  const uint64_t *result;
  uint32_t count;
  int status = uvm_live_instance_run(vm, request, tokens, 2, &result, &count);
  if (status == UVM_LIVE_OK) {
    static const uint64_t expected[] = { 0, 0, 1, 0, 0, 0, 0, 1, 0 };
    assert(count == sizeof(expected) / sizeof(*expected));
    assert(memcmp(result, expected, sizeof(expected)) == 0);
    assert(uvm_live_request_export_count(request) == 1);
    assert(uvm_live_request_commit(request, published, 1));
  } else {
    assert(!result && !count && uvm_live_request_export_count(request) == 0);
  }
  uvm_live_request_free(request);
  return status;
}

int main(void) {
  uint32_t count, calls = 0;
  const UVMLiveContract *imports = uvm_live_contracts(&count);
  assert(count == 1 && !strcmp(imports[0].id, "image.example/dimensions@1"));
  assert(strstr(uvm_live_manifest(), imports[0].id));
  UVMLiveLeaseOps ops = *uvm_live_request_ops();
  ops.stage = staged;
  assert(!uvm_live_instance_new(&ops, NULL, 0));
  UVMLiveBinding binding = { imports[0], dimensions, &calls };
  UVMLiveBinding bad = binding;
  bad.contract.input = bad.contract.output;
  assert(!uvm_live_instance_new(&ops, &bad, 1));
  UVMLiveInstance *vm = uvm_live_instance_new(&ops, &binding, 1);
  UVMLiveInstance *constrained = uvm_live_instance_new(&ops, &binding, 1);
  assert(vm && constrained);
  binding.invoke = NULL; /* Existing instances bind an immutable snapshot. */

  UVMLiveSession *session = uvm_live_session_new(), *other = uvm_live_session_new();
  assert(session && other);
  int size[] = { 4, 2 };
  UVMLiveRef image, foreign, wrong, stale, result, next;
  assert(uvm_live_session_adopt(other, image_type, size, NULL, &foreign));
  assert(uvm_live_session_adopt(session, image_type, size, NULL, &stale));
  assert(uvm_live_session_release(session, stale));
  assert(uvm_live_session_adopt(session, image_type, size, dispose, &image));
  assert(image.slot == stale.slot && image.generation != stale.generation);
  assert(uvm_live_session_adopt(session, buffer_type, size, NULL, &wrong));
  assert(run(vm, session, stale, 1, &result) == UVM_LIVE_INVALID);
  assert(run(vm, session, foreign, 1, &result) == UVM_LIVE_INVALID);
  assert(run(vm, session, wrong, 1, &result) == UVM_LIVE_INVALID);
  assert(calls == 0);
  assert(run(vm, session, image, 1, &result) == UVM_LIVE_OK);
  assert(calls == 1 && !disposed && !uvm_live_instance_objects(vm));
  assert(run(vm, session, image, 0, &next) == UVM_LIVE_FAILED);
  assert(calls == 2 && !disposed && !uvm_live_instance_objects(vm));
  invalid_stage = 1;
  assert(run(vm, session, image, 1, &next) == UVM_LIVE_HOST_ERROR);
  assert(calls == 3 && !disposed && !uvm_live_instance_objects(vm));
  invalid_stage = 0;
  assert(run(vm, session, image, 1, &next) == UVM_LIVE_OK);
  assert(uvm_live_session_release(session, next));
  assert(calls == 4 && !disposed && !uvm_live_instance_objects(vm));
  uvm_live_instance_set_max_bytes(constrained, 1);
  assert(run(constrained, session, image, 1, &next) == UVM_LIVE_HOST_ERROR);
  assert(calls == 4 && !disposed);
  /* Exhaust the arena while importing a large provider result, after the input
   * image lease was claimed and used. */
  large_dimensions = 1;
  uvm_live_instance_set_max_bytes(constrained, 150000u);
  assert(run(constrained, session, image, 1, &next) == UVM_LIVE_HOST_ERROR);
  assert(calls == 5 && !disposed && !uvm_live_instance_objects(constrained));
  large_dimensions = 0;
  uvm_live_instance_set_max_bytes(constrained, 0);
  assert(run(constrained, session, image, 1, &next) == UVM_LIVE_OK);
  assert(uvm_live_session_release(session, next));
  assert(calls == 6 && !disposed && !uvm_live_instance_objects(constrained));
  assert(uvm_live_session_release(session, image));
  void *view = NULL;
  assert(uvm_live_session_borrow(session, result, image_type, &view) && view == size && !disposed);
  assert(uvm_live_session_release(session, result) && disposed == 1);
  assert(uvm_live_session_free(session) && uvm_live_session_free(other));
  uvm_live_instance_free(vm);
  uvm_live_instance_free(constrained);
}
