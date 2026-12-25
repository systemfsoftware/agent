# Code Mode call core: the life of one host call made by a program, across host crashes.
# An outcome is the index of a stored result, so the core never reads one.

import Base

# A read may run again. A keyed write may run again because its tool accepts the call id as an
# idempotency key. A once write must never start twice.
type Effect is Data:
  Read{}
  Keyed{}
  Once{}

type Outcome is Data:
  Stored{result: Nat}
  Uncertain{}

type Call is Data:
  Pending{effect: Effect}
  Running{effect: Effect}
  Settled{outcome: Outcome}
  Delivered{outcome: Outcome}

# EXTERNAL_INPUT
type Signal is Data:
  Start{}
  Settle{result: Nat}
  Crash{}
  Deliver{}

# What the host does because of a signal: nothing, start the tool, or give the program an outcome.
type Action is Data:
  Nothing{}
  Run{}
  Give{outcome: Outcome}

type Step is Data:
  Step{next: Call, action: Action}

type Trace is Data:
  Trace{last: Call, starts: Nat, gives: Nat}

type Batch is Data:
  Batch{calls: List<&2, Call>, given: List<&2, Outcome>}

def crashed(+effect: Effect) -> Step:
  match effect:
    case Read{}:
      Step{Pending{Read{}}, Nothing{}}
    case Keyed{}:
      Step{Pending{Keyed{}}, Nothing{}}
    case Once{}:
      Step{Settled{Uncertain{}}, Nothing{}}

def step(+call: Call, +signal: Signal) -> Step:
  match call signal:
    case Pending{+e} Start{}:
      Step{Running{e}, Run{}}
    case Pending{+e} Settle{+r}:
      Step{Pending{e}, Nothing{}}
    case Pending{+e} Crash{}:
      Step{Pending{e}, Nothing{}}
    case Pending{+e} Deliver{}:
      Step{Pending{e}, Nothing{}}
    case Running{+e} Start{}:
      Step{Running{e}, Nothing{}}
    case Running{+e} Settle{+r}:
      Step{Settled{Stored{r}}, Nothing{}}
    case Running{+e} Crash{}:
      crashed(e)
    case Running{+e} Deliver{}:
      Step{Running{e}, Nothing{}}
    case Settled{+o} Start{}:
      Step{Settled{o}, Nothing{}}
    case Settled{+o} Settle{+r}:
      Step{Settled{o}, Nothing{}}
    case Settled{+o} Crash{}:
      Step{Settled{o}, Nothing{}}
    case Settled{+o} Deliver{}:
      Step{Delivered{o}, Give{o}}
    case Delivered{+o} Start{}:
      Step{Delivered{o}, Nothing{}}
    case Delivered{+o} Settle{+r}:
      Step{Delivered{o}, Nothing{}}
    case Delivered{+o} Crash{}:
      Step{Delivered{o}, Nothing{}}
    case Delivered{+o} Deliver{}:
      Step{Delivered{o}, Nothing{}}

def counted(+action: Action, trace: Trace) -> Trace:
  match action trace:
    case Nothing{} Trace{l, s, g}:
      Trace{l, s, g}
    case Run{} Trace{l, s, g}:
      Trace{l, 1n+s, g}
    case Give{+o} Trace{l, s, g}:
      Trace{l, s, 1n+g}

def next(done: Step) -> Call:
  match done:
    case Step{c, a}:
      c

def action(done: Step) -> Action:
  match done:
    case Step{c, a}:
      a

def run(signals: List<&2, Signal>, +call: Call) -> Trace:
  match signals:
    case Nil{}:
      Trace{call, 0n, 0n}
    case Con{+h, t}:
      counted(action(step(call, h)), run(t, next(step(call, h))))

def starts(trace: Trace) -> Nat:
  match trace:
    case Trace{l, s, g}:
      s

def gives(trace: Trace) -> Nat:
  match trace:
    case Trace{l, s, g}:
      g

def last(trace: Trace) -> Call:
  match trace:
    case Trace{l, s, g}:
      l

def joined(+call: Call, batch: Batch) -> Batch:
  match call batch:
    case Pending{+e} Batch{cs, os}:
      Batch{Pending{e} <> cs, os}
    case Running{+e} Batch{cs, os}:
      Batch{Running{e} <> cs, os}
    case Settled{+o} Batch{cs, os}:
      Batch{Delivered{o} <> cs, o <> os}
    case Delivered{+o} Batch{cs, os}:
      Batch{Delivered{o} <> cs, os}

def deliver(calls: List<&2, Call>) -> Batch:
  match calls:
    case Nil{}:
      Batch{[], []}
    case Con{+h, t}:
      joined(h, deliver(t))

def listed(+call: Call, outcomes: List<&2, Outcome>) -> List<&2, Outcome>:
  match call:
    case Pending{+e}:
      outcomes
    case Running{+e}:
      outcomes
    case Settled{+o}:
      o <> outcomes
    case Delivered{+o}:
      outcomes

def settled(calls: List<&2, Call>) -> List<&2, Outcome>:
  match calls:
    case Nil{}:
      []
    case Con{+h, t}:
      listed(h, settled(t))
