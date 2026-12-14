# 07: `planners-quanti-box` Migration to `source-index/4.0.0` & Cross-Box E2E Alignment

**What to build:** Migrate `planners-quanti-box` (normalize, Quick/Standard/Final check, `repaired_from` handling, and `verified_analysis` handoff) onto `source-index/4.0.0` with canonical `ledger register --json-stdin`, declarative `replaces[]`, open `meta`, `audit_layer.artifacts[]`, and explicit materialized scalar/percentage values, and align the cross-box end-to-end integration test suite (`Quali → Quanti`, `Quanti → Quali`, and downstream `fact-check` verification).

**Blocked by:** #06: Shared Ledger Primitives v4 (`provenance` & `repaired-lineage`) & `planners-quali-box` Migration to `source-index/4.0.0`

**Status:** done

- [x] `planners-quanti-box` `normalize`, Quick auto-ledger registration, and `check` emit and validate `source-index/4.0.0` via canonical `ledger register --json-stdin` (nesting passive metadata under `meta` and declaring repair/analysis files under `audit_layer.artifacts[]` with `non_empty: true` on `repair_log`) and replace `--replace-ids` with declarative `replaces[]`
- [x] Verified quantitative analysis outputs explicitly materialize derived ratio/rate scalar values so downstream `planners-fact-check surface` matches them cleanly with zero box-internal special-casing
- [x] `planners-quanti-box`'s complete test suite passes green against `planners-fact-check` v4.0
- [x] Cross-box E2E integration tests pass green end-to-end across `Quali → Quanti`, `Quanti → Quali`, `repaired_from` lineage preservation, and downstream `fact-check surface` / `gate` verification under `source-index/4.0.0` and `fact-audit/2.0.0`
