/* ABI of the native KStack model. Include after machine.h. */
_Static_assert(sizeof(KRule) == 56 && offsetof(KRule, mode) == 0 &&
               offsetof(KRule, x) == 8 && offsetof(KRule, y) == 16 &&
               offsetof(KRule, count) == 24 && offsetof(KRule, arms) == 40 &&
               offsetof(KRule, next) == 48 &&
               offsetof(KRule, active) == 28 && offsetof(KRule, empty) == 32 &&
               sizeof(((KRule *)0)->count) == 4 && sizeof(((KRule *)0)->active) == 4 &&
               sizeof(((KRule *)0)->empty) == 4, "rule allocation, key, cache and links");
_Static_assert(sizeof(KWord) == 16 && offsetof(KWord, v) == 0 &&
               offsetof(KWord, n) == 8 && offsetof(KWord, cap) == 12, "production descriptor");
_Static_assert(sizeof(unsigned) == 4 && K_CALL == 0, "stack counters and call opcode");
_Static_assert(sizeof(KStep) == 48 && offsetof(KStep, op) == 0 &&
               sizeof(((KStep *)0)->op) == 4 && offsetof(KStep, call) == 8,
               "instruction stride and call fields");
_Static_assert(sizeof(KFrame) == 32 && offsetof(KFrame, rule) == 0 &&
               offsetof(KFrame, word.v) == 8 && offsetof(KFrame, word.n) == 16 &&
               offsetof(KFrame, word.cap) == 20 && offsetof(KFrame, start) == 24 &&
               offsetof(KFrame, events) == 28, "saved grammar frame");
_Static_assert(sizeof(KStack) == 16 && offsetof(KStack, v) == 0 &&
               offsetof(KStack, n) == 8 && offsetof(KStack, cap) == 12, "stack descriptor");
