/** Result of querying the original provider task only; never starts a new generation. */
export type GatewayRecoveryResult =
  | { status: 'succeeded'; mediaId: string }
  | { status: 'pending' }
  | { status: 'failed'; errorCode: string }
  | { status: 'blocked'; errorCode: string }
