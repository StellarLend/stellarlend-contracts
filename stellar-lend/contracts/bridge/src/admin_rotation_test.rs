use super::*;
use soroban_sdk::{
    events::Event,
    testutils::{Address as _, Events, Ledger, MockAuth, MockAuthInvoke},
    IntoVal, Val,
};

struct Fixture {
    env: Env,
    id: Address,
    admin: Address,
    next: Address,
}
impl Fixture {
    fn client(&self) -> BridgeClient<'_> {
        BridgeClient::new(&self.env, &self.id)
    }
    fn auth(&self, signer: &Address, name: &str, args: Vec<Val>) {
        self.env.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &self.id,
                fn_name: name,
                args,
                sub_invokes: &[],
            },
        }]);
    }
    fn propose(&self) {
        self.auth(
            &self.admin,
            "propose_admin",
            (&self.admin, &self.next).into_val(&self.env),
        );
        self.client().propose_admin(&self.admin, &self.next);
    }
    fn accept(&self) {
        self.auth(
            &self.next,
            "accept_admin",
            (&self.next,).into_val(&self.env),
        );
        self.client().accept_admin(&self.next);
    }
}
fn setup() -> Fixture {
    let env = Env::default();
    env.ledger().set_timestamp(1000);
    let id = env.register(Bridge, ());
    let admin = Address::generate(&env);
    let next = Address::generate(&env);
    let f = Fixture {
        env,
        id,
        admin,
        next,
    };
    let validators = soroban_sdk::vec![&f.env, BytesN::from_array(&f.env, &[1; 32])];
    let bridge = Bytes::from_slice(&f.env, b"admin-rotation-test");
    f.auth(
        &f.admin,
        "initialize",
        (&f.admin, &validators, &bridge).into_val(&f.env),
    );
    f.client().initialize(&f.admin, &validators, &bridge);
    f
}
fn assert_event(f: &Fixture, expected: &impl Event) {
    let expected = soroban_sdk::vec![
        &f.env,
        (f.id.clone(), expected.topics(&f.env), expected.data(&f.env))
    ];
    assert_eq!(f.env.events().all(), expected);
}

#[test]
fn propose_accept_rotates_admin() {
    let f = setup();
    assert_eq!(f.client().get_pending_admin(), None);
    f.propose();
    assert_event(
        &f,
        &AdminProposedEvent {
            current_admin: f.admin.clone(),
            pending_admin: f.next.clone(),
            expires_at: 1000 + ADMIN_PROPOSAL_TTL_SECS,
        },
    );
    assert_eq!(f.client().get_admin(), Some(f.admin.clone()));
    assert_eq!(
        f.client().get_pending_admin(),
        Some((f.next.clone(), 1000 + ADMIN_PROPOSAL_TTL_SECS))
    );
    f.accept();
    assert_event(
        &f,
        &AdminAcceptedEvent {
            old_admin: f.admin.clone(),
            new_admin: f.next.clone(),
        },
    );
    assert_eq!(f.client().get_admin(), Some(f.next.clone()));
    assert_eq!(f.client().get_pending_admin(), None);
    assert_eq!(f.client().active_validator_count(), 1);
    assert_eq!(f.client().get_epoch(), 0);
}

#[test]
fn non_admin_cannot_propose_or_cancel() {
    let f = setup();
    f.auth(
        &f.next,
        "propose_admin",
        (&f.next, &f.admin).into_val(&f.env),
    );
    assert_eq!(
        f.client().try_propose_admin(&f.next, &f.admin),
        Err(Ok(BridgeError::NotAdmin))
    );
    f.propose();
    f.auth(
        &f.next,
        "cancel_admin_proposal",
        (&f.next,).into_val(&f.env),
    );
    assert_eq!(
        f.client().try_cancel_admin_proposal(&f.next),
        Err(Ok(BridgeError::NotAdmin))
    );
    assert_eq!(f.client().get_pending_admin().unwrap().0, f.next);
}

#[test]
fn stranger_cannot_accept() {
    let f = setup();
    f.propose();
    let stranger = Address::generate(&f.env);
    f.auth(&stranger, "accept_admin", (&stranger,).into_val(&f.env));
    assert_eq!(
        f.client().try_accept_admin(&stranger),
        Err(Ok(BridgeError::NotPendingAdmin))
    );
    // Naming the pending account does not substitute for its signature.
    f.auth(&stranger, "accept_admin", (&f.next,).into_val(&f.env));
    assert!(f.client().try_accept_admin(&f.next).is_err());
    assert_eq!(f.client().get_admin(), Some(f.admin.clone()));
    assert_eq!(f.client().get_pending_admin().unwrap().0, f.next);
}

#[test]
fn missing_admin_signature_cannot_propose_or_cancel() {
    let f = setup();
    f.env.mock_auths(&[]);
    assert!(f.client().try_propose_admin(&f.admin, &f.next).is_err());
    f.propose();
    f.env.mock_auths(&[]);
    assert!(f.client().try_cancel_admin_proposal(&f.admin).is_err());
    assert_eq!(f.client().get_pending_admin().unwrap().0, f.next);
}

#[test]
fn expired_proposal_rejected() {
    for offset in [0, 1] {
        let f = setup();
        f.propose();
        f.env
            .ledger()
            .set_timestamp(1000 + ADMIN_PROPOSAL_TTL_SECS + offset);
        f.auth(&f.next, "accept_admin", (&f.next,).into_val(&f.env));
        assert_eq!(
            f.client().try_accept_admin(&f.next),
            Err(Ok(BridgeError::AdminProposalExpired))
        );
        assert_eq!(f.client().get_admin(), Some(f.admin.clone()));
        assert!(f.client().get_pending_admin().is_some());
        f.auth(
            &f.admin,
            "cancel_admin_proposal",
            (&f.admin,).into_val(&f.env),
        );
        f.client().cancel_admin_proposal(&f.admin);
        assert_eq!(f.client().get_pending_admin(), None);
    }
}

#[test]
fn acceptance_just_before_expiry_succeeds() {
    let f = setup();
    f.propose();
    f.env
        .ledger()
        .set_timestamp(1000 + ADMIN_PROPOSAL_TTL_SECS - 1);
    f.accept();
    assert_eq!(f.client().get_admin(), Some(f.next));
}

#[test]
fn cancellation_emits_event_and_prevents_acceptance() {
    let f = setup();
    f.propose();
    f.auth(
        &f.admin,
        "cancel_admin_proposal",
        (&f.admin,).into_val(&f.env),
    );
    f.client().cancel_admin_proposal(&f.admin);
    assert_event(
        &f,
        &AdminProposalCancelledEvent {
            admin: f.admin.clone(),
            pending_admin: f.next.clone(),
        },
    );
    assert_eq!(f.client().get_pending_admin(), None);
    f.auth(&f.next, "accept_admin", (&f.next,).into_val(&f.env));
    assert_eq!(
        f.client().try_accept_admin(&f.next),
        Err(Ok(BridgeError::NoPendingAdmin))
    );
    f.auth(
        &f.admin,
        "cancel_admin_proposal",
        (&f.admin,).into_val(&f.env),
    );
    assert_eq!(
        f.client().try_cancel_admin_proposal(&f.admin),
        Err(Ok(BridgeError::NoPendingAdmin))
    );
}

#[test]
fn old_admin_cannot_register_source_after_rotation() {
    let f = setup();
    f.propose();
    f.accept();
    let source = SourceDomain {
        chain_id: 1,
        network_passphrase: Bytes::from_slice(&f.env, b"testnet"),
        contract_id: Bytes::from_slice(&f.env, b"source"),
    };
    f.auth(
        &f.admin,
        "register_source_domain",
        (&f.admin, &source).into_val(&f.env),
    );
    assert_eq!(
        f.client().try_register_source_domain(&f.admin, &source),
        Err(Ok(BridgeError::NotAdmin))
    );
    f.auth(
        &f.next,
        "register_source_domain",
        (&f.next, &source).into_val(&f.env),
    );
    f.client().register_source_domain(&f.next, &source);
    assert!(f.client().is_source_registered(&source));
    f.auth(
        &f.admin,
        "cancel_admin_proposal",
        (&f.admin,).into_val(&f.env),
    );
    assert_eq!(
        f.client().try_cancel_admin_proposal(&f.admin),
        Err(Ok(BridgeError::NotAdmin))
    );
}

#[test]
fn invalid_or_overflowing_proposal_preserves_existing_pending() {
    let f = setup();
    f.propose();
    for invalid in [&f.admin, &f.id] {
        f.auth(
            &f.admin,
            "propose_admin",
            (&f.admin, invalid).into_val(&f.env),
        );
        assert_eq!(
            f.client().try_propose_admin(&f.admin, invalid),
            Err(Ok(BridgeError::InvalidAdminProposal))
        );
    }
    f.env
        .ledger()
        .set_timestamp(u64::MAX - ADMIN_PROPOSAL_TTL_SECS + 1);
    f.auth(
        &f.admin,
        "propose_admin",
        (&f.admin, &f.next).into_val(&f.env),
    );
    assert_eq!(
        f.client().try_propose_admin(&f.admin, &f.next),
        Err(Ok(BridgeError::InvalidAdminProposal))
    );
    assert_eq!(
        f.client().get_pending_admin(),
        Some((f.next.clone(), 1000 + ADMIN_PROPOSAL_TTL_SECS))
    );
}

#[test]
fn replacement_invalidates_former_pending_address() {
    let f = setup();
    f.propose();
    let replacement = Address::generate(&f.env);
    f.auth(
        &f.admin,
        "propose_admin",
        (&f.admin, &replacement).into_val(&f.env),
    );
    f.client().propose_admin(&f.admin, &replacement);
    f.auth(&f.next, "accept_admin", (&f.next,).into_val(&f.env));
    assert_eq!(
        f.client().try_accept_admin(&f.next),
        Err(Ok(BridgeError::NotPendingAdmin))
    );
    assert_eq!(f.client().get_pending_admin().unwrap().0, replacement);
}
