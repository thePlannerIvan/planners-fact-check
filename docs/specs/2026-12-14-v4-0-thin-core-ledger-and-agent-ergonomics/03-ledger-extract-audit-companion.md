# 03: Relocated `audit_companion` Text-Layer Extraction (`ledger extract`)

**What to build:** Build optional binary document text-layer extraction directly into `planners-fact-check` as `fact-check ledger extract <source-index.json> [--id <source_id>] [--force] [--stamp]` (with identical thin ESM API exposure), providing page-anchored `audit_companion` acceleration for PDF and Office sources with zero external `npm` dependencies so `planners-bypage` and any other workflow can invoke one authoritative extractor directly.

**Blocked by:** #02: `source-index/4.0.0` Thin Core, Open `meta`, Generic `Attached Artifact` Integrity, Slim `ledger` CLI & Legacy Retirement

**Status:** done

- [x] `ledger extract` lazily probes OS tools on demand with zero external `npm` dependencies: `.pdf` uses `pdftotext -layout` wrapped with `=== PAGE n ===`; `.docx` / `.odt` / `.rtf` tries `pandoc -t plain` wrapped with `=== DOCUMENT ===` and falls back to `soffice --headless --convert-to pdf` + `pdftotext -layout`; `.doc` / `.ppt` / `.pptx` uses `soffice` + `pdftotext -layout`
- [x] Extraction runs with bounded concurrency (default 4), reuses existing `audit_companion` files when `--force` is unset and both `derived_from_sha256 === origin.sha256` and `audit_layer.sha256` match disk, validates safe `source_id` path containment inside `audit-sources/`, and atomically writes companion files and updates `source-index/4.0.0` under file lock while preserving `meta`, `artifacts`, `verified_analysis`, and `blind_spots`
- [x] Scanned or image-only PDFs with an empty extracted text layer fail loudly with clear actionable guidance directing multimodal agent reading into a manual `audit_companion` or `Blind Spot`; `unread` and `excluded` entries are skipped cleanly
- [x] Dedicated tests verify extraction routing, page/document marker wrapping, cache reuse, `--force`, empty-text-layer failure, path containment, `meta`/`verified_analysis` preservation, and 100% CLI-vs-ESM API parity
