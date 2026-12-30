# Glanis Documentation

The [agent quick start](../AGENTS.md) covers setup and verification.

## Structure

- [vision.md](./vision.md) — Founding mission, core principles, high-level topology, and long-term scope.
- [intent/](./intent/README.md) — **Product intent:** who uses Glanis, what clinic and patient workflows we support, product boundaries, and success criteria.
- [roadmap.md](./roadmap.md) — Feature delivery order, the synthetic practice and live pilot criteria.
- [deployment.md](./deployment.md) — Operating the Provider Node in production.

## Conventions

- **Product intent (`docs/intent/` and `vision.md`)** captures *why* we are building something, *what* users need to accomplish, and *what* product principles constrain it. It evolves as our product understanding matures and avoids prescribing low-level technical choices.
- Intent documents describe work **before** it is implemented. Technical decisions are not recorded in separate documents: they live in the code, its comments, and the pull requests that change it.
