# AMM Factory Error Codes

This document maps the `FactoryError` discriminants in `stellarlend-amm-factory` to their causes. These codes are stable and should be used by callers to handle errors programmatically.

| Code | Error Variant | Cause |
| :--- | :--- | :--- |
| 1 | `AlreadyInitialized` | `initialize` was called on a factory that has already been initialized. |
| 2 | `NotInitialized` | `create_pool` or `set_pool_wasm_hash` was called before `initialize`. |
| 3 | `IdenticalTokens` | `token_a` and `token_b` are the same address; pools require two distinct tokens. |
| 4 | `PoolExists` | A pool for the canonical `(token_a, token_b)` pair has already been deployed. |
| 5 | `Overflow` | The pool counter would overflow `u32::MAX`. |
