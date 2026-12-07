#ifndef UVM_IEEE_MUL_NATIVE_H
#define UVM_IEEE_MUL_NATIVE_H

#include "wire-provider.h"

typedef struct UVMIeeeMulNative UVMIeeeMulNative;

/* Link the C emitted by generateUVMIeeeMulNativeC. Use a separate provider
 * owner for each instance and keep it alive until the instance is freed. */
UVMIeeeMulNative *uvm_ieee_mul_native_new(void);
const UVMWireProvider *uvm_ieee_mul_native_binding(const UVMIeeeMulNative *provider);
void uvm_ieee_mul_native_free(UVMIeeeMulNative *provider);

#endif
