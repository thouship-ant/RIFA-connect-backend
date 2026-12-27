import type {
  CircleRules, CreateCircleInput, CreateNoteInput, CreateReferralInput, InviteInput,
  ProfileInput, ReferralStatus, UpdateNoteInput,
} from './schemas.js';
import type {
  AuditEntry, Connection, Dashboard, Me, Member, MembershipStatus, Notification, Referral,
  ReportSummary, Role, ThanksgivingNote,
} from './types.js';

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

type Query = Record<string, string | undefined>;
const qs = (q: Query) => {
  const parts = Object.entries(q).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v!)}`);
  return parts.length ? `?${parts.join('&')}` : '';
};

export function createClient(baseUrl: string, getToken: () => string | null, onUnauthorized?: () => void) {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = getToken();
    const res = await fetch(baseUrl + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok) {
      if (res.status === 401 && token) onUnauthorized?.();
      throw new ApiError(res.status, data?.message ?? `Request failed (${res.status})`, data?.code);
    }
    return data as T;
  }
  const get = <T>(p: string) => request<T>('GET', p);
  const post = <T>(p: string, b?: unknown) => request<T>('POST', p, b ?? {});
  const patch = <T>(p: string, b: unknown) => request<T>('PATCH', p, b);

  return {
    requestOtp: (identifier: string) => post<{ devCode?: string }>('/auth/otp', { identifier }),
    verifyOtp: (identifier: string, code: string) => post<{ token: string }>('/auth/verify', { identifier, code }),
    me: () => get<Me>('/me'),
    updateProfile: (p: ProfileInput) => patch<Me>('/me', p),
    registerDevice: (token: string) => post('/devices', { token }),
    unregisterDevice: (token: string) => request('DELETE', '/devices', { token }),

    members: (circleId: string, q: { search?: string; status?: MembershipStatus } = {}) =>
      get<Member[]>(`/circles/${circleId}/members${qs(q)}`),
    connections: (circleId: string, memberId: string) => get<Connection[]>(`/circles/${circleId}/members/${memberId}/connections`),

    referrals: (q: { circleId: string; direction?: 'given' | 'received'; type?: string; status?: string; from?: string; to?: string }) =>
      get<Referral[]>(`/referrals${qs(q)}`),
    referral: (id: string) => get<Referral>(`/referrals/${id}`),
    createReferral: (r: CreateReferralInput) => post<Referral>('/referrals', r),
    setStatus: (id: string, status: ReferralStatus, reason?: string) => patch<Referral>(`/referrals/${id}/status`, { status, reason }),
    setPrivateNote: (id: string, privateNote: string) => patch<Referral>(`/referrals/${id}/private-note`, { privateNote }),
    deleteContact: (id: string) => request('DELETE', `/contacts/${id}`),

    notes: (q: { circleId: string; box?: 'sent' | 'received'; referralId?: string }) => get<ThanksgivingNote[]>(`/thanksgiving-notes${qs(q)}`),
    note: (id: string) => get<ThanksgivingNote>(`/thanksgiving-notes/${id}`),
    createNote: (n: CreateNoteInput) => post<ThanksgivingNote>('/thanksgiving-notes', n),
    updateNote: (id: string, u: UpdateNoteInput) => patch<ThanksgivingNote>(`/thanksgiving-notes/${id}`, u),
    uploadUrl: (contentType: string, size: number) =>
      post<{ uploadUrl: string; objectKey: string }>('/attachments/upload-url', { contentType, size }),
    downloadUrl: (attachmentId: string) => get<{ url: string }>(`/attachments/${attachmentId}/url`),

    dashboard: (circleId: string) => get<Dashboard>(`/reports/dashboard${qs({ circleId })}`),
    summary: (q: { circleId: string; from?: string; to?: string; type?: string; scope?: 'mine' | 'circle' }) =>
      get<ReportSummary>(`/reports/summary${qs(q)}`),
    exportUrl: (q: { circleId: string; from?: string; to?: string; type?: string; scope?: 'mine' | 'circle'; format: 'xlsx' | 'pdf' }) =>
      `${baseUrl}/reports/export${qs(q)}`,

    notifications: () => get<Notification[]>('/notifications'),
    markRead: () => post('/notifications/read'),

    // Circle admin (web only)
    invite: (circleId: string, i: InviteInput) => post<Member>(`/circles/${circleId}/invitations`, i),
    updateMembership: (circleId: string, memberId: string, u: { status?: 'active' | 'removed'; role?: Role }) =>
      patch<Member>(`/circles/${circleId}/members/${memberId}`, u),
    setRules: (circleId: string, rules: CircleRules) => patch(`/circles/${circleId}/rules`, rules),
    disputes: (circleId: string) => get<ThanksgivingNote[]>(`/circles/${circleId}/disputes`),
    resolveDispute: (circleId: string, noteId: string, action: 'uphold' | 'reject') =>
      post(`/circles/${circleId}/disputes/${noteId}`, { action }),
    auditLog: (circleId: string) => get<AuditEntry[]>(`/circles/${circleId}/audit`),

    // System admin (web only)
    circles: () => get<{ id: string; name: string; currency: string; members: number }[]>('/admin/circles'),
    createCircle: (c: CreateCircleInput) => post<{ id: string }>('/admin/circles', c),
    accounts: () => get<{ id: string; name: string; mobile: string | null; email: string | null; status: 'active' | 'suspended' }[]>('/admin/accounts'),
    setAccountStatus: (id: string, status: 'active' | 'suspended') => patch(`/admin/accounts/${id}`, { status }),
    systemAudit: () => get<AuditEntry[]>('/admin/audit'),
  };
}
export type ApiClient = ReturnType<typeof createClient>;
