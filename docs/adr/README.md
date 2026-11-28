# Architecture Decision Records (ADRs)

This directory contains Architecture Decision Records for **Glanis**. Each ADR documents a significant architectural or design decision, the context that led to it, the options considered, and the resulting trade-offs.

## Naming & Workflow

- Files are numbered sequentially: `NNNN-short-kebab-title.md` (starting at `0001`).
- Use [0000-template.md](./0000-template.md) with its YAML frontmatter (`id`, `title`, `status`, `date`, `deciders`, `supersedes`, `superseded_by`, `tags`) when drafting a new ADR.
- Valid `status` values: `current`, `deprecated`, `superseded` (any ADR committed to `main` is `current` by default).
- Do not silently rewrite decisions on `main`—create a new ADR with `supersedes: ADR-XXXX` and update the old ADR's `status: superseded` and `superseded_by: ADR-YYYY` so the project preserves its reasoning history.

## Index

| ID | Title | Status | Date |
| -- | ----- | ------ | ---- |
| — | *No ADRs recorded yet* | — | — |
