# 08: `planners-board` Intake Alignment for `fact-audit/2.0.0`

**What to build:** Update `planners-board`'s sibling `fact-audit.json` verification during `by-page.md` intake (~20 lines) to accept `fact-audit/2.0.0`, inspect `findings[]` for blocking verdicts instead of `suspects[]`, report `finding_count` and `orphan_note_count`, and continue enforcing strict raw-byte SHA-256 artifact binding via `planners-fact-check gate`.

**Blocked by:** #05: `fact-audit/2.0.0` Separation (`findings[]` / `orphan_notes[]`), `audit init` Scaffolding & Fixed Derived Calculator

**Status:** done

- [x] `planners-board` sibling fact-audit verification requires `contract_version === "fact-audit/2.0.0"` (cleanly rejecting `1.0.0` and `1.1.0`) and runs `planners-fact-check gate`
- [x] Blocking verdict enforcement reads `findings[]` (rejecting any `confirmed`, `no_source`, or `pending` finding while allowing `accepted_with_caveat` approved by `gate`) and surfaces `finding_count` and `orphan_note_count` in the intake receipt
- [x] Raw-byte SHA-256 parity between `by-page.md` and `fact-audit.artifact.sha256` remains strictly enforced
- [x] `planners-board` intake tests (updated fixtures to `source-index/4.0.0` and `fact-audit/2.0.0`) pass green
