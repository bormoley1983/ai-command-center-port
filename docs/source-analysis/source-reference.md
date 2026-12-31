# Source reference and provenance

- Original project: https://github.com/nvlab-pro/ai-command-center
- Source checkout / fork: https://github.com/bormoley1983/ai-command-center
- Port repository: https://github.com/bormoley1983/ai-command-center-port
- Reviewed source revision: [`91cad1c8f82579df35cc81f33a08ed49f6217dbd`](https://github.com/bormoley1983/ai-command-center/tree/91cad1c8f82579df35cc81f33a08ed49f6217dbd)
- Original license: Apache License 2.0; see [LICENSE](../../LICENSE). Retain source copyright, license and attribution notices in copied or adapted material. Check for additional notices when importing files or dependencies.

The [reference documentation](../reference/README.md) is a snapshot copied from the source checkout, including its working-tree documentation. Its claims describe the reviewed revision and proposed port; they need verification against source and compatibility tests. The snapshot includes a historical handoff whose machine-specific paths, counts, and status should not be treated as current port-repository state. The latest source checkout may differ from the reviewed revision.

## Updating the reference

Review upstream changes against the pinned revision before adopting them. Record the new revision, update the map and fixtures, and distinguish upstream behavior from port design. Do not move the pinned reference silently. The source is referenced by links rather than embedded as a submodule; no runtime or build depends on an adjacent checkout.

For local source browsing, clone the original beside this checkout. An optional read-only Git remote can be added with `git remote add source https://github.com/nvlab-pro/ai-command-center.git`; fetch it explicitly when needed. The `origin` remote must remain the port repository.
