-- A binary semaphore. The dispatcher matches the call ID before settlement.
-- An unsuccessful result and a confirmed cancellation leave this gate unchanged.
state[] = < {} empty, {} signaling, {} full, {} waiting, {} poisoned >;
event[] = < {} signal, {} wait, {} ok, {} unsuccessful, {} cancel, {} fault >;
request[] = {state[] state, event[] event};

step = ?request[] <
  { .state /empty s, .event /signal e } {} |signaling,
  { .state /full s, .event /wait e } {} |waiting,
  { .state /signaling s, .event /ok e } {} |full,
  { .state /waiting s, .event /ok e } {} |empty,
  { .state /signaling s, .event < /unsuccessful, /cancel > e } {} |empty,
  { .state /waiting s, .event < /unsuccessful, /cancel > e } {} |full,
  { .state < /signaling, /waiting > s, .event /fault e } {} |poisoned
> ?state[];
