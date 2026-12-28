import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { Address, xdr } from '@stellar/stellar-sdk';
import logger from '../../utils/logger';
import { decodeLendingActivityEvent } from '../lendingEventDecoder';

interface EventFixture {
  name: string;
  topic: string[];
  value: string;
  event: {
    id: string;
    ledger: number;
    eventIndex: number;
    ledgerClosedAt: string;
    txHash: string;
  };
  expected: {
    type: string;
    user: string;
    amount: string;
    asset: string;
  } | null;
}

const fixtureDirectory = path.join(__dirname, 'fixtures', 'lending-events');
const fixtures: EventFixture[] = readdirSync(fixtureDirectory)
  .filter(file => file.endsWith('.json'))
  .sort()
  .map(file => JSON.parse(readFileSync(path.join(fixtureDirectory, file), 'utf8')));

function decodeFixture(fixture: EventFixture) {
  return decodeLendingActivityEvent(
    {
      ...fixture.event,
      topic: fixture.topic.map(topic => xdr.ScVal.fromXDR(topic, 'base64')),
      value: xdr.ScVal.fromXDR(fixture.value, 'base64'),
    },
    fixture.event.ledger,
    fixture.event.eventIndex
  );
}

describe('lending contract event decoder', () => {
  it.each(fixtures.filter(fixture => fixture.expected !== null))(
    'decodes $name from the contract XDR fixture',
    fixture => {
      expect(decodeFixture(fixture)).toEqual({
        id: fixture.event.id,
        ...fixture.expected,
        ledgerSequence: fixture.event.ledger,
        eventIndex: fixture.event.eventIndex,
        timestamp: fixture.event.ledgerClosedAt,
        txHash: fixture.event.txHash,
      });
    }
  );

  it('ignores unrelated admin events', () => {
    const adminFixture = fixtures.find(fixture => fixture.name === 'admin-unrelated');

    expect(adminFixture).toBeDefined();
    expect(decodeFixture(adminFixture!)).toBeNull();
  });

  it('logs and ignores known event types with unsupported schema versions', () => {
    const warning = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const fixture = fixtures.find(fixture => fixture.name === 'deposit-unknown-version');

    expect(fixture).toBeDefined();
    expect(decodeFixture(fixture!)).toBeNull();
    expect(warning).toHaveBeenCalledWith(
      'Ignoring lending event with unsupported schema version',
      { eventName: 'Deposit', schemaVersion: 99 }
    );

    warning.mockRestore();
  });

  it('uses the borrower and debt asset for cross-asset liquidations', () => {
    const fixture = fixtures.find(fixture => fixture.name === 'cross-liquidation');

    expect(fixture).toBeDefined();
    expect(decodeFixture(fixture!)).toEqual(
      expect.objectContaining({
        type: 'liquidate',
        user: fixture!.expected!.user,
        asset: fixture!.expected!.asset,
      })
    );
    expect(fixture!.expected!.user).not.toBe(
      Address.fromScAddress(xdr.ScVal.fromXDR(fixture!.topic[1], 'base64').address()).toString()
    );
  });
});
