/* Assumptions of the native byte model. Used only by the proof probes. */
_Static_assert(sizeof(void *) == 8 && sizeof(size_t) == 8, "64-bit arena");
_Static_assert(sizeof(KPage) == 16 && offsetof(KPage, data) == 16, "page header");
_Static_assert(_Alignof(max_align_t) >= 16, "calloc alignment");
_Static_assert(offsetof(KNode, kind) == 0 && sizeof(((KNode *)0)->kind) == 4, "kind slot");
_Static_assert(sizeof(KNode) == 40 && offsetof(KNode, rep) == 24, "parent slot");
_Static_assert(offsetof(KNode, id) == 32 && sizeof(((KNode *)0)->id) == 4, "node id");
_Static_assert(sizeof(((KNode *)0)->rep) == 8, "parent width");
#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error "The arena word model assumes little endian"
#endif
_Static_assert(sizeof(KPair) == 16 && offsetof(KPair, a) == 0 && offsetof(KPair, b) == 8,
               "worklist pointers");
_Static_assert(sizeof(KEdge) == 24 && offsetof(KEdge, label) == 0 &&
               offsetof(KEdge, target) == 8 && sizeof(((KEdge *)0)->target) == 4 &&
               offsetof(KEdge, to) == 16,
               "edge pointers");
_Static_assert(offsetof(KNode, edges) == 8 && sizeof(KEdges) == 16 &&
               offsetof(KEdges, v) == 0 && offsetof(KEdges, n) == 8 && offsetof(KEdges, cap) == 12,
               "edge vector descriptor");
_Static_assert(sizeof(KLabel) == 40 && offsetof(KLabel, chars.v) == 24 &&
               offsetof(KLabel, chars.n) == 32 && sizeof(((KLabel *)0)->chars.n) == 4 &&
               sizeof(*((KLabel *)0)->chars.v) == 4, "decoded label and scalar array");
