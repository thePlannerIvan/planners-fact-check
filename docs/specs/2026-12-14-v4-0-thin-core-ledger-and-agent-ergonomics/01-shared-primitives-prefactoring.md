# 01: Shared Primitives Prefactoring — Pure Argument Parser & Pure JSON Schema Validator

**What to build:** Remove cross-domain contamination from the shared argument-parsing and JSON Schema primitives synced across `planners-fact-check`, `planners-quali-box`, and `planners-quanti-box` while keeping every existing consumer suite green. Strip the hardcoded `Source Index` `--scope` / `--coverage-scope` error out of the shared argument parser in favor of a generic optional `deprecatedFlags` map supplied by each caller, and relocate raw-HTML injection scanning (`findRawHtmlInObject`) out of the shared JSON Schema validator into the shared report-assembly primitive used exclusively by HTML-rendering analysis boxes.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] The shared argument parser primitive contains zero hardcoded `--scope` or `--coverage-scope` ledger strings and accepts an optional `deprecatedFlags` map that rejects configured deprecated flags with caller-supplied guidance and exit code `2`
- [x] `planners-fact-check`'s ledger CLI supplies `--scope` and `--coverage-scope` migration hints via `deprecatedFlags`, preserving actionable error messages for callers
- [x] `findRawHtmlInObject` and its HTML tag matcher live in the shared report-assembly primitive (not the shared JSON Schema validator), and `planners-fact-check`'s synced schema validator contains zero HTML-scanning code
- [x] `planners-quali-box` and `planners-quanti-box` import `findRawHtmlInObject` from their synced report-assembly primitive with zero behavior change
- [x] Shared-primitive sync check, cross-repo parity tests, and existing test suites across `planners-fact-check`, `planners-quali-box`, and `planners-quanti-box` all pass green
