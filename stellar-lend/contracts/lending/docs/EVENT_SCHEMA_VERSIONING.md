# Lending Event Schema Versioning

## Overview

The lending contract's versioned events carry a `schema_version` field so
indexers can decode them across contract upgrades. Schema versions are
contract-local; other StellarLend contracts maintain independent versions.

## Current Schema Version

**Lending contract: version 2**

Defined in `src/events.rs`:
```rust
pub const EVENT_SCHEMA_VERSION: u32 = 2;
```

Version 2 is the current lending event schema. The v1-to-v2 changes removed
embedded timestamps from the core deposit, withdraw, borrow, repay, and
flash-loan events, and promoted key addresses (such as user, initiator,
receiver, payer, and asset) to indexed topics. Cross-asset operation events
also carry the v2 schema version and indexed user/asset topics. See the
[repository event schema guide](../../../../docs/EVENT_SCHEMA_VERSIONING.md)
for the versioned event inventory and topic details.

## Event Schema Design Principles

### 1. **Versioned Events Carry Their Schema Version**

Versioned event structs include `schema_version: u32`:

```rust
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DepositEvent {
    pub schema_version: u32,
    pub user: Address,
    pub amount: i128,
    pub new_balance: i128,
}
```

### 2. **Version Emitted at Initialization**

Contract emits `SchemaVersionEvent` once during initialization:

```rust
pub fn emit_schema_version(env: &Env) {
    let event = SchemaVersionEvent {
        schema_version: EVENT_SCHEMA_VERSION,
        timestamp: env.ledger().timestamp(),
    };
    env.events().publish((Symbol::new(env, "SchemaVersionEvent"),), event);
}
```

### 3. **Immutability of Published Schemas**

Once a schema version is deployed to mainnet:
- Field names, types, and order are **IMMUTABLE**
- Cannot remove fields
- Cannot change field semantics
- Can only ADD new events or EXTEND existing events in new versions

### 4. **Backward Compatibility Requirement**

Indexers MUST:
- Parse events based on `schema_version` field
- Support all historical schema versions
- Gracefully handle unknown future versions

## Version 2 Event Changes

| Event group | v1 → v2 change |
|---|---|
| Deposit, withdraw, borrow, and repay | Removed the payload timestamp and indexed the user address as a topic. |
| Flash loan and flash-loan repayment | Removed the payload timestamp and indexed the initiator/receiver/asset or payer/asset as topics. |
| Cross-asset operations | Added versioned events with indexed user and asset topics. |
| Liquidation | Indexed the liquidator and borrower; cross-asset liquidation also indexes debt and collateral assets. |

The current event names, topics, and payload details are listed in the
[repository event schema guide](../../../../docs/EVENT_SCHEMA_VERSIONING.md).

## Schema Evolution Strategy

### When to Increment Version

Increment `EVENT_SCHEMA_VERSION` when:
1. **Adding fields** to existing event (breaking change for strict parsers)
2. **Changing field semantics** (e.g., changing units from wei to gwei)
3. **Removing fields** (not recommended - deprecated fields should remain with zero/null values)
4. **Reordering fields** (breaks position-based parsers)

### How to Add a New Event (Non-Breaking)

Adding a completely new event type does NOT require version increment:

```rust
// Add a new event without changing existing event payloads
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewFeatureEvent {
    pub schema_version: u32,  // Use the current contract-local version
    pub feature_data: i128,
}
```

Rationale: Indexers can safely ignore unknown event types. Only changes to EXISTING event schemas require versioning.

### How to Make a Breaking Change

When changing an existing event's fields, semantics, or topics, update the
contract-local `EVENT_SCHEMA_VERSION`, event definitions, emitters, tests, and
this documentation together. Preserve support for historical schemas in
indexers; do not assume a v2 payload has the v1 shape.

## Indexer Integration Guide

### Parsing Events by Version

**Recommended Pattern:**

if event.schema_version == 2 {
    // Decode using the v2 event shape and topic layout.
} else {
    // Route historical or unknown versions to the matching parser/fallback.
}
```

### Querying Schema Version

Indexers should:
1. On contract discovery, fetch `SchemaVersionEvent` from initialization
2. Store active schema version in indexer database
3. Use version to determine parsing logic for all subsequent events

**Example Query:**
```sql
-- Indexer DB schema
CREATE TABLE contract_metadata (
    contract_address TEXT PRIMARY KEY,
    schema_version INTEGER NOT NULL,
    initialized_at TIMESTAMP NOT NULL
);

-- On SchemaVersionEvent:
INSERT INTO contract_metadata (contract_address, schema_version, initialized_at)
VALUES ('GCXXX...', 2, '2024-01-01 00:00:00');
```

### Handling Missing Fields (Forward Compatibility)

If indexer encounters newer schema version with additional fields:

**Option 1: Parse Common Fields**
```rust
// Extract only fields that exist in your version
let user = event.get("user")?;
let amount = event.get("amount")?;
// Ignore unknown fields
```

**Option 2: Skip Event**
```rust
if event.schema_version > SUPPORTED_VERSION {
    warn!("Skipping event with unsupported version {}", event.schema_version);
    return Ok(());
}
```

### Reconstructing Transaction History

For complete audit trail, indexers should correlate events by:

1. **Ledger Sequence + Transaction Hash** (Stellar-level)
2. **Event Topics** (for the indexed user, asset, or operation participants)

## Version Migration History

The lending contract's schema evolved from version 1 to version 2. Version 2
removed payload timestamps from core operation events and moved key entity
addresses into indexed topics; it also introduced versioned cross-asset
operation events. The current event and topic inventory is maintained in the
[repository event schema guide](../../../../docs/EVENT_SCHEMA_VERSIONING.md).

Schema versions belong to each contract independently. Indexers should retain
decoders for historical events and dispatch using the contract address,
event name, schema version, and topics.

## Testing Strategy

### Unit Tests

```rust
#[test]
fn test_event_includes_schema_version() {
    let env = Env::default();
    let user = Address::generate(&env);
    
    emit_deposit(&env, &user, 1000, 1000);
    
    let events = env.events().all();
    let deposit_event: DepositEvent = events.get(0).unwrap().try_into().unwrap();
    
    assert_eq!(deposit_event.schema_version, EVENT_SCHEMA_VERSION);
}

#[test]
fn test_schema_version_event_emitted_at_init() {
    let env = Env::default();
    
    emit_schema_version(&env);
    
    let events = env.events().all();
    let schema_event: SchemaVersionEvent = events.get(0).unwrap().try_into().unwrap();
    
    assert_eq!(schema_event.schema_version, EVENT_SCHEMA_VERSION);
}
```

### Integration Tests

```rust
#[test]
fn test_indexer_can_parse_all_event_versions() {
    // Historical v1 and current v2 events require their respective decoders.
    let historical_event = create_historical_event();
    let current_event = create_current_event();
    
    assert!(parse_event_by_version(historical_event).is_ok());
    assert!(parse_event_by_version(current_event).is_ok());
}
```

### Compatibility Tests

```rust
#[test]
fn test_old_indexer_handles_new_schema_gracefully() {
    // An indexer built for an older schema encounters a v2 event.
    let current_event = CurrentDepositEvent { /* ... */ };
    
    // Should either:
    // 1. Parse common fields successfully, OR
    // 2. Skip event with warning (not crash)
    
    let result = parse_deposit_event(current_event);
    assert!(result.is_ok() || result.is_err_with_warning());
}
```

## Emergency Schema Hotfix Process

If critical bug found in deployed event schema:

**Option 1: Add Correction Event**
```rust
// Bug: DepositEvent.amount is in wrong units
// Fix: Emit correction event
#[contracttype]
pub struct DepositCorrectionEvent {
    pub schema_version: u32,
    pub original_event_id: BytesN<32>,
    pub corrected_amount: i128,
}
```

**Option 2: Rapid Version Increment**
```rust
// Increment the contract-local version for a breaking schema correction.
pub const EVENT_SCHEMA_VERSION: u32 = 3;
```

**Option 3: Off-Chain Indexer Patching**
```rust
// If event is parseable but semantically wrong,
// apply transformation in indexer:
if schema_version == 2 && event_name == "DepositEvent" {
    amount = event.amount * CORRECTION_FACTOR;
}
```

## References

- Stellar Event Documentation: https://developers.stellar.org/docs/smart-contracts/guides/events
- Soroban SDK Event Types: https://docs.rs/soroban-sdk/latest/soroban_sdk/events/
- Contract Events Best Practices: https://soroban.stellar.org/docs/fundamentals-and-concepts/events

## Changelog

### Version 1
- Initial lending event schema. Retain v1 decoders for historical events.

### Version 2 (Current)
- Removed payload timestamps from core deposit, withdraw, borrow, repay, and
  flash-loan events.
- Promoted key addresses to indexed topics and added versioned cross-asset
  operation events.
- See [Version 2 Event Changes](#version-2-event-changes) and the
  [repository event schema guide](../../../../docs/EVENT_SCHEMA_VERSIONING.md)
  for details.

## Summary

✅ **Versioned events carry `schema_version` for safe decoding**
✅ **`SchemaVersionEvent` emitted at initialization**
✅ **Lending contract's current schema version is 2**
✅ **Indexers have clear integration guide**  
✅ **Migration path defined for future versions**  
✅ **Emergency hotfix process documented**  

**Indexer developers:** Reference this document when building event parsers. Always check `schema_version` before parsing event data.

**Protocol developers:** Follow schema evolution process when adding new fields. Never modify existing event structures after mainnet deployment.
