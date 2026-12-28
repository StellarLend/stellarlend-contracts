import { Address, scValToNative, xdr } from '@stellar/stellar-sdk';
import logger from '../utils/logger';

export interface ActivityEvent {
  id: string;
  type: 'borrow' | 'repay' | 'deposit' | 'withdraw' | 'liquidate';
  user: string;
  amount: string;
  asset: string;
  ledgerSequence: number;
  eventIndex: number;
  timestamp: string;
  txHash: string;
}

interface RawLendingEvent {
  id: string;
  topic: xdr.ScVal[];
  value: xdr.ScVal;
  ledgerClosedAt: string;
  txHash: string;
}

interface LendingEventDefinition {
  type: ActivityEvent['type'];
  schemaVersion: number;
  userTopic: number;
  amountIndex: number;
  assetTopic?: number;
}

const LENDING_EVENTS: Record<string, LendingEventDefinition> = {
  Deposit: { type: 'deposit', schemaVersion: 2, userTopic: 1, amountIndex: 1 },
  Withdraw: { type: 'withdraw', schemaVersion: 2, userTopic: 1, amountIndex: 1 },
  Borrow: { type: 'borrow', schemaVersion: 2, userTopic: 1, amountIndex: 1 },
  Repay: { type: 'repay', schemaVersion: 2, userTopic: 1, amountIndex: 1 },
  CrossDepositEvent: {
    type: 'deposit',
    schemaVersion: 2,
    userTopic: 1,
    assetTopic: 2,
    amountIndex: 1,
  },
  CrossBorrowEvent: {
    type: 'borrow',
    schemaVersion: 2,
    userTopic: 1,
    assetTopic: 2,
    amountIndex: 1,
  },
  CrossRepayEvent: {
    type: 'repay',
    schemaVersion: 2,
    userTopic: 1,
    assetTopic: 2,
    amountIndex: 1,
  },
  CrossWithdrawEvent: {
    type: 'withdraw',
    schemaVersion: 2,
    userTopic: 1,
    assetTopic: 2,
    amountIndex: 1,
  },
  LiquidationEventV1: {
    type: 'liquidate',
    schemaVersion: 1,
    userTopic: 2,
    amountIndex: 1,
  },
  CrossLiquidationEvent: {
    type: 'liquidate',
    schemaVersion: 2,
    userTopic: 2,
    assetTopic: 3,
    amountIndex: 1,
  },
};

function eventName(topic: xdr.ScVal): string | null {
  try {
    return topic.sym().toString();
  } catch {
    return null;
  }
}

function topicAddress(topic: xdr.ScVal | undefined): string | null {
  if (!topic) return null;

  try {
    return Address.fromScAddress(topic.address()).toString();
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readDataField(data: unknown, index: number, name: string): unknown {
  if (Array.isArray(data)) return data[index];
  return asRecord(data)?.[name];
}

function schemaVersion(data: unknown): number | null {
  const rawVersion = readDataField(data, 0, 'schema_version');
  if (typeof rawVersion !== 'number' && typeof rawVersion !== 'bigint') return null;
  const value = Number(rawVersion);
  return Number.isSafeInteger(value) ? value : null;
}

function decimalString(value: unknown): string | null {
  if (typeof value !== 'bigint' && typeof value !== 'number' && typeof value !== 'string') {
    return null;
  }

  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  return String(value);
}

/**
 * Decode the supported Soroban #[contractevent] formats into the API activity shape.
 * The legacy single-asset events do not include an asset, so their asset is empty.
 */
export function decodeLendingActivityEvent(
  event: RawLendingEvent,
  ledgerSequence: number,
  eventIndex: number
): ActivityEvent | null {
  const name = event.topic.length > 0 ? eventName(event.topic[0]) : null;
  if (!name) return null;

  const definition = LENDING_EVENTS[name];
  if (!definition) return null;

  try {
    const data = scValToNative(event.value);
    const version = schemaVersion(data);
    if (version !== definition.schemaVersion) {
      logger.warn('Ignoring lending event with unsupported schema version', {
        eventName: name,
        schemaVersion: version,
      });
      return null;
    }

    const user = topicAddress(event.topic[definition.userTopic]);
    const amount = decimalString(
      readDataField(data, definition.amountIndex, name === 'LiquidationEventV1' ||
        name === 'CrossLiquidationEvent'
        ? 'repaid'
        : 'amount')
    );
    const asset = definition.assetTopic === undefined
      ? ''
      : topicAddress(event.topic[definition.assetTopic]);

    if (!user || amount === null || asset === null) return null;

    return {
      id: event.id,
      type: definition.type,
      user,
      amount,
      asset,
      ledgerSequence,
      eventIndex,
      timestamp: event.ledgerClosedAt,
      txHash: event.txHash,
    };
  } catch (error) {
    logger.warn('Failed to decode lending activity event', {
      eventId: event.id,
      eventName: name,
      error,
    });
    return null;
  }
}
