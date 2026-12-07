#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include "live-session.h"

static const char cpu_type[] = "k.uvm.image/Image@1";
static const char device_type[] = "image.example/DeviceImage@1";

enum Operation { UPLOAD, HALF, GRAY, READBACK, BRIGHT, FAIL };
enum Input { DEVICE, DISCARD, PIPELINE, PREDICATE, READ, RECURSIVE };
enum Output { IS_BRIGHT, DIM, PIXELS, UNCHANGED };
enum Readiness { PENDING, READY, LOST };

typedef struct Mock Mock;
typedef struct {
  unsigned width, height, channels, stride, offset;
  unsigned char bytes[40];
  Mock *device;
  enum Operation producer;
  enum Readiness *ready;
} Image;

typedef struct {
  enum Operation op;
  enum Readiness state, *dependency;
  UVMLiveRef input, output;
  unsigned threshold;
} Job;

struct Mock {
  UVMLiveSession *session;
  unsigned waits, submitted, completed, uploaded, read, halves, threshold;
  unsigned disposed[3];
  unsigned char half_samples[2][8];
  int lost;
  Job jobs[32];
};

typedef struct { Mock *mock; enum Operation op; uint64_t result; } Binding;
typedef struct { int status; UVMLiveRef result; } Completion;

static Image *view(Mock *mock, UVMLiveRef ref, const char *type) {
  void *value = NULL;
  assert(uvm_live_session_borrow(mock->session, ref, type, &value));
  return value;
}

static unsigned char *pixel(Image *image, unsigned x, unsigned y) {
  return image->bytes + image->offset + y * image->stride + x * image->channels;
}

static void dispose(void *value) {
  Image *image = value;
  if (image->device) image->device->disposed[image->producer]++;
  free(value);
}

static UVMLiveRef allocate(Mock *mock, Image desc, const char *type) {
  Image *image = malloc(sizeof(*image));
  assert(image);
  *image = desc;
  UVMLiveRef ref;
  assert(uvm_live_session_adopt(mock->session, type, image, dispose, &ref));
  return ref;
}

static void copy_pixels(Image *out, Image *in) {
  for (unsigned row = 0; row < in->height; row++) {
    memcpy(pixel(out, 0, row), pixel(in, 0, row), in->width * in->channels);
  }
}

static void half_pixels(Image *out, Image *in) {
  for (unsigned y = 0; y < out->height; y++) {
    for (unsigned x = 0; x < out->width; x++) {
      unsigned char *a = pixel(in, 2u * x, 2u * y);
      unsigned char *b = pixel(in, 2u * x, 2u * y + 1u);
      unsigned char *target = pixel(out, x, y);
      for (unsigned c = 0; c < 3; c++) target[c] = (a[c] + a[c + 4] + b[c] + b[c + 4] + 2) >> 2;
      target[3] = 255;
    }
  }
}

static void gray_pixels(Image *out, Image *in) {
  for (unsigned y = 0; y < out->height; y++) {
    for (unsigned x = 0; x < out->width; x++) {
      const unsigned char *p = pixel(in, x, y);
      *pixel(out, x, y) = (54 * p[0] + 183 * p[1] + 19 * p[2] + 128) >> 8;
    }
  }
}

static int invoke(void *context, void *r, const uint64_t *args, uint32_t count,
                  const uint64_t **result, uint32_t *out_count) {
  Binding *binding = context;
  Mock *mock = binding->mock;
  enum Operation op = binding->op;
  const char *type = op == UPLOAD ? cpu_type : device_type;
  if (op == FAIL) return UVM_LIVE_FAILED;
  void *resource = NULL;
  assert(count == 1 && uvm_live_request_borrow(r, args[0], type, &resource));
  const Image *in = resource;
  if (mock->lost || (op != UPLOAD && in->device != mock) ||
      ((op == UPLOAD || op == HALF || op == GRAY) && in->channels != 4) ||
      (op == HALF && (in->width < 2 || in->height < 2))) return UVM_LIVE_HOST_ERROR;
  assert(mock->submitted < sizeof(mock->jobs) / sizeof(mock->jobs[0]));
  Job *job = &mock->jobs[mock->submitted++];
  *job = (Job){ .op = op, .state = PENDING, .dependency = in->ready, .threshold = mock->threshold };
  assert(uvm_live_request_view(r, args[0], type, &job->input));
  if (job->dependency && *job->dependency == PENDING) mock->waits++;
  if (op == BRIGHT || op == READBACK) return UVM_LIVE_WAIT;

  const unsigned width = op == HALF ? in->width / 2u : in->width;
  const unsigned height = op == HALF ? in->height / 2u : in->height;
  const unsigned channels = op == GRAY ? 1u : 4u;
  job->output = allocate(mock, (Image){
    .width = width, .height = height, .channels = channels, .stride = channels * width,
    .device = mock, .producer = op, .ready = &job->state
  }, device_type);
  binding->result = uvm_live_request_acquire(r, job->output, device_type);
  assert(binding->result);
  *result = &binding->result;
  *out_count = 1;
  return UVM_LIVE_OK;
}

static Completion complete(Mock *mock) {
  assert(mock->completed < mock->submitted);
  Job *job = &mock->jobs[mock->completed++];
  assert(!job->dependency || *job->dependency != PENDING);
  Image *in = view(mock, job->input, job->op == UPLOAD ? cpu_type : device_type);
  Completion completion = { .status = UVM_LIVE_OK };
  if (mock->lost || (job->dependency && *job->dependency == LOST)) {
    job->state = LOST;
    completion.status = UVM_LIVE_HOST_ERROR;
  } else {
    switch (job->op) {
      case UPLOAD:
        copy_pixels(view(mock, job->output, device_type), in);
        mock->uploaded += in->height * in->width * in->channels;
        break;
      case HALF: {
        Image *out = view(mock, job->output, device_type);
        half_pixels(out, in);
        if (mock->halves < 2) memcpy(mock->half_samples[mock->halves++], out->bytes, 8u);
        break;
      }
      case GRAY:
        gray_pixels(view(mock, job->output, device_type), in);
        break;
      case READBACK: {
        completion.result = allocate(mock, (Image){
          .width = in->width, .height = in->height, .channels = in->channels, .stride = in->width * in->channels
        }, cpu_type);
        copy_pixels(view(mock, completion.result, cpu_type), in);
        mock->read += in->height * in->width * in->channels;
        break;
      }
      case BRIGHT:
        if (*pixel(in, 0, 0) < job->threshold) completion.status = UVM_LIVE_FAILED;
        else assert(uvm_live_session_retain(mock->session, job->input, device_type, &completion.result));
        break;
      case FAIL:
        assert(0);
    }
    job->state = READY;
  }
  assert(uvm_live_session_release(mock->session, job->input));
  if (job->op <= GRAY) assert(uvm_live_session_release(mock->session, job->output));
  return completion;
}

typedef struct {
  UVMLiveRequest *request;
  UVMLiveTicket ticket;
  const uint64_t *result;
  uint32_t count;
  int status;
} Call;

static Call start(UVMLiveInstance *vm, Mock *mock, enum Input tag, UVMLiveRef value) {
  Call call = { .request = uvm_live_request_begin(mock->session) };
  assert(call.request);
  const uint64_t words[] = { tag, uvm_live_request_acquire(call.request, value, NULL) };
  assert(words[1]);
  call.status = uvm_live_instance_start(vm, call.request, words, 2u, &call.result, &call.count, &call.ticket);
  if (call.status == UVM_LIVE_WAIT) assert(!call.result && !call.count && call.ticket.generation);
  return call;
}

static void resume(UVMLiveInstance *vm, Mock *mock, Call *call, Completion completion) {
  uint64_t word = 0;
  if (completion.result.session_id) {
    word = uvm_live_request_acquire(call->request, completion.result, NULL);
    assert(word);
  }
  call->status = uvm_live_instance_resume(
    vm, call->ticket, completion.status, word ? &word : NULL, word ? 1u : 0u,
    &call->result, &call->count, &call->ticket);
  if (word) assert(uvm_live_session_release(mock->session, completion.result));
}

static UVMLiveRef finish(UVMLiveInstance *vm, Call call, enum Output tag) {
  assert(call.status == UVM_LIVE_OK && call.count == 2 && call.result[0] == (uint64_t)tag && call.result[1] == 0);
  assert(uvm_live_instance_objects(vm) == 0);
  UVMLiveRef ref;
  assert(uvm_live_request_commit(call.request, &ref, 1));
  uvm_live_request_free(call.request);
  return ref;
}

int main(void) {
  Mock mock = { .session = uvm_live_session_new() };
  assert(mock.session);
  uint32_t count;
  const UVMLiveContract *contracts = uvm_live_contracts(&count);
  const char *ids[] = { "upload", "half", "gray", "readback", "isBright", "forceFail" };
  UVMLiveBinding bindings[6];
  Binding state[6];
  assert(count == sizeof(bindings) / sizeof(bindings[0]));
  for (uint32_t i = 0; i < count; i++) {
    unsigned op = 0;
    while (op < count && !strstr(contracts[i].id, ids[op])) op++;
    assert(op < count);
    state[i] = (Binding){ .mock = &mock, .op = op };
    assert(contracts[i].may_suspend == (op == READBACK || op == BRIGHT));
    bindings[i] = (UVMLiveBinding){ contracts[i], invoke, &state[i] };
  }
  UVMLiveInstance *vm = uvm_live_instance_new(uvm_live_request_ops(), bindings, count);
  UVMLiveInstance *other = uvm_live_instance_new(uvm_live_request_ops(), bindings, count);
  assert(vm && other);
  bindings[0].contract.may_suspend ^= 1;
  assert(!uvm_live_instance_new(uvm_live_request_ops(), bindings, count));

  Image padded = { .width = 4, .height = 2, .channels = 4, .stride = 20, .offset = 4 };
  memset(padded.bytes, 0xee, sizeof(padded.bytes));
  const unsigned char top[] = { 0,0,0,255, 255,0,0,255, 255,0,0,255, 255,0,0,255 };
  const unsigned char bottom[] = { 0,255,0,255, 0,0,255,255, 255,0,0,255, 255,0,0,255 };
  memcpy(pixel(&padded, 0, 0), top, sizeof(top));
  memcpy(pixel(&padded, 0, 1), bottom, sizeof(bottom));
  const UVMLiveRef cpu = allocate(&mock, padded, cpu_type);
  Call call = start(vm, &mock, PIPELINE, cpu);
  assert(call.status == UVM_LIVE_WAIT && mock.submitted == 5 && mock.waits == 4);
  assert(!mock.disposed[UPLOAD] && !mock.disposed[HALF] && !mock.disposed[GRAY]);
  while (mock.completed < 4) complete(&mock);
  resume(vm, &mock, &call, complete(&mock));
  const UVMLiveRef pixels = finish(vm, call, PIXELS);
  const Image *gray = view(&mock, pixels, cpu_type);
  assert(gray->width == 2 && gray->height == 1 && gray->channels == 1 && gray->bytes[0] == 64 && gray->bytes[1] == 54);
  assert(mock.uploaded == 32 && mock.read == 2 && mock.halves == 2);
  assert(!memcmp(mock.half_samples[0], mock.half_samples[1], 8));
  assert(!memcmp(view(&mock, cpu, cpu_type)->bytes, padded.bytes, sizeof(padded.bytes)));
  assert(uvm_live_session_release(mock.session, pixels));

  const UVMLiveRef image = finish(vm, start(vm, &mock, DEVICE, cpu), UNCHANGED);
  const UVMLiveRef unchanged = finish(vm, start(vm, &mock, DISCARD, image), UNCHANGED);
  assert(view(&mock, image, device_type) == view(&mock, unchanged, device_type));
  assert(uvm_live_session_release(mock.session, unchanged));
  const unsigned prior = mock.disposed[HALF];
  complete(&mock);
  assert(mock.disposed[HALF] == prior);
  complete(&mock);
  assert(mock.disposed[HALF] == prior + 1);

  const UVMLiveRef doomed = finish(vm, start(vm, &mock, DEVICE, cpu), UNCHANGED);
  call = start(vm, &mock, READ, doomed);
  assert(call.status == UVM_LIVE_WAIT);
  mock.lost = 1;
  assert(complete(&mock).status == UVM_LIVE_HOST_ERROR);
  resume(vm, &mock, &call, complete(&mock));
  assert(call.status == UVM_LIVE_HOST_ERROR && *view(&mock, doomed, device_type)->ready == LOST);
  assert(!uvm_live_instance_objects(vm));
  uvm_live_request_free(call.request);
  assert(uvm_live_session_release(mock.session, doomed));
  mock.lost = 0;

  call = start(vm, &mock, PREDICATE, image);
  assert(call.status == UVM_LIVE_WAIT && uvm_live_instance_objects(vm) > 0);
  const UVMLiveTicket first = call.ticket;
  const Call rejected = start(vm, &mock, PREDICATE, image);
  assert(rejected.status == UVM_LIVE_HOST_ERROR && !uvm_live_instance_cancel(other, first));
  uvm_live_request_free(rejected.request);
  assert(uvm_live_instance_resume(vm, first, UVM_LIVE_WAIT, NULL, 0, &call.result, &call.count, NULL) == UVM_LIVE_INVALID);
  resume(vm, &mock, &call, complete(&mock));
  assert(call.status == UVM_LIVE_WAIT && call.ticket.generation != first.generation);
  assert(uvm_live_instance_resume(vm, first, UVM_LIVE_FAILED, NULL, 0, &call.result, &call.count, NULL) == UVM_LIVE_INVALID);
  resume(vm, &mock, &call, complete(&mock));
  UVMLiveRef result = finish(vm, call, IS_BRIGHT);
  assert(view(&mock, result, device_type) == view(&mock, image, device_type));
  assert(uvm_live_session_release(mock.session, result));

  mock.threshold = 200;
  call = start(vm, &mock, PREDICATE, image);
  resume(vm, &mock, &call, complete(&mock));
  result = finish(vm, call, DIM);
  assert(view(&mock, result, device_type) == view(&mock, image, device_type));
  assert(uvm_live_session_release(mock.session, result));
  call = start(vm, &mock, PREDICATE, image);
  mock.lost = 1;
  resume(vm, &mock, &call, complete(&mock));
  assert(call.status == UVM_LIVE_HOST_ERROR && !uvm_live_instance_objects(vm));
  uvm_live_request_free(call.request);
  mock.lost = 0;

  mock.threshold = 0;
  const UVMLiveRef isolated = finish(vm, start(vm, &mock, DEVICE, cpu), UNCHANGED);
  complete(&mock);
  const unsigned old_uploads = mock.disposed[UPLOAD];
  const Call cancel = start(vm, &mock, PREDICATE, isolated);
  assert(uvm_live_session_release(mock.session, isolated));
  call = start(other, &mock, PREDICATE, image);
  assert(cancel.status == UVM_LIVE_WAIT && call.status == UVM_LIVE_WAIT);
  assert(uvm_live_instance_cancel(vm, cancel.ticket) && !uvm_live_instance_objects(vm));
  assert(!uvm_live_instance_cancel(vm, cancel.ticket) && mock.disposed[UPLOAD] == old_uploads);
  uvm_live_request_free(cancel.request);
  const Completion late = complete(&mock);
  assert(uvm_live_instance_resume(other, cancel.ticket, UVM_LIVE_FAILED, NULL, 0, &call.result, &call.count, NULL) == UVM_LIVE_INVALID);
  assert(late.status == UVM_LIVE_OK && uvm_live_session_release(mock.session, late.result));
  assert(mock.disposed[UPLOAD] == old_uploads + 1);
  mock.threshold = 200;
  resume(other, &mock, &call, complete(&mock));
  assert(call.status == UVM_LIVE_WAIT);
  resume(other, &mock, &call, complete(&mock));
  result = finish(other, call, DIM);
  assert(uvm_live_session_release(mock.session, result));

  mock.threshold = 0;
  const unsigned depth = 32768;
  uint64_t *words = malloc((depth + 3u) * sizeof(*words));
  assert(words);
  call = (Call){ .request = uvm_live_request_begin(mock.session) };
  assert(call.request);
  words[0] = RECURSIVE;
  for (unsigned i = 1; i <= depth; i++) words[i] = 1u;
  words[depth + 1u] = 0u;
  words[depth + 2u] = uvm_live_request_acquire(call.request, image, device_type);
  call.status = uvm_live_instance_start(vm, call.request, words, depth + 3u, &call.result, &call.count, &call.ticket);
  free(words);
  assert(call.status == UVM_LIVE_WAIT);
  resume(vm, &mock, &call, complete(&mock));
  result = finish(vm, call, IS_BRIGHT);
  assert(view(&mock, result, device_type) == view(&mock, image, device_type));
  assert(uvm_live_session_release(mock.session, result));

  assert(mock.submitted == mock.completed);
  assert(uvm_live_session_release(mock.session, image));
  assert(uvm_live_session_release(mock.session, cpu));
  uvm_live_instance_free(other);
  uvm_live_instance_free(vm);
  assert(uvm_live_session_free(mock.session));
}
