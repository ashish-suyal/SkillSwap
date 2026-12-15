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

test('Stage 3: 7-Day Upcoming Calendar returns 7 days starting today with Learning & Teaching roles and countdowns', () => {
  const state = Core.createInitialState(FIXED_NOW);

  // Aarav has BK-1002 (+5h, Learning) and BK-1001 (-90m past, should not appear in upcoming)
  const aaravCal = Core.buildSevenDayCalendar(state, 'mem-aarav', FIXED_NOW);
  assert.equal(aaravCal.length, 7);
  assert.equal(aaravCal[0].isToday, true);
  assert.equal(aaravCal[0].sessions.length, 1);
  assert.equal(aaravCal[0].sessions[0].booking.id, 'BK-1002');
  assert.equal(aaravCal[0].sessions[0].role, 'Learning');
  assert.ok(aaravCal[0].sessions[0].countdownLabel.startsWith('In '));

  // Priya is Mentor on BK-1002 (+5h, Teaching)
  const priyaCal = Core.buildSevenDayCalendar(state, 'mem-priya', FIXED_NOW);
  assert.equal(priyaCal[0].sessions.length, 1);
  assert.equal(priyaCal[0].sessions[0].booking.id, 'BK-1002');
  assert.equal(priyaCal[0].sessions[0].role, 'Teaching');
});

test('Stage 3: 2-Hour Cancellation Refund Rule previews & executes 100% (>=2h) and 50% (<2h), reopens slots, reconciles ledger, and blocks cancelling Completed sessions', () => {
  const storage = createMemoryStorage();
  let state = Core.loadState(storage, FIXED_NOW);

  // 1) >= 2 hours before start: BK-1002 (Aarav, +5h, 3 cr) -> 100% full refund (3 cr)
  const bk1002 = state.bookings.find((b) => b.id === 'BK-1002');
  const prevFull = Core.computeCancellationPreview(bk1002, FIXED_NOW);
  assert.equal(prevFull.isFullRefund, true);
  assert.equal(prevFull.refundAmount, 3);
  assert.equal(prevFull.label, 'Cancel Preview: 100% Full Refund (3 credits)');

  const cancelFull = Core.cancelSession(state, 'mem-aarav', 'BK-1002', FIXED_NOW, storage);
  assert.equal(cancelFull.ok, true);
  assert.equal(cancelFull.refundAmount, 3);
  state = cancelFull.state;

  // Balance reconciled: 7 + 3 = 10; slot reopened in skill-04
  assert.equal(Core.getMemberById(state, 'mem-aarav').credits, 10);
  assert.equal(Core.computeWalletSummary(state, 'mem-aarav').isVerified, true);
  const reopenedSlot04 = Core.getOfferById(state, 'skill-04').timeSlots.find(
    (s) => s.id === 'skill-04-slot-5h'
  );
  assert.equal(reopenedSlot04.isBooked, false);

  // 2) < 2 hours before start: BK-1003 (Rohan, +1h, 2 cr) -> 50% refund (Math.floor(2 * 0.5) = 1 cr)
  const bk1003 = state.bookings.find((b) => b.id === 'BK-1003');
  const prevHalf = Core.computeCancellationPreview(bk1003, FIXED_NOW);
  assert.equal(prevHalf.isFullRefund, false);
  assert.equal(prevHalf.refundAmount, 1);
  assert.equal(prevHalf.label, 'Cancel Preview: 50% Refund (1 credits — 2-Hr Rule)');

  const cancelHalf = Core.cancelSession(state, 'mem-rohan', 'BK-1003', FIXED_NOW, storage);
  assert.equal(cancelHalf.ok, true);
  assert.equal(cancelHalf.refundAmount, 1);
  state = cancelHalf.state;
  assert.equal(Core.getMemberById(state, 'mem-rohan').credits, 9);
  assert.equal(Core.computeWalletSummary(state, 'mem-rohan').isVerified, true);
  assert.equal(cancelHalf.ledgerEntry.type, 'Refund');
  assert.equal(cancelHalf.ledgerEntry.amount, 1);

  // Odd credit cost <2h check: Math.floor(3 * 0.5) === 1
  const oddHalf = Core.computeCancellationPreview(
    { credits: 3, startTime: FIXED_NOW + 30 * 60 * 1000 },
    FIXED_NOW
  );
  assert.equal(oddHalf.refundAmount, 1);

  // 3) Block cancelling Completed sessions
  const compRes = Core.completeSessionAsMentor(state, 'mem-aarav', 'BK-1001', FIXED_NOW, storage);
  assert.equal(compRes.ok, true);
  state = compRes.state;

  const blockedCancel = Core.cancelSession(state, 'mem-priya', 'BK-1001', FIXED_NOW, storage);
  assert.equal(blockedCancel.ok, false);
  assert.equal(blockedCancel.code, 'CANNOT_CANCEL_COMPLETED');
});

test('Stage 3: Single-time star rating + written review updates Marketplace ratings and blocks second submission', () => {
  const storage = createMemoryStorage();
  let state = Core.loadState(storage, FIXED_NOW);

  // Complete BK-1001 (Priya learned skill-01 from Aarav)
  const comp = Core.completeSessionAsMentor(state, 'mem-aarav', 'BK-1001', FIXED_NOW, storage);
  assert.equal(comp.ok, true);
  state = comp.state;

  const beforeRatingsCount = Core.getOfferById(state, 'skill-01').ratings.length;
  const rev1 = Core.submitSessionReview(
    state,
    'mem-priya',
    'BK-1001',
    5,
    'Crystal-clear DOM state walkthrough with practical examples.',
    FIXED_NOW,
    storage
  );
  assert.equal(rev1.ok, true);
  state = rev1.state;

  const updatedBooking = state.bookings.find((b) => b.id === 'BK-1001');
  assert.equal(updatedBooking.rated, true);

  const updatedOffer = Core.getOfferById(state, 'skill-01');
  assert.equal(updatedOffer.ratings.length, beforeRatingsCount + 1);
  assert.equal(updatedOffer.ratings[0].review, 'Crystal-clear DOM state walkthrough with practical examples.');

  // Block second rating
  const rev2 = Core.submitSessionReview(
    state,
    'mem-priya',
    'BK-1001',
    3,
    'Second attempt must fail.',
    FIXED_NOW,
    storage
  );
  assert.equal(rev2.ok, false);
  assert.equal(rev2.code, 'ALREADY_RATED');
});

test('Stage 3: Developed Skills Portfolio aggregates completed minutes and Skill Quiz awards +50 XP & Verified Badge without changing wallet credits or ledger', () => {
  const storage = createMemoryStorage();
  let state = Core.loadState(storage, FIXED_NOW);

  // Verify 5 categories x 5 questions = 25 questions in QUIZ_BANK
  for (const cat of Core.CATEGORIES) {
    assert.equal(Core.QUIZ_BANK[cat].length, 5, `Expected 5 questions for ${cat}`);
  }

  // Complete BK-1001 (60 min Programming) for Priya
  state = Core.completeSessionAsMentor(state, 'mem-aarav', 'BK-1001', FIXED_NOW, storage).state;

  const portfolioBefore = Core.computeDevelopedSkillsPortfolio(state, 'mem-priya');
  assert.equal(portfolioBefore.length, 1);
  assert.equal(portfolioBefore[0].title, 'JavaScript DOM & Event Architecture');
  assert.equal(portfolioBefore[0].category, 'Programming');
  assert.equal(portfolioBefore[0].totalMinutes, 60);
  assert.equal(portfolioBefore[0].badgeEarned, false);

  const creditsBefore = Core.getMemberById(state, 'mem-priya').credits;
  const ledgerLenBefore = state.ledger.length;

  // Fail quiz with 3/5 (60%) -> 0 XP, no badge
  const progQs = Core.QUIZ_BANK.Programming;
  const threeCorrect = progQs.map((q, idx) =>
    idx < 3 ? q.correctIndex : (q.correctIndex + 1) % 4
  );
  const failRes = Core.submitSkillQuiz(state, 'mem-priya', 'Programming', threeCorrect, 'BK-1001', storage);
  assert.equal(failRes.ok, true);
  assert.equal(failRes.passed, false);
  assert.equal(failRes.percentage, 60);
  assert.equal(failRes.xpAwarded, 0);
  assert.equal(Core.getMemberById(failRes.state, 'mem-priya').xp, 0);
  assert.equal(Core.getMemberById(failRes.state, 'mem-priya').badges.length, 0);

  // Pass quiz with 4/5 (80%) -> +50 XP, "Verified Programming" badge, wallet credits & ledger UNCHANGED
  const fourCorrect = progQs.map((q, idx) =>
    idx < 4 ? q.correctIndex : (q.correctIndex + 1) % 4
  );
  const passRes = Core.submitSkillQuiz(state, 'mem-priya', 'Programming', fourCorrect, 'BK-1001', storage);
  assert.equal(passRes.ok, true);
  assert.equal(passRes.passed, true);
  assert.equal(passRes.percentage, 80);
  assert.equal(passRes.xpAwarded, 50);
  state = passRes.state;

  const priyaAfter = Core.getMemberById(state, 'mem-priya');
  assert.equal(priyaAfter.xp, 50);
  assert.equal(priyaAfter.badges.includes('Verified Programming'), true);
  assert.equal(priyaAfter.credits, creditsBefore);
  assert.equal(state.ledger.length, ledgerLenBefore);
  assert.equal(state.bookings.find((b) => b.id === 'BK-1001').quizCompleted, true);

  // Portfolio now reflects Verification Badge earned!
  const portfolioAfter = Core.computeDevelopedSkillsPortfolio(state, 'mem-priya');
  assert.equal(portfolioAfter[0].badgeEarned, true);

  // Persisted to localStorage
  const reloaded = Core.loadState(storage, FIXED_NOW);
  assert.equal(Core.getMemberById(reloaded, 'mem-priya').xp, 50);
  assert.equal(Core.getMemberById(reloaded, 'mem-priya').badges.includes('Verified Programming'), true);
});
