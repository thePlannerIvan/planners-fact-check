# 06: Shared Ledger Primitives v4 (`provenance` & `repaired-lineage`) & `planners-quali-box` Migration to `source-index/4.0.0`

**What to build:** Upgrade the shared `provenance` and `repaired-lineage` primitives to `source-index/4.0.0` (syncing copies to both analysis boxes) and migrate `planners-quali-box` cleanly onto `source-index/4.0.0`—using canonical `ledger register --json-stdin`, declarative `replaces[]`, open `meta`, generic `audit_layer.artifacts[]` (with `non_empty: true` on `repair_log`), and explicit materialized ratio percentages in verified outputs so `planners-fact-check` needs zero box-internal math.

**Blocked by:** #02: `source-index/4.0.0` Thin Core, Open `meta`, Generic `Attached Artifact` Integrity, Slim `ledger` CLI & Legacy Retirement; #04: Slim Numeric Pre-scan (`surface` v2) — Fixed Boundaries, Generic Key Filtering, Companion Masking & Symmetric Normalization

**Status:** done

- [x] Shared `provenance` primitive targets `source-index/4.0.0` exclusively (retiring `2.1.0` legacy enum mapping), and shared `repaired-lineage` primitive emits and validates `audit_layer.artifacts[]` (marking `repair_log` with `non_empty: true`) and repair metadata under `meta` while retaining sole ownership of 3-role completeness, non-in-place-mutation, and `repaired_origin_marked_excluded` checks; synced copies pass shared-primitive parity checks
- [x] `planners-quali-box` `ingest`, cross-box ingest, and `check` emit and validate `source-index/4.0.0` via canonical `ledger register --json-stdin` (nesting passive fields such as `role`, `kind`, `evidence_role`, `analysis_unit`, `counts`, `anchors`, `conflicts`, `notes` under `meta`) and replace `--replace-ids` with declarative `replaces[]`
- [x] `planners-quali-box` materializes explicit scalar/percentage values on every ratio metric in its verified analysis artifacts so downstream `planners-fact-check surface` recognizes ratio values natively without `numerator`/`denominator` special-casing
- [x] `planners-quali-box`'s complete test suite (including `repaired_from`, cross-box ingest, ESM/Excel, and hardening tests) passes green against `planners-fact-check` v4.0
