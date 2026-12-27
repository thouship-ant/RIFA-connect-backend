import { z } from 'zod';
import { CURRENCIES, DEFAULT_CURRENCY, fitsCurrency } from './money.js';

export const REFERRAL_TYPES = ['inside', 'outside'] as const;
export const OPPORTUNITIES = ['product', 'hotel_stay', 'service'] as const;
export const PRIORITIES = ['low', 'medium', 'high'] as const;
export const REFERRAL_STATUSES = ['sent', 'accepted', 'in_progress', 'closed_won', 'closed_lost', 'declined'] as const;
export type ReferralStatus = (typeof REFERRAL_STATUSES)[number];

/** REF-04: the only allowed status moves. */
export const STATUS_MOVES: Record<ReferralStatus, ReferralStatus[]> = {
  sent: ['accepted', 'declined'],
  accepted: ['in_progress'],
  in_progress: ['closed_won', 'closed_lost'],
  closed_won: [],
  closed_lost: [],
  declined: [],
};

export const ATTACHMENT_TYPES = ['image/jpeg', 'image/png', 'application/pdf'] as const;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const text = (max: number) => z.string().trim().min(1, 'Required').max(max);
const optionalText = (max: number) => z.string().trim().max(max).optional();
const id = z.uuid();
const date = z.iso.date();
const amount = z.number().positive().max(999_999_999).multipleOf(0.001);
export const currencySchema = z.enum(CURRENCIES, { error: 'Unsupported currency' });
const tooPrecise = (currency: string) => `${currency} amounts cannot have that many decimal places`;
export const mobileSchema = z.string().trim().regex(/^\+[1-9]\d{7,14}$/, 'Use international format, e.g. +971501234567');
export const emailSchema = z.email().max(200).transform((v) => v.toLowerCase());
export const identifierSchema = z.union([mobileSchema, emailSchema], { error: 'Enter a mobile number (+971…) or email' });

export const otpRequestSchema = z.object({ identifier: identifierSchema });
export const otpVerifySchema = z.object({ identifier: identifierSchema, code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code') });

export const profileSchema = z.object({
  name: text(120),
  business: optionalText(160),
  category: optionalText(80),
  location: optionalText(120),
  currency: currencySchema.optional(),
  mobile: mobileSchema.optional(),
  email: emailSchema.optional(),
});

export const inviteSchema = z
  .object({ name: text(120), mobile: mobileSchema.optional(), email: emailSchema.optional(), role: z.enum(['member', 'admin']).optional() })
  .refine((v) => v.mobile || v.email, { error: 'Mobile or email is required', path: ['mobile'] });

export const createReferralSchema = z
  .object({
    circleId: id,
    receiverId: id,
    type: z.enum(REFERRAL_TYPES),
    referredMemberId: id.optional(),
    contact: z.object({ name: text(120), mobile: mobileSchema.optional(), email: emailSchema.optional() }).optional(),
    consentConfirmed: z.boolean().optional(),
    opportunity: z.enum(OPPORTUNITIES),
    description: text(500),
    expectedValue: amount.optional(),
    /** Currency of expectedValue. The member's own currency is used by the apps. */
    expectedCurrency: currencySchema.default(DEFAULT_CURRENCY),
    expectedDate: date.optional(),
    priority: z.enum(PRIORITIES).default('medium'),
    confirmDuplicate: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    const fail = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    if (v.expectedValue && !fitsCurrency(v.expectedValue, v.expectedCurrency)) fail('expectedValue', tooPrecise(v.expectedCurrency));
    if (v.type === 'inside' && !v.referredMemberId) fail('referredMemberId', 'Pick the referred member');
    if (v.type === 'outside') {
      if (!v.contact) fail('contact', 'Enter the referred person');
      else if (!v.contact.mobile && !v.contact.email) fail('contact', 'Mobile or email is required');
      if (!v.consentConfirmed) fail('consentConfirmed', 'Confirm the person agreed to be contacted');
    }
  });

export const statusChangeSchema = z
  .object({ status: z.enum(REFERRAL_STATUSES), reason: optionalText(500) })
  .refine((v) => v.status !== 'declined' || !!v.reason, { error: 'Give a reason for declining', path: ['reason'] });

export const privateNoteSchema = z.object({ privateNote: z.string().max(2000) });

export const createNoteSchema = z
  .object({
    circleId: id,
    /** Set for a referral sale. Recipients are then derived from the referral. */
    referralId: id.optional(),
    /** Set for direct spending with no referral: the member who spent with you. */
    spenderId: id.optional(),
    amount,
    currency: currencySchema,
    spentOn: date,
    message: text(1000),
    businessKind: z.enum(['new', 'repeat']),
    attachmentKey: z.string().max(300).optional(),
  })
  .refine((v) => !!v.referralId !== !!v.spenderId, { error: 'Choose either a referral or a spender', path: ['spenderId'] })
  .superRefine((v, ctx) => {
    if (!fitsCurrency(v.amount, v.currency)) ctx.addIssue({ code: 'custom', path: ['amount'], message: tooPrecise(v.currency) });
  });

export const updateNoteSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('edit'),
    amount: amount.optional(),
    currency: currencySchema.optional(),
    spentOn: date.optional(),
    message: optionalText(1000),
    businessKind: z.enum(['new', 'repeat']).optional(),
  }),
  z.object({ action: z.literal('confirm') }),
  z.object({ action: z.literal('dispute'), reason: text(500) }),
]);

export const uploadUrlSchema = z.object({
  contentType: z.enum(ATTACHMENT_TYPES),
  size: z.number().int().positive().max(MAX_ATTACHMENT_BYTES, 'File must be 10 MB or smaller'),
});

export const circleRulesSchema = z.object({
  reminderDays: z.number().int().min(1).max(30),
  duplicateWindowDays: z.number().int().min(1).max(365),
  noteEditHours: z.number().int().min(0).max(168),
});

export const createCircleSchema = z.object({
  name: text(120),
  currency: currencySchema.default(DEFAULT_CURRENCY),
  admin: inviteSchema,
});

export type ProfileInput = z.input<typeof profileSchema>;
export type InviteInput = z.input<typeof inviteSchema>;
export type CreateReferralInput = z.input<typeof createReferralSchema>;
export type CreateNoteInput = z.input<typeof createNoteSchema>;
export type UpdateNoteInput = z.input<typeof updateNoteSchema>;
export type CircleRules = z.infer<typeof circleRulesSchema>;
export type CreateCircleInput = z.input<typeof createCircleSchema>;
