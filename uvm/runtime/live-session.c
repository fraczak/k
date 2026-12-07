#include "live-session.h"

#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
  char *type;
  void *value;
  UVMLiveDispose dispose;
  uint64_t owners;
} ULiveResource;

typedef struct {
  ULiveResource *resource;
  uint64_t generation;
  uint32_t next_free;
} ULiveOwner;

typedef struct {
  ULiveResource *resource;
  uint64_t id;
  int claimed;
} ULiveLease;

struct UVMLiveSession {
  ULiveOwner *owners;
  uint32_t count, capacity, free_slot, requests;
  uint64_t id, next_lease;
  int closing;
};

struct UVMLiveRequest {
  UVMLiveSession *session;
  ULiveLease *leases;
  ULiveResource **exports;
  uint32_t lease_count, lease_capacity, export_count, export_capacity;
  int active;
};

static atomic_uint_fast64_t next_session_id = 1;

static void *grow(void *items, uint32_t *capacity, uint32_t needed, size_t size) {
  if (needed <= *capacity) return items;
  uint32_t next = *capacity ? *capacity : 8u;
  while (next < needed) next = next > UINT32_MAX / 2 ? needed : next * 2u;
  if (next > SIZE_MAX / size) return NULL;
  void *resized = realloc(items, (size_t)next * size);
  if (resized) *capacity = next;
  return resized;
}

static ULiveResource *resource_new(const char *type, void *value, UVMLiveDispose dispose) {
  if (!type || !*type) return NULL;
  size_t len = strlen(type) + 1u;
  ULiveResource *resource = (ULiveResource *)malloc(sizeof(*resource));
  if (!resource) return NULL;
  char *name = (char *)malloc(len);
  if (!name) {
    free(resource);
    return NULL;
  }
  memcpy(name, type, len);
  *resource = (ULiveResource){ name, value, dispose, 1u };
  return resource;
}

static void resource_drop(ULiveResource *resource) {
  if (--resource->owners == 0u) {
    if (resource->dispose) resource->dispose(resource->value);
    free(resource->type);
    free(resource);
  }
}

static int matches(ULiveResource *resource, const char *type) {
  return resource && (!type || strcmp(resource->type, type) == 0);
}

static ULiveResource *find_owner(UVMLiveSession *session, UVMLiveRef ref) {
  if (!session || session->closing || session->id != ref.session_id || ref.slot >= session->count) return NULL;
  ULiveOwner *owner = &session->owners[ref.slot];
  return owner->generation == ref.generation ? owner->resource : NULL;
}

static int reserve_owner(UVMLiveSession *session) {
  if (session->free_slot != UINT32_MAX) return 1;
  if (session->count == UINT32_MAX) return 0;
  ULiveOwner *owners = grow(session->owners, &session->capacity, session->count + 1u, sizeof(*owners));
  if (!owners) return 0;
  session->owners = owners;
  return 1;
}

static UVMLiveRef publish(UVMLiveSession *session, ULiveResource *resource) {
  uint32_t index = session->free_slot;
  if (index == UINT32_MAX) {
    index = session->count++;
    session->owners[index] = (ULiveOwner){0};
  } else {
    session->free_slot = session->owners[index].next_free;
  }
  ULiveOwner *owner = &session->owners[index];
  owner->resource = resource;
  owner->generation++;
  return (UVMLiveRef){ session->id, owner->generation, index };
}

UVMLiveSession *uvm_live_session_new(void) {
  UVMLiveSession *session = calloc(1u, sizeof(*session));
  if (!session) return NULL;
  uint_fast64_t id = atomic_load(&next_session_id);
  while (id != UINT64_MAX && !atomic_compare_exchange_weak(&next_session_id, &id, id + 1u)) {}
  if (id == UINT64_MAX) {
    free(session);
    return NULL;
  }
  session->id = id;
  session->next_lease = 1u;
  session->free_slot = UINT32_MAX;
  return session;
}

int uvm_live_session_free(UVMLiveSession *session) {
  if (!session || session->requests || session->closing) return 0;
  session->closing = 1;
  for (uint32_t i = 0; i < session->count; i++) {
    if (session->owners[i].resource) resource_drop(session->owners[i].resource);
  }
  free(session->owners);
  free(session);
  return 1;
}

int uvm_live_session_adopt(
  UVMLiveSession *session, const char *type, void *value, UVMLiveDispose dispose, UVMLiveRef *out
) {
  if (!session || session->closing || !out || !reserve_owner(session)) return 0;
  ULiveResource *resource = resource_new(type, value, dispose);
  if (!resource) return 0;
  *out = publish(session, resource);
  return 1;
}

int uvm_live_session_retain(UVMLiveSession *session, UVMLiveRef ref, const char *type, UVMLiveRef *out) {
  ULiveResource *resource = find_owner(session, ref);
  if (!out || !matches(resource, type) || !reserve_owner(session)) return 0;
  resource->owners++;
  *out = publish(session, resource);
  return 1;
}

int uvm_live_session_borrow(UVMLiveSession *session, UVMLiveRef ref, const char *type, void **value) {
  ULiveResource *resource = find_owner(session, ref);
  if (!value || !matches(resource, type)) return 0;
  *value = resource->value;
  return 1;
}

int uvm_live_session_release(UVMLiveSession *session, UVMLiveRef ref) {
  ULiveResource *resource = find_owner(session, ref);
  if (!resource) return 0;
  ULiveOwner *owner = &session->owners[ref.slot];
  owner->resource = NULL;
  if (owner->generation != UINT64_MAX) {
    owner->next_free = session->free_slot;
    session->free_slot = ref.slot;
  }
  resource_drop(resource);
  return 1;
}

UVMLiveRequest *uvm_live_request_begin(UVMLiveSession *session) {
  if (!session || session->closing || session->requests == UINT32_MAX) return NULL;
  UVMLiveRequest *request = calloc(1u, sizeof(*request));
  if (!request) return NULL;
  session->requests++;
  request->session = session;
  request->active = 1;
  return request;
}

static int reserve_lease(UVMLiveRequest *request) {
  if (!request || !request->active || request->lease_count == UINT32_MAX || !request->session->next_lease) return 0;
  ULiveLease *leases = grow(request->leases, &request->lease_capacity, request->lease_count + 1u, sizeof(*leases));
  if (!leases) return 0;
  request->leases = leases;
  return 1;
}

static uint64_t add_lease(UVMLiveRequest *request, ULiveResource *resource) {
  uint64_t id = request->session->next_lease++;
  request->leases[request->lease_count++] = (ULiveLease){ resource, id, 0 };
  return id;
}

uint64_t uvm_live_request_acquire(UVMLiveRequest *request, UVMLiveRef ref, const char *type) {
  if (!request) return 0;
  ULiveResource *resource = find_owner(request->session, ref);
  if (!matches(resource, type) || !reserve_lease(request)) return 0;
  resource->owners++;
  return add_lease(request, resource);
}

uint64_t uvm_live_request_adopt(UVMLiveRequest *request, const char *type, void *value, UVMLiveDispose dispose) {
  if (!reserve_lease(request)) return 0;
  ULiveResource *resource = resource_new(type, value, dispose);
  return resource ? add_lease(request, resource) : 0;
}

static ULiveLease *find_lease(UVMLiveRequest *request, uint64_t id) {
  if (!request || !request->active || !id) return NULL;
  uint32_t left = 0u, right = request->lease_count;
  while (left < right) {
    uint32_t middle = left + (right - left) / 2u;
    ULiveLease *lease = &request->leases[middle];
    if (lease->id < id) left = middle + 1u;
    else if (lease->id > id) right = middle;
    else return lease->resource ? lease : NULL;
  }
  return NULL;
}

int uvm_live_request_borrow(UVMLiveRequest *request, uint64_t id, const char *type, void **value) {
  ULiveLease *lease = find_lease(request, id);
  if (!value || !lease || !lease->claimed || !matches(lease->resource, type)) return 0;
  *value = lease->resource->value;
  return 1;
}

int uvm_live_request_view(UVMLiveRequest *request, uint64_t id, const char *type, UVMLiveRef *out) {
  ULiveLease *lease = find_lease(request, id);
  if (!out || !lease || !lease->claimed || !matches(lease->resource, type) || !reserve_owner(request->session)) return 0;
  lease->resource->owners++;
  *out = publish(request->session, lease->resource);
  return 1;
}

static int claim_lease(void *context, uint64_t id, uint32_t type) {
  ULiveLease *lease = find_lease(context, id);
  const char *name = uvm_live_type(type);
  if (!lease || lease->claimed || !name || !matches(lease->resource, name)) return 0;
  lease->claimed = 1;
  return 1;
}

static int drop_lease(void *context, uint64_t id) {
  ULiveLease *lease = find_lease(context, id);
  if (!lease || !lease->claimed) return 0;
  ULiveResource *resource = lease->resource;
  lease->resource = NULL;
  resource_drop(resource);
  return 1;
}

static int stage_lease(void *context, uint64_t id, uint32_t type, uint64_t *out) {
  UVMLiveRequest *request = context;
  ULiveLease *lease = find_lease(request, id);
  const char *name = uvm_live_type(type);
  if (!lease || !lease->claimed || !name || !matches(lease->resource, name) || request->export_count == UINT32_MAX) return 0;
  ULiveResource **exports = grow(request->exports, &request->export_capacity, request->export_count + 1u, sizeof(*exports));
  if (!exports) return 0;
  request->exports = exports;
  lease->resource->owners++;
  *out = request->export_count;
  exports[request->export_count++] = lease->resource;
  return 1;
}

static void abort_lease(void *context) {
  uvm_live_request_abort(context);
}

const UVMLiveLeaseOps *uvm_live_request_ops(void) {
  static const UVMLiveLeaseOps ops = {
    UVM_LIVE_ABI_VERSION, claim_lease, drop_lease, stage_lease, abort_lease
  };
  return &ops;
}

static void end_request(UVMLiveRequest *request) {
  request->active = 0;
  for (uint32_t i = 0; i < request->lease_count; i++) {
    if (request->leases[i].resource) resource_drop(request->leases[i].resource);
  }
  request->lease_count = 0;
}

uint32_t uvm_live_request_export_count(const UVMLiveRequest *request) {
  return request->active ? request->export_count : 0u;
}

int uvm_live_request_commit(UVMLiveRequest *request, UVMLiveRef *out, uint32_t count) {
  if (!request || !request->active || count != request->export_count || (count && !out)) return 0;
  UVMLiveSession *session = request->session;
  end_request(request);
  if (count) {
    ULiveOwner *owners = count > UINT32_MAX - session->count ? NULL :
      grow(session->owners, &session->capacity, session->count + count, sizeof(*owners));
    if (!owners) {
      for (uint32_t i = 0; i < count; i++) resource_drop(request->exports[i]);
      request->export_count = 0;
      return 0;
    }
    session->owners = owners;
    for (uint32_t i = 0; i < count; i++) out[i] = publish(session, request->exports[i]);
  }
  request->export_count = 0;
  return 1;
}

void uvm_live_request_abort(UVMLiveRequest *request) {
  if (!request || !request->active) return;
  end_request(request);
  for (uint32_t i = 0; i < request->export_count; i++) resource_drop(request->exports[i]);
  request->export_count = 0;
}

void uvm_live_request_free(UVMLiveRequest *request) {
  if (!request) return;
  uvm_live_request_abort(request);
  request->session->requests--;
  free(request->leases);
  free(request->exports);
  free(request);
}
