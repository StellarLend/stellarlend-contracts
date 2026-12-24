# Dynamic AMM Fee Tiers (Design Note — Not Implemented)

> **Status: Not implemented.** Dynamic fee tiers were deferred as future work and are **not** part of the current AMM contract API. See [FEE_TIERS_DECISION.md](./FEE_TIERS_DECISION.md) for the rationale, current fee mechanism (`set_fee_bps` / `get_fee_bps`), and requirements for any future implementation.

## Proposed Concept

Reserve-based fee tiers would allow the AMM to scale swap fees down as pool reserves grow deeper, using `(min_reserve, fee_bps)` thresholds while preserving the constant-product invariant (`reserve_a * reserve_b`) and falling back to the default pool fee when no tiers are configured.

## Current Behavior

The AMM contract currently uses a single configurable basis-point fee managed via `set_fee_bps` and `get_fee_bps`.
