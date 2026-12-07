#ifndef UVM_LIVE_SESSION_H
#define UVM_LIVE_SESSION_H

#include "live-abi.h"

/* Embed these owners outside uVM's evaluation arena. Serialize access to a
 * session and finish every request before closing the session. */
typedef struct UVMLiveSession UVMLiveSession;
typedef struct UVMLiveRequest UVMLiveRequest;

typedef struct {
  uint64_t session_id;
  uint64_t generation;
  uint32_t slot;
} UVMLiveRef;

typedef void (*UVMLiveDispose)(void *value);

UVMLiveSession *uvm_live_session_new(void);
int uvm_live_session_free(UVMLiveSession *session);
/* On adoption failure the caller still owns the provided resource. */
int uvm_live_session_adopt(
  UVMLiveSession *session, const char *type, void *value, UVMLiveDispose dispose, UVMLiveRef *out);
int uvm_live_session_retain(UVMLiveSession *session, UVMLiveRef ref, const char *type, UVMLiveRef *out);
int uvm_live_session_borrow(UVMLiveSession *session, UVMLiveRef ref, const char *type, void **value);
int uvm_live_session_release(UVMLiveSession *session, UVMLiveRef ref);

UVMLiveRequest *uvm_live_request_begin(UVMLiveSession *session);
const UVMLiveLeaseOps *uvm_live_request_ops(void);
/* Lease zero indicates failure. Each input occurrence owns a distinct lease. */
uint64_t uvm_live_request_acquire(UVMLiveRequest *request, UVMLiveRef ref, const char *type);
uint64_t uvm_live_request_adopt(UVMLiveRequest *request, const char *type, void *value, UVMLiveDispose dispose);
int uvm_live_request_borrow(UVMLiveRequest *request, uint64_t lease, const char *type, void **value);
int uvm_live_request_view(UVMLiveRequest *request, uint64_t lease, const char *type, UVMLiveRef *out);
uint32_t uvm_live_request_export_count(const UVMLiveRequest *request);
/* Publish all staged references after validating the result of the guest call. */
int uvm_live_request_commit(UVMLiveRequest *request, UVMLiveRef *out, uint32_t count);
void uvm_live_request_abort(UVMLiveRequest *request);
void uvm_live_request_free(UVMLiveRequest *request);

#endif
