# M1-3 — Multi-area board

**Depends on.** F1 sessions and F2 project/card storage. Live approval, answer and review projections depend on F3–F5. **Outcome.** The user can organize cards across multiple areas without modifying run or authorization state.

## Contract

- Reuse identity and the M0 default area. Extend the schema only where necessary for area ordering or card position. Backfill an area's default relationship only when missing. Preserve project/card IDs, run histories and terminal outcomes. Test a transactional upgrade and backup/restore with representative M0 data.
- Support creating areas, renaming and ordering areas, moving/reordering cards and filtering by project, area and visible status. Use project-scoped authorization, a stable sort and revision-aware mutations. Validate destination area and neighbor identity against the same project. Duplicate delivery returns the same movement. A stale position or revision returns a typed conflict with latest state, without moving a different card.
- Separate board stage/placement from the run lifecycle. Render queued, active, pending decisions, awaiting answer, review and terminal indicators from authoritative projections. Derive per-card and board pending counts from those same records. Moving a card preserves run, plan and approval IDs.
- Combine an authoritative snapshot with existing event/cursor behavior. Reject stale responses after switching project or card. Reload a snapshot when the cursor expires. Keep focus on the moved card, offer keyboard controls equivalent to pointer placement, and support narrow viewports with the same actions.

## Acceptance

- **M1-3.1** A seeded M0 project upgrades with its card order, run history and terminal results intact.
- **M1-3.2** Move and reorder a card during a pending approval. Its run, revision and decision remain valid, and restart preserves placement (M1-A04).
- **M1-3.3** Duplicate and stale moves remain deterministic. Cross-project destination IDs fail before mutation.
- **M1-3.4** Browser E2E confirms keyboard placement, focus restoration, correct counts and reconnect without stale active-project or card data.

**Handoff.** Include the upgrade fixture, API contract and browser recordings or screenshots. [F0 and source alignment](../alignment-and-roadmap.md)
