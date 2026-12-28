# Quorum Proof Bounds

`Bridge::rotate_validators` and `Bridge::consume_inbound_message` both verify a
quorum proof from the current validator set via the shared `Bridge::verify_quorum`
helper. Because the proof vector is supplied by an untrusted caller, its size
and signer contents must be bounded before any expensive signature verification
runs.

## Bound

`verify_quorum` rejects empty proof vectors (`BridgeError::EmptyProofs`) and any
proof vector with more entries than the current validator set has unique
validators (`BridgeError::ProofVectorTooLarge`):

```text
1 <= proofs.len() <= current_validator_set.len()
```

## Duplicate Signers

Each signer public key may appear at most once in the proof vector. Duplicate
proof entries are rejected with `BridgeError::DuplicateProofSigner` before any
signature verification runs.

## DoS Rationale

The early bound and duplicate checks keep worst-case proof processing
proportional to the current validator set (`O(current_validator_set_size)`)
across both validator rotation and inbound message consumption while enforcing
`floor(active_count * 2 / 3) + 1` active unpaused signatures (`InsufficientQuorum`)
and rejecting unknown signers (`SignerNotInValidatorSet`).
