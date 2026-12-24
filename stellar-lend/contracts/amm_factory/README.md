# `stellarlend-amm-factory`

Soroban pool factory contract for the StellarLend AMM.

`AmmFactoryContract` deploys [`stellarlend-amm`](../amm) pool instances deterministically and maintains an on-chain registry indexed by canonical token pair so front-ends, indexers, and lending contracts can discover the unique pool for any `(token_a, token_b)` pair.

## Public Entry Points

| Entry Point | Description |
| :--- | :--- |
| `initialize(admin, pool_wasm_hash)` | One-shot initialization storing the factory `admin` and AMM pool `pool_wasm_hash`. Requires `admin` auth. |
| `create_pool(token_a, token_b, fee_bps) -> Address` | Deploys and initializes a new AMM pool for the canonical `(token_0, token_1)` pair. Rejects identical tokens and duplicate pairs. |
| `get_pool(token_a, token_b) -> Option<Address>` | Looks up the pool address for `(token_a, token_b)` in either argument order. |
| `pool_count() -> u32` | Returns the total number of pools deployed by the factory. |
| `pool_at(index) -> Option<Address>` | Returns the pool address at zero-based `index` for enumeration. |
| `set_pool_wasm_hash(new_wasm_hash)` | Admin-only update of the AMM pool WASM hash used for future `create_pool` calls. |
| `get_admin() -> Option<Address>` | Returns the configured factory administrator. |
| `get_pool_wasm_hash() -> Option<BytesN<32>>` | Returns the currently configured AMM pool WASM hash. |

## Design Notes

### Canonical Pair Addressing
Token pairs are sorted in ascending `Address` order (`token_0 < token_1`) before computing the 32-byte deployment salt (`sha256(xdr(token_0) || xdr(token_1))`) and before reading or writing `DataKey::Pool(token_0, token_1)`. Consequently, `(A, B)` and `(B, A)` always map to the same pool, and creating a duplicate pair returns `FactoryError::PoolExists`.

### Pool Admin Policy
When `create_pool` deploys a pool via `env.deployer().with_current_contract(salt).deploy_v2(wasm_hash, ())`, it immediately invokes the pool's `initialize(admin, token_0, token_1, fee_bps)` in the same call, passing **the factory contract itself** (`env.current_contract_address()`) as `admin`. This allows `create_pool` to remain permissionless while satisfying `AmmContract::initialize`'s `admin.require_auth()` check atomically.

## Error Codes

See [ERROR_CODES.md](./ERROR_CODES.md) for the complete table of `FactoryError` discriminants.

## Testing

```bash
cd stellar-lend && cargo test -p stellarlend-amm-factory
```
