# Lending Contract Fixture (In Sync)

## Contract Interface

### Core

| Function | Signature | Description |
|---|---|---|
| `initialize` | `(env, admin: Address)` | Initialize contract. |
| `deposit` / `withdraw` | `(env, user: Address, amount: i128)` | Deposit or withdraw collateral. |

### Error Reference

| Variant | Code | Description |
|---|---|---|
| `LendingError::InvalidAmount` | 1001 | Invalid amount. |

## 🔮 Planned Features

| Function | Description |
|---|---|
| `future_feature(env, user)` | Not yet implemented. |
| `data_*` functions | Wildcard placeholder. |
