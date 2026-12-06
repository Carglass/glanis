# Glanis Documentation

This directory holds the founding vision, product intent, and technical architecture decisions for **Glanis**.

## Structure

- [vision.md](./vision.md) — Founding mission, core principles, high-level topology, and long-term scope.
- [intent/](./intent/README.md) — **Product intent:** who uses Glanis, what clinic and patient workflows we support, product boundaries, and success criteria.
- [adr/](./adr/README.md) — **Technical decisions (ADRs):** architecture, data models, protocols, cryptography, persistence, and implementation trade-offs.

## Conventions

- **Product intent (`docs/intent/` and `vision.md`)** captures *why* we are building something, *what* users need to accomplish, and *what* product principles constrain it. It evolves as our product understanding matures and avoids prescribing low-level technical choices.
- **Technical decisions (`docs/adr/`)** capture *how* we build it and *why* we chose one technical approach over alternatives. Once committed to `main`, an ADR is immutable in spirit—changes are recorded by creating a new ADR that supersedes the previous one.
