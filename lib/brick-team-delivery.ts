/** A single claimed revision. Nothing supplied by a model can choose a personal account or a tool. */
export interface TeamDelivery {
  botId: string;
  appId: string;
  key: string;
  signerId: string;
  generation: number;
  postId: string;
  revision: number;
  plannerId: string;
  userUuid: string;
  text: string;
  imageEventId: string | null;
  roomId: string | null;
  imageUrl: string | null;
  idempotencyKey: string;
}

export type TeamDeliveryResult = 'sent' | 'failed' | 'paused';

/** Until a provider supplies a distinct team grant, retain the plan. Never fall back to the holder's Apps. */
export const deliverTeamPost: (job: TeamDelivery) => Promise<TeamDeliveryResult> = async () => 'paused';
