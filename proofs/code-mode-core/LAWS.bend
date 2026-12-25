# The laws of the Code Mode call core, frozen as drafted. PROOF.bend proves them.

import Base
import ./Core.bend as Core

law once_starts_at_most_once:
  for sigs: List<&2, Core.Signal>
  for k: Nat
  {Core.starts(Core.run(sigs, Core.Pending{Core.Once{}})) != (2n + k : Nat) : Nat}

law running_once_never_restarts:
  for sigs: List<&2, Core.Signal>
  {Core.starts(Core.run(sigs, Core.Running{Core.Once{}})) == 0n : Nat}

law gives_at_most_once:
  for c: Core.Call
  for sigs: List<&2, Core.Signal>
  for k: Nat
  {Core.gives(Core.run(sigs, c)) != (2n + k : Nat) : Nat}

law settled_outcome_never_changes:
  for o: Core.Outcome
  for sigs: List<&2, Core.Signal>
  {Core.last(Core.run(Core.Deliver{} <> [], Core.last(Core.run(sigs, Core.Settled{o})))) == Core.Delivered{o} : Core.Call}

law delivered_is_absorbing:
  for o: Core.Outcome
  for sigs: List<&2, Core.Signal>
  {Core.run(sigs, Core.Delivered{o}) == Core.Trace{Core.Delivered{o}, 0n, 0n} : Core.Trace}

law undelivered_can_be_delivered:
  for c: Core.Call
  exs sigs: List<&2, Core.Signal>
  exs o: Core.Outcome
  {Core.last(Core.run(sigs, c)) == Core.Delivered{o} : Core.Call}

law trace_projections_roundtrip:
  for t: Core.Trace
  {Core.Trace{Core.last(t), Core.starts(t), Core.gives(t)} == t : Core.Trace}

law start_and_deliver_binding:
  for e: Core.Effect
  for o: Core.Outcome
  {[Core.step(Core.Pending{e}, Core.Start{}), Core.step(Core.Settled{o}, Core.Deliver{})] == [Core.Step{Core.Running{e}, Core.Run{}}, Core.Step{Core.Delivered{o}, Core.Give{o}}] : List<&2, Core.Step>}

law settle_and_crash_binding:
  for e_any: Core.Effect
  for e_retry: Core.Effect
  for r: Nat
  for h_retry: {e_retry != Core.Once{} : Core.Effect}
  {[Core.step(Core.Running{e_any}, Core.Settle{r}), Core.step(Core.Running{Core.Once{}}, Core.Crash{}), Core.step(Core.Running{e_retry}, Core.Crash{})] == [Core.Step{Core.Settled{Core.Stored{r}}, Core.Nothing{}}, Core.Step{Core.Settled{Core.Uncertain{}}, Core.Nothing{}}, Core.Step{Core.Pending{e_retry}, Core.Nothing{}}] : List<&2, Core.Step>}

law inapplicable_signals_noop:
  for c_np: Core.Call
  for c_nr: Core.Call
  for e: Core.Effect
  for o: Core.Outcome
  for r: Nat
  for hp1: {c_np != Core.Pending{Core.Read{}} : Core.Call}
  for hp2: {c_np != Core.Pending{Core.Keyed{}} : Core.Call}
  for hp3: {c_np != Core.Pending{Core.Once{}} : Core.Call}
  for hr1: {c_nr != Core.Running{Core.Read{}} : Core.Call}
  for hr2: {c_nr != Core.Running{Core.Keyed{}} : Core.Call}
  for hr3: {c_nr != Core.Running{Core.Once{}} : Core.Call}
  {[Core.step(c_np, Core.Start{}), Core.step(c_nr, Core.Settle{r}), Core.step(c_nr, Core.Crash{}), Core.step(Core.Pending{e}, Core.Deliver{}), Core.step(Core.Running{e}, Core.Deliver{}), Core.step(Core.Delivered{o}, Core.Deliver{})] == [Core.Step{c_np, Core.Nothing{}}, Core.Step{c_nr, Core.Nothing{}}, Core.Step{c_nr, Core.Nothing{}}, Core.Step{Core.Pending{e}, Core.Nothing{}}, Core.Step{Core.Running{e}, Core.Nothing{}}, Core.Step{Core.Delivered{o}, Core.Nothing{}}] : List<&2, Core.Step>}

law run_nil_and_singleton_matches_step:
  for c0: Core.Call
  for c1: Core.Call
  for s1: Core.Signal
  for n1: Core.Call
  for c2: Core.Call
  for s2: Core.Signal
  for n2: Core.Call
  for c3: Core.Call
  for s3: Core.Signal
  for n3: Core.Call
  for o: Core.Outcome
  for h1: {Core.step(c1, s1) == Core.Step{n1, Core.Nothing{}} : Core.Step}
  for h2: {Core.step(c2, s2) == Core.Step{n2, Core.Run{}} : Core.Step}
  for h3: {Core.step(c3, s3) == Core.Step{n3, Core.Give{o}} : Core.Step}
  {[Core.run([], c0), Core.run(s1 <> [], c1), Core.run(s2 <> [], c2), Core.run(s3 <> [], c3)] == [Core.Trace{c0, 0n, 0n}, Core.Trace{n1, 0n, 0n}, Core.Trace{n2, 1n, 0n}, Core.Trace{n3, 0n, 1n}] : List<&2, Core.Trace>}

law run_cons_in_order:
  for s: Core.Signal
  for rest: List<&2, Core.Signal>
  for c: Core.Call
  for next: Core.Call
  for d_st: Nat
  for d_gv: Nat
  for final_call: Core.Call
  for rest_st: Nat
  for rest_gv: Nat
  for h1: {Core.run(s <> [], c) == Core.Trace{next, d_st, d_gv} : Core.Trace}
  for h2: {Core.run(rest, next) == Core.Trace{final_call, rest_st, rest_gv} : Core.Trace}
  {Core.run(s <> rest, c) == Core.Trace{final_call, (d_st + rest_st : Nat), (d_gv + rest_gv : Nat)} : Core.Trace}

law deliver_list_step:
  for o: Core.Outcome
  for c_ns: Core.Call
  for cs: List<&2, Core.Call>
  for rest: List<&2, Core.Call>
  for g: List<&2, Core.Outcome>
  for h_ns: {Core.step(c_ns, Core.Deliver{}) == Core.Step{c_ns, Core.Nothing{}} : Core.Step}
  for h_d: {Core.deliver(cs) == Core.Batch{rest, g} : Core.Batch}
  {[Core.deliver([]), Core.deliver(Core.Settled{o} <> cs), Core.deliver(c_ns <> cs)] == [Core.Batch{[], []}, Core.Batch{Core.Delivered{o} <> rest, o <> g}, Core.Batch{c_ns <> rest, g}] : List<&2, Core.Batch>}

law deliver_idempotent_and_matches_settled:
  for cs: List<&2, Core.Call>
  for after: List<&2, Core.Call>
  for g: List<&2, Core.Outcome>
  for h_d: {Core.deliver(cs) == Core.Batch{after, g} : Core.Batch}
  {[Core.deliver(after), Core.Batch{after, Core.settled(cs)}] == [Core.Batch{after, []}, Core.Batch{after, g}] : List<&2, Core.Batch>}
