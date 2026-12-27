/** What can change. The server sends these names; the client then drops what it cached about them. */
export type Topic = 'referrals' | 'notes' | 'members' | 'notifications' | 'audit';

const AFFECTS: Record<Topic, RegExp> = {
  referrals: /^\/(referrals|reports)/,
  notes: /^\/(thanksgiving-notes|reports)|\/disputes$/,
  // Names, roles and circle settings show up almost everywhere
  members: /^/,
  notifications: /^\/(notifications|reports\/dashboard)/,
  audit: /\/audit(\?|$)/,
};
export const ALL_TOPICS = Object.keys(AFFECTS) as Topic[];
export const isAffected = (path: string, topics: Topic[]) => topics.some((t) => AFFECTS[t].test(path));
/** Never cached: signed links expire, and rates have their own cache on the server. */
export const isCacheable = (path: string) => !/^\/(fx|attachments)\//.test(path);
