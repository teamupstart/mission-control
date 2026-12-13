# Implementation phases for the Pull Request skill

Source: [Customize the Pull Request skill](plan.md). Revision 1 received operator approval, including the choice to schedule implementation. The updated root records that decision. All work targets mission-control.

## Decisions carried into implementation

Use one machine-wide Settings → Skills Markdown editor, import one self-contained SKILL.md into a Mission Control copy, and reimport for later external changes. The active outline wins over suggested repository templates. Support title format, tone, content requirements, and evidence placement within mandatory task, evidence, and repository rules. Freeze reviewed preferences by repository and keep draft status live.

## Size, order and ownership

Estimated 550–950 production lines added or materially changed, excluding tests. Roughly 350–600 cover settings ownership, authenticated resolution, draft capture and workflow compatibility. Roughly 200–350 cover the editor, file handling, validation feedback and preview. The range assumes reuse of existing Settings mutations, file input, workflow snapshot storage and harness delivery. It excludes a template language, skill-folder support and generalized skill customization.

1. [Runtime and reviewed drafts](phase-1-runtime.md) delivers an operable, preview-gated policy path with the old default and an operator-owned write boundary. It owns all persisted and wire contracts and the proof floor. Merge after the planning artifacts land.
2. [Markdown editor and import](phase-2-editor.md) exposes the verified contract and owns operator documentation, browser qualification and the rollout checkpoint. Merge after phase 1. A standalone UI-first change would let users save instructions the workflow could ignore. Combining both would make the snapshot migration and native compatibility harder to verify independently of browser state.

Direct task edges: planning → phase 1; planning and phase 1 → phase 2. Only one implementation phase can execute at a time. Each produces one PR to mission-control. Enable preview for qualification only after both paths work. Any subsequent default-on decision uses the normal feature-flag lifecycle.

## Final audit

Phase 1 owns precedence and enforcement, repository-scoped pins, legacy reads, live draft policy, reset semantics, validation and protected storage. Phase 2 consumes that same contract and owns operator interaction, accessibility, documentation and end-to-end proof. Both phases test their own observable behavior. Cross-repository scenarios use fixtures in this repository. No external repository changes or release workflow edits are needed. The index and detailed phases together cover the three delivery steps in the root: rollout is a phase 2 exit check.