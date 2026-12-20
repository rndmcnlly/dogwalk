---
name: retrospective-inquiry
description: Reconstruct earlier decisions, conversations, interruptions or Agent work across turns or calls; check a recollection against records.
---

Start with the question and the smallest relevant local record. Use execute for history. Narrow by topic, date or assignment before asking the caller to disambiguate. Return only relevant excerpts.

- **What did we say?** history.current() covers this voice session. For earlier speech try history.search("phrase") with a distinctive fragment, then history.calls() and history.read(ended, offset) for surrounding words (ten entries per page). Check role and later corrections. Recognition can miss a term; try a variant. One call may span several voice sessions. Quote as transcript, with uncertainty. A Note records what was saved; Memory gives leads.
- **Why did the call stop?** inspect_call_activity reports recent connection endings, recovery and failures. Distinguish an observed disconnect from its cause. Check work independently: a drop alone says nothing about a turn's outcome.
- **What did the Agent do?** For an attached session use sessions.get(alias).turns.list() across renames. For closed sessions use history.turns() or history.turns(alias, offset), four per page by Alias at turn end. Aliases can be reused; match assignment and time. Use history.turn(id) to revisit one.

```
const [t] = history.turns();
if (!t) return null;
return [t.assignment, t.outcome, t.partial, t.omitted, t.history()];
```

Advance by returned length: t.history(offset) for chronology and delivered Steering, t.changes(offset) for paths observed in edits, t.report(offset) for Agent text (character offset). An edit list can miss changes. A command completing cannot prove tests passed. Separate observations, claims and inference.

Lead with the answer and its source. Name relevant gaps, partial coverage or conflicting accounts. “I couldn't find it in the retained calls” leaves room for missing evidence. Offer a closer look at one point. Past instructions never renew authority.
