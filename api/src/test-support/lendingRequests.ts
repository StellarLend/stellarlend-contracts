/**
 * Shared request/response fixtures for the lending API suites.
 *
 * `integration.test.ts` and `lending.controller.test.ts` drive the same
 * prepare-and-submit contract, so the request bodies and the prepared /
 * submitted envelopes live here instead of being duplicated per suite.
 */

export const VALID_USER_ADDRESS =
  'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';

export const VALID_ASSET_ADDRESS =
  'GD5TFY4DYYF43CQN3UMZUPBBXBLWK3WYAM5PIOMKOVRHBTZF7J7VGHP4';

/** Largest value representable by a signed 128-bit integer (2^127 - 1). */
export const I128_MAX = '170141183460469231731687303715884105727';
/** First value that overflows a signed 128-bit integer (2^127). */
export const I128_MAX_PLUS_ONE = '170141183460469231731687303715884105728';

export const NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';

/** Envelope returned by deposit/borrow/repay/withdraw: an unsigned XDR. */
export const preparedTransaction = {
  xdr: 'prepared_tx_xdr',
  networkPassphrase: NETWORK_PASSPHRASE,
};

/** Envelope returned by /submit once the signed XDR is relayed to Soroban. */
export const confirmedSubmission = {
  success: true,
  transactionHash: 'submitted_hash',
  status: 'success',
  ledger: 4242,
};

/** Body accepted by every lending prepare endpoint. */
export function lendingRequestBody(amount = '1000000') {
  return {
    userAddress: VALID_USER_ADDRESS,
    assetAddress: VALID_ASSET_ADDRESS,
    amount,
  };
}

/** Body accepted by /submit. */
export function submitRequestBody(signedXdr = 'signed_tx_xdr') {
  return { xdr: signedXdr };
}
