/* Suspension-safe evaluator for the typed live expression table. Every frame
 * owns its input and any unfinished product. No C activation crosses WAIT. */
enum {
  ULIVE_IDENTITY, ULIVE_FAIL, ULIVE_DOT, ULIVE_DIV, ULIVE_VID, ULIVE_COERCE,
  ULIVE_CALL, ULIVE_FOREIGN, ULIVE_COMP, ULIVE_PRODUCT, ULIVE_UNION
};

typedef struct {
  int op;
  int32_t input, output;
  uint32_t operand, count;
} ULiveInstruction;

typedef struct {
  uint32_t instruction, position;
} ULiveChild;

typedef struct {
  int32_t input;
  int may_suspend;
} ULiveTarget;

extern const ULiveInstruction UVM_LIVE_CODE[];
extern const ULiveChild UVM_LIVE_CHILDREN[];
extern const ULiveTarget UVM_LIVE_TARGETS[];
extern const uint32_t UVM_LIVE_ENTRY;

typedef struct {
  uint32_t instruction, step;
  UVal input, product;
} ULiveFrame;

static ULiveFrame *uvm_live_top(const ULiveVector *frames) {
  return &((ULiveFrame *)frames->data)[frames->count - 1u];
}

static void uvm_live_pop(UVMRuntime *rt, ULiveVector *frames) {
  const ULiveFrame *frame = uvm_live_top(frames);
  uval_drop(rt, frame->product);
  uval_drop(rt, frame->input);
  frames->count--;
}

static int uvm_live_push_frame(UVMRuntime *rt, ULiveVector *frames, uint32_t ip, UVal input) {
  const ULiveFrame frame = { ip, 0, input, UVAL_FAIL };
  if (uvm_live_push(rt, frames, sizeof(frame), &frame)) return 1;
  uval_drop(rt, input);
  rt->live_fault = 1;
  return 0;
}

static UVal uvm_live_evaluate(UVMRuntime *rt, ULiveVector *frames, int returning, UVal result) {
  while (frames->count && !rt->live_fault) {
    ULiveFrame *frame = uvm_live_top(frames);
    const ULiveInstruction *code = &UVM_LIVE_CODE[frame->instruction];
    uint32_t child = code->operand;
    UVal argument = UVAL_FAIL;
    switch (code->op) {
      case ULIVE_IDENTITY:
        result = uval_dup(frame->input);
        break;
      case ULIVE_FAIL:
        break;
      case ULIVE_DOT:
        result = uval_dup(((UHeapNode *)(uintptr_t)frame->input)->fields[child]);
        break;
      case ULIVE_DIV:
        result = uvm_match(rt, uval_dup(frame->input), code->input, child, code->output);
        break;
      case ULIVE_VID:
        result = uvm_wrap(rt, uval_dup(frame->input), code->output, 0u);
        break;
      case ULIVE_COERCE:
        if (!returning) argument = uval_dup(frame->input);
        else if (result) result = uvm_coerce(rt, result, UVM_LIVE_CODE[child].output, code->output);
        break;
      case ULIVE_CALL:
        if (!returning) {
          argument = uvm_coerce(rt, uval_dup(frame->input), code->input, UVM_LIVE_CODE[child].input);
          if (!argument) rt->live_fault = 1;
        }
        break;
      case ULIVE_FOREIGN:
        if (!returning) {
          const ULiveTarget *target = &UVM_LIVE_TARGETS[child];
          UVal param = uvm_coerce(rt, uval_dup(frame->input), code->input, target->input);
          if (!param) {
            rt->live_fault = 1;
            break;
          }
          result = uvm_call_live_import(rt, child, param, target->input, code->output, target->may_suspend);
          uval_drop(rt, param);
          if (rt->live_waiting && !rt->live_fault) return UVAL_FAIL;
        }
        break;
      case ULIVE_COMP:
        if (!code->count) {
          result = uval_dup(frame->input);
          break;
        }
        if (frame->step == code->count || (returning && !result)) break;
        child = UVM_LIVE_CHILDREN[child + frame->step++].instruction;
        argument = returning ? result : uval_dup(frame->input);
        result = UVAL_FAIL;
        break;
      case ULIVE_PRODUCT: {
        if (!code->count) {
          result = UVAL_UNIT;
          break;
        }
        if (returning && !result) break;
        if (!frame->product) {
          frame->product = (UVal)(uintptr_t)uvm_live_node(rt, UOBJ_TUPLE, code->count);
        }
        if (returning) {
          const ULiveChild previous = UVM_LIVE_CHILDREN[child + frame->step - 1u];
          ((UHeapNode *)(uintptr_t)frame->product)->fields[previous.position] = result;
          result = UVAL_FAIL;
        }
        if (frame->step == code->count) {
          result = frame->product;
          frame->product = UVAL_FAIL;
        } else {
          child = UVM_LIVE_CHILDREN[child + frame->step++].instruction;
          argument = uval_dup(frame->input);
        }
        break;
      }
      case ULIVE_UNION:
        if (returning && result) {
          const uint32_t previous = UVM_LIVE_CHILDREN[child + frame->step - 1u].instruction;
          result = uvm_coerce(rt, result, UVM_LIVE_CODE[previous].output, code->output);
        } else if (frame->step < code->count) {
          child = UVM_LIVE_CHILDREN[child + frame->step++].instruction;
          argument = uval_dup(frame->input);
        }
        break;
    }
    if (argument) {
      uvm_live_push_frame(rt, frames, child, argument);
      returning = 0;
    } else {
      uvm_live_pop(rt, frames);
      returning = 1;
    }
  }
  if (rt->live_fault) {
    rt->live_waiting = 0;
    uval_drop(rt, result);
    while (frames->count) uvm_live_pop(rt, frames);
    result = UVAL_FAIL;
  }
  rt->live_continuation = NULL;
  return result;
}

static UVal uvm_eval_live_start(UVMRuntime *rt, UVal input) {
  ULiveVector *frames = uvm_scratch_alloc(rt, sizeof(*frames));
  *frames = (ULiveVector){0};
  rt->live_continuation = frames;
  if (!uvm_live_push_frame(rt, frames, UVM_LIVE_ENTRY, input)) return UVAL_FAIL;
  return uvm_live_evaluate(rt, frames, 0, UVAL_FAIL);
}

static UVal uvm_eval_live_resume(
  UVMRuntime *rt, int status, const uint64_t *words, uint32_t count, UScratchMark scratch
) {
  ULiveVector *frames = rt->live_continuation;
  UVal result = UVAL_FAIL;
  if (status == UVM_LIVE_OK) {
    const ULiveInstruction *code = &UVM_LIVE_CODE[uvm_live_top(frames)->instruction];
    result = uvm_live_decode(rt, words, count, code->output);
  }
  uvm_scratch_restore(rt, scratch);
  if (!result && status != UVM_LIVE_FAILED) rt->live_fault = 1;
  return uvm_live_evaluate(rt, frames, 1, result);
}
