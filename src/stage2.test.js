import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function loadSkillSwapCore() {
  const htmlPath = path.resolve(process.cwd(), 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const match = html.match(/<script id="skillswap-core">([\s\S]*?)<\/script>/);
  assert.ok(match, 'index.html must contain <script id="skillswap-core">');

  const sandbox = {
    globalThis: {},
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    RegExp,
    Math,
    parseInt,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(match[1], sandbox);
  assert.ok(sandbox.SkillSwapCore, 'SkillSwapCore must attach to global scope');
  return sandbox.SkillSwapCore;
}

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(k, String(v));
    },
    removeItem(k) {
      store.delete(k);
    },
    clear() {
      store.clear();
    },
  };
}

const Core = loadSkillSwapCore();
const FIXED_NOW = Date.parse('2026-12-15T10:00:00.000Z');

test('Stage 2: computeWalletSummary calculates Available Balance, Escrow, Earned, Spent, and exact Audit Check string for all seeded members', () => {
  const state = Core.createInitialState(FIXED_NOW);

  // Aarav: 1 active booking BK-1002 (-3 cr)
  const aarav = Core.computeWalletSummary(state, 'mem-aarav');
  assert.equal(aarav.availableBalance, 7);
  assert.equal(aarav.lockedInEscrow, 3);
  assert.equal(aarav.escrowSessionCount, 1);
  assert.equal(aarav.totalEarned, 0);
  assert.equal(aarav.totalSpent, 3);
  assert.equal(aarav.isVerified, true);
  assert.equal(
    aarav.auditText,
    'Audit Check: Starting (10) + Net Ledger (-3) = Current Balance (7) — Verified'
  );

  // Ananya: 0 transactions, 10 base credits
  const ananya = Core.computeWalletSummary(state, 'mem-ananya');
  assert.equal(ananya.availableBalance, 10);
  assert.equal(ananya.lockedInEscrow, 0);
  assert.equal(ananya.totalEarned, 0);
  assert.equal(ananya.totalSpent, 0);
  assert.equal(ananya.isVerified, true);
  assert.equal(
    ananya.auditText,
    'Audit Check: Starting (10) + Net Ledger (0) = Current Balance (10) — Verified'
  );
});

test('Stage 2: Wallet audit reconciles across new bookings, mentor earnings, and refunds with escrow release', () => {
  const storage = createMemoryStorage();
  let state = Core.loadState(storage, FIXED_NOW);

  // Book skill-07 (3 cr) for Aarav -> balance 7 -> 4, escrow 3 -> 6, spent 3 -> 6
  const skill07 = Core.getOfferById(state, 'skill-07');
  const openSlot = skill07.timeSlots.find((s) => s.id !== 'skill-07-slot-overlap' && !s.isBooked);
  const bookingRes = Core.bookSession(state, 'mem-aarav', skill07.id, openSlot.id, FIXED_NOW, storage);
  assert.equal(bookingRes.ok, true);
  state = bookingRes.state;

  const afterBook = Core.computeWalletSummary(state, 'mem-aarav');
  assert.equal(afterBook.availableBalance, 4);
  assert.equal(afterBook.lockedInEscrow, 6);
  assert.equal(afterBook.escrowSessionCount, 2);
  assert.equal(afterBook.totalSpent, 6);
  assert.equal(afterBook.isVerified, true);
  assert.equal(
    afterBook.auditText,
    'Audit Check: Starting (10) + Net Ledger (-6) = Current Balance (4) — Verified'
  );

  // Simulate completing BK-1001 (Aarav mentored Priya for +2 cr) and refunding BK-1002 (+3 cr to Aarav)
  const mutatedBookings = state.bookings.map((b) => {
    if (b.id === 'BK-1001') return { ...b, status: 'Completed' };
    if (b.id === 'BK-1002') return { ...b, status: 'Cancelled' };
    return b;
  });
  const mutatedLedger = state.ledger.concat([
    {
      id: 'LED-2001',
      memberId: 'mem-aarav',
      type: 'Earning',
      amount: 2,
      sessionId: 'BK-1001',
      description: 'Earned: JavaScript DOM & Event Architecture with Priya Verma',
      timestamp: FIXED_NOW + 10_000,
    },
    {
      id: 'LED-2002',
      memberId: 'mem-aarav',
      type: 'Refund',
      amount: 3,
      sessionId: 'BK-1002',
      description: 'Refunded: Design Systems & Accessible Typography (cancelled >2h before start)',
      timestamp: FIXED_NOW + 20_000,
    },
  ]);
  const mutatedMembers = state.members.map((m) =>
    m.id === 'mem-aarav'
      ? { ...m, credits: 10 + Core.computeLedgerSum(mutatedLedger, m.id) }
      : m
  );
  const reconciledState = {
    ...state,
    members: mutatedMembers,
    bookings: mutatedBookings,
    ledger: mutatedLedger,
  };

  const finalSummary = Core.computeWalletSummary(reconciledState, 'mem-aarav');
  // Net ledger for Aarav: -3 (BK-1002) -3 (BK-1004) +2 (Earning) +3 (Refund) = -1 -> balance = 9
  assert.equal(finalSummary.netLedger, -1);
  assert.equal(finalSummary.availableBalance, 9);
  assert.equal(finalSummary.lockedInEscrow, 3); // Only BK-1004 still Booked
  assert.equal(finalSummary.escrowSessionCount, 1);
  assert.equal(finalSummary.totalEarned, 2);
  assert.equal(finalSummary.totalSpent, 6);
  assert.equal(finalSummary.totalRefunded, 3);
  assert.equal(finalSummary.isVerified, true);
  assert.equal(
    finalSummary.auditText,
    'Audit Check: Starting (10) + Net Ledger (-1) = Current Balance (9) — Verified'
  );

  // Filter tabs accuracy & newest-first ordering
  const allEntries = Core.getMemberLedgerEntries(reconciledState, 'mem-aarav', 'ALL');
  assert.equal(allEntries.length, 4);
  assert.equal(allEntries[0].id, 'LED-2002');
  assert.equal(allEntries[1].id, 'LED-2001');

  const spentEntries = Core.getMemberLedgerEntries(reconciledState, 'mem-aarav', 'Booking');
  assert.equal(spentEntries.length, 2);
  assert.ok(spentEntries.every((e) => e.type === 'Booking'));

  const earnedEntries = Core.getMemberLedgerEntries(reconciledState, 'mem-aarav', 'Earning');
  assert.equal(earnedEntries.length, 1);
  assert.equal(earnedEntries[0].sessionTitle, 'JavaScript DOM & Event Architecture');
  assert.equal(earnedEntries[0].signedAmountLabel, '+2');

  const refundEntries = Core.getMemberLedgerEntries(reconciledState, 'mem-aarav', 'Refund');
  assert.equal(refundEntries.length, 1);
  assert.equal(refundEntries[0].sessionId, 'BK-1002');
  assert.equal(refundEntries[0].signedAmountLabel, '+3');
});

test('Stage 2: buildLedgerCsv exports RFC-4180 CSV with skillswap-ledger-[memberName].csv filename', () => {
  const state = Core.createInitialState(FIXED_NOW);

  const aaravCsv = Core.buildLedgerCsv(state, 'mem-aarav');
  assert.equal(aaravCsv.filename, 'skillswap-ledger-Aarav-Sharma.csv');
  assert.equal(aaravCsv.rowCount, 1);
  const lines = aaravCsv.csv.trim().split('\r\n');
  assert.equal(lines.length, 2);
  assert.equal(
    lines[0],
    'Date & Time,Transaction Type,Session Title,Description,Related Booking ID,Signed Credit Amount'
  );
  assert.ok(lines[1].includes(',Booking,Design Systems & Accessible Typography,'));
  assert.ok(lines[1].endsWith(',BK-1002,-3'));

  // RFC-4180 quoting for commas and quotes
  assert.equal(Core.escapeCsvCell('Hello, "World"'), '"Hello, ""World"""');

  // Empty ledger export still produces valid header row
  const ananyaCsv = Core.buildLedgerCsv(state, 'mem-ananya');
  assert.equal(ananyaCsv.filename, 'skillswap-ledger-Ananya-Gupta.csv');
  assert.equal(ananyaCsv.rowCount, 0);
  assert.equal(ananyaCsv.csv.trim().split('\r\n').length, 1);
});
