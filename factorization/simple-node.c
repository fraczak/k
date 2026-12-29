/* Appended to a generated k_simple translation unit for in-process tests
   and execution. Limit the live JS handles and native output buffer even
   when a recursive payload produces millions of letters. */
#include <node_api.h>

typedef struct {
  napi_env env;
  napi_value callback;
  size_t len;
  uint32_t ids[1024];
} k_batch;

static int flush(k_batch *b) {
  if (!b->len) return 0;
  napi_env env = b->env;
  napi_handle_scope scope;
  napi_value array, view, receiver;
  void *data;
  size_t bytes = b->len * sizeof(*b->ids);
  if (napi_open_handle_scope(env, &scope) != napi_ok) return 1;
  int failed = 1;
  if (napi_create_arraybuffer(env, bytes, &data, &array) == napi_ok) {
    memcpy(data, b->ids, bytes);
    failed = napi_create_typedarray(env, napi_uint32_array, b->len, array, 0, &view) != napi_ok ||
             napi_get_undefined(env, &receiver) != napi_ok ||
             napi_call_function(env, receiver, b->callback, 1, &view, NULL) != napi_ok;
  }
  b->len = 0;
  return napi_close_handle_scope(env, scope) != napi_ok || failed;
}

static int collect(void *ctx, uint32_t id) {
  k_batch *b = ctx;
  b->ids[b->len++] = id;
  return b->len == sizeof(b->ids) / sizeof(*b->ids) && flush(b);
}

static napi_value failure(napi_env env, const char *reason) {
  bool pending = false;
  if (napi_is_exception_pending(env, &pending) == napi_ok && !pending)
    napi_throw_error(env, NULL, reason);
  return NULL;
}

static napi_value run(napi_env env, napi_callback_info info) {
  napi_value args[4], result;
  size_t argc = 4, len;
  uint32_t entry;
  napi_typedarray_type type;
  void *data;
  double start;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 4 ||
      napi_get_value_uint32(env, args[0], &entry) != napi_ok ||
      napi_get_value_double(env, args[2], &start) != napi_ok ||
      napi_get_typedarray_info(env, args[1], &type, &len, &data, NULL, NULL) != napi_ok ||
      type != napi_uint8_array || len > SIZE_MAX / 8 || len > 9007199254740991ULL / 8 ||
      !(start >= 0 && start <= (double)(len * 8)) || start != (double)(size_t)start)
    return failure(env, "Invalid native grammar arguments");

  /* An action can detach or resize its input buffer. Never borrow a JS
     backing store across calls back into JS. */
  uint8_t *wire = len ? malloc(len) : NULL;
  if (len && !wire) return failure(env, "Cannot allocate native grammar input");
  if (len) memcpy(wire, data, len);
  k_batch batch = { .env = env, .callback = args[3] };
  size_t pos = (size_t)start;
  int64_t status = k_simple(entry, wire, len, &pos, collect, &batch);
  free(wire);
  if (status == K_INTERRUPT || flush(&batch)) return failure(env, "Native grammar callback failed");
  if (status == K_MEMORY) return failure(env, "Cannot grow native grammar stack");
  if (status == K_INVALID) return failure(env, "Invalid native grammar state");
  double value = status == K_DONE ? (double)pos : -(double)(1 + status - K_REJECT);
  if (napi_create_double(env, value, &result) != napi_ok) return failure(env, "Native result failed");
  return result;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  (void)exports;
  if (napi_create_function(env, "run", NAPI_AUTO_LENGTH, run, NULL, &fn) != napi_ok)
    return failure(env, "Cannot create native grammar function");
  return fn;
}
