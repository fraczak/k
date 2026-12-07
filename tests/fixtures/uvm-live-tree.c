#include <assert.h>
#include <string.h>
#include "live-session.h"

static uint32_t disposed;

static void dispose(void *value) {
  assert(value);
  disposed++;
}

int main(void) {
  const char *type = "image.example/Image@1";
  UVMLiveSession *session = uvm_live_session_new();
  UVMLiveInstance *vm = uvm_live_instance_new(uvm_live_request_ops(), NULL, 0);
  assert(session && vm);
  char values[3] = { 'A', 'B', 'C' };
  UVMLiveRef input[3], output[3];
  UVMLiveRequest *request = uvm_live_request_begin(session);
  assert(request);
  uint64_t leases[3];
  for (uint32_t i = 0; i < 3; i++) {
    assert(uvm_live_session_adopt(session, type, &values[i], dispose, &input[i]));
    leases[i] = uvm_live_request_acquire(request, input[i], type);
    assert(leases[i]);
  }
  /* fork(fork(leaf(A), leaf(B)), leaf(C)) */
  const uint64_t tree[] = { 0, 0, 1, leases[0], 1, leases[1], 1, leases[2] };
  const uint64_t *result;
  uint32_t count;
  assert(uvm_live_instance_run(vm, request, tree, 8, &result, &count) == UVM_LIVE_OK);
  /* fork(leaf(export 0), fork(leaf(export 1), leaf(export 2))) */
  const uint64_t expected[] = { 0, 1, 0, 0, 1, 1, 1, 2 };
  assert(count == 8 && !memcmp(result, expected, sizeof(expected)));
  assert(uvm_live_request_commit(request, output, 3));
  assert(!uvm_live_instance_objects(vm));
  for (uint32_t i = 0; i < 3; i++) {
    void *view = NULL;
    assert(uvm_live_session_borrow(session, output[i], type, &view) && view == &values[2 - i]);
    assert(uvm_live_session_release(session, input[i]));
  }
  assert(disposed == 0);
  for (uint32_t i = 0; i < 3; i++) assert(uvm_live_session_release(session, output[i]));
  assert(disposed == 3);
  uvm_live_request_free(request);
  assert(uvm_live_session_free(session));
  uvm_live_instance_free(vm);
}
