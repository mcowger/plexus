export interface SubscriptionPool {
  id: string;
  name: string;
  expanded: boolean;
  members: { checkerId: string; weight: number }[];
}
