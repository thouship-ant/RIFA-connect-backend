import type { FxQuote } from './money.js';
import { ALL_TOPICS, isAffected, isCacheable, Topic } from './live.js';
import type {
  CircleRules, CreateCircleInput, CreateNoteInput, CreateReferralInput, InviteInput,
  ProfileInput, ReferralStatus, UpdateNoteInput,
} from './schemas.js';
import type {
  AuditPage, Connection, Dashboard, Me, Member, MembershipStatus, Notification, Referral,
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
  // While the socket is connected, reads are kept and reused until the server says they changed.
  // Without it nothing is cached, so every visit loads afresh.
  const cache = new Map<string, Promise<unknown>>();
  const listeners = new Set<(topics: Topic[]) => void>();
  let owner: string | null = null;
  let socket: WebSocket | null = null;
  let wanted = false;
  let ready = false;
  let connectedBefore = false;
  let delay = 1000;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  const emit = (topics: Topic[]) => {
    for (const path of [...cache.keys()]) if (isAffected(path, topics)) cache.delete(path);
    listeners.forEach((fn) => fn(topics));
  };
  const drop = () => {
    clearTimeout(watchdog);
    socket = null;
    ready = false;
    cache.clear();
    if (!wanted) return;
    retry = setTimeout(open, delay);
    delay = Math.min(delay * 2, 30_000);
  };
  function open() {
    const token = getToken();
    if (!wanted || socket || !token) return;
    const ws = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/ws`);
    socket = ws;
    // The server pings every 25 s; silence for a minute means the line is dead
    const watch = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => { if (socket === ws) { ws.close(); drop(); } }, 60_000);
    };
    ws.onopen = () => { watch(); ws.send(JSON.stringify({ token })); };
    ws.onmessage = (e) => {
      if (socket !== ws) return;
      watch();
      const m = JSON.parse(String(e.data));
      if (m.type === 'change') emit(m.topics);
      if (m.type !== 'ready') return;
      ready = true;
      delay = 1000;
      cache.clear();
      // After a gap, anything may have changed
      if (connectedBefore) emit(ALL_TOPICS);
      connectedBefore = true;
    };
    ws.onclose = () => { if (socket === ws) drop(); };
  }
  const disconnect = () => {
    wanted = false;
    clearTimeout(retry);
    clearTimeout(watchdog);
    const ws = socket;
    socket = null;
    ws?.close();
    ready = false;
    cache.clear();
  };
  const connect = () => { wanted = true; open(); };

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
  const get = <T>(p: string): Promise<T> => {
    if (getToken() !== owner) { cache.clear(); owner = getToken(); }
    if (!ready || !isCacheable(p)) return request<T>('GET', p);
    const hit = cache.get(p);
    if (hit) return hit as Promise<T>;
    const loading = request<T>('GET', p);
    cache.set(p, loading);
    loading.catch(() => cache.get(p) === loading && cache.delete(p));
    return loading;
  };
  // Your own changes show at once, without waiting for the server's message
  const write = <T>(method: string, p: string, b: unknown) => request<T>(method, p, b).finally(() => cache.clear());
  const post = <T>(p: string, b?: unknown) => write<T>('POST', p, b ?? {});
  const patch = <T>(p: string, b: unknown) => write<T>('PATCH', p, b);

  return {
    /** Opens the live connection for the signed-in user; safe to call again. */
    connect,
    disconnect,
    /** For when a phone app returns to the foreground and the old connection may be stale. */
    reconnect: () => { disconnect(); connect(); },
    /** Called with the topics that changed. Returns the unsubscribe function. */
    subscribe: (fn: (topics: Topic[]) => void) => { listeners.add(fn); return () => void listeners.delete(fn); },
    /** For an explicit refresh by the user. */
    clearCache: () => cache.clear(),

    requestOtp: (identifier: string) => post<{ devCode?: string }>('/auth/otp', { identifier }),
    verifyOtp: (identifier: string, code: string) => post<{ token: string }>('/auth/verify', { identifier, code }),
    me: () => get<Me>('/me'),
    updateProfile: (p: ProfileInput) => patch<Me>('/me', p),
    registerDevice: (token: string) => post('/devices', { token }),
    unregisterDevice: (token: string) => write('DELETE', '/devices', { token }),

    fxRate: (from: string, to: string) => get<FxQuote>(`/fx/rate${qs({ from, to })}`),

    members: (circleId: string, q: { search?: string; status?: MembershipStatus } = {}) =>
      get<Member[]>(`/circles/${circleId}/members${qs(q)}`),
    connections: (circleId: string, memberId: string) => get<Connection[]>(`/circles/${circleId}/members/${memberId}/connections`),

    referrals: (q: { circleId: string; direction?: 'given' | 'received'; type?: string; status?: string; from?: string; to?: string }) =>
      get<Referral[]>(`/referrals${qs(q)}`),
    referral: (id: string) => get<Referral>(`/referrals/${id}`),
    createReferral: (r: CreateReferralInput) => post<Referral>('/referrals', r),
    setStatus: (id: string, status: ReferralStatus, reason?: string) => patch<Referral>(`/referrals/${id}/status`, { status, reason }),
    setPrivateNote: (id: string, privateNote: string) => patch<Referral>(`/referrals/${id}/private-note`, { privateNote }),
    deleteContact: (id: string) => write('DELETE', `/contacts/${id}`, undefined),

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
    auditLog: (circleId: string, before?: string) => get<AuditPage>(`/circles/${circleId}/audit${qs({ before })}`),

    // System admin (web only)
    circles: () => get<{ id: string; name: string; currency: string; members: number }[]>('/admin/circles'),
    createCircle: (c: CreateCircleInput) => post<{ id: string }>('/admin/circles', c),
    accounts: () => get<{ id: string; name: string; mobile: string | null; email: string | null; status: 'active' | 'suspended' }[]>('/admin/accounts'),
    setAccountStatus: (id: string, status: 'active' | 'suspended') => patch(`/admin/accounts/${id}`, { status }),
    systemAudit: (before?: string) => get<AuditPage>(`/admin/audit${qs({ before })}`),
  };
}
export type ApiClient = ReturnType<typeof createClient>;
