import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

function loadSkillSwapCore() {
  const htmlPath = path.resolve(process.cwd(), 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const match = html.match(/<script id="skillswap-core">([\s\S]*?)<\/script>/);
  assert.ok(match, 'Expected <script id="skillswap-core"> inside index.html');

  const sandbox = {
    window: {},
    Date,
    Math,
    JSON,
    Intl,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
  };
  sandbox.globalThis = sandbox.window;
  vm.runInNewContext(match[1], sandbox);
  assert.ok(sandbox.window.SkillSwapCore, 'Expected window.SkillSwapCore to be attached');
  return sandbox.window.SkillSwapCore;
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
  };
}

const FIXED_NOW = Date.UTC(2026, 11, 15, 10, 0, 0);
const HOUR_MS = 60 * 60 * 1000;

test('Stage 4: createSkillOffer rejects invalid inputs and publishes valid offers to Marketplace & localStorage', () => {
  const Core = loadSkillSwapCore();
  const storage = createMemoryStorage();
  let state = Core.createInitialState(FIXED_NOW);
  Core.saveState(state, storage);

  const futureSlot1 = FIXED_NOW + 24 * HOUR_MS;
  const futureSlot2 = FIXED_NOW + 48 * HOUR_MS;
  const pastSlot = FIXED_NOW - 2 * HOUR_MS;

  // Reject empty title
  const emptyTitle = Core.createSkillOffer(
    state,
    'mem-aarav',
    { title: '   ', category: 'Programming', level: 'Intermediate', duration: 60, creditCost: 3, slotStartTimes: [futureSlot1] },
    FIXED_NOW,
    storage
  );
  assert.equal(emptyTitle.ok, false);
  assert.equal(emptyTitle.code, 'EMPTY_TITLE');

  // Reject out-of-range credit costs (0 and 6)
  const lowCost = Core.createSkillOffer(
    state,
    'mem-aarav',
    { title: 'Rust Ownership Lab', category: 'Programming', level: 'Advanced', duration: 60, creditCost: 0, slotStartTimes: [futureSlot1] },
    FIXED_NOW,
    storage
  );
  assert.equal(lowCost.ok, false);
  assert.equal(lowCost.code, 'INVALID_COST');

  const highCost = Core.createSkillOffer(
    state,
    'mem-aarav',
    { title: 'Rust Ownership Lab', category: 'Programming', level: 'Advanced', duration: 60, creditCost: 6, slotStartTimes: [futureSlot1] },
    FIXED_NOW,
    storage
  );
  assert.equal(highCost.ok, false);
  assert.equal(highCost.code, 'INVALID_COST');

  // Reject zero time slots
  const noSlots = Core.createSkillOffer(
    state,
    'mem-aarav',
    { title: 'Rust Ownership Lab', category: 'Programming', level: 'Advanced', duration: 60, creditCost: 4, slotStartTimes: [] },
    FIXED_NOW,
    storage
  );
  assert.equal(noSlots.ok, false);
  assert.equal(noSlots.code, 'NO_SLOTS');

  // Reject past time slot
  const pastRes = Core.createSkillOffer(
    state,
    'mem-aarav',
    { title: 'Rust Ownership Lab', category: 'Programming', level: 'Advanced', duration: 60, creditCost: 4, slotStartTimes: [pastSlot] },
    FIXED_NOW,
    storage
  );
  assert.equal(pastRes.ok, false);
  assert.equal(pastRes.code, 'PAST_SLOT');

  // Valid creation
  const created = Core.createSkillOffer(
    state,
    'mem-aarav',
    {
      title: 'TypeScript Generics & Type Narrowing Lab',
      description: 'Practical type-level programming for frontend apps.',
      category: 'Programming',
      level: 'Intermediate',
      duration: 60,
      creditCost: 3,
      slotStartTimes: [futureSlot2, futureSlot1],
    },
    FIXED_NOW,
    storage
  );
  assert.equal(created.ok, true);
  assert.equal(created.state.offers.length, 15);
  assert.equal(created.offer.timeSlots.length, 2);
  // Sorted ascending
  assert.equal(created.offer.timeSlots[0].startTime, futureSlot1);
  assert.equal(created.offer.timeSlots[1].startTime, futureSlot2);

  // Immediately searchable in Marketplace & persisted in localStorage
  const reloaded = Core.loadState(storage, FIXED_NOW);
  const found = Core.filterAndSortOffers(reloaded.offers, {
    search: 'TypeScript Generics',
    category: 'Programming',
    level: 'Intermediate',
    sortBy: 'rating-desc',
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].id, created.offer.id);
});

test('Stage 4: Mentor Desk strictly blocks pre-start & Cancelled completions and credits wallet on post-start completion', () => {
  const Core = loadSkillSwapCore();
  const storage = createMemoryStorage();
  let state = Core.createInitialState(FIXED_NOW);
  Core.saveState(state, storage);

  // BK-1002 starts +5h in future (mentor: Priya) -> MUST be blocked before start time
  const earlyAttempt = Core.completeSessionAsMentor(state, 'mem-priya', 'BK-1002', FIXED_NOW, storage);
  assert.equal(earlyAttempt.ok, false);
  assert.equal(earlyAttempt.code, 'TOO_EARLY');
  assert.match(earlyAttempt.message, /Cannot mark session completed before its start time/i);

  // Cancel BK-1003 (mentor: Ananya), then verify mentor cannot mark Cancelled booking completed
  const cancelledRes = Core.cancelSession(state, 'mem-rohan', 'BK-1003', FIXED_NOW, storage);
  assert.equal(cancelledRes.ok, true);
  state = cancelledRes.state;

  const cancelledComplete = Core.completeSessionAsMentor(
    state,
    'mem-ananya',
    'BK-1003',
    FIXED_NOW + 5 * HOUR_MS,
    storage
  );
  assert.equal(cancelledComplete.ok, false);
  assert.equal(cancelledComplete.code, 'CANCELLED');

  // BK-1001 started -90m ago (mentor: Aarav, cost 2) -> valid completion
  const aaravBefore = Core.getMemberById(state, 'mem-aarav').credits;
  const completedRes = Core.completeSessionAsMentor(state, 'mem-aarav', 'BK-1001', FIXED_NOW, storage);
  assert.equal(completedRes.ok, true);
  state = completedRes.state;

  const aaravAfter = Core.getMemberById(state, 'mem-aarav').credits;
  assert.equal(aaravAfter, aaravBefore + 2);
  assert.equal(completedRes.ledgerEntry.type, 'Earning');
  assert.equal(completedRes.ledgerEntry.amount, 2);
  assert.equal(Core.computeWalletSummary(state, 'mem-aarav').isVerified, true);
});

test('Stage 4: 1-to-1 Zero-Credit Barter, Accept/Reject, Overdue 3/3 Suspension, and continued Credit/Mentor functionality', () => {
  const Core = loadSkillSwapCore();
  const storage = createMemoryStorage();
  let state = Core.createInitialState(FIXED_NOW);
  Core.saveState(state, storage);

  const ledgerBefore = state.ledger.length;
  const aaravCreditsBefore = Core.getMemberById(state, 'mem-aarav').credits;
  const priyaCreditsBefore = Core.getMemberById(state, 'mem-priya').credits;

  // Block self-barter (Aarav proposing on his own skill-01)
  const selfBarter = Core.proposeBarterRequest(
    state,
    'mem-aarav',
    'skill-01',
    'skill-02',
    'Self swap test',
    FIXED_NOW,
    storage
  );
  assert.equal(selfBarter.ok, false);
  assert.equal(selfBarter.code, 'SELF_BARTER');

  // Aarav proposes 1-to-1 barter: wants Priya's skill-04, offers his own skill-01
  const prop1 = Core.proposeBarterRequest(
    state,
    'mem-aarav',
    'skill-04',
    'skill-01',
    'Swap JS DOM for Design Systems',
    FIXED_NOW,
    storage
  );
  assert.equal(prop1.ok, true);
  state = prop1.state;
  assert.equal(prop1.barter.status, 'Pending');
  assert.equal(prop1.barter.credits, 0);

  // Also test Reject path on a second barter (Rohan proposes on Ananya's skill-11 offering his skill-07)
  const propReject = Core.proposeBarterRequest(
    state,
    'mem-rohan',
    'skill-11',
    'skill-07',
    'Python for Spanish',
    FIXED_NOW,
    storage
  );
  assert.equal(propReject.ok, true);
  state = propReject.state;
  const rejected = Core.respondToBarterRequest(
    state,
    'mem-ananya',
    propReject.barter.id,
    'Reject',
    FIXED_NOW,
    storage
  );
  assert.equal(rejected.ok, true);
  assert.equal(rejected.barter.status, 'Rejected');
  state = rejected.state;

  // Priya accepts Aarav's barter request
  const accepted = Core.respondToBarterRequest(
    state,
    'mem-priya',
    prop1.barter.id,
    'Accept',
    FIXED_NOW,
    storage
  );
  assert.equal(accepted.ok, true);
  assert.equal(accepted.barter.status, 'Accepted');
  state = accepted.state;

  // Zero-credit invariant: no credits or ledger changes from barter proposals/acceptance
  assert.equal(state.ledger.length, ledgerBefore);
  assert.equal(Core.getMemberById(state, 'mem-aarav').credits, aaravCreditsBefore);
  assert.equal(Core.getMemberById(state, 'mem-priya').credits, priyaCreditsBefore);

  // Simulate +1 Hr Overdue three times -> 1/3, 2/3, 3/3 (Barter Suspended)
  const warn1 = Core.simulateBarterOverdue(state, prop1.barter.id, FIXED_NOW + HOUR_MS, storage);
  assert.equal(warn1.ok, true);
  assert.equal(warn1.warnings, 1);
  assert.equal(warn1.restricted, false);
  state = warn1.state;

  const warn2 = Core.simulateBarterOverdue(state, prop1.barter.id, FIXED_NOW + 2 * HOUR_MS, storage);
  assert.equal(warn2.ok, true);
  assert.equal(warn2.warnings, 2);
  assert.equal(warn2.restricted, false);
  state = warn2.state;

  const warn3 = Core.simulateBarterOverdue(state, prop1.barter.id, FIXED_NOW + 3 * HOUR_MS, storage);
  assert.equal(warn3.ok, true);
  assert.equal(warn3.warnings, 3);
  assert.equal(warn3.restricted, true);
  state = warn3.state;

  const aaravAfterWarn = Core.getMemberById(state, 'mem-aarav');
  assert.equal(aaravAfterWarn.barterWarnings, 3);
  assert.equal(aaravAfterWarn.barterRestricted, true);

  // Blocked from proposing new barters once restricted
  const blockedBarter = Core.proposeBarterRequest(
    state,
    'mem-aarav',
    'skill-05',
    'skill-01',
    'Another swap',
    FIXED_NOW + 4 * HOUR_MS,
    storage
  );
  assert.equal(blockedBarter.ok, false);
  assert.equal(blockedBarter.code, 'BARTER_RESTRICTED');

  // CRITICAL: Standard credit bookings & Mentor Desk MUST stay fully functional while barterRestricted === true
  const openOffer = Core.getOfferById(state, 'skill-08'); // Music by Ananya (2 cr)
  const openSlot = Core.getOpenFutureSlots(openOffer, FIXED_NOW)[0];
  const creditBooking = Core.bookSession(state, 'mem-aarav', openOffer.id, openSlot.id, FIXED_NOW, storage);
  assert.equal(creditBooking.ok, true, 'Standard credit booking must still succeed when barterRestricted is true');
  state = creditBooking.state;

  const mentorCreate = Core.createSkillOffer(
    state,
    'mem-aarav',
    {
      title: 'Web Accessibility Audit Clinic',
      category: 'Programming',
      level: 'Beginner',
      duration: 30,
      creditCost: 2,
      slotStartTimes: [FIXED_NOW + 36 * HOUR_MS],
    },
    FIXED_NOW,
    storage
  );
  assert.equal(mentorCreate.ok, true, 'Mentor Desk offer creation must still succeed when barterRestricted is true');
});

test('Stage 4: Unified Leaderboard ranks Top Mentors & Top Skill Achievers accurately and Reset Demo restores clean state', () => {
  const Core = loadSkillSwapCore();
  const storage = createMemoryStorage();
  let state = Core.createInitialState(FIXED_NOW);
  Core.saveState(state, storage);

  // Complete BK-1001 so Aarav has 1 completed teaching session -> should rank #1 in Top Mentors
  state = Core.completeSessionAsMentor(state, 'mem-aarav', 'BK-1001', FIXED_NOW, storage).state;

  const topMentors = Core.computeTopMentorsLeaderboard(state);
  assert.equal(topMentors.length, 4);
  assert.equal(topMentors[0].memberId, 'mem-aarav');
  assert.equal(topMentors[0].completedSessions, 1);
  assert.equal(topMentors[0].rank, 1);
  // Remaining 3 mentors have 0 completed sessions -> ranked by avgRating descending
  assert.ok(topMentors[1].avgRating >= topMentors[2].avgRating);
  assert.ok(topMentors[2].avgRating >= topMentors[3].avgRating);

  // Priya passes Programming & Design quizzes -> 100 XP, 2 Verified Badges -> #1 Top Skill Achiever
  const progAns = Core.QUIZ_BANK.Programming.map((q) => q.correctIndex);
  const designAns = Core.QUIZ_BANK.Design.map((q) => q.correctIndex);
  state = Core.submitSkillQuiz(state, 'mem-priya', 'Programming', progAns, 'BK-1001', storage).state;
  state = Core.submitSkillQuiz(state, 'mem-priya', 'Design', designAns, null, storage).state;
  // Rohan passes Music quiz -> 50 XP, 1 Verified Badge -> #2 Top Skill Achiever
  const musicAns = Core.QUIZ_BANK.Music.map((q) => q.correctIndex);
  state = Core.submitSkillQuiz(state, 'mem-rohan', 'Music', musicAns, null, storage).state;

  const topAchievers = Core.computeTopSkillAchieversLeaderboard(state);
  assert.equal(topAchievers.length, 4);
  assert.equal(topAchievers[0].memberId, 'mem-priya');
  assert.equal(topAchievers[0].xp, 100);
  assert.equal(topAchievers[0].badgeCount, 2);
  assert.equal(topAchievers[1].memberId, 'mem-rohan');
  assert.equal(topAchievers[1].xp, 50);
  assert.equal(topAchievers[1].badgeCount, 1);

  // Reset Demo Data cleans all Stage 1-4 state
  const reset = Core.resetDemoState(storage, FIXED_NOW);
  assert.equal(reset.offers.length, 14);
  assert.equal(reset.bookings.length, 3);
  assert.equal(reset.barterRequests.length, 0);
  assert.equal(Core.getMemberById(reset, 'mem-priya').xp, 0);
  assert.equal(Core.getMemberById(reset, 'mem-aarav').barterWarnings, 0);
  assert.equal(Core.getMemberById(reset, 'mem-aarav').barterRestricted, false);
});
