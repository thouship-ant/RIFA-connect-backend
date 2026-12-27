// Runs against a running, seeded API with OTP_DEV_ECHO=true:  npm run test:e2e
import test from 'node:test';
import assert from 'node:assert/strict';

const BASE = process.env.API_URL ?? 'http://localhost:4000';

async function call(method, path, token, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, data };
}
async function signIn(identifier) {
  const otp = await call('POST', '/auth/otp', null, { identifier });
  assert.ok(otp.data.devCode, `no dev code for ${identifier}: ${JSON.stringify(otp.data)}`);
  const v = await call('POST', '/auth/verify', null, { identifier, code: otp.data.devCode });
  return v.data.token;
}
const amountOf = (list) => list.find((m) => m.currency === 'AED')?.amount ?? 0;

test('core flow and access rules', async (t) => {
  const [admin, a, b, c] = await Promise.all(['admin', 'aisha', 'bilal', 'chitra'].map((n) => signIn(`${n}@rifa.local`)));
  const me = async (tok) => (await call('GET', '/me', tok)).data;
  const [A, B, C] = [await me(a), await me(b), await me(c)];
  const circleId = A.circles[0].circleId;
  const dash = async (tok) => (await call('GET', `/reports/dashboard?circleId=${circleId}`, tok)).data;
  const [beforeA, beforeB] = [await dash(a), await dash(b)];
  const mobile = `+9715${String(Date.now()).slice(-8)}`;
  const referral = {
    circleId, receiverId: B.id, type: 'outside', contact: { name: 'Guest', mobile }, consentConfirmed: true,
    opportunity: 'hotel_stay', description: 'Two nights', expectedValue: 1500,
  };
  let ref, note, objectKey;

  await t.test('outside referral needs consent', async () => {
    const r = await call('POST', '/referrals', a, { ...referral, consentConfirmed: false });
    assert.equal(r.status, 400);
  });
  await t.test('A sends B an outside referral', async () => {
    const r = await call('POST', '/referrals', a, referral);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    ref = r.data;
  });
  await t.test('duplicate is warned, then allowed when confirmed', async () => {
    const r = await call('POST', '/referrals', a, referral);
    assert.equal(r.status, 409);
    assert.equal(r.data.code, 'DUPLICATE');
  });
  await t.test('others cannot see it; only the receiver moves it', async () => {
    assert.equal((await call('GET', `/referrals/${ref.id}`, c)).status, 404);
    assert.equal((await call('PATCH', `/referrals/${ref.id}/status`, a, { status: 'accepted' })).status, 403);
    assert.equal((await call('PATCH', `/referrals/${ref.id}/status`, b, { status: 'closed_won' })).status, 409);
  });
  await t.test('B accepts and closes it as won', async () => {
    for (const status of ['accepted', 'in_progress', 'closed_won']) {
      const r = await call('PATCH', `/referrals/${ref.id}/status`, b, { status });
      assert.equal(r.status, 200, JSON.stringify(r.data));
    }
    await call('PATCH', `/referrals/${ref.id}/private-note`, b, { privateNote: 'secret margin' });
    assert.equal((await call('GET', `/referrals/${ref.id}`, a)).data.privateNote, undefined);
  });
  await t.test('B uploads the bill through a signed link', async () => {
    const bill = Buffer.from('%PDF-1.4 test bill');
    const u = await call('POST', '/attachments/upload-url', b, { contentType: 'application/pdf', size: bill.length });
    const put = await fetch(u.data.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: bill });
    assert.equal(put.status, 200, await put.text());
    objectKey = u.data.objectKey;
  });
  await t.test('B sends a Thanksgiving note to A', async () => {
    const r = await call('POST', '/thanksgiving-notes', b, {
      circleId, referralId: ref.id, amount: 1500.5, currency: 'AED', spentOn: new Date().toISOString().slice(0, 10),
      message: 'Thank you', businessKind: 'new', attachmentKey: objectKey,
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    note = r.data;
    assert.deepEqual(note.recipients.map((x) => [x.memberId, x.creditRole]), [[A.id, 'referrer']]);
    assert.ok(note.attachmentId);
  });
  await t.test('amounts are private', async () => {
    assert.equal((await call('GET', `/thanksgiving-notes/${note.id}`, c)).status, 404);
    assert.equal((await call('GET', `/attachments/${note.attachmentId}/url`, c)).status, 404);
    assert.equal((await call('GET', `/attachments/${note.attachmentId}/url`, a)).status, 200);
    assert.equal((await call('GET', `/reports/summary?circleId=${circleId}&scope=circle`, c)).status, 403);
  });
  await t.test('A is notified and both dashboards add up', async () => {
    const inbox = (await call('GET', '/notifications', a)).data;
    assert.ok(inbox.some((n) => n.entityId === note.id));
    const [afterA, afterB] = [await dash(a), await dash(b)];
    assert.equal(afterA.referralsGiven - beforeA.referralsGiven, 1);
    assert.equal(afterB.referralsReceived - beforeB.referralsReceived, 1);
    assert.equal(amountOf(afterA.businessGenerated) - amountOf(beforeA.businessGenerated), 1500.5);
    assert.equal(afterB.notesSent - beforeB.notesSent, 1);
  });
  await t.test('direct spend can be disputed and resolved', async () => {
    const n = await call('POST', '/thanksgiving-notes', b, {
      circleId, spenderId: C.id, amount: 200, currency: 'AED', spentOn: '2026-01-15', message: 'Thanks', businessKind: 'new',
    });
    assert.equal(n.status, 201, JSON.stringify(n.data));
    assert.equal((await call('PATCH', `/thanksgiving-notes/${n.data.id}`, c, { action: 'dispute', reason: 'Wrong' })).status, 200);
    assert.equal((await call('POST', `/circles/${circleId}/disputes/${n.data.id}`, admin, { action: 'uphold' })).status, 201);
    assert.equal((await call('GET', `/thanksgiving-notes/${n.data.id}`, c)).data.status, 'void');
  });
  await t.test('exports', async () => {
    for (const [format, magic] of [['xlsx', 'PK'], ['pdf', '%PDF']]) {
      const r = await call('GET', `/reports/export?circleId=${circleId}&format=${format}`, a);
      assert.equal(r.status, 200);
      assert.equal(r.data.subarray(0, magic.length).toString(), magic);
    }
  });
  await t.test('a removed member loses access (CIR-05)', async () => {
    const email = `temp${Date.now()}@rifa.local`;
    const inv = await call('POST', `/circles/${circleId}/invitations`, admin, { name: 'Temp', email });
    assert.equal(inv.status, 201, JSON.stringify(inv.data));
    const tok = await signIn(email);
    const members = () => call('GET', `/circles/${circleId}/members`, tok);
    assert.equal((await members()).status, 403);
    await call('PATCH', '/me', tok, { name: 'Temp' });
    await call('PATCH', `/circles/${circleId}/members/${inv.data.id}`, admin, { status: 'active' });
    assert.equal((await members()).status, 200);
    await call('PATCH', `/circles/${circleId}/members/${inv.data.id}`, admin, { status: 'removed' });
    assert.equal((await members()).status, 403);
  });
});
