# Bridge Events

All events emitted by `stellarlend-bridge` use versioned Soroban `#[contractevent]` structs, matching the pattern in `lending` and `amm`.

## Schema Version

```rust
pub const BRIDGE_EVENT_SCHEMA_VERSION: u32 = 1;
```

Every bridge event payload map includes `schema_version: u32` set to `BRIDGE_EVENT_SCHEMA_VERSION`. Increment this constant on breaking schema changes.

Note: In `#[contractevent]` encoding, fields marked `#[topic]` are placed in the event's topic tuple in declaration order and are **not** duplicated in the data map. All non-topic fields are encoded in a Soroban `Map<Symbol, Val>` keyed by the struct field name.

## Event Reference

| Event Struct | Entrypoint | Topics (in order) | Data Map Fields |
|---|---|---|---|
| `OutboundMessageEvent` | `next_outbound_nonce` | `("outbound", "nonce", dest: u32, nonce: u64)` | `schema_version: u32` |
| `OutboundSentEvent` | `send` | `("outbound", dest_chain: u32, nonce: u64)` | `schema_version: u32`, `sender: Address`, `recipient: Bytes`, `token: Address`, `amount: i128`, `message_hash: BytesN<32>` |
| `InboundMessageConsumedEvent` | `consume_inbound_message` | `("in_msg", "consumed", message_id: BytesN<32>, nonce: u64)` | `schema_version: u32`, `source: SourceDomain` |
| `ValidatorPausedEvent` | `pause_validator` | `("validator", "paused", validator: BytesN<32>, nonce: u64)` | `schema_version: u32` |
| `ValidatorUnpausedEvent` | `unpause_validator` | `("validator", "unpaused", validator: BytesN<32>, nonce: u64)` | `schema_version: u32` |
| `GuardianSetEvent` | `set_guardian` | `("grd_set", guardian: BytesN<32>)` | `schema_version: u32` |

## Migration from Legacy `env.events().publish` Tuples

| Event | Old Topic Tuple | Old Data Payload | New Topic Tuple | New Data Map |
|---|---|---|---|---|
| `OutboundMessageEvent` | `("outbound",)` | `OutboundMessageEvent { dest, nonce }` | `("outbound", "nonce", dest, nonce)` | `{ schema_version }` |
| `OutboundSentEvent` | `("outbound", dest_chain, nonce)` | `OutboundSentEvent { dest_chain, nonce, sender, recipient, token, amount, message_hash }` | `("outbound", dest_chain, nonce)` | `{ schema_version, sender, recipient, token, amount, message_hash }` |
| `InboundMessageConsumedEvent` | `("in_msg", "consumed")` | `InboundMessageConsumedEvent { message_id, source, nonce }` | `("in_msg", "consumed", message_id, nonce)` | `{ schema_version, source }` |
| `ValidatorPausedEvent` | `("validator", "paused")` | `(validator, nonce)` | `("validator", "paused", validator, nonce)` | `{ schema_version }` |
| `ValidatorUnpausedEvent` | `("validator", "unpaused")` | `(validator, nonce)` | `("validator", "unpaused", validator, nonce)` | `{ schema_version }` |
| `GuardianSetEvent` | `("grd_set",)` | `guardian` | `("grd_set", guardian)` | `{ schema_version }` |

### Notes for Indexers and Relayers

- `OutboundMessageEvent` now includes `"nonce"` as its second topic so it cannot collide on prefix with `OutboundSentEvent` (which has `dest_chain: u32` as its second topic).
- `OutboundSentEvent` keeps the exact topic tuple `("outbound", dest_chain, nonce)`. `dest_chain` and `nonce` are now read from topics rather than duplicated inside the data map.
- `InboundMessageConsumedEvent` promotes `message_id` and `nonce` to topics (`("in_msg", "consumed", message_id, nonce)`). Previous doc comments incorrectly wrote `"inbound_msg"`, while the contract always emitted `"in_msg"`.
- `ValidatorPausedEvent`, `ValidatorUnpausedEvent`, and `GuardianSetEvent` replace bare tuple/value payloads with named `#[contractevent]` structs carrying `schema_version` and indexed `#[topic]` keys.
- `set_guardian`'s `grd_set` call spanned two lines (`env.events()\n.publish(...)`) and was migrated alongside the five single-line calls so no deprecated `env.events().publish` calls remain in `stellar-lend/contracts/bridge/src/lib.rs`.
- All events are verified in `stellar-lend/contracts/bridge/src/events_test.rs` via `Event::to_xdr` comparison.
