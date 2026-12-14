# Planners Fact Check v4.0 Spec: Thin Core Ledger, Slim Numeric Pre-scan, Separated Fact Audit v2, and Agent Ergonomics

- **Status**: ready-for-agent
- **Related Glossary**: [GLOSSARY.md](../../GLOSSARY.md)
- **Related ADRs**: [ADR-0001](../adr/0001-unified-source-index-and-isolated-four-gate-audit.md), [ADR-0002](../adr/0002-lineage-provenance-and-weakest-link-inheritance.md), [ADR-0003](../adr/0003-in-process-esm-seam-and-self-contained-primitives.md), [ADR-0004](../adr/0004-thin-core-source-index-v4-and-fact-audit-v2.md)

---

## Problem Statement

1. **Consumer-specific schemas, hardcoded domain logic, and private backdoors pollute the thin evidence kernel**: Top-level `Source Index` entries hardcode passive consumer metadata (`evidence_role`, `analysis_unit`, `coverage.counts`, `conflicts`, `acquisition`, `anchors`, `kind`, `role`, `notes`), forcing global schema edits whenever an upstream skill needs a local field. Inside the kernel, `planners-fact-check` duplicates analysis-box `repaired_from` 3-role validation (`repaired_working_file`, `repair_script`, `repair_log`, `/repaired_from:/` duck-typing), special-cases `metrics-ledger.json` `numerator`/`denominator` division, hardcodes a 37-key `TECHNICAL_KEYS` blocklist, exposes an undocumented `--replace-ids` private flag, and leaks `--scope` ledger errors and unused HTML-tag scanning into shared primitives synced across sibling skills.
2. **Sprawling legacy `source-index/2.0.0` and `2.1.0` runtime shims weaken Schema enforcement**: Maintaining ~680 lines of multi-version provenance remapping, `scope` vs `read_scope`/`gap_scope` fallbacks, and write-vs-read version guards complicates every code path and prevents JSON Schema from enforcing the canonical three-value lineage contract directly.
3. **Pre-scan (`surface`) mixes unused NLP heuristics with concrete numeric-diff defects**: The scanner emits bulky `candidates[]`, 20-word Chinese strength regexes (`STRONG`), quote extraction (`QUOTED`), 24-character `PLANNED`/`DERIVED` heuristics, `class_hint`, and a 176-line `CJK_NUM` parser that false-positives on idioms (such as "一成不变", "千万不要", "几万") and contradicts itself on "几"—none of which `audit`/`gate` actually enforce. Meanwhile, a broken dual-branch `NUMBER_RE` (missing negative lookbehind/lookahead on its second branch) leaks alphanumeric tokens (`B2B`, `5G`, `Q3`, `P07`, `COVID-19`) as `Orphan Number`s; rounding and unit/scale normalization (`0.654 ↔ 65%`, `12000 ↔ 1.2万`) applies only to `verified_analysis` rather than ordinary readable sources; and `=== PAGE n ===` companion markers inject page numbers (`1..N`) into the verified source pool, silently masking fabricated small numbers.
4. **`fact-audit/1.1.0` and the derived arithmetic calculator create avoidable friction and paradoxes**: Combining genuine factual errors and harmless `Orphan Number`s in one `suspects[]` array forces agents to tag non-factual or derived items with error `kind` values; copying `blind_spots[]` verbatim into `fact-audit.json` duplicates data already pinned by `source_index.index_sha256`; agents must manually copy three 64-hex SHA-256 hashes and rely on loose fuzzy orphan matching; derived checks force agents to mentally compute and parrot `recomputed` and `agrees`; the relative-error tolerance cap falsely rejects legitimate `< 10` integer rounding (such as `74/1000 = 7.4%` reported as `"7%"`); percentage scaling diverges between `op` and `formula`; and CAGR / compounding expressions lack an exponentiation operator (`^`).
5. **Binary `audit_companion` text extraction lives outside the evidence base**: Extracting plain text from PDF and Office documents currently resides in a standalone script inside `planners-bypage`, forcing duplicated `Source Index` validation/registration logic and blocking reuse by proposals or standalone fact audits.
6. **Overgrown CLI flags and multi-dialect input parsing hurt agent ergonomics**: `ledger register` exposes 29 fragmented flags requiring shell-escaped JSON strings alongside a 4-dialect batch normalizer and overlapping `register-batch` / `stamp` subcommands, increasing command construction errors and maintenance overhead.

---

## Solution

Deliver a coordinated v4.0 architecture cleanup grounded in **Thin Core, Rich Data** and **Agent-First Ergonomics** (per `ADR-0004`):

1. **Thin Core `source-index/4.0.0`, Open `meta`, Generic `Attached Artifact` Integrity & Clean Primitives**: Narrow top-level source entries strictly to universal evidence-ledger invariants (`source_id`, `origin`, `provenance`, `coverage`, `audit_layer`, optional open `meta`), moving all passive consumer fields into `meta`. Replace hardcoded `repaired_from` 3-role logic with one universal invariant—verifying file existence, relative path containment, optional `non_empty` constraint, and streamed SHA-256 on any declared `audit_layer.artifacts[]` entry—while analysis boxes keep ownership of 3-role repair semantics. Remove `metrics-ledger` special-casing and the 37-key hardcoded blocklist in favor of generic naming-pattern rules paired with explicit materialized scalars from analysis boxes. Replace `--replace-ids` with documented ledger removal and declarative replacement, and remove cross-domain contamination from shared argument-parsing and schema primitives.
2. **Retire `source-index/2.0.0` & `2.1.0` Runtime Compatibility**: Accept ONLY `source-index/4.0.0` across JSON Schema, validation, and pre-scan, deleting legacy mapping branches and trusting agents to upgrade historical ledgers on demand.
3. **Slim Pre-scan (`surface`) to Precise Arabic-Number Diff + Symmetric Normalization**: Remove unused NLP heuristics (`candidates[]`, `STRONG`, `QUOTED`, `PLANNED`/`DERIVED`, `class_hint`) and `CJK_NUM`, leaving Chinese numerals, idioms, strength words, quotes, and semantic drift to paragraph-by-paragraph `Independent Audit Context` verification. Fix `NUMBER_RE` token boundaries so alphanumeric codes never leak; apply symmetric rounding and scale/percentage normalization across BOTH ordinary readable sources and `verified_analysis`; and mask `=== PAGE n ===` / `=== DOCUMENT ===` companion marker lines when building the readable number pool.
4. **`fact-audit/2.0.0` Clean Separation, `audit init` Scaffolding & Fixed Derived Calculator**: Split `Fact Audit` cleanly into `findings[]` (genuine factual defects and human-approved caveats) and `orphan_notes[]` (concise `derived` / `planned` / `non_factual` accounting with zero forced error `kind`). Drop redundant verbatim `blind_spots[]` transcription from `fact-audit.json` (`gate` validates blind spots directly from the hash-bound `Source Index`). Add `audit init` scaffolding that stamps all three SHA-256 bindings and pre-populates explicit `surface_id` slots for every unmatched orphan. Upgrade the zero-`eval` derived calculator to drop mandatory `recomputed`/`agrees` parroting, fix `< 10` integer rounding, unify percentage scaling between `op` and `formula`, and add exponentiation (`^`).
5. **Relocate `audit_companion` Extraction into `planners-fact-check` (`ledger extract`)**: Move zero-npm binary text-layer extraction (`pdftotext -layout`, `pandoc`, `soffice` fallback, bounded concurrency, hash cache reuse) from `planners-bypage` into `ledger extract`, explicitly scoped as a text-layer acceleration layer complemented by multimodal agent reading for scanned/image-only pages and embedded charts.
6. **Slim `ledger` CLI & Canonical JSON Input**: Narrow `ledger register` to concise high-frequency flat flags while routing structured/batch registrations through `--json <file>` / `--json-stdin` with a single canonical field naming, retiring the 4-dialect batch normalizer and duplicate `register-batch` / `stamp` subcommands.

---

## User Stories

### A. `source-index/4.0.0` Thin Core, Open `meta`, Generic `Attached Artifact` Integrity & Legacy Retirement

1. As an upstream skill author attaching custom metadata (such as `evidence_role`, `analysis_unit`, `counts`, `anchors`, `conflicts`, `acquisition`, `role`, `kind`, or `notes`) to a `Source Index` entry, I want a freeform `meta` object on each entry while top-level keys stay limited to universal ledger invariants (`source_id`, `origin`, `provenance`, `coverage`, `audit_layer`, `meta`), so that I never have to edit the global fact-check schema to record local metadata.
2. As a maintainer of `planners-fact-check`, I want every entry declaring `audit_layer.artifacts[]` (`{ path, sha256, non_empty?, role? }`) to receive uniform verification of relative path containment, regular-file existence, optional non-empty text check, and streamed SHA-256 integrity—regardless of `audit_layer.mode`—with zero hardcoded `repaired_from` 3-role business logic or `/repaired_from:/` duck-typing inside `fact-check`, so that mechanism stays cleanly separated from consumer policy.
3. As a maintainer of `planners-quali-box` and `planners-quanti-box`, I want our boxes to emit `source-index/4.0.0` entries with repair artifacts declared in `audit_layer.artifacts[]` (marking `repair_log` with `non_empty: true`) and repair anchors in `meta`, while our boxes retain sole ownership of 3-role completeness, non-in-place-mutation, and `repaired_origin_marked_excluded` validation, so that repair lineage remains strictly enforced without polluting the base ledger kernel.
4. As a maintainer of `planners-fact-check`, I want `source-index/2.0.0`, `2.1.0`, and `3.0.0` runtime shims completely retired so that JSON Schema and runtime validation enforce only `source-index/4.0.0` with strict three-value `Provenance`, `read_scope`, and `gap_scope`—returning a clear upgrade error if an older ledger is passed—so that dead compatibility branches never weaken validation.
5. As an analysis-box maintainer registering an updated `verified_analysis` entry whose `source_id` changed from an earlier run, I want a clean, documented replacement contract (`ledger remove` for standalone removal and declarative `replaces[]` in canonical registration JSON for atomic single-lock swap) instead of an undocumented `--replace-ids` flag, so that any caller can safely manage obsolete entries.
6. As a maintainer of `planners-fact-check` and its sibling analysis boxes, I want pre-scan structured-JSON traversal to skip technical fields via generic naming-pattern rules (`*_id`, `*_ids`, `*_sha256`, `*_hash`, `*_at`, `*_version`, `*_path`, `*_file`, plus minimal universal identifiers) instead of a 37-key hardcoded blocklist, and to read explicit materialized numeric values from analysis outputs without special-casing `metrics-ledger.json` `numerator`/`denominator` division, so that `fact-check` stays completely agnostic of box-internal schemas.
7. As a user of shared primitives across `planners-fact-check`, `planners-quali-box`, and `planners-quanti-box`, I want the shared argument parser free of hardcoded `--scope`/`--coverage-scope` ledger errors (supporting caller-declared deprecated flags instead) and the shared JSON Schema validator free of dead HTML-tag scanning (moving HTML injection checks to the report-assembly primitive used only by HTML-rendering boxes), so that each primitive serves a single clean purpose.
8. As a consumer of `verified_analysis` handoffs across projects, I want weakest-link `Provenance` ceiling enforcement, prohibition of `unread`/`excluded` upstream sources, and cycle-safe multi-hop recursive `Blind Spot` inheritance preserved intact under `source-index/4.0.0`, so that cross-stage trust guarantees never regress.

### B. Slim Numeric `surface` Pre-scan & Symmetric Normalization

9. As an independent auditor running `surface`, I want the pre-scan output to focus strictly on precise Arabic-number diffing (`unmatched_in_sources[]` and concise scan counts) without emitting noisy `candidates[]`, `STRONG` strength-word matches, `QUOTED` extractions, `PLANNED`/`DERIVED` 24-char guesses, or `class_hint`, so that pre-scan output is small, accurate, and aligned with what `gate` actually enforces.
10. As an author writing Chinese business prose containing idioms or approximations like "一成不变", "千万不要", "几万家门店", or "百分之百重视", I want `CJK_NUM` retired from deterministic pre-scan so idioms never trigger false `Orphan Number` blockers, while pure Chinese numerals, quotes, strength words, and semantic claims are audited naturally during paragraph-by-paragraph `Independent Audit Context` verification.
11. As an author writing deliverables containing alphanumeric codes such as `B2B`, `5G`, `Q3`, `P07`, `H1`, `v2`, `GPT-4`, or `COVID-19`, I want the `NUMBER_RE` boundary fix to stop leaking embedded digits as `Orphan Number`s while still accurately capturing signed negatives (`-12%`, `−3.5`), CJK-adjacent numbers (`样本120人`, `1.2万`), comma-grouped numbers (`1,200.5`), adjacent years (`2024,2025`), and standard scale/unit forms (`12k`, `1.5w`).
12. As an author summarizing an ordinary Markdown report or PDF `audit_companion` that states `0.654` or `12,000` by writing `65%`, `65.4%`, or `1.2万` (or vice versa), I want symmetric rounding and scale/percentage normalization applied equally to ordinary readable sources AND `verified_analysis` outputs—while keeping sign mismatches (`+12%` vs `-12%`) strictly flagged—so that normal human formatting never triggers spurious orphans.
13. As an auditor checking a draft against a 50-page PDF `audit_companion` containing `=== PAGE 1 ===` through `=== PAGE 50 ===`, I want standalone companion marker lines (`=== PAGE n ===`, `=== DOCUMENT ===`) masked out before building the readable source number pool, so that page numbers can never mask fabricated small numbers (`1`–`50`) in the deliverable.
14. As a `gate` maintainer, I want `surface` to continue masking Markdown frontmatter, fenced code blocks, inline code spans, HTML comments, link/image URL targets, autolinks, ATX heading ordinals, and list ordinals using UTF-16-safe offsets across Emoji surrogate pairs, and to continue binding canonical `surface_sha256`, raw-byte `artifact.sha256`, and `source_index.index_sha256` against tampering.

### C. `fact-audit/2.0.0` Clean Separation, `audit init` Scaffolding & Fixed Derived Calculator

15. As an independent auditor documenting harmless `Orphan Number`s (such as a valid derived percentage, a planned project milestone, or a non-factual section count), I want to record them in `orphan_notes[]` with `category` (`derived` | `planned` | `non_factual`) rather than forcing them into an error `kind` inside `findings[]`, so that clean deliverables have an empty `findings[]` list and honest semantics.
16. As an independent auditor flagging real factual defects (numeric drift, miscalculation, entity/unit/time mismatch, unsourced claim, weakened/strengthened qualification) or a human-approved caveat, I want them recorded cleanly in `findings[]` with clear defect `kind`, `verdict` (`pending` | `confirmed` | `accepted_with_caveat` | `no_source`), `finding` description, `evidence`, and mandatory `decided_by: "human"` + non-empty `note` for `accepted_with_caveat`, so that `audit` returns actionable defects for author revision and `gate` blocks any unresolved finding.
17. As an independent auditor writing `fact-audit.json`, I want redundant verbatim `blind_spots[]` transcription removed from `fact-audit/2.0.0` because `gate` already reads and verifies blind-spot completeness directly from the hash-bound `source-index.json`, so that I never waste tokens or trip false errors copying blind spots across two files.
18. As an independent auditor starting an audit or re-audit pass, I want `fact-check audit init <artifact> --source-index <index> --surface <surface> --out <audit>` to verify input consistency, automatically populate all three SHA-256 bindings (`artifact.sha256`, `surface.sha256`, `source_index.index_sha256`), and pre-populate `orphan_notes[]` slots keyed by explicit `surface_id` for every unmatched orphan, so that manual hash transcription errors and fragile fuzzy orphan matching are eliminated.
19. As a `gate` verifier reconciling `surface.json` orphans against `fact-audit/2.0.0`, I want every `unmatched_in_sources[].id` matched strictly by explicit `surface_id` in either `orphan_notes[]` or `findings[]` (rejecting missing, duplicate, mismatched-literal, or unknown `surface_id` entries), so that no orphan can slip through loose line/substring matching.
20. As an independent auditor checking a derived statistic in `orphan_notes[]` or `findings[]`, I want the zero-`eval` derived calculator to compute the result directly from my `formula` or `op` + operands and compare against `reported`—without forcing me to mentally calculate and parrot `recomputed` or `agrees`, while still strictly forbidding caller-supplied `tolerance`—so that LLM mental-math mistakes never cause spurious schema failures.
21. As an author reporting `74 / 1000 = 7.4%` as `"7%"` (or `14 / 1000 = 1.4%` as `"1%"`), I want the derived calculator's rounding bound to accept genuine nearest-unit rounding for values `< 10%` while continuing to reject wrong-direction rounding (`7.4%` → `"8%"`) and gross zero-leading-digit distortion (`0.5` → `"1"`, `0.5%` → `"1%"`), so that legitimate executive-level integer percentages pass cleanly without reopening precision loopholes.
22. As an auditor verifying growth or share calculations using either structured `op` (`pct`, `growth`, `ratio`, `diff`, `sum`, `product`) or freeform `formula` (including CAGR `(end / start) ^ (1 / n) - 1` and compounding `base * (1 + r) ^ n`), I want unified percentage scaling between `op` and `formula` plus deterministic right-associative exponentiation (`^`), so that both forms behave identically and complex compound metrics verify cleanly without `eval`.

### D. Relocated `audit_companion` Extraction (`ledger extract`)

23. As a strategist, analyst, or independent auditor registering PDF or Office sources in a `Source Index`, I want `fact-check ledger extract <source-index.json> [--id <id>] [--force] [--stamp]` built directly into `planners-fact-check` (using zero external `npm` packages and probing OS `pdftotext`, `pandoc`, and `soffice` lazily on demand), so that any workflow can generate page-anchored `audit_companion` files without depending on `planners-bypage`.
24. As a user re-running `ledger extract` after adding one new PDF to a project with ten large PDFs, I want bounded concurrent extraction and SHA-256 cache reuse (skipping unchanged companions unless `--force` is passed) with atomic file writes and atomic locked ledger updates that preserve `meta`, `artifacts`, `verified_analysis`, and `blind_spots`, so that repeat runs stay fast and safe.
25. As an agent encountering a scanned/image-only PDF or numbers embedded only inside chart images, I want `ledger extract` to fail loudly with clear guidance on image-only PDFs and docs to clearly state that `ledger extract` is a text-layer acceleration layer—directing me to perform multimodal reading and record a manual `audit_companion` or `Blind Spot`—so that visual-only figures are never silently missed.

### E. Slim `ledger` CLI & Canonical JSON Input

26. As an agent registering an ordinary file into a `Source Index`, I want `ledger register` to expose a slim set of high-frequency flat flags (`--id`, `--path`, `--provenance`, `--coverage`, `--read-scope`, `--gap-scope`, plus `--reason` / `--impact` when registering incomplete/skipped sources and `--stamp` / `--strict-files`), so that common single-file registration is concise and memorable.
27. As an agent or sibling skill registering entries with custom `audit_layer`, `artifacts[]`, `meta`, `verified_analysis`, `replaces[]`, or multiple sources atomically, I want `ledger register --json <file>` and `ledger register --json-stdin` accepting either a single canonical object or an array of canonical objects using one strict field naming (retiring the 4-dialect batch normalizer, `ledger register-batch`, and standalone `ledger stamp` redundancy in favor of `ledger validate --stamp`), so that structured writes require zero shell-escaped JSON flags and follow one unambiguous contract.
28. As an in-process caller using `planners-fact-check`'s thin ESM API, I want all v4.0 commands (`ledger init|register|remove|blind-spot|extract|import-analysis|validate`, `surface`, `audit init`, `audit`, `gate`) to maintain 100% behavioral parity (exit status, stdout, stderr, JSON output, and on-disk bytes) between in-process ESM calls and CLI subprocess invocations.

### F. Cross-Skill Coordination & Hygiene

29. As a user handing off a fact-checked `by-page.md` into `planners-board`, I want `planners-board`'s intake validator updated (~20 lines) to accept `fact-audit/2.0.0`, check `findings[]` for blocking verdicts (`confirmed`, `no_source`, `pending`), and continue enforcing raw-byte SHA-256 artifact binding via `fact-check gate`, so that deck initialization stays seamless.
30. As a user running `planners-bypage`, I want the duplicate `prepare-audit-sources` script retired in favor of `planners-fact-check`'s `ledger extract`, and `bypage`'s fact-audit workflow and evals updated to `source-index/4.0.0`, `audit init`, and `fact-audit/2.0.0`, so that one single engine owns companion extraction and ledger maintenance.
31. As a user running `planners-quali-box` and `planners-quanti-box`, I want both boxes updated to emit and validate `source-index/4.0.0`, use `ledger register --json-stdin` with canonical field names and declarative `replaces`, materialize ratio scalar/percentage values explicitly in verified artifacts, and pass full cross-box E2E and shared-primitive parity tests.
32. As a library maintainer running repository validation, I want `planners-fact-check`'s `SKILL.md` (40–60 lines, `writing-for-agents` positive discipline), concise `references/`, `GLOSSARY.md`, `ADR-0001..0004`, `evals/`, shared-primitive sync, and library hygiene gates to pass with zero hard errors and an explicitly refreshed test-count baseline after retiring legacy tests.

---

## Implementation Decisions

### A. `source-index/4.0.0` Thin Core Schema, Open `meta` & Generic `Attached Artifact` Integrity
- **Strict Single Contract Version**:
  - Pin `source-index` JSON Schema exclusively to `contract_version: "source-index/4.0.0"`. Remove all `source-index/2.0.0`, `2.1.0`, and `3.0.0` compatibility branches, `LEGACY_PROVENANCE_MAP`, `deprecated_provenance_enum`, `deprecated_scope_field`, and `coverage.scope` / `blind_spots[].scope` fallbacks from the ledger core, pre-scan core, and shared provenance primitive.
  - Reject any non-`source-index/4.0.0` ledger cleanly with a structured contract-version error instructing the agent to upgrade the file.
- **Canonical `source-index/4.0.0` Entry Shape** (minimal contract shape):
  ```json
  {
    "contract_version": "source-index/4.0.0",
    "source_root": ".",
    "index_sha256": "<64-hex | null>",
    "sources": [
      {
        "source_id": "src-survey",
        "origin": { "path": "survey.md", "sha256": "<64-hex | null>", "bytes": 1024 },
        "provenance": "source",
        "coverage": {
          "status": "full | partial | sampled | excluded | unread",
          "read_scope": "<required if partial|sampled>",
          "reason": "<required if partial|sampled|excluded|unread>",
          "impact_if_incomplete": "<required if excluded|unread>"
        },
        "audit_layer": {
          "mode": "source_file | audit_companion | normalized_table | normalized_corpus | verified_analysis",
          "path": "<rel-path | null>",
          "sha256": "<64-hex | null>",
          "derived_from_sha256": "<64-hex | null>",
          "snapshot_sha256": "<64-hex | null>",
          "method": "<string | null>",
          "anchor_marks": "<string | null>",
          "artifacts": [
            { "path": "<rel-path>", "sha256": "<64-hex>", "non_empty": false, "role": "<optional-label>" }
          ],
          "derived_from_sources": ["<source_id>"],
          "upstream_source_index": { "path": "<rel-path>", "index_sha256": "<64-hex | null>" },
          "upstream_provenance": ["source | verified_derived | unverified_summary"],
          "upstream_blind_spots": [{ "source_id": "<id | null>", "gap_scope": "...", "reason": "...", "impact": "..." }]
        },
        "meta": {}
      }
    ],
    "blind_spots": [
      { "source_id": "<id | null>", "gap_scope": "...", "reason": "...", "impact": "..." }
    ]
  }
  ```
  - All consumer-specific passive metadata (`role`, `kind`, `notes`, `url`, `evidence_role`, `analysis_unit`, `counts`, `anchors`, `conflicts`, `acquisition`, etc.) moves into the freeform `meta` object (`type: "object", additionalProperties: true`). Top-level `sources[]` keeps `additionalProperties: false` over ONLY `{ source_id, origin, provenance, coverage, audit_layer, meta }`.
  - Keep `provenance` required for all non-skipped (`status` not in `unread | excluded`) sources, strictly constrained to `"source" | "verified_derived" | "unverified_summary"`, with `verified_derived` allowed solely when `audit_layer.mode === "verified_analysis"`, and `verified_analysis` forbidden from claiming `"source"`.
- **Generic `Attached Artifact` Integrity Invariant (Replacing Hardcoded `repaired_from`)**:
  - Remove `REPAIR_ARTIFACT_ROLES`, `REPAIR_ANCHOR_KINDS`, `hasRepairedLineageSignal`, and `checkRepairedLineageArtifacts` completely from the ledger core.
  - Replace them with one universal check applied whenever any non-skipped source entry declares `audit_layer.artifacts[]` (mandatory non-empty for `mode === "verified_analysis"`, optional for all other modes):
    1. **Relative path & containment**: Reject empty paths, NUL bytes, absolute paths (POSIX or drive-letter), and path traversal escaping the permitted containment root. For same-ledger artifacts, confine resolved realpaths within the ledger/project root boundary (`dirname(index)` or `source_root` common ancestor); for cross-project `verified_analysis`, explicitly recognize `dirname(upstream_source_index)` as a permitted base root.
    2. **Regular-file existence**: Under `--strict-files` / `gate` (and always for `mode === "verified_analysis"`), missing or non-regular files fail as hard errors (`artifact_missing`); under offline non-strict `validate` for non-`verified_analysis` modes, emit a warning.
    3. **Optional `non_empty` constraint**: When `artifact.non_empty === true` and the file is present, require at least one non-whitespace character (`artifact_empty`).
    4. **SHA-256 integrity**: Require a valid 64-hex lowercase `sha256` matching the file's streamed SHA-256 (`artifact_hash_mismatch`). During `ledger register` writes, auto-compute `sha256` from disk if omitted (or verify if pre-supplied).
  - Preserve `audit_layer` (including `artifacts[]`) on partial metadata updates when the caller explicitly updates only `meta`/`coverage` without redefining `audit_layer`, or cleanly require complete entry objects in canonical JSON mode (documenting upsert semantics clearly).
- **Documented Replacement & Removal (Replacing Undocumented `--replace-ids`)**:
  - Remove the undocumented `--replace-ids` CLI flag.
  - Add a documented `ledger remove <source-index.json> --id <source_id>... [--stamp] [--strict-files]` subcommand that removes specified `source_id` entries (and optionally cleans or validates dependent `blind_spots` / `derived_from_sources` references) atomically under file lock.
  - Support a documented optional `replaces: string[]` property on canonical registration JSON payloads (executed atomically inside the same file lock before upserting the new entry/entries, while rejecting removal of an ID still referenced by another remaining `verified_analysis` entry).
- **Clean Shared Primitives (`_shared/primitives`)**:
  - Remove the hardcoded `--scope` / `--coverage-scope` error branch from the shared argument parser primitive; add an optional `deprecatedFlags` map parameter to `parseStrictArgs` so the ledger core supplies its own migration hint declaratively.
  - Relocate `findRawHtmlInObject` (and its tag regex) out of the shared JSON Schema validator primitive into the shared report-assembly primitive used solely by the HTML-rendering analysis boxes, leaving the shared JSON Schema validator 100% pure schema validation.
  - Update the shared provenance primitive to `source-index/4.0.0` (retiring `2.1.0` enum mapping) and sync all consumer copies via the shared-primitive sync tool.

### B. Slim Pre-scan (`surface`) — Precise Arabic-Number Diff & Symmetric Normalization
- **Retire Unused NLP Heuristics & `CJK_NUM`**:
  - Delete `STRONG`, `QUOTED`, `PLANNED`, `DERIVED`, `classifyWindow`, `class_hint`, `candidates[]`, `CJK_NUM`, and the entire Chinese numeral parser (`parseCjkNumberValue` and helpers) from the pre-scan core.
  - Retain UTF-16-safe Markdown noise masking (frontmatter, fenced code blocks, inline code spans, HTML comments, Markdown link/image targets, autolinks, ATX heading ordinals, leading list ordinals).
  - Emit a lean `surface` contract (`fact-surface/2.0.0`):
    ```json
    {
      "contract_version": "fact-surface/2.0.0",
      "artifact": { "path": "<abs-or-rel>", "sha256": "<64-hex>", "lines": 42 },
      "source_index": {
        "path": "<path>",
        "index_sha256": "<64-hex>",
        "readable_sources": ["src-1"],
        "skipped_sources": [{ "source_id": "src-2", "reason": "unread" }]
      },
      "counts": { "numbers_scanned": 12, "unmatched_in_sources": 2 },
      "unmatched_in_sources": [
        { "id": "u1", "surface": "65", "line": 3, "unit": "pct", "context": "..." }
      ],
      "surface_sha256": "<64-hex>"
    }
    ```
    When invoked without `--source-index` (quick inspection), omit `source_index` and `unmatched_in_sources` and emit `numbers[]` (`{ id, surface, line, unit, context }`).
- **Fix `NUMBER_RE` Token Boundaries**:
  - Replace the broken two-branch regex (whose second branch lacked negative lookbehind/lookahead) with a unified boundary-safe pattern:
    - Never extract digits embedded inside alphanumeric identifier tokens (`B2B`, `5G`, `Q3`, `P07`, `H1`, `v2`, `SKU01`, `GPT-4`, `COVID-19`, `ISO-9001`).
    - Continue capturing signed negatives (`-12%`, `−3.5`), CJK-adjacent numbers (`样本120人`, `增长12%`, `1.2万`), comma-grouped numbers (`1,200.5`), adjacent comma-separated years (`2024,2025` split as `2024` and `2025`), range endpoints (`2020-2025` as positive `2020` and `2025`), and standard numeric scale suffixes (`%`/`％`, `千`/`万`/`亿`, standalone `k`/`K`/`w`/`W`).
- **Generic Technical-Key Filtering & Zero `metrics-ledger` Special-Casing**:
  - Delete the hardcoded `node.numerator / node.denominator` ratio injection from structured-JSON walking.
  - Replace the 37-key hardcoded `TECHNICAL_KEYS` set with generic pattern rules: skip keys matching suffixes `*_id`, `*_ids`, `*_sha256`, `*_hash`, `*_md5`, `*_sha1`, `*_checksum`, `*_digest`, `*_at`, `*_version`, `*_path`, `*_file`, plus a minimal universal identifier set (`id`, `uid`, `uuid`, `sha256`, `hash`, `md5`, `sha1`, `digest`, `checksum`, `timestamp`, `locator`, `line`, `line_no`, `row_index`, `source_row`).
- **Symmetric Rounding & Scale Normalization Across ALL Readable Sources**:
  - Parse numeric values with their scale/unit (`%`/`％`, `千`/`k`/`K`, `万`/`w`/`W`, `亿`, plain) symmetrically from BOTH ordinary readable sources (`source_file`, `audit_companion`, `normalized_table`, `normalized_corpus`) AND `verified_analysis` structured artifacts into a unified normalized numeric pool (storing exact string forms + normalized scalar magnitudes with sign and decimal precision).
  - Support bidirectional equivalence across scale and bounded rounding (e.g., `0.654 ↔ 65%` / `65.4%`, `12000 ↔ 1.2万`, `1.2万 ↔ 12,000`, `150000000 ↔ 1.5亿`, `1200 ↔ 1.2k`/`1.2千`), while preserving strict sign separation (`+12%` never matches `-12%`) and rejecting spurious integer drift (`120` never matches `121`).
- **Mask Companion Anchor Marker Lines**:
  - Before scanning any text source or `audit_companion` into the readable number pool, strip standalone marker lines matching `^\s*=== PAGE \d+ ===\s*$` and `^\s*=== DOCUMENT ===\s*$` so pagination anchors never pollute the verified number set.

### C. `fact-audit/2.0.0` Clean Separation, `audit init` Scaffolding & Fixed Derived Calculator
- **Canonical `fact-audit/2.0.0` Shape** (minimal contract shape):
  ```json
  {
    "contract_version": "fact-audit/2.0.0",
    "artifact": { "path": "by-page.md", "sha256": "<64-hex>" },
    "source_index": { "path": "source-index.json", "index_sha256": "<64-hex>", "read_at": "<iso>" },
    "surface": { "path": "surface.json", "sha256": "<64-hex>", "unmatched_count": 2 },
    "checker": "<agent-id-or-model>",
    "checked_at": "<iso>",
    "findings": [
      {
        "id": "f1",
        "surface_id": "<optional uN>",
        "surface": "2024 年销量 1200 台",
        "location": { "page": 2, "line": 5, "section": "销量复盘" },
        "kind": "drifting | miscalc | mismatch | unsourced | weakened | strengthened",
        "finding": "原件为 1020 台，成稿漂移为 1200 台",
        "evidence": { "source_id": "src-survey", "anchor": { "kind": "page", "value": "1" }, "excerpt": "2024 年销量 1020 台" },
        "check": null,
        "verdict": "pending | confirmed | accepted_with_caveat | no_source",
        "decided_by": "agent | human",
        "note": "改回 1020 台"
      }
    ],
    "orphan_notes": [
      {
        "surface_id": "u1",
        "surface": "65",
        "line": 3,
        "category": "derived | planned | non_factual",
        "check": { "op": "pct", "numerator": 78, "denominator": 120, "reported": "65%" },
        "evidence": { "source_id": "src-survey", "anchor": { "kind": "section", "value": "消费者调研" } },
        "note": "78/120 复购占比"
      }
    ]
  }
  ```
  - **No `blind_spots[]` on `fact-audit.json`**: Remove `blind_spots` from the `fact-audit/2.0.0` schema and stop checking verbatim transcription; `audit` and `gate` continue running full `source-index/4.0.0` validation against the hash-bound `source_index` file (enforcing `partial`/`sampled` blind spots and transitive `verified_analysis` blind-spot inheritance directly at the source of truth).
  - **Strict `surface_id` Reconciliation**: Every `u` in `surface.unmatched_in_sources[]` must be accounted for exactly once by matching `surface_id === u.id` across `orphan_notes[]` ∪ `findings[]` (and its literal `surface` must match `u.surface` when inside `orphan_notes[]`). Remove all loose line-only and unpinned fuzzy matching fallbacks. Reject duplicate or unknown `surface_id` references.
  - **Clean Separation Semantics**:
    - `orphan_notes[]`: Requires `category` in `"derived" | "planned" | "non_factual"`. `planned` and `non_factual` require a non-empty `note`; `derived` requires a valid `check` whose deterministically computed value matches `check.reported`. Any optional `evidence.source_id` is validated against `source-index.json` (blocking unknown, `unread`/`excluded`, or `unverified_summary` citations).
    - `findings[]`: Draft `audit` allows `pending`, `confirmed`, and `no_source` (emitting draft warnings for `pending` and requiring non-empty `note` on `confirmed`), while `gate` hard-blocks all `pending`, `confirmed`, and `no_source` verdicts and permits `accepted_with_caveat` ONLY when `decided_by === "human"` and `note` is non-empty.
  - **Retire `fact-audit/1.0.0` and `1.1.0`**: Reject older `fact-audit` contract versions cleanly with an explicit upgrade error.
- **`fact-check audit init` Scaffolding**:
  - Command: `fact-check audit init <artifact> --source-index <source-index.json> --surface <surface.json> --out <fact-audit.json> [--checker <name>]` (preserving `fact-check audit <fact-audit.json>` for draft validation by dispatching `init` when the first argument is `init`).
  - Verifies `<artifact>`, `<source-index.json>`, and `<surface.json>` exist, validates `surface_sha256` untampered, confirms `surface.artifact.sha256` matches raw-byte SHA-256 of `<artifact>`, and confirms `surface.source_index.index_sha256` matches the stamped `source-index.json`.
  - Atomically writes a `fact-audit/2.0.0` scaffold with relative paths from `--out`'s directory, all three exact SHA-256 digests, `findings: []`, and one pre-populated `orphan_notes[]` slot per item in `surface.unmatched_in_sources[]` (`surface_id`, `surface`, `line`, `category: null`, `note: ""`), ready for the `Independent Audit Context` agent to classify and append any semantic `findings[]`.
- **Fixed Deterministic Derived Calculator (`derived-calc`)**:
  - Keep zero-`eval` / zero-`new Function` recursive-descent parsing and strict `derived_tolerance_forbidden` rejection of any caller-supplied `tolerance`.
  - Remove mandatory `recomputed` and `agrees` inputs from `check`: accept purely `{ op?, formula?, numerator?, denominator?, values?, reported }` and compute the authoritative result deterministically inside the validator.
  - In `orphan_notes[]` (`category: "derived"`), mismatch between computed value and `reported` is always a hard error (`derived_mismatch`). In `findings[]` (`kind: "miscalc"`), validate formula syntax and absence of `tolerance`; when `verdict === "confirmed"`, do not falsely fail draft `audit` because the draft's `reported` figure is erroneous (instead emit a warning if `reported` actually matches the formula).
  - **Fix `< 10` Integer Rounding Bug**:
    - Exact ops (`sum`, `diff`, `product`) continue requiring `|computed - target| <= 1e-9`.
    - Rounded ops (`ratio`, `pct`, `growth`, `formula`) verify two simultaneous invariants on the comparison scale (where `d` is the reported decimal places on that scale):
      1. **True half-ULP rounding**: `|computed - target| <= 0.5 * 10^(-d) + 1e-12` (so `7.4%` → `7%` passes with `0.4 <= 0.5`, while `7.4%` → `8%` fails with `0.6 > 0.5`).
      2. **Leading-digit floor (preventing near-zero distortion)**: Require `|computed| >= 10^(-d)` when `target` is rounded (or when `|computed - target| > 1e-9`), so `0.5` rounded to `1` (`|0.5| < 1`, 100% relative error) and `0.5%` rounded to `1%` (`|0.5| < 1`) are STILL strictly rejected, while `7.4%` → `7%`, `3.4%` → `3%`, and `1.4%` → `1%` (`|computed| >= 1`) pass cleanly.
  - **Unified Percentage Scaling Between `op` and `formula`**:
    - Normalize `pct` (`a / b`), `growth` (`(a - b) / b`), `ratio` (`a / b`), and `formula` onto the same dimensionless mathematical value scale: `"65%"` parses as `0.65` with effective percentage decimal precision `d` (half-ULP `0.5 * 10^(-(d+2))`, floor `10^(-(d+2))`). When `op` is `pct` or `growth` and `reported` is a bare number without `%` (e.g., `65` from a `"占比(%)"` column), interpret `reported` as percentage points (`65 / 100 = 0.65`).
  - **Exponentiation (`^`)**:
    - Support right-associative `^` in `formula` (precedence higher than `*`/`/`, lower than unary/parentheses; reject non-finite or complex results such as `(-1) ^ 0.5` or overflow `10 ^ 1000`), enabling deterministic CAGR `(end / start) ^ (1 / years) - 1` and compounding `base * (1 + 12%) ^ 3` verification.

### D. Relocate `audit_companion` Extraction into `planners-fact-check` (`ledger extract`)
- Add `fact-check ledger extract <source-index.json> [--id <source_id>] [--force] [--stamp]` (and mirror via the thin ESM API).
- Maintain zero external `npm` dependencies; probe system binaries lazily only when an eligible binary document needs extraction:
  - `.pdf` → `pdftotext -layout <file> -` wrapped with `=== PAGE n ===`; fail with actionable multimodal-reading guidance if the extracted text layer (excluding page markers) is empty.
  - `.docx`, `.odt`, `.rtf` → `pandoc <file> -t plain` wrapped with `=== DOCUMENT ===`, falling back to `soffice --headless --convert-to pdf` + `pdftotext -layout` if `pandoc` is absent.
  - `.doc`, `.ppt`, `.pptx` → `soffice --headless --convert-to pdf` + `pdftotext -layout`.
- Run extraction with bounded concurrency (default 4), reuse existing companions when `--force` is unset and both `derived_from_sha256 === current origin.sha256` and `audit_layer.sha256 === disk companion sha256`, validate safe `source_id` containment inside `audit-sources/`, write companion `.txt` files atomically only after batch extraction succeeds, and update `source-index.json` atomically under file lock while preserving `meta`, `artifacts`, `verified_analysis`, and `blind_spots`.
- Explicitly document in `SKILL.md` and references that `ledger extract` is a text-layer acceleration layer; image-only/scanned PDFs and chart-embedded figures without a text layer require multimodal agent reading recorded as a manual `audit_companion` or `Blind Spot`.

### E. Slim `ledger` CLI Surface & Canonical JSON Input
- Consolidate `ledger` to seven crisp single-intent verbs (exposing identical semantics via the thin ESM API):
  - `ledger init <index> --source-root <dir>`
  - `ledger register <index> (--id <id> --path <rel> --provenance <p> [--coverage <c>] [--read-scope <s>] [--gap-scope <s>] [--reason <r>] [--impact <i>] | --json <file> | --json-stdin) [--stamp] [--strict-files]`
  - `ledger remove <index> --id <id>... [--stamp] [--strict-files]`
  - `ledger blind-spot <index> [--source-id <id>] --gap-scope <str> --reason <str> --impact <str> [--stamp] [--strict-files]`
  - `ledger extract <index> [--id <id>] [--force] [--stamp]`
  - `ledger import-analysis <index> (--manifest <file> | --from-analysis <dir>) [--id <id>] [--provenance <level>] [--stamp] [--strict-files]`
  - `ledger validate <index> [--strict-files] [--stamp] [--text]`
- Retire `ledger register-batch` (subsumed by `ledger register --json <file>` / `--json-stdin` accepting either one canonical object or an array of canonical objects), retire standalone `ledger stamp` (subsumed by `ledger validate --stamp`), and delete the 4-dialect batch normalizer (`normalizeBatchItem` kebab-case / flat-vs-nested synonym guessing) so JSON registration uses one canonical `source-index/4.0.0` field naming (plus optional `blind_spot` / `replaces` directives).

### F. Cross-Skill Coordination Boundaries
- **`planners-quali-box` & `planners-quanti-box`**:
  - Update ledger emission/validation to `source-index/4.0.0` via `ledger register --json-stdin` (canonical entry objects, passive metadata under `meta`, repair and verified outputs under `audit_layer.artifacts[]` with `non_empty: true` on `repair_log`).
  - Replace `--replace-ids` invocations with declarative `replaces` in the canonical JSON payload.
  - Ensure ratio/rate metrics in verified analysis artifacts (`metrics-ledger.json` and quantitative results) explicitly materialize their scalar/percentage numeric values so `planners-fact-check` never parses consumer-specific `numerator`/`denominator` objects.
  - Update `repaired-lineage` shared primitive to read/write `audit_layer.artifacts[]` and `meta` while retaining 3-role completeness, non-in-place-mutation, and `repaired_origin_marked_excluded` checks.
- **`planners-board` (~20-line intake update)**:
  - Update sibling `fact-audit.json` verification during `by-page.md` intake to require `contract_version === "fact-audit/2.0.0"`, check `findings[]` for blocking verdicts (`confirmed`, `no_source`, `pending`), and return `finding_count` / `orphan_note_count` cleanly alongside `fact-check gate`.
- **`planners-bypage`**:
  - Retire `prepare-audit-sources` (and its standalone test) and route companion extraction directly to `planners-fact-check` `ledger extract`.
  - Update `bypage` fact-audit documentation and evals to `source-index/4.0.0`, `audit init`, and `fact-audit/2.0.0`.
- **`planners-proposal`**:
  - Sync any `source-index/3.0.0` or retired `ledger stamp`/`register-batch` references in docs/examples to `source-index/4.0.0` and the slimmed `ledger` CLI.

### G. Docs, Prompt & Evals Sync (Applying `writing-for-agents` Discipline)
- Rewrite `SKILL.md` (40–60 lines, concise progressive disclosure, positive wording, sharp trigger pointers) and update `references/` (`source-ledger`, `fact-audit`, `architecture`) to reflect `source-index/4.0.0`, `fact-audit/2.0.0`, `audit init`, `ledger extract`, `ledger remove`, slim `ledger register`, generic `Attached Artifact` integrity, and the text-layer vs multimodal reading boundary—pruning duplicated `--help` flag catalogs and pre-v4.0 sediment.

---

## Testing Decisions

We test **observable external behavior at high-level public seams**—never private helper internals. No new test seams are required; all v4.0 behaviors are verified through three existing seams:

1. **Unified `planners-fact-check` CLI & In-Process ESM Parity Seam** (prior art: existing `evals` regression runner, ledger CLI suite, guardrail suite, hardening suite, and ESM-vs-CLI parity test):
   - *`source-index/4.0.0` Thin Core & Generic `Attached Artifact`*: Verify strict rejection of `source-index/2.0.0`, `2.1.0`, and `3.0.0` ledgers; verify freeform `meta` passes schema validation while unknown top-level keys fail; verify generic `audit_layer.artifacts[]` enforces relative path containment, regular-file existence, `non_empty: true` rejection on blank files, and streamed SHA-256 match across all modes without any `repaired_from` special-casing; verify `ledger remove` and declarative `replaces[]` atomically replace stale entries while blocking removal of referenced upstream sources; verify weakest-link `Provenance` ceiling and multi-hop cycle-safe `Blind Spot` inheritance remain airtight.
   - *Slim `surface` Pre-scan*: Verify `B2B`, `5G`, `Q3`, `P07`, `H1`, `v2`, `GPT-4`, `COVID-19`, and Chinese idioms (`一成不变`, `千万不要`, `几万`) do NOT emit false orphans; verify signed negatives (`-12%`), adjacent years (`2024,2025`), and UTF-16 Emoji code-span masking still work; verify symmetric rounding & scale matching (`0.654 ↔ 65%`, `12000 ↔ 1.2万`) works identically on ordinary `source_file`/`audit_companion` AND `verified_analysis`; verify `=== PAGE 12 ===` marker lines never mask a fabricated `12` in the deliverable; verify generic technical-key pattern skipping works with zero `metrics-ledger` `numerator`/`denominator` special-casing.
   - *`fact-audit/2.0.0`, `audit init` & Derived Calculator*: Verify `audit init` checks input hash consistency, stamps all three SHA-256 digests, and pre-populates `orphan_notes[]` by explicit `surface_id`; verify `gate` validates blind spots directly from `source-index.json` without `fact-audit.blind_spots`; verify `orphan_notes[]` accepts `derived`/`planned`/`non_factual` without error `kind`, while `findings[]` blocks `pending`/`confirmed`/`no_source` and enforces `decided_by: "human"` + `note` on `accepted_with_caveat`; verify strict `surface_id` reconciliation rejects missing, duplicate, unknown, or mismatched-literal orphan entries; verify `derived-calc` passes `74/1000` reported as `"7%"` and `14/1000` reported as `"1%"`, rejects `74/1000` as `"8%"` and `0.5` as `"1"` / `0.5%` as `"1%"`, unifies `%` scaling between `op` and `formula`, computes `(200 / 100) ^ (1 / 3) - 1` → `"26.0%"` without `recomputed`/`agrees`, and still forbids `tolerance`.
   - *`ledger extract` & Slim `ledger` CLI*: Verify PDF/Office companion extraction (mocked/fixture CLI tools + real available OS tools), `=== PAGE n ===` wrapping, image-only PDF actionable failure, SHA-256 cache reuse, `--force`, safe `source_id` path containment, and preservation of `meta`/`verified_analysis`; verify flat-flag `ledger register` and canonical `--json` / `--json-stdin` (object & array) reject legacy 4-dialect alias keys; verify 100% ESM API vs CLI subprocess parity across every new and updated command.
2. **Seeded Property-Based Invariant Seam** (prior art: existing zero-dependency `PROP_SEED` property-based test suite, Classes 1–5):
   - Update Class 1 (`surface_sha256` tamper detection), Class 2 (UTF-16 Emoji masking, signed negatives, alphanumeric boundary immunity, adjacent years, companion marker masking, and symmetric scale normalization), Class 3 (`derived-calc` exact ops, `< 10` valid rounding vs wrong-direction/sub-unit distortion rejection, unified `%` scaling, `^` exponentiation, forbidden `tolerance`), Class 4 (concurrent async & cross-process lock linearizability), and Class 5 (ESM-vs-CLI equivalence on randomized v4.0 payloads).
3. **Cross-Skill Integration, Shared Primitives & Library Gate Seam** (prior art: shared-primitives parity test, data-boxes E2E suite, `planners-bypage` evals, `planners-board` intake tests, and library validation gate):
   - Verify `_shared/primitives` sync & parity pass cleanly with zero `--scope` contamination in `cli-args` and zero HTML scanning in `schema`; verify `planners-quali-box` and `planners-quanti-box` end-to-end ingest (including `repaired_from`), check, materialized ratio scalars, and cross-box `verified_analysis` handoff under `source-index/4.0.0`; verify `planners-bypage` uses `ledger extract` + `fact-audit/2.0.0`; verify `planners-board` intake accepts `fact-audit/2.0.0` and rejects unresolved `findings[]` or hash mismatch; verify `validate_library` (hygiene, adapters, shared primitives, docs) passes and refresh the library test-count baseline explicitly after retiring obsolete legacy-compat and `CJK_NUM` tests.

---

## Out of Scope

- Adding OCR, PDF rasterization, or multimodal vision inference inside `planners-fact-check` scripts (text-layer extraction stays zero-npm OS-tool acceleration; scanned PDFs and image charts remain agent multimodal workflows).
- Automated semantic fact verification, claim-to-source entailment scoring, or natural-language strength/quote heuristics inside deterministic CLI scripts (semantic verification belongs strictly to `Independent Audit Context`).
- Providing an automated runtime migration layer for `source-index/2.0.0`, `2.1.0`, `3.0.0`, or `fact-audit/1.0.0` / `1.1.0` (agents migrate historical artifacts when encountered).
- Changing `planners-review-core` or `planners-note` external protocols.
- Running local runtime skill sync or pushing to public GitHub repositories (deferred until full cross-skill verification passes and the user explicitly approves publishing).

---

## Further Notes

- **Coordinated Rollout Order**: Because `source-index/4.0.0`, `fact-audit/2.0.0`, and `_shared/primitives` are coordinated breaking changes, implement in lockstep: (1) `_shared/primitives` cleanup & sync, (2) `planners-fact-check` schemas/core/CLI/ESM/evals, (3) `planners-quali-box` & `planners-quanti-box` migration, (4) `planners-bypage` `prepare-audit-sources` retirement & eval sync, (5) `planners-board` ~20-line intake update & `planners-proposal` doc sync, (6) full cross-skill regression + `validate_library` + explicit test-count baseline refresh.
- **Test-Count Baseline Discipline**: Retiring `source-index/2.0.0`/`2.1.0` compatibility shims, `CJK_NUM` parser tests, `repaired_from`-in-fact-check tests, and `planners-bypage`'s standalone `prepare-audit-sources` script will legitimately replace obsolete tests with v4.0 tests; update the library test-count baseline via its sanctioned update flow only after the complete cross-skill suite is green.
- **Publishing Discipline**: Keep all edits strictly within the source skills library until every skill's test suite and the library validation gate pass and the user approves runtime sync or public push.
