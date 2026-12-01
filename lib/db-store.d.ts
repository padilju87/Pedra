export interface MotelState {
  version: number;
  updatedAt: string;
  occupancy: 'green' | 'amber' | 'red';
  roomStatuses: Record<string, string>;
  promo: {
    title: string;
    description: string;
  };
}

export interface PromotionRecord {
  id: number;
  title: string;
  description: string;
  publishedAt: string;
  isActive: boolean;
}

export interface LoyaltyPassSummary {
  visitsCount: number;
  rewardsRedeemed: number;
  rewardsAvailable: number;
  currentCycleStamps: number;
  stampsPerReward: number;
}

export interface LoyaltyStats {
  totalPasses: number;
  totalVisits: number;
  totalRedeemed: number;
}

export interface AuthConfig {
  sessionSecret: string;
  pinSalt: string | null;
  pinHash: string | null;
  recoverySalt: string | null;
  recoveryHash: string | null;
}

export interface DbAdapter {
  engine: 'postgres' | 'local';
  close(): Promise<void>;
  getAuthConfig(): Promise<AuthConfig>;
  saveAuthPin(input: {
    pinSalt: string;
    pinHash: string;
    recoverySalt?: string | null;
    recoveryHash?: string | null;
  }): Promise<void>;
  saveRecoveryHash(input: { recoverySalt: string; recoveryHash: string }): Promise<void>;
  getLiveState(): Promise<MotelState>;
  saveLiveState(nextState: MotelState, recordPromo: boolean): Promise<MotelState>;
  listPromotions(limit?: number): Promise<PromotionRecord[]>;
  createLoyaltyPass(): Promise<{ code: string; pass: LoyaltyPassSummary }>;
  getLoyaltyPass(code: string): Promise<LoyaltyPassSummary | null>;
  stampLoyaltyPass(code: string): Promise<{ pass?: LoyaltyPassSummary; error?: string }>;
  redeemLoyaltyPass(code: string): Promise<{ pass?: LoyaltyPassSummary; error?: string }>;
  getLoyaltyStats(): Promise<LoyaltyStats>;
}

export function constantTimeEquals(a: string, b: string): boolean;
export function hashSecret(secret: string, salt?: string): { salt: string; hash: string };
export function verifySecretHash(secret: string, salt: string | null, expectedHash: string | null): boolean;
export function generateRecoveryCode(): string;
export function normalizeLoyaltyCode(rawCode: string): string;
export function signToken(secret: string): string;
export function verifyToken(token: string, secret: string): boolean;
export function validateMutation(
  body: unknown,
  currentState: MotelState
): { state?: MotelState; promoChanged?: boolean; error?: string };
export function createDbAdapter(): Promise<DbAdapter>;
