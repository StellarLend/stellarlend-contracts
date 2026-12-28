const fs = require('fs');
const path = require('path');
const { Address, Keypair, nativeToScVal, xdr } = require('@stellar/stellar-sdk');

const outputDirectory = path.join(
  __dirname,
  '../src/services/__tests__/fixtures/lending-events'
);
const user = 'GBO4N5HSFF3XMRRYYFGKNO6QEEIYCMDTFVUJUPNS2F5A7QQTNEQ5NWWK';
const liquidator = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
const collateralAsset = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey();
const debtAsset = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
const amount = '4242';

function address(value) {
  return xdr.ScVal.scvAddress(Address.fromString(value).toScAddress());
}

function encodedTopic(value) {
  return value.toXDR('base64');
}

function makeFixture(name, topics, fields, expected) {
  const topicValues = topics.map((value, index) =>
    index === 0 ? xdr.ScVal.scvSymbol(value) : address(value)
  );
  const values = fields.map(([type, value]) => nativeToScVal(value, { type }));
  const payload = xdr.ScVal.scvVec(values);

  return {
    name,
    topic: topicValues.map(encodedTopic),
    value: encodedTopic(payload),
    event: {
      id: `fixture-${name}`,
      ledgerClosedAt: '2026-01-01T00:00:00Z',
      txHash: `tx-${name}`,
      ledger: 12345,
      eventIndex: 0
    },
    expected
  };
}

const definitions = [
  ['deposit', ['Deposit', user], [['u32', 2], ['i128', amount], ['i128', '10000']], { type: 'deposit', user, amount, asset: '' }],
  ['withdraw', ['Withdraw', user], [['u32', 2], ['i128', amount], ['i128', '5758']], { type: 'withdraw', user, amount, asset: '' }],
  ['borrow', ['Borrow', user], [['u32', 2], ['i128', amount], ['i128', '4242']], { type: 'borrow', user, amount, asset: '' }],
  ['repay', ['Repay', user], [['u32', 2], ['i128', amount], ['i128', '0']], { type: 'repay', user, amount, asset: '' }],
  ['cross-deposit', ['CrossDepositEvent', user, collateralAsset], [['u32', 2], ['i128', amount]], { type: 'deposit', user, amount, asset: collateralAsset }],
  ['cross-borrow', ['CrossBorrowEvent', user, debtAsset], [['u32', 2], ['i128', amount]], { type: 'borrow', user, amount, asset: debtAsset }],
  ['cross-repay', ['CrossRepayEvent', user, debtAsset], [['u32', 2], ['i128', amount]], { type: 'repay', user, amount, asset: debtAsset }],
  ['cross-withdraw', ['CrossWithdrawEvent', user, collateralAsset], [['u32', 2], ['i128', amount]], { type: 'withdraw', user, amount, asset: collateralAsset }],
  ['liquidation-v1', ['LiquidationEventV1', liquidator, user], [['u32', 1], ['i128', amount], ['i128', '4600'], ['i128', '8000'], ['i128', '0']], { type: 'liquidate', user, amount, asset: '' }],
  ['cross-liquidation', ['CrossLiquidationEvent', liquidator, user, debtAsset, collateralAsset], [['u32', 2], ['i128', amount], ['i128', '4600'], ['i128', '8000'], ['i128', '0']], { type: 'liquidate', user, amount, asset: debtAsset }],
  ['admin-unrelated', ['AdminAcceptedEvent'], [['u32', 2]], null],
  ['deposit-unknown-version', ['Deposit', user], [['u32', 99], ['i128', amount], ['i128', '10000']], null]
];

fs.mkdirSync(outputDirectory, { recursive: true });

for (const [name, topics, fields, expected] of definitions) {
  const fixture = makeFixture(name, topics, fields, expected);
  fs.writeFileSync(
    path.join(outputDirectory, `${name}.json`),
    `${JSON.stringify(fixture, null, 2)}\n`
  );
}
