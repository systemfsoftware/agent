# Proofs of LAWS.bend.

import Base
import ./Core.bend as Core
import ./LAWS.bend as Laws

def is_true(b: Bool) -> Type:
  match b:
    case True{}:
      Unit
    case False{}:
      Empty

def at_most_one(n: Nat) -> Bool:
  match n:
    case 0n:
      True{}
    case 1n+p:
      Nat.is_eq(p, 0n)

def is_nothing(a: Core.Action) -> Bool:
  match a:
    case Core.Nothing{}:
      True{}
    case Core.Run{}:
      False{}
    case Core.Give{o}:
      False{}

def quiet_gives(t: Core.Trace) -> {Core.gives(Core.counted(Core.Nothing{}, t)) == Core.gives(t) : Nat}:
  match t:
    case Core.Trace{l, s, g}:
      {==}

def run_gives(t: Core.Trace) -> {Core.gives(Core.counted(Core.Run{}, t)) == Core.gives(t) : Nat}:
  match t:
    case Core.Trace{l, s, g}:
      {==}

def quiet_starts(t: Core.Trace) -> {Core.starts(Core.counted(Core.Nothing{}, t)) == Core.starts(t) : Nat}:
  match t:
    case Core.Trace{l, s, g}:
      {==}

def quiet_last(t: Core.Trace) -> {Core.last(Core.counted(Core.Nothing{}, t)) == Core.last(t) : Core.Call}:
  match t:
    case Core.Trace{l, s, g}:
      {==}

def delivered_quiet(-o: Core.Outcome, -t: Core.Trace, ih: {t == Core.Trace{Core.Delivered{o}, 0n, 0n} : Core.Trace}) -> {Core.counted(Core.Nothing{}, t) == Core.Trace{Core.Delivered{o}, 0n, 0n} : Core.Trace}:
  %Equal.sym(Core.Trace, t, Core.Trace{Core.Delivered{o}, 0n, 0n}, ih) : {Core.counted(Core.Nothing{}, _) == Core.Trace{Core.Delivered{o}, 0n, 0n} : Core.Trace}
  {==}

def delivered_run(sigs: List<&2, Core.Signal>, +o: Core.Outcome) -> {Core.run(sigs, Core.Delivered{o}) == Core.Trace{Core.Delivered{o}, 0n, 0n} : Core.Trace}:
  match sigs:
    case Nil{}:
      {==}
    case Con{Core.Start{}, +t}:
      delivered_quiet(o, Core.run(t, Core.Delivered{o}), delivered_run(t, o))
    case Con{Core.Settle{r}, +t}:
      delivered_quiet(o, Core.run(t, Core.Delivered{o}), delivered_run(t, o))
    case Con{Core.Crash{}, +t}:
      delivered_quiet(o, Core.run(t, Core.Delivered{o}), delivered_run(t, o))
    case Con{Core.Deliver{}, +t}:
      delivered_quiet(o, Core.run(t, Core.Delivered{o}), delivered_run(t, o))

def Laws.delivered_is_absorbing(o, sigs):
  delivered_run(sigs, o)

def quiet_gives_le(+t: Core.Trace, ih: {at_most_one(Core.gives(t)) == True{} : Bool}) -> {at_most_one(Core.gives(Core.counted(Core.Nothing{}, t))) == True{} : Bool}:
  %Equal.sym(Nat, Core.gives(Core.counted(Core.Nothing{}, t)), Core.gives(t), quiet_gives(t)) : {at_most_one(_) == True{} : Bool}
  ih

def run_gives_le(+t: Core.Trace, ih: {at_most_one(Core.gives(t)) == True{} : Bool}) -> {at_most_one(Core.gives(Core.counted(Core.Run{}, t))) == True{} : Bool}:
  %Equal.sym(Nat, Core.gives(Core.counted(Core.Run{}, t)), Core.gives(t), run_gives(t)) : {at_most_one(_) == True{} : Bool}
  ih

def give_then_none(+o: Core.Outcome, +t: List<&2, Core.Signal>) -> {at_most_one(Core.gives(Core.counted(Core.Give{o}, Core.run(t, Core.Delivered{o})))) == True{} : Bool}:
  %Equal.sym(Core.Trace, Core.run(t, Core.Delivered{o}), Core.Trace{Core.Delivered{o}, 0n, 0n}, delivered_run(t, o)) : {at_most_one(Core.gives(Core.counted(Core.Give{o}, _))) == True{} : Bool}
  {==}

def gives_step(+h: Core.Signal, +c: Core.Call, +t: List<&2, Core.Signal>, ih: {at_most_one(Core.gives(Core.run(t, Core.next(Core.step(c, h))))) == True{} : Bool}) -> {at_most_one(Core.gives(Core.run(h <> t, c))) == True{} : Bool}:
  match h c:
    case Core.Start{} Core.Pending{+e}:
      run_gives_le(Core.run(t, Core.Running{e}), ih)
    case Core.Start{} Core.Running{+e}:
      quiet_gives_le(Core.run(t, Core.Running{e}), ih)
    case Core.Start{} Core.Settled{+o}:
      quiet_gives_le(Core.run(t, Core.Settled{o}), ih)
    case Core.Start{} Core.Delivered{+o}:
      quiet_gives_le(Core.run(t, Core.Delivered{o}), ih)
    case Core.Settle{+r} Core.Pending{+e}:
      quiet_gives_le(Core.run(t, Core.Pending{e}), ih)
    case Core.Settle{+r} Core.Running{+e}:
      quiet_gives_le(Core.run(t, Core.Settled{Core.Stored{r}}), ih)
    case Core.Settle{+r} Core.Settled{+o}:
      quiet_gives_le(Core.run(t, Core.Settled{o}), ih)
    case Core.Settle{+r} Core.Delivered{+o}:
      quiet_gives_le(Core.run(t, Core.Delivered{o}), ih)
    case Core.Crash{} Core.Pending{+e}:
      quiet_gives_le(Core.run(t, Core.Pending{e}), ih)
    case Core.Crash{} Core.Running{Core.Read{}}:
      quiet_gives_le(Core.run(t, Core.Pending{Core.Read{}}), ih)
    case Core.Crash{} Core.Running{Core.Keyed{}}:
      quiet_gives_le(Core.run(t, Core.Pending{Core.Keyed{}}), ih)
    case Core.Crash{} Core.Running{Core.Once{}}:
      quiet_gives_le(Core.run(t, Core.Settled{Core.Uncertain{}}), ih)
    case Core.Crash{} Core.Settled{+o}:
      quiet_gives_le(Core.run(t, Core.Settled{o}), ih)
    case Core.Crash{} Core.Delivered{+o}:
      quiet_gives_le(Core.run(t, Core.Delivered{o}), ih)
    case Core.Deliver{} Core.Pending{+e}:
      quiet_gives_le(Core.run(t, Core.Pending{e}), ih)
    case Core.Deliver{} Core.Running{+e}:
      quiet_gives_le(Core.run(t, Core.Running{e}), ih)
    case Core.Deliver{} Core.Settled{+o}:
      give_then_none(o, t)
    case Core.Deliver{} Core.Delivered{+o}:
      quiet_gives_le(Core.run(t, Core.Delivered{o}), ih)

def gives_le(sigs: List<&2, Core.Signal>, +c: Core.Call) -> {at_most_one(Core.gives(Core.run(sigs, c))) == True{} : Bool}:
  match sigs:
    case Nil{}:
      {==}
    case Con{+h, +t}:
      gives_step(h, c, t, gives_le(t, Core.next(Core.step(c, h))))

def two_is_too_many(-n: Nat, -k: Nat, le: {at_most_one(n) == True{} : Bool}, e: {n == 2n+k : Nat}) -> Empty:
  %Equal.trans(Bool, True{}, at_most_one(n), False{}, Equal.sym(Bool, at_most_one(n), True{}, le), Equal.cong(Nat, Bool, at_most_one, n, 2n+k, e)) : is_true(_)
  Unit{}

def Laws.gives_at_most_once(c, sigs, k):
  e => two_is_too_many(Core.gives(Core.run(sigs, c)), k, gives_le(sigs, c), e)

def quiet_starts_zero(+t: Core.Trace, ih: {Core.starts(t) == 0n : Nat}) -> {Core.starts(Core.counted(Core.Nothing{}, t)) == 0n : Nat}:
  Equal.trans(Nat, Core.starts(Core.counted(Core.Nothing{}, t)), Core.starts(t), 0n, quiet_starts(t), ih)

def delivered_starts(+t: List<&2, Core.Signal>, +o: Core.Outcome) -> {Core.starts(Core.run(t, Core.Delivered{o})) == 0n : Nat}:
  Equal.cong(Core.Trace, Nat, Core.starts, Core.run(t, Core.Delivered{o}), Core.Trace{Core.Delivered{o}, 0n, 0n}, delivered_run(t, o))

def give_starts(t: Core.Trace, -o: Core.Outcome) -> {Core.starts(Core.counted(Core.Give{o}, t)) == Core.starts(t) : Nat}:
  match t:
    case Core.Trace{l, s, g}:
      {==}

def settled_starts(sigs: List<&2, Core.Signal>, +o: Core.Outcome) -> {Core.starts(Core.run(sigs, Core.Settled{o})) == 0n : Nat}:
  match sigs:
    case Nil{}:
      {==}
    case Con{Core.Start{}, +t}:
      quiet_starts_zero(Core.run(t, Core.Settled{o}), settled_starts(t, o))
    case Con{Core.Settle{r}, +t}:
      quiet_starts_zero(Core.run(t, Core.Settled{o}), settled_starts(t, o))
    case Con{Core.Crash{}, +t}:
      quiet_starts_zero(Core.run(t, Core.Settled{o}), settled_starts(t, o))
    case Con{Core.Deliver{}, +t}:
      Equal.trans(Nat, Core.starts(Core.counted(Core.Give{o}, Core.run(t, Core.Delivered{o}))), Core.starts(Core.run(t, Core.Delivered{o})), 0n, give_starts(Core.run(t, Core.Delivered{o}), o), delivered_starts(t, o))

def running_once(sigs: List<&2, Core.Signal>) -> {Core.starts(Core.run(sigs, Core.Running{Core.Once{}})) == 0n : Nat}:
  match sigs:
    case Nil{}:
      {==}
    case Con{Core.Start{}, +t}:
      quiet_starts_zero(Core.run(t, Core.Running{Core.Once{}}), running_once(t))
    case Con{Core.Settle{+r}, +t}:
      quiet_starts_zero(Core.run(t, Core.Settled{Core.Stored{r}}), settled_starts(t, Core.Stored{r}))
    case Con{Core.Crash{}, +t}:
      quiet_starts_zero(Core.run(t, Core.Settled{Core.Uncertain{}}), settled_starts(t, Core.Uncertain{}))
    case Con{Core.Deliver{}, +t}:
      quiet_starts_zero(Core.run(t, Core.Running{Core.Once{}}), running_once(t))

def Laws.running_once_never_restarts(sigs):
  running_once(sigs)

def one_start(t: Core.Trace) -> {Core.starts(Core.counted(Core.Run{}, t)) == 1n+Core.starts(t) : Nat}:
  match t:
    case Core.Trace{l, s, g}:
      {==}

def quiet_starts_le(+t: Core.Trace, ih: {at_most_one(Core.starts(t)) == True{} : Bool}) -> {at_most_one(Core.starts(Core.counted(Core.Nothing{}, t))) == True{} : Bool}:
  %Equal.sym(Nat, Core.starts(Core.counted(Core.Nothing{}, t)), Core.starts(t), quiet_starts(t)) : {at_most_one(_) == True{} : Bool}
  ih

def first_start(+t: List<&2, Core.Signal>) -> {at_most_one(Core.starts(Core.counted(Core.Run{}, Core.run(t, Core.Running{Core.Once{}})))) == True{} : Bool}:
  %Equal.sym(Nat, Core.starts(Core.counted(Core.Run{}, Core.run(t, Core.Running{Core.Once{}}))), 1n+Core.starts(Core.run(t, Core.Running{Core.Once{}})), one_start(Core.run(t, Core.Running{Core.Once{}}))) : {at_most_one(_) == True{} : Bool}
  %Equal.sym(Nat, Core.starts(Core.run(t, Core.Running{Core.Once{}})), 0n, running_once(t)) : {at_most_one(1n+_) == True{} : Bool}
  {==}

def once_le(sigs: List<&2, Core.Signal>) -> {at_most_one(Core.starts(Core.run(sigs, Core.Pending{Core.Once{}}))) == True{} : Bool}:
  match sigs:
    case Nil{}:
      {==}
    case Con{Core.Start{}, +t}:
      first_start(t)
    case Con{Core.Settle{r}, +t}:
      quiet_starts_le(Core.run(t, Core.Pending{Core.Once{}}), once_le(t))
    case Con{Core.Crash{}, +t}:
      quiet_starts_le(Core.run(t, Core.Pending{Core.Once{}}), once_le(t))
    case Con{Core.Deliver{}, +t}:
      quiet_starts_le(Core.run(t, Core.Pending{Core.Once{}}), once_le(t))

def Laws.once_starts_at_most_once(sigs, k):
  e => two_is_too_many(Core.starts(Core.run(sigs, Core.Pending{Core.Once{}})), k, once_le(sigs), e)

def after_deliver(c: Core.Call) -> Core.Call:
  Core.last(Core.run(Core.Deliver{} <> [], c))

def quiet_after(+t: Core.Trace, -o: Core.Outcome, ih: {after_deliver(Core.last(t)) == Core.Delivered{o} : Core.Call}) -> {after_deliver(Core.last(Core.counted(Core.Nothing{}, t))) == Core.Delivered{o} : Core.Call}:
  %Equal.sym(Core.Call, Core.last(Core.counted(Core.Nothing{}, t)), Core.last(t), quiet_last(t)) : {after_deliver(_) == Core.Delivered{o} : Core.Call}
  ih

def give_after(+t: List<&2, Core.Signal>, +o: Core.Outcome) -> {after_deliver(Core.last(Core.counted(Core.Give{o}, Core.run(t, Core.Delivered{o})))) == Core.Delivered{o} : Core.Call}:
  %Equal.sym(Core.Trace, Core.run(t, Core.Delivered{o}), Core.Trace{Core.Delivered{o}, 0n, 0n}, delivered_run(t, o)) : {after_deliver(Core.last(Core.counted(Core.Give{o}, _))) == Core.Delivered{o} : Core.Call}
  {==}

def settled_after(sigs: List<&2, Core.Signal>, +o: Core.Outcome) -> {after_deliver(Core.last(Core.run(sigs, Core.Settled{o}))) == Core.Delivered{o} : Core.Call}:
  match sigs:
    case Nil{}:
      {==}
    case Con{Core.Start{}, +t}:
      quiet_after(Core.run(t, Core.Settled{o}), o, settled_after(t, o))
    case Con{Core.Settle{r}, +t}:
      quiet_after(Core.run(t, Core.Settled{o}), o, settled_after(t, o))
    case Con{Core.Crash{}, +t}:
      quiet_after(Core.run(t, Core.Settled{o}), o, settled_after(t, o))
    case Con{Core.Deliver{}, +t}:
      give_after(t, o)

def Laws.settled_outcome_never_changes(o, sigs):
  settled_after(sigs, o)

def Laws.undelivered_can_be_delivered(c):
  match c:
    case Core.Pending{+e}:
      ([Core.Start{}, Core.Settle{0n}, Core.Deliver{}], (Core.Stored{0n}, {==}))
    case Core.Running{+e}:
      ([Core.Settle{0n}, Core.Deliver{}], (Core.Stored{0n}, {==}))
    case Core.Settled{+o}:
      ([Core.Deliver{}], (o, {==}))
    case Core.Delivered{+o}:
      ([], (o, {==}))

def Laws.trace_projections_roundtrip(t):
  match t:
    case Core.Trace{l, s, g}:
      {==}

def Laws.start_and_deliver_binding(e, o):
  {==}

def Laws.settle_and_crash_binding(e_any, e_retry, r, h_retry):
  match e_retry:
    case Core.Read{}:
      {==}
    case Core.Keyed{}:
      {==}
    case Core.Once{}:
      Empty.absurd({[Core.step(Core.Running{e_any}, Core.Settle{r}), Core.step(Core.Running{Core.Once{}}, Core.Crash{}), Core.step(Core.Running{Core.Once{}}, Core.Crash{})] == [Core.Step{Core.Settled{Core.Stored{r}}, Core.Nothing{}}, Core.Step{Core.Settled{Core.Uncertain{}}, Core.Nothing{}}, Core.Step{Core.Pending{Core.Once{}}, Core.Nothing{}}] : List<&2, Core.Step>}, h_retry({==}))

def start_noop(c: Core.Call, h1: {c != Core.Pending{Core.Read{}} : Core.Call}, h2: {c != Core.Pending{Core.Keyed{}} : Core.Call}, h3: {c != Core.Pending{Core.Once{}} : Core.Call}) -> {Core.step(c, Core.Start{}) == Core.Step{c, Core.Nothing{}} : Core.Step}:
  match c:
    case Core.Pending{Core.Read{}}:
      Empty.absurd({Core.step(Core.Pending{Core.Read{}}, Core.Start{}) == Core.Step{Core.Pending{Core.Read{}}, Core.Nothing{}} : Core.Step}, h1({==}))
    case Core.Pending{Core.Keyed{}}:
      Empty.absurd({Core.step(Core.Pending{Core.Keyed{}}, Core.Start{}) == Core.Step{Core.Pending{Core.Keyed{}}, Core.Nothing{}} : Core.Step}, h2({==}))
    case Core.Pending{Core.Once{}}:
      Empty.absurd({Core.step(Core.Pending{Core.Once{}}, Core.Start{}) == Core.Step{Core.Pending{Core.Once{}}, Core.Nothing{}} : Core.Step}, h3({==}))
    case Core.Running{e}:
      {==}
    case Core.Settled{o}:
      {==}
    case Core.Delivered{o}:
      {==}

def running_noop(c: Core.Call, -r: Nat, h1: {c != Core.Running{Core.Read{}} : Core.Call}, h2: {c != Core.Running{Core.Keyed{}} : Core.Call}, h3: {c != Core.Running{Core.Once{}} : Core.Call}) -> {Core.step(c, Core.Settle{r}) == Core.Step{c, Core.Nothing{}} : Core.Step} & {Core.step(c, Core.Crash{}) == Core.Step{c, Core.Nothing{}} : Core.Step}:
  match c:
    case Core.Running{Core.Read{}}:
      Empty.absurd({Core.step(Core.Running{Core.Read{}}, Core.Settle{r}) == Core.Step{Core.Running{Core.Read{}}, Core.Nothing{}} : Core.Step} & {Core.step(Core.Running{Core.Read{}}, Core.Crash{}) == Core.Step{Core.Running{Core.Read{}}, Core.Nothing{}} : Core.Step}, h1({==}))
    case Core.Running{Core.Keyed{}}:
      Empty.absurd({Core.step(Core.Running{Core.Keyed{}}, Core.Settle{r}) == Core.Step{Core.Running{Core.Keyed{}}, Core.Nothing{}} : Core.Step} & {Core.step(Core.Running{Core.Keyed{}}, Core.Crash{}) == Core.Step{Core.Running{Core.Keyed{}}, Core.Nothing{}} : Core.Step}, h2({==}))
    case Core.Running{Core.Once{}}:
      Empty.absurd({Core.step(Core.Running{Core.Once{}}, Core.Settle{r}) == Core.Step{Core.Running{Core.Once{}}, Core.Nothing{}} : Core.Step} & {Core.step(Core.Running{Core.Once{}}, Core.Crash{}) == Core.Step{Core.Running{Core.Once{}}, Core.Nothing{}} : Core.Step}, h3({==}))
    case Core.Pending{e}:
      ({==}, {==})
    case Core.Settled{o}:
      ({==}, {==})
    case Core.Delivered{o}:
      ({==}, {==})

def noop_rows(-n: Core.Call, -c: Core.Call, -r: Nat, -rest: List<&2, Core.Step>, start: {Core.step(n, Core.Start{}) == Core.Step{n, Core.Nothing{}} : Core.Step}, both: {Core.step(c, Core.Settle{r}) == Core.Step{c, Core.Nothing{}} : Core.Step} & {Core.step(c, Core.Crash{}) == Core.Step{c, Core.Nothing{}} : Core.Step}) -> {Core.step(n, Core.Start{}) <> Core.step(c, Core.Settle{r}) <> Core.step(c, Core.Crash{}) <> rest == Core.Step{n, Core.Nothing{}} <> Core.Step{c, Core.Nothing{}} <> Core.Step{c, Core.Nothing{}} <> rest : List<&2, Core.Step>}:
  match both:
    case (settle, crash):
      %start : {Core.step(n, Core.Start{}) <> Core.step(c, Core.Settle{r}) <> Core.step(c, Core.Crash{}) <> rest == _ <> Core.Step{c, Core.Nothing{}} <> Core.Step{c, Core.Nothing{}} <> rest : List<&2, Core.Step>}
      %settle : {Core.step(n, Core.Start{}) <> Core.step(c, Core.Settle{r}) <> Core.step(c, Core.Crash{}) <> rest == Core.step(n, Core.Start{}) <> _ <> Core.Step{c, Core.Nothing{}} <> rest : List<&2, Core.Step>}
      %crash : {Core.step(n, Core.Start{}) <> Core.step(c, Core.Settle{r}) <> Core.step(c, Core.Crash{}) <> rest == Core.step(n, Core.Start{}) <> Core.step(c, Core.Settle{r}) <> _ <> rest : List<&2, Core.Step>}
      {==}

def Laws.inapplicable_signals_noop(c_np, c_nr, e, o, r, hp1, hp2, hp3, hr1, hr2, hr3):
  noop_rows(c_np, c_nr, r, [Core.Step{Core.Pending{e}, Core.Nothing{}}, Core.Step{Core.Running{e}, Core.Nothing{}}, Core.Step{Core.Delivered{o}, Core.Nothing{}}], start_noop(c_np, hp1, hp2, hp3), running_noop(c_nr, r, hr1, hr2, hr3))

def one_signal(-c: Core.Call, -s: Core.Signal, -n: Core.Call, -a: Core.Action, h: {Core.step(c, s) == Core.Step{n, a} : Core.Step}) -> {Core.run(s <> [], c) == Core.counted(a, Core.Trace{n, 0n, 0n}) : Core.Trace}:
  %Equal.sym(Core.Step, Core.step(c, s), Core.Step{n, a}, h) : {Core.counted(Core.action(_), Core.Trace{Core.next(_), 0n, 0n}) == Core.counted(a, Core.Trace{n, 0n, 0n}) : Core.Trace}
  {==}

def three_traces(-c: Core.Call, -a1: Core.Trace, -a2: Core.Trace, -a3: Core.Trace, -b1: Core.Trace, -b2: Core.Trace, -b3: Core.Trace, e1: {a1 == b1 : Core.Trace}, e2: {a2 == b2 : Core.Trace}, e3: {a3 == b3 : Core.Trace}) -> {[Core.Trace{c, 0n, 0n}, a1, a2, a3] == [Core.Trace{c, 0n, 0n}, b1, b2, b3] : List<&2, Core.Trace>}:
  %e1 : {[Core.Trace{c, 0n, 0n}, a1, a2, a3] == [Core.Trace{c, 0n, 0n}, _, b2, b3] : List<&2, Core.Trace>}
  %e2 : {[Core.Trace{c, 0n, 0n}, a1, a2, a3] == [Core.Trace{c, 0n, 0n}, a1, _, b3] : List<&2, Core.Trace>}
  %e3 : {[Core.Trace{c, 0n, 0n}, a1, a2, a3] == [Core.Trace{c, 0n, 0n}, a1, a2, _] : List<&2, Core.Trace>}
  {==}

def Laws.run_nil_and_singleton_matches_step(c0, c1, s1, n1, c2, s2, n2, c3, s3, n3, o, h1, h2, h3):
  three_traces(c0, Core.run(s1 <> [], c1), Core.run(s2 <> [], c2), Core.run(s3 <> [], c3), Core.Trace{n1, 0n, 0n}, Core.Trace{n2, 1n, 0n}, Core.Trace{n3, 0n, 1n}, one_signal(c1, s1, n1, Core.Nothing{}, h1), one_signal(c2, s2, n2, Core.Run{}, h2), one_signal(c3, s3, n3, Core.Give{o}, h3))

def joined_counts(a: Core.Action, -l: Core.Call, -s: Nat, -g: Nat, -n: Core.Call) -> {Core.counted(a, Core.Trace{l, s, g}) == Core.Trace{l, Nat.add(Core.starts(Core.counted(a, Core.Trace{n, 0n, 0n})), s), Nat.add(Core.gives(Core.counted(a, Core.Trace{n, 0n, 0n})), g)} : Core.Trace}:
  match a:
    case Core.Nothing{}:
      {==}
    case Core.Run{}:
      {==}
    case Core.Give{o}:
      {==}

def first_last(a: Core.Action, -n: Core.Call) -> {Core.last(Core.counted(a, Core.Trace{n, 0n, 0n})) == n : Core.Call}:
  match a:
    case Core.Nothing{}:
      {==}
    case Core.Run{}:
      {==}
    case Core.Give{o}:
      {==}

def cons_order(+st: Core.Step, -rest: List<&2, Core.Signal>, -next: Core.Call, -ds: Nat, -dg: Nat, -l: Core.Call, -rs: Nat, -rg: Nat, +h1: {Core.counted(Core.action(st), Core.Trace{Core.next(st), 0n, 0n}) == Core.Trace{next, ds, dg} : Core.Trace}, h2: {Core.run(rest, next) == Core.Trace{l, rs, rg} : Core.Trace}) -> {Core.counted(Core.action(st), Core.run(rest, Core.next(st))) == Core.Trace{l, Nat.add(ds, rs), Nat.add(dg, rg)} : Core.Trace}:
  %h1 : {Core.counted(Core.action(st), Core.run(rest, Core.next(st))) == Core.Trace{l, Nat.add(Core.starts(_), rs), Nat.add(Core.gives(_), rg)} : Core.Trace}
  %joined_counts(Core.action(st), l, rs, rg, Core.next(st)) : {Core.counted(Core.action(st), Core.run(rest, Core.next(st))) == _ : Core.Trace}
  %h2 : {Core.counted(Core.action(st), Core.run(rest, Core.next(st))) == Core.counted(Core.action(st), _) : Core.Trace}
  %Equal.trans(Core.Call, Core.next(st), Core.last(Core.counted(Core.action(st), Core.Trace{Core.next(st), 0n, 0n})), next, Equal.sym(Core.Call, Core.last(Core.counted(Core.action(st), Core.Trace{Core.next(st), 0n, 0n})), Core.next(st), first_last(Core.action(st), Core.next(st))), Equal.cong(Core.Trace, Core.Call, Core.last, Core.counted(Core.action(st), Core.Trace{Core.next(st), 0n, 0n}), Core.Trace{next, ds, dg}, h1)) : {Core.counted(Core.action(st), Core.run(rest, Core.next(st))) == Core.counted(Core.action(st), Core.run(rest, _)) : Core.Trace}
  {==}

def Laws.run_cons_in_order(s, rest, c, next, d_st, d_gv, final_call, rest_st, rest_gv, h1, h2):
  cons_order(Core.step(c, s), rest, next, d_st, d_gv, final_call, rest_st, rest_gv, h1, h2)

def not_given(-o: Core.Outcome, e: {Core.Step{Core.Delivered{o}, Core.Give{o}} == Core.Step{Core.Settled{o}, Core.Nothing{}} : Core.Step}) -> Empty:
  %Equal.sym(Bool, False{}, True{}, Equal.cong(Core.Step, Bool, x => is_nothing(Core.action(x)), Core.Step{Core.Delivered{o}, Core.Give{o}}, Core.Step{Core.Settled{o}, Core.Nothing{}}, e)) : is_true(_)
  Unit{}

def kept(c: Core.Call, -rest: List<&2, Core.Call>, -g: List<&2, Core.Outcome>, h: {Core.step(c, Core.Deliver{}) == Core.Step{c, Core.Nothing{}} : Core.Step}) -> {Core.joined(c, Core.Batch{rest, g}) == Core.Batch{c <> rest, g} : Core.Batch}:
  match c:
    case Core.Pending{e}:
      {==}
    case Core.Running{e}:
      {==}
    case Core.Settled{+o}:
      Empty.absurd({Core.joined(Core.Settled{o}, Core.Batch{rest, g}) == Core.Batch{Core.Settled{o} <> rest, g} : Core.Batch}, not_given(o, h))
    case Core.Delivered{o}:
      {==}

def Laws.deliver_list_step(o, c_ns, cs, rest, g, h_ns, h_d):
  %Equal.sym(Core.Batch, Core.deliver(cs), Core.Batch{rest, g}, h_d) : {[Core.Batch{[], []}, Core.joined(Core.Settled{o}, _), Core.joined(c_ns, _)] == [Core.Batch{[], []}, Core.Batch{Core.Delivered{o} <> rest, o <> g}, Core.Batch{c_ns <> rest, g}] : List<&2, Core.Batch>}
  %kept(c_ns, rest, g, h_ns) : {[Core.Batch{[], []}, Core.Batch{Core.Delivered{o} <> rest, o <> g}, Core.joined(c_ns, Core.Batch{rest, g})] == [Core.Batch{[], []}, Core.Batch{Core.Delivered{o} <> rest, o <> g}, _] : List<&2, Core.Batch>}
  {==}

def calls_of(b: Core.Batch) -> List<&2, Core.Call>:
  match b:
    case Core.Batch{cs, g}:
      cs

def given_of(b: Core.Batch) -> List<&2, Core.Outcome>:
  match b:
    case Core.Batch{cs, g}:
      g

def again_step(c: Core.Call, b: Core.Batch, ih: {Core.deliver(calls_of(b)) == Core.Batch{calls_of(b), []} : Core.Batch}) -> {Core.deliver(calls_of(Core.joined(c, b))) == Core.Batch{calls_of(Core.joined(c, b)), []} : Core.Batch}:
  match c b:
    case Core.Pending{+e} Core.Batch{+cs, g}:
      %Equal.sym(Core.Batch, Core.deliver(cs), Core.Batch{cs, []}, ih) : {Core.joined(Core.Pending{e}, _) == Core.Batch{Core.Pending{e} <> cs, []} : Core.Batch}
      {==}
    case Core.Running{+e} Core.Batch{+cs, g}:
      %Equal.sym(Core.Batch, Core.deliver(cs), Core.Batch{cs, []}, ih) : {Core.joined(Core.Running{e}, _) == Core.Batch{Core.Running{e} <> cs, []} : Core.Batch}
      {==}
    case Core.Settled{+o} Core.Batch{+cs, g}:
      %Equal.sym(Core.Batch, Core.deliver(cs), Core.Batch{cs, []}, ih) : {Core.joined(Core.Delivered{o}, _) == Core.Batch{Core.Delivered{o} <> cs, []} : Core.Batch}
      {==}
    case Core.Delivered{+o} Core.Batch{+cs, g}:
      %Equal.sym(Core.Batch, Core.deliver(cs), Core.Batch{cs, []}, ih) : {Core.joined(Core.Delivered{o}, _) == Core.Batch{Core.Delivered{o} <> cs, []} : Core.Batch}
      {==}

def again(cs: List<&2, Core.Call>) -> {Core.deliver(calls_of(Core.deliver(cs))) == Core.Batch{calls_of(Core.deliver(cs)), []} : Core.Batch}:
  match cs:
    case Nil{}:
      {==}
    case Con{h, +t}:
      again_step(h, Core.deliver(t), again(t))

def given_step(c: Core.Call, b: Core.Batch, -s: List<&2, Core.Outcome>, ih: {s == given_of(b) : List<&2, Core.Outcome>}) -> {Core.listed(c, s) == given_of(Core.joined(c, b)) : List<&2, Core.Outcome>}:
  match c b:
    case Core.Pending{e} Core.Batch{cs, g}:
      ih
    case Core.Running{e} Core.Batch{cs, g}:
      ih
    case Core.Settled{+o} Core.Batch{cs, g}:
      %ih : {o <> s == o <> _ : List<&2, Core.Outcome>}
      {==}
    case Core.Delivered{o} Core.Batch{cs, g}:
      ih

def settled_is_given(cs: List<&2, Core.Call>) -> {Core.settled(cs) == given_of(Core.deliver(cs)) : List<&2, Core.Outcome>}:
  match cs:
    case Nil{}:
      {==}
    case Con{h, +t}:
      given_step(h, Core.deliver(t), Core.settled(t), settled_is_given(t))

def second_delivery(-b: Core.Batch, -after: List<&2, Core.Call>, -g: List<&2, Core.Outcome>, -s: List<&2, Core.Outcome>, +h: {b == Core.Batch{after, g} : Core.Batch}, a: {Core.deliver(calls_of(b)) == Core.Batch{calls_of(b), []} : Core.Batch}, l: {s == given_of(b) : List<&2, Core.Outcome>}) -> {[Core.deliver(after), Core.Batch{after, s}] == [Core.Batch{after, []}, Core.Batch{after, g}] : List<&2, Core.Batch>}:
  %Equal.trans(List<&2, Core.Outcome>, s, given_of(b), g, l, Equal.cong(Core.Batch, List<&2, Core.Outcome>, given_of, b, Core.Batch{after, g}, h)) : {[Core.deliver(after), Core.Batch{after, s}] == [Core.Batch{after, []}, Core.Batch{after, _}] : List<&2, Core.Batch>}
  %Equal.cong(Core.Batch, List<&2, Core.Call>, calls_of, b, Core.Batch{after, g}, h) : {[Core.deliver(_), Core.Batch{after, s}] == [Core.Batch{_, []}, Core.Batch{after, s}] : List<&2, Core.Batch>}
  %a : {[Core.deliver(calls_of(b)), Core.Batch{after, s}] == [_, Core.Batch{after, s}] : List<&2, Core.Batch>}
  {==}

def delivered_twice(+cs: List<&2, Core.Call>, -after: List<&2, Core.Call>, -g: List<&2, Core.Outcome>, h: {Core.deliver(cs) == Core.Batch{after, g} : Core.Batch}) -> {[Core.deliver(after), Core.Batch{after, Core.settled(cs)}] == [Core.Batch{after, []}, Core.Batch{after, g}] : List<&2, Core.Batch>}:
  second_delivery(Core.deliver(cs), after, g, Core.settled(cs), h, again(cs), settled_is_given(cs))

def Laws.deliver_idempotent_and_matches_settled(cs, after, g, h_d):
  delivered_twice(cs, after, g, h_d)
