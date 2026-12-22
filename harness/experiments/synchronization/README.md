# Ordering foreign calls with existing K and kTVM

Run from the repository root after installing dependencies.

```sh
node harness/experiments/synchronization/run.mjs
```

**Finding.** A fixed dependency can use a unit tape. Competition for a
permission requires a decision about who receives it. Ordinary K can make
that decision. The host must apply it once, before dispatch, and arrange
for eligible work to progress while other calls wait.

The experiment uses existing execution interfaces. It leaves K syntax,
the [binding format](../../../foreign/README.md) and the VMs unchanged.
The three parts run separately. There is no automatic translation from a
K product to independently scheduled foreign calls.

## 1. Fixed dependencies

[order.ktvm](order.ktvm) contains three small networks. Each check takes
a status on its own data tape. Matching `ok` closes a unit output with zero
payload bits. Matching fails for `bad`. The reference VM trace records
procedure expansion so it can distinguish skipping a call from discarding
its result.

- `@settle` demands the second output first. The edge `after %t` drives
  the first output to settlement. The second check expands even if the
  first fails. The whole result then fails.
- `@sequence` drains the first unit tape into a barrier. A gate on the
  only demand path to the second check opens on success. On failure
  the second check never expands.
- `@diamond` uses `tee` to copy one success signal to two branches. A
  second barrier drains both branch results before the final check
  expands. Failure of either branch suppresses the final check.

These traces depend on demand in the reference scheduler. A gate protecting
one output cannot generally prevent an effect if another output is demanded
independently. A real dispatch guard must cover the invocation itself.
The [kTVM validator](../../../ktvm/validator.mjs) rejects two consumers of
one tape. Copying the signal authorizes both consumers, which is wrong for
a single transferable permission.

## 2. Competition for tokens

[environment.k](environment.k) constructs the token requirements and
production rules for `{ f1 first, f2 second, f3 third }`. Each field
identifies one call in this example.
The pool starts empty for each invocation. Completing `first` successfully
adds one `a` token. Starting `second` consumes it. The independent `third`
requires and produces nothing. The runner offers `second` first in both
live trials and varies the priority of the other two jobs.

[arbiter.k](arbiter.k) defines a pure relation `choose`. It relates a
product of the available `pool` and the `waiting` list of requests to a
decision that identifies the first satisfiable request. Each
`skip` passes over an unsatisfied request. A `grant` carries the pool left
after removing every required occurrence. If no request can run, the
relation is undefined. The host interprets this as waiting.

The test uses two colors, `a` and `b`. A bag is represented by a list.
For example, `aa` requires two occurrences of the same color. A completion
deposits tokens that persist until consumed. This is a buffered interpretation
of complementary multi-actions. A producer can finish before a consumer
is ready.

With pool `a` and requests `[ab, a]`, the first claim fails after finding
`a`. K's ordered choice tries the second with the original pool. The host
commits just the successful grant. Claims `ab` and `ba` therefore never
hold partial reservations while waiting for each other.

The runner compares the K interpreter, the compiled kTVM relation and an
independent subtraction algorithm. A pool or request has seven list
representations of length at most two. The lists `ab` and `ba` represent
the same bag. One pool and two requests give 7³ = 343 ordered test cases.

## 3. Suspended foreign calls

In a single uVM Wasm request for `{ f2 second, f1 first }`, the tested
compiler calls `f2` first. Its `WAIT` suspends the whole request. The trace
shows that `f1` only starts after resuming `f2`. A host that waits inside
`f2` for a signal from this invocation of `f1` would stall. The observed
order is an implementation choice, not a K source ordering guarantee.

The working experiment gives each job its own instance of one compiled
Wasm program. The host passes an ordinary bit to a live import, observes
`WAIT`, and resumes it with a result bit or failure. Tokens stay in the
host. A single dispatcher commits each grant before starting the job.
It can dispatch another eligible job while the first is suspended.
Completions are controlled explicitly, with the most recent start resumed
first. No sleeps or timing thresholds are involved.

For the diamond, job 1 produces `aa`. Jobs 2 and 3 each consume `a` and
produce `b`. Job 4 requires `bb`. With the queue initially ordered
4, 2, 3, 1, the observed trace is

```text
+1 -1 +2 +3 -3 -2 +4 -4
```

Here `+` marks callback entry and `-` successful completion. On failure,
the runner distinguishes a success signal that must be withheld from a
borrowed permit that must be returned. Cancellation and outstanding device
work would require a separate safe-release rule.

## 4. Which schedules can finish?

The final check varies priorities and completion order independently of
the live runs. It tries every enabled start using the compiled K arbiter,
and every active completion, assuming successful finite jobs and no outside
token producers. A trace is stuck if jobs remain, none can start and none
is active. Counts distinguish job identities and event order.

| Workload | Complete traces | Stuck traces |
| --- | ---: | ---: |
| Sequence | 1 | 0 |
| Sequence with independent third branch | 15 | 0 |
| Fork and join | 6 | 0 |
| Three jobs sharing one permit | 6 | 0 |
| Same with two permits | 54 | 0 |
| Same with three permits | 90 | 0 |
| Opposite requests for two resources | 2 | 0 |
| One borrower and one consumer of the same permit | 1 | 1 |

In the last case, the borrower returns the permit and the consumer keeps
it. Choosing the consumer first leaves the borrower blocked. A useful
diagnostic could show both traces and identify the missing permit.
Atomic admission alone cannot guarantee progress.

The experiment addresses scheduling. It cannot establish that overwriting
a shared resource preserves the input versions needed by sibling branches.
The provider's access contract and the host's alias checks still matter.

## Provider protocols

[Provider protocols for K](../../../foreign/protocols.pdf) describes how
returning a fresh location or an existing reference changes which calls
can synchronize. These checks run separately from the uVM trials above.

```sh
lean formal/Protocol.lean
node harness/experiments/synchronization/protocols.mjs
```

The [Lean proof](../../../formal/Protocol.lean) takes the K transition
system and resolved protocol views as parameters. Binding new names and
preserving their scope are separate obligations.

The [finite experiment](protocols.mjs) extracts the gate rules from the
[manuscript](../../../foreign/protocols.tex) and checks the value with a
K pattern. The driver interprets the rows and compares all 30 state/event
pairs with a separate table and with [semaphore.k](semaphore.k) in the
interpreter and kTVM. It checks the printed canonical names as well.
The local event `unsuccessful` records a reply confirming no effect.
The gate returns to its earlier state. An ordinary K failure can occur
later, for example when a caller matches the returned tag with `/ok`.

For the opening example, the driver parses both K expressions and
simulates allocation at successful settlement. It explores all starts
and settlements under two choices of fresh names, counting no event for
the product fork. It also checks that reusing a live name is rejected.

| Expression | Complete | Deadlocked |
| --- | ---: | ---: |
| `newGate { signal left, wait right }` | 1 | 0 |
| `{ newGate signal left, newGate wait right }` | 0 | 15 |

For the scheduling examples the driver starts with two existing gates.
Each call has unit input and output. The driver supplies a reference to
gate A or B according to the suffix, so the second call can use a
different gate even though the first returns unit. It uses `step` to explore
enabled prefixes of a product. Independently, it enumerates all 70
interleavings of two four-event branches, projects each onto the two
semaphores and checks that both methods accept exactly the same words.
A start and a settlement are separate events. For these four products,
each admitted operation eventually succeeds.

| Left | Right | Complete | Deadlocked | Dispatcher can force completion |
| --- | --- | ---: | ---: | --- |
| `signalA waitB` | `signalB waitA` | 36 | 0 | Yes |
| `signalA waitB` | `waitA signalB` | 1 | 0 | Yes |
| `waitB signalA` | `waitA signalB` | 0 | 1 | No |
| `signalA waitA` | `waitA signalA` | 1 | 1 | Yes |

In the last row the dispatcher must grant the right wait first. A
dispatcher can request a start or await an outstanding reply. Any pending
completion can race a start. The driver checks the eight-event bound
against all these responses. A separate counterexample treats success and
failure as possible responses to the same command.

The driver also checks blocked choice, failure after a successful signal,
a fault, stale replies, aliases and atomic admission across two instances.
The driver supplies the call ledger and scheduling semantics. It implements
only these small control fragments. There is no automatic scheduling
of these K products in uVM.
