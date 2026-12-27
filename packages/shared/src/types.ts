import type { CircleRules, ReferralStatus } from './schemas.js';

export type Role = 'member' | 'admin';
export type MembershipStatus = 'invited' | 'pending' | 'active' | 'removed';
export type NoteStatus = 'sent' | 'confirmed' | 'disputed' | 'void';

export interface CircleMembership {
  circleId: string;
  name: string;
  currency: string;
  role: Role;
  status: MembershipStatus;
  rules: CircleRules;
}

export interface Me {
  id: string;
  name: string;
  mobile: string | null;
  email: string | null;
  business: string | null;
  category: string | null;
  location: string | null;
  isSystemAdmin: boolean;
  circles: CircleMembership[];
}

export interface Member {
  id: string;
  name: string;
  mobile: string | null;
  email: string | null;
  business: string | null;
  category: string | null;
  location: string | null;
  role: Role;
  status: MembershipStatus;
}

export interface Referral {
  id: string;
  circleId: string;
  referrerId: string;
  referrerName: string;
  receiverId: string;
  receiverName: string;
  type: 'inside' | 'outside';
  referredMemberId: string | null;
  referredName: string;
  referredMobile: string | null;
  referredEmail: string | null;
  contactId: string | null;
  opportunity: 'product' | 'hotel_stay' | 'service';
  description: string;
  expectedValue: number | null;
  expectedDate: string | null;
  priority: 'low' | 'medium' | 'high';
  status: ReferralStatus;
  declineReason: string | null;
  /** Only ever sent to the receiver (REF-06). */
  privateNote?: string | null;
  createdAt: string;
  history?: { oldStatus: ReferralStatus | null; newStatus: ReferralStatus; changedByName: string; changedAt: string }[];
}

export interface ThanksgivingNote {
  id: string;
  circleId: string;
  senderId: string;
  senderName: string;
  referralId: string | null;
  type: 'inside' | 'outside';
  businessKind: 'new' | 'repeat';
  amount: number;
  currency: string;
  spentOn: string;
  message: string;
  status: NoteStatus;
  disputeReason: string | null;
  createdAt: string;
  editableUntil: string;
  recipients: { memberId: string; name: string; creditRole: 'referrer' | 'spender' }[];
  attachmentId: string | null;
}

export interface Money {
  currency: string;
  amount: number;
}

export interface ReportSummary {
  referralsGiven: number;
  referralsReceived: number;
  referralsWon: number;
  /** Closed won divided by all referrals in the filter, 0 to 1. */
  conversionRate: number;
  businessGenerated: Money[];
  amountSpent: Money[];
  notesSent: number;
  byMonth: { month: string; given: number; received: number; won: number }[];
}

export interface Dashboard extends ReportSummary {
  pending: { kind: 'respond' | 'send_note' | 'confirm_note' | 'approve_member' | 'dispute'; id: string; label: string }[];
  unreadNotifications: number;
}

export interface Notification {
  id: string;
  title: string;
  body: string;
  entityType: 'referral' | 'note' | 'member' | null;
  entityId: string | null;
  createdAt: string;
  readAt: string | null;
}

export interface AuditEntry {
  id: string;
  actorName: string | null;
  action: string;
  entityType: string;
  entityId: string;
  detail: unknown;
  createdAt: string;
}

export interface Connection {
  memberId: string;
  name: string;
  relation: 'REFERRED' | 'SPENT_WITH' | 'THANKED';
  direction: 'out' | 'in';
  count: number;
}
