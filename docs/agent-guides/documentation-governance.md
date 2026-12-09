# Documentation Governance

## Runtime Precedence

- Live code and tests are the single source of truth for current runtime behavior.
- Dated documents under `docs/` preserve durable requirements, key decision records, rejected trade-offs, and intentional `[Workaround]` traps; they do not override live code or duplicate code-level implementation specifications.
- When two dated documents address the same decision, the newer explicitly superseding document governs. Date alone does not create a conflict between unrelated documents.

## Pre-Task Reading and Mandatory Post-Task Check

- **On-demand reading**: Before changing an existing domain or integration, check [`docs/index.md`](../index.md) (newest first) and read relevant dated docs for decision context alongside live code.
- **Clarify ambiguous intent first**: When durable user intent is too ambiguous to document clearly, ask the decision owner before documenting it.
- **Mandatory post-task check**: Before finishing any substantive change, review the full conversation and all agent/model review rounds for qualifying key decisions or `[Workaround]` traps. When in doubt whether a qualifying decision belongs in docs, write it down in a new `docs/yyyy-mm-dd-<short-brief>.md` and add it to [`docs/index.md`](../index.md) newest first.

## What Belongs in a Dated Document

- Record every durable **key decision**—whether raised by a human or by any agent or external review model (e.g., `claude-opus-*`, `gpt-*`, subagents, automated reviewers)—whenever it involves at least one of:
  - `Interface Change` (public contracts, schemas, error codes, intentional asymmetries, or narrowed ports)
  - `Flying Wire` (cross-cutting or bypass plumbing)
  - `Hardcode` (fixed limits, thresholds, regexes, or platform overrides)
  - `Implicit Condition` (subtle invariants, edge-case assumptions, or rejected trade-offs)
- Do not pad `docs/` with routine bugfixes, lint cleanups, obvious local refactorings, implementation specs, endpoint inventories, constants, generated output, or explanations with no actionable constraint.

## Document and Decision Structure

- Use `## Requirement` and `## Decision` as the standard top-level sections of a dated document (`docs/yyyy-mm-dd-<short-brief>.md`).
- **One atomic decision per entry**: Give each independent decision its own `### <Concise decision title> [<Trigger Tags>]` subsection under `## Decision`. Include at least one trigger tag from `Interface Change`, `Flying Wire`, `Hardcode`, or `Implicit Condition` (plus `Workaround` when temporary). Never bundle multiple unrelated decisions into one dense paragraph.
- Write each `###` decision entry in English with these 5 structured fields (omit artificial outer category filler):
  - **Problem**: The concrete dilemma, failure mode, or constraint conflict under the prior state—why the most obvious naive change does not work (do not dump a line-by-line summary of old code).
  - **Decision**: The exact behavior, boundary, or contract chosen, explicitly naming the most intuitive rejected alternative(s) (`Chose X; rejected Y`).
  - **Why in One Line**: Start with a decision-basis tag—`[Hard Constraint]` (protocol/platform/security limit), `[Trade-off]` (best net payoff or lowest complexity), `[Owner Call]` (explicit product/human call), or `[Workaround]` (temporary mitigation, including its removal condition)—followed by provenance (`<actor>` — known human handle or exact agent/model name), a single-sentence rationale, and a `"<100% faithful English quote>"` (verbatim if English, or closely translated from the exact source words) whenever source text is available.
  - **Expected Payoff & Cost**:
    - *Benefit*: Concrete systemic gains expected from this choice (reliability, simplicity, regression prevention, UX, or extensibility).
    - *Cost / Non-goal*: Known trade-offs, operational costs, or boundaries intentionally left unsolved, plus why code alone makes the decision non-obvious.
  - **Example (Timeline Scenario)**: A detailed, low-cognitive-load chronological walkthrough (`Step 1 -> 2 -> 3`, `T0 -> T1 -> T2`, or `Day 1 -> Day 8`) written so a reader can follow it linearly like a story—never a compressed one-sentence abstraction.
    - Use concrete entities (real URLs, button labels, filenames, payload fields, HTTP statuses, or elapsed times) rather than placeholders.
    - For lifecycle, state-machine, or architecture decisions, prefer a **same-timeline divergence**: share the setup steps, then branch at the critical moment into **Without this decision (Old / Rejected)** vs. **With this decision (Chosen)**.
    - For security, routing, or validation rules, write **two short chronological scenarios**: a **Normal flow** (payoff realized) and an **Attack / Edge-case flow** (failure or abuse prevented step by step).
- Never use raw non-English text, passive summaries (e.g., `"agreed with engineering"`), or post-hoc invented rationale.

## Provenance

- Write dated documents in English and preserve the source's exact meaning. Translate non-English source material faithfully and never fabricate quotes or rationale after the fact.
- Attribute a human only when their handle or identity is known from the conversation or review source; do not guess attribution from the operating-system account, Git configuration, or repository authorship. Always name the exact agent or review model when recording a qualifying agent/model decision; when a human source is unnamed, use a neutral source reference rather than guessing.

## Append-Only History and Supersession

- Name new records `docs/yyyy-mm-dd-<short-brief>.md` and add them to [`docs/index.md`](../index.md) newest first (`Document | Status | Supersedes | Scope`).
- Treat merged dated documents as append-only historical snapshots (unless an older merged doc contains a critical/dangerous pitfall). During the same unmerged MR/PR, correct the new document directly.
- When a later decision changes an earlier one, create a new dated document stating what changed, set its `Supersedes` column in [`docs/index.md`](../index.md) to the earlier document, and mark the earlier entry `Superseded` without deleting it.
- Preserve critical safety warnings in the newer record when superseding older guidance.

## Agent Guide Convergence

- Keep root and scoped `AGENTS.md` files as short, bounded routing entrypoints (well below ~130 lines / 32 KB, where CLI tools begin truncating)—never let `AGENTS.md` grow into an append-only log.
- Place timeless, reusable rules in focused files under `docs/agent-guides/`; place dated decision indexes in [`docs/index.md`](../index.md).
- Keep feature PRDs, endpoint specs, constants, and one-off workarounds out of `AGENTS.md`; route readers to the relevant dated document instead.
- Propose reusable rule updates to the user and prune stale or duplicate guidance together when updating agent guides.
