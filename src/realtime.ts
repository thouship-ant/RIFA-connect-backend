import type { Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { Client } from 'pg';
import { WebSocket, WebSocketServer } from 'ws';
import type { Topic } from '@rifa/shared';
import { env } from './config';
import { one, query } from './db';

interface Session {
  userId: string;
  systemAdmin: boolean;
  /** Token expiry, seconds. */
  exp: number;
}
interface Change {
  topic: Topic;
  circle?: string | null;
  users?: string[];
  note?: string;
  member?: string;
}

const sessions = new Map<WebSocket, Session>();
const ALL: Topic[] = ['referrals', 'notes', 'members', 'notifications', 'audit'];
const send = (ws: WebSocket, message: object) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(message));

/** The connected users who may know that something changed. */
async function audience(c: Change): Promise<Set<string>> {
  const online = [...new Set([...sessions.values()].map((s) => s.userId))];
  const out = new Set(c.users ?? []);
  const add = async (sql: string, params: unknown[]) => (await query(sql, params)).forEach((r) => out.add(r.member_id));
  const inCircle = `SELECT member_id FROM circle_members WHERE circle_id=$1 AND member_id=ANY($2)`;

  if (c.topic === 'members') {
    if (c.member) {
      out.add(c.member);
      await add(`SELECT DISTINCT b.member_id FROM circle_members a JOIN circle_members b USING (circle_id)
                 WHERE a.member_id=$1 AND b.member_id=ANY($2) AND b.status <> 'removed'`, [c.member, online]);
    } else await add(`${inCircle} AND status <> 'removed'`, [c.circle, online]);
  } else if (c.circle && c.topic !== 'notifications') {
    await add(`${inCircle} AND role='admin' AND status='active'`, [c.circle, online]);
  }
  if (c.note) await add('SELECT member_id FROM note_recipients WHERE note_id=$1', [c.note]);
  if (c.topic === 'members' || c.topic === 'audit') sessions.forEach((s) => s.systemAdmin && out.add(s.userId));
  return out;
}

/** Changes arriving close together are sent to each user as one message. */
let pending: Change[] = [];
let timer: NodeJS.Timeout | undefined;
function queue(change: Change) {
  if (!sessions.size) return;
  pending.push(change);
  timer ??= setTimeout(() => void flush().catch((e) => console.warn(`Live update failed: ${e.message}`)), 100);
}
async function flush() {
  const batch = pending;
  pending = [];
  timer = undefined;
  const byUser = new Map<string, Set<Topic>>();
  for (const change of batch)
    for (const user of await audience(change)) byUser.set(user, (byUser.get(user) ?? new Set()).add(change.topic));
  const now = Date.now() / 1000;
  sessions.forEach((s, ws) => {
    if (s.exp < now) return ws.close(4001, 'Session expired');
    const topics = byUser.get(s.userId);
    if (topics) send(ws, { type: 'change', topics: [...topics] });
  });
}

async function listen() {
  const db = new Client({ connectionString: env.databaseUrl });
  const retry = () => {
    db.removeAllListeners();
    db.on('error', () => {});
    db.end().catch(() => {});
    setTimeout(() => void listen(), 3000);
  };
  try {
    await db.connect();
    await db.query('LISTEN rifa');
  } catch (e) {
    console.warn(`Live updates cannot reach the database: ${(e as Error).message}`);
    return retry();
  }
  db.on('notification', (n) => {
    const change = JSON.parse(n.payload!) as Change;
    queue(change);
    // A suspended account loses its connection at once
    if (change.member) void one('SELECT status FROM members WHERE id=$1', [change.member]).then((m) => {
      if (m?.status !== 'active') sessions.forEach((s, ws) => s.userId === change.member && ws.close(4001, 'Account suspended'));
    });
  });
  db.on('error', retry);
  // Anything missed while disconnected is covered by telling everyone to reload
  sessions.forEach((_, ws) => send(ws, { type: 'change', topics: ALL }));
}

/** The token is sent as the first message, not in the URL, so it never lands in access logs. */
async function signIn(ws: WebSocket, data: string) {
  const { token } = JSON.parse(data);
  const claims = jwt.verify(token, env.jwtSecret, { algorithms: ['HS256'] }) as { sub: string; exp: number };
  const m = await one('SELECT is_system_admin FROM members WHERE id=$1 AND status=$2', [claims.sub, 'active']);
  if (!m) throw new Error('inactive');
  if (ws.readyState !== WebSocket.OPEN) return;
  sessions.set(ws, { userId: claims.sub, systemAdmin: m.is_system_admin, exp: claims.exp });
  send(ws, { type: 'ready' });
}

export function startRealtime(server: Server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
  wss.on('connection', (ws) => {
    let alive = true;
    const deadline = setTimeout(() => ws.close(4001, 'Sign in first'), 5000);
    ws.once('message', (data) => {
      clearTimeout(deadline);
      signIn(ws, String(data)).catch(() => ws.close(4001, 'Please sign in'));
    });
    ws.on('pong', () => (alive = true));
    // The protocol ping finds dead clients; the message lets clients notice a dead server
    const beat = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
      if (sessions.has(ws)) send(ws, { type: 'ping' });
    }, 25_000);
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(deadline);
      clearInterval(beat);
      sessions.delete(ws);
    });
  });
  void listen();
}
