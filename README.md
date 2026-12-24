# StellarLend Smart Contracts

[![CI](https://github.com/StellarLend/stellarlend-contracts/actions/workflows/ci-cd.yml/badge.svg)](https://github.com/StellarLend/stellarlend-contracts/actions) ![Network: Stellar testnet](https://img.shields.io/badge/network-stellar%20testnet-blue)

**Live on Stellar testnet:** lending contract [`CC4A6A46O2KQA7KEMOFK3TQ4YRSLCJ4ZP26SQWXIKNF4DTEX3BOL2HF6`](https://stellar.expert/explorer/testnet/contract/CC4A6A46O2KQA7KEMOFK3TQ4YRSLCJ4ZP26SQWXIKNF4DTEX3BOL2HF6) ([all deployments](DEPLOYMENTS.md)) | [Architecture, function reference, deploy guide](docs/LENDING_CONTRACT.md)

Verified on-chain: initialize, deposit, borrow, repay, withdraw (see [DEPLOYMENTS.md](DEPLOYMENTS.md)).

## Overview

StellarLend is a decentralized finance (DeFi) lending protocol built on the Stellar blockchain using Soroban smart contracts. The protocol enables users to deposit collateral, borrow assets, accrue interest, and participate in a secure, transparent, and risk-managed lending market. Designed for DeFi developers, protocol integrators, and users seeking a robust lending solution on Stellar, StellarLend provides comprehensive features including cross-asset support, flash loans, AMM integration, governance mechanisms, and advanced risk management tools.

The protocol is built with production-grade security in mind, featuring social recovery, multisig governance, upgrade mechanisms, and comprehensive monitoring and analytics. Whether you're building a DeFi application, integrating lending capabilities, or contributing to the protocol's development, StellarLend offers a complete, auditable, and extensible foundation for decentralized lending on Stellar.

---

## Features

- **Collateralized Lending**: Users can deposit collateral and borrow against it with support for multiple asset types
- **Dynamic Interest Rate Model**: Interest rates adjust based on protocol utilization with configurable parameters
- **Oracle Integration**: Real-time price feeds with validation, fallback mechanisms, and caching
- **Risk Management**: Admin-configurable risk parameters, pause switches, and advanced liquidation logic
- **Partial Liquidation**: Supports close factor and liquidation incentive for liquidators
- **Cross-Asset Operations**: Multi-asset collateral and borrowing with unified position tracking
- **Flash Loans**: Configurable flash loan functionality with fee management
- **AMM Integration**: Built-in hooks for automated market maker (AMM) swaps and liquidity operations
- **Cross-Chain Bridge**: Interface for cross-chain asset transfers with fee management
- **Governance**: Multisig support for critical parameter changes
- **Social Recovery**: Guardian-based recovery mechanisms for enhanced security
- **Upgrade System**: Propose, approve, execute, and rollback contract upgrades
- **Analytics & Monitoring**: Comprehensive protocol and user analytics with activity feeds
- **Comprehensive Event Logging**: Emits events for all major protocol actions

---

## Getting Started

### Prerequisites

Before you begin, ensure you have the following installed:

- **Rust** (latest stable version) - [Install Rust](https://www.rust-lang.org/tools/install)
- **Cargo** (comes with Rust) - [Cargo Documentation](https://doc.rust-lang.org/cargo/getting-started/installation.html)
- **Soroban CLI** - [Install Soroban CLI](https://soroban.stellar.org/docs/getting-started/installation)
- **Stellar CLI** (optional, for advanced operations) - [Stellar Developer Tools](https://developers.stellar.org/docs/tools/developer-tools)

#### Installing Rust Components

After installing Rust, add the required components:

```bash
# Add Rust formatting and linting tools
rustup component add rustfmt clippy

# Add WebAssembly target for Soroban contracts
rustup target add wasm32-unknown-unknown
```

#### Installing Soroban CLI

```bash
# macOS (using Homebrew)
brew install stellar-cli

# Or using cargo
cargo install --locked soroban-cli
```

### Installation

1. **Clone the repository**:
   ```bash
   git clone <repo-url>
   cd stellarlend-contracts
   ```

2. **Navigate to the contract directory**:
   ```bash
   cd stellar-lend/contracts/lending
   ```

3. **Verify your setup**:
   ```bash
   # Check Rust version
   rustc --version
   
   # Check Cargo version
   cargo --version
   
   # Check Soroban CLI
   stellar --version
   ```

### Environment Setup

No environment variables are required for local development and testing. The contract uses Soroban's built-in test utilities for development.

For deployment to networks, you may need:
- Network RPC endpoint (for testnet/mainnet)
- Admin account keypair
- Oracle contract addresses (if using external oracles)

### Building

Build the contract using the Soroban CLI:

```bash
# From stellar-lend/contracts/lending/
stellar contract build

# Or using Cargo directly
cargo build --target wasm32-unknown-unknown --release

# Or using the Makefile
make build
```

The compiled WASM file will be located at:
```
target/wasm32-unknown-unknown/release/stellarlend_lending.wasm
```

### Testing

Run the test suite:

```bash
# From stellar-lend/contracts/lending/
cargo test

# Run with verbose output
cargo test -- --nocapture

# Run specific test
cargo test test_function_name

# Or using the Makefile
make test
```

### Running Local CI Checks

To reproduce CI checks locally before pushing:

```bash
# From project root
chmod +x local-ci.sh
./local-ci.sh
```

This script runs:
- Format checking (`cargo fmt`)
- Linting (`cargo clippy`)
- Contract building and optimization
- Unit tests
- Security audit (`cargo audit`)
- Documentation generation

### Network Deployment

#### Deploy to Testnet

```bash
# Build the contract
stellar contract build

# Deploy to testnet (requires testnet account)
stellar contract deploy \
  --wasm target/wasm32-unknown-unknown/release/stellarlend_lending.wasm \
  --network testnet \
  --source <your-testnet-keypair>

# Initialize the contract
stellar contract invoke \
  --id <contract-id> \
  --network testnet \
  --source <admin-keypair> \
  -- initialize \
  --admin <admin-address>
```

#### Deploy to Mainnet

```bash
# Build and optimize
stellar contract build
stellar contract optimize \
  --wasm target/wasm32-unknown-unknown/release/stellarlend_lending.wasm

# Deploy (use optimized WASM)
stellar contract deploy \
  --wasm target/wasm32-unknown-unknown/release/stellarlend_lending-optimized.wasm \
  --network mainnet \
  --source <your-mainnet-keypair>
```

**⚠️ Security Note**: Always audit and test thoroughly before deploying to mainnet. Use multisig for admin operations in production.

---

## Repository Structure

```
stellarlend-contracts/
├── README.md                 # This file
├── local-ci.sh               # Local CI reproduction script
├── docs/                     # Protocol documentation
│   ├── README.md            # Detailed protocol documentation
│   └── examples/            # Example JSON reports
│       ├── protocol_report.json
│       └── user_report.json
└── stellar-lend/            # Main contract workspace
    ├── Cargo.toml           # Workspace configuration
    └── contracts/
        └── lending/         # Canonical StellarLend contract (79 .rs files)
            ├── Cargo.toml
            ├── Makefile     # Build/test shortcuts
            ├── README.md    # Contract-specific docs
            └── src/
                ├── lib.rs, debt.rs, cross_asset.rs, rate_model.rs,
                ├── math.rs, events.rs, upgrade.rs,
                ├── rounding_strategy.rs,
                └── 71 test/*_test.rs files
```

---

## Contract Modules

The canonical contract lives at `stellar-lend/contracts/lending/`. Its module layout:

### `lending` (`stellar-lend/contracts/lending/src/`) — the canonical contract

Core lending logic (deposit, withdraw, borrow, repay, liquidation, pausing, oracle price
handling, cross-asset positions, etc.) lives directly in `lib.rs` as `#[contractimpl]`
functions on `LendingContract` — there are no separate `deposit.rs`/`borrow.rs`/`repay.rs`/
`withdraw.rs`/`liquidate.rs`/`oracle.rs`/`governance.rs`/`amm.rs`/`flash_loan.rs`/`analytics.rs`
files in this crate. The supporting modules that do exist are:

- **`debt.rs`**: Debt position accounting and interest accrual (global borrow-index model plus legacy elapsed-time accrual).
- **`cross_asset.rs`**: Multi-asset collateral/debt storage helpers and cross-asset health-factor computation.
- **`rate_model.rs`**: Kink-model interest rate curve, plus rate smoothing/hysteresis.
- **`rounding_strategy.rs`**: Configurable-rounding interest calculator used by `debt.rs`.
- **`math.rs`**: Shared checked-arithmetic helpers.
- **`events.rs`**: Versioned event structs/emitters for deposit/withdraw/borrow/repay/liquidate.
- **`upgrade.rs`**: Self-contained timelocked multisig upgrade governance (propose/approve/execute).

See the contract's own [README](stellar-lend/contracts/lending/README.md) for the full, accurate interface.

---

## Key Entrypoints

### Core Operations

| Function                      | Description                                      |
|-------------------------------|--------------------------------------------------|
| `initialize`                  | Initialize contract and set admin                 |
| `deposit`                     | Deposit collateral to the protocol                |
| `borrow`                      | Borrow assets against collateral                  |
| `repay`                       | Repay borrowed assets                            |
| `withdraw`                    | Withdraw collateral                              |
| `liquidate`                   | Liquidate undercollateralized positions          |

### Oracle, Admin, and Emergency Controls

| Function                      | Description                                      |
|-------------------------------|--------------------------------------------------|
| `get_admin`                   | Read current admin                               |
| `propose_admin`               | Propose admin handoff                            |
| `accept_admin`                | Accept pending admin role                        |
| `set_guardian`                | Configure shutdown guardian                      |
| `get_guardian`                | Read shutdown guardian                           |
| `set_emergency_state`         | Set protocol emergency state                     |
| `set_min_borrow`              | Configure minimum borrow amount                  |
| `get_min_borrow`              | Read minimum borrow amount                       |
| `set_debt_ceiling`            | Configure debt ceiling                           |
| `set_flash_fee`               | Configure flash loan fee                         |
| `set_oracle_pubkey`           | Configure signed price oracle public key         |
| `get_oracle_pubkey`           | Read oracle public key                           |
| `set_price`                   | Store a signed oracle price update               |
| `get_price_record`            | Read stored oracle price                         |

### Upgrade Governance

| Function | Description |
|---|---|
| `upgrade_cancel` | Cancel a pending upgrade proposal (admin only) |
| `is_upgrade_proposal_cancelled` | Check whether a proposal was cancelled |
| `get_upgrade_approval_binding` | Read a proposal approval's domain-separated binding hash |
| `get_upgrade_proposal_signer_hash` | Read the approver-set fingerprint captured by a proposal |
| `get_upgrade_approver_set_hash` | Read the current upgrade approver-set fingerprint |

### Flash Loans

| Function                      | Description                                      |
|-------------------------------|--------------------------------------------------|
| `flash_loan`                  | Issue a callback-based flash loan                |
| `repay_flash_loan`            | Repay flash-loan funds to treasury storage       |

### Query Functions

| Function                      | Description                                      |
|-------------------------------|--------------------------------------------------|
| `get_position`                | Query user position (collateral, debt, ratio)    |
| `get_debt_position`           | Query raw debt principal and last update time    |
| `get_health_factor`           | Query current health factor                      |
| `get_protocol_metrics`        | Query aggregate debt, supply, utilization, ledger |
| `get_rate_model_diagnostics`   | Query real-time rate-model utilization, target/applied rates, latency |

### Upgrade System

| Function                            | Description                                                         |
|-------------------------------------|---------------------------------------------------------------------|
| `upgrade_init`                      | Initialise upgrade governance with approver set and required count  |
| `upgrade_propose`                   | Propose a new WASM hash upgrade with a timelocked ETA (admin-only)  |
| `upgrade_approve`                   | Record an approver's signature on a pending proposal                |
| `upgrade_cancel`                    | Cancel a pending upgrade proposal before execution (admin-only)     |
| `upgrade_execute`                   | Execute an approved upgrade after the timelock elapses              |
| `upgrade_set_required_approvals`    | Change the minimum approval count (admin-only)                      |
| `upgrade_add_approver`              | Add an address to the upgrade approver set (admin-only)             |
| `upgrade_remove_approver`           | Remove an address from the upgrade approver set (admin-only)        |
| `upgrade_status`                    | Query the state and approval count of a proposal                    |
| `current_version`                   | Read the currently deployed contract version number                 |
| `current_wasm_hash`                 | Read the SHA-256 hash of the currently deployed WASM                |
| `get_required_approvals`            | Read the minimum approvals needed to execute an upgrade             |
| `get_upgrade_approvers`             | List all current upgrade approver addresses                         |
| `get_proposal_approvals`            | List addresses that have approved a specific proposal               |
| `is_upgrade_proposal_cancelled`     | Check whether a proposal has been cancelled                         |
| `get_upgrade_approval_binding`      | Read the binding (WASM hash commitment) an approver signed          |
| `get_upgrade_approver_set_hash`     | Read the fingerprint of the live approver set                       |
| `get_upgrade_proposal_signer_hash`  | Read the approver-set fingerprint captured when a proposal was created |
| `get_min_upgrade_delay_ledgers`     | Read the minimum timelock delay in ledgers                          |

### Upgrade Administration

| Function                      | Description                                      |
|-------------------------------|--------------------------------------------------|
| `upgrade_cancel`              | Cancel a pending upgrade proposal (admin-only)   |
| `is_upgrade_proposal_cancelled` | Query whether a proposal is in the `Cancelled` terminal state |
| `get_upgrade_approval_binding` | Query the stored per-approver approval binding hash for a proposal |
| `get_upgrade_proposal_signer_hash` | Query the approver-set fingerprint captured at proposal creation |
| `get_upgrade_approver_set_hash` | Query the fingerprint of the live upgrade approver set |

For exact signatures and planned-but-not-shipping names, see
[docs/interface_quick_reference.md](docs/interface_quick_reference.md).

---

## Documentation

- **[Developer Glossary](docs/glossary.md)**: Key protocol terms, numeric scales (BPS, Health Factor), and common pitfalls for integrators
- **[Protocol Documentation](docs/README.md)**: Comprehensive protocol documentation including modules, admin operations, monitoring, analytics, and upgrade procedures
- **[Release Checklist](docs/release_checklist.md)**: Required tests, invariant coverage, upgrade safety, security notes template, and CI gates for every contract PR
- **[Upgrade Authorization](docs/UPGRADE_AUTHORIZATION.md)**: Strict upgrade authorization boundaries, key rotation workflow, and security assumptions
- **[Storage Layout and Migration](docs/storage.md)**: Detailed documentation of the contract's persistent storage structure, keys, types, and upgrade/migration strategies
- **[Cross-Asset Rules](docs/CROSS_ASSET_RULES.md)**: Borrowing/repay rules, view guarantees (G-1..G-10), and invariants for multi-asset positions
- **[Repay Semantics](stellar-lend/docs/REPAY_SEMANTICS.md)**: Both repay paths (single-asset vs cross-asset), overpay behaviour, interest ordering, and dust prevention
- **[Contract README](stellar-lend/contracts/lending/README.md)**: Contract-specific documentation and entrypoint reference
- **[CI/CD Overview](docs/CI_OVERVIEW.md)**: Continuous integration setup and local reproduction guide
- **[Example Reports](docs/examples/)**: Example JSON outputs for protocol and user analytics

---

## Contributing

We welcome contributions! Please read [CONTRIBUTING.md](CONTRIBUTING.md) for test commands, local CI usage, testing rules, and pull request guidelines. Here's a quick overview to get started:

### Development Workflow

1. **Fork the repository** and clone your fork
2. **Create a branch** for your feature or fix:
   ```bash
   git checkout -b feature/your-feature-name
   ```
3. **Make your changes** following the code style:
   - Run `cargo fmt` to format your code
   - Run `cargo clippy` to check for linting issues
   - Write tests for new functionality
4. **Run local CI checks**:
   ```bash
   ./local-ci.sh
   ```
5. **Commit your changes** with clear, descriptive commit messages
6. **Push to your fork** and open a pull request

### Code Style

- Follow Rust standard formatting (`cargo fmt`)
- Address all Clippy warnings (`cargo clippy`)
- Write unit tests for new functionality
- Add documentation comments for public functions
- Keep functions focused and modular

### Pull Request Guidelines

- **For bug fixes**: Include a description of the bug and how your fix addresses it
- **For new features**: Describe the feature, its use case, and any breaking changes
- **For major changes**: Discuss in an issue first before implementing
- **Testing**: Ensure all tests pass and add tests for new functionality
- **Documentation**: Update relevant documentation files

### Reporting Issues

When reporting issues, please include:
- Description of the issue
- Steps to reproduce
- Expected vs. actual behavior
- Environment details (Rust version, Soroban CLI version, etc.)
- Relevant logs or error messages

### Security

If you discover a security vulnerability, please **do not** open a public issue. Instead, follow our private disclosure process in [SECURITY.md](SECURITY.md).

---

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.

---

## Links & Resources

### Official Documentation
- [Stellar Soroban Documentation](https://soroban.stellar.org/docs/)
- [Stellar Developers Portal](https://developers.stellar.org/)
- [Soroban Examples](https://github.com/stellar/soroban-examples)

### Development Tools
- [Rust Programming Language](https://www.rust-lang.org/)
- [Cargo Documentation](https://doc.rust-lang.org/cargo/)
- [Soroban CLI Reference](https://soroban.stellar.org/docs/reference/cli)

### Community
- [Stellar Discord](https://discord.gg/stellar)
- [Stellar Stack Exchange](https://stellar.stackexchange.com/)
- [Stellar GitHub](https://github.com/stellar)

---

## Support

For questions, issues, or contributions:
- Open an issue on GitHub for bug reports or feature requests
- Check the [documentation](docs/README.md) for detailed protocol information
- Review [CI documentation](docs/CI_OVERVIEW.md) for build and test issues

### Bridge admin handover

The bridge supports authenticated two-step admin rotation with a seven-day
acceptance deadline, cancellation, and typed audit events. See the
[bridge handover guide](stellar-lend/contracts/bridge/README.md#two-step-bridge-admin-rotation)
and [roles table](stellar-lend/contracts/bridge/SECURITY_NOTES.md#roles-and-authorization).
