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

test('initializes Stage 1 shared schema with 4 members, 14 offers, 3 seeded bookings, reconciled ledger, and empty barterRequests', () => {
  const state = Core.createInitialState(FIXED_NOW);

  assert.equal(state.rollNumber, '2601030027');
  assert.equal(Core.TABS.length, 5);
  assert.equal(state.members.length, 4);
  assert.equal(state.offers.length, 14);
  assert.equal(Array.isArray(state.barterRequests), true);
  assert.equal(state.barterRequests.length, 0);

  // Members schema & ledger balance invariant: balance === 10 + sum(ledger)
  for (const m of state.members) {
    assert.equal(m.xp, 0);
    assert.equal(Array.isArray(m.badges) && m.badges.length === 0, true);
    assert.ok(Array.isArray(m.interests) && m.interests.length > 0);
    assert.equal(m.barterWarnings, 0);
    assert.equal(m.barterRestricted, false);
    assert.equal(m.credits, 10 + Core.computeLedgerSum(state.ledger, m.id));
  }

  // Offers schema: all 5 categories, review objects, >=1 Fully Booked offer
  const cats = new Set(state.offers.map((o) => o.category));
  for (const c of Core.CATEGORIES) {
    assert.ok(cats.has(c), `Missing category ${c}`);
  }

  let fullyBookedCount = 0;
  for (const offer of state.offers) {
    assert.ok(offer.duration === 30 || offer.duration === 60);
    assert.ok(offer.creditCost >= 1 && offer.creditCost <= 5);
    assert.ok(Array.isArray(offer.ratings) && offer.ratings.length >= 1);
    for (const r of offer.ratings) {
      assert.ok(r.userId && r.userName && typeof r.stars === 'number' && r.review && r.date);
    }
    if (Core.getOpenFutureSlots(offer, FIXED_NOW).length === 0) {
      fullyBookedCount += 1;
    }
  }
  assert.ok(fullyBookedCount >= 1, 'Must have at least one Fully Booked offer');

  // 3 pre-seeded bookings: past-start, +5h, +1h
  assert.equal(state.bookings.length, 3);
  const hasPastBooked = state.bookings.some(
    (b) => b.status === 'Booked' && b.startTime < FIXED_NOW
  );
  const hasFiveHourBooked = state.bookings.some(
    (b) =>
      b.status === 'Booked' &&
      Math.abs(b.startTime - (FIXED_NOW + 5 * 60 * 60 * 1000)) < 60_000
  );
  const hasOneHourBooked = state.bookings.some(
    (b) =>
      b.status === 'Booked' &&
      Math.abs(b.startTime - (FIXED_NOW + 1 * 60 * 60 * 1000)) < 60_000
  );
  assert.equal(hasPastBooked, true);
  assert.equal(hasFiveHourBooked, true);
  assert.equal(hasOneHourBooked, true);
});

test('recommendations exclude own offers and Fully Booked offers, match interests/history, and react to interest toggles', () => {
  const storage = createMemoryStorage();
  let state = Core.loadState(storage, FIXED_NOW);

  const recs = Core.getRecommendations(state, 'mem-aarav', FIXED_NOW);
  assert.ok(recs.length > 0);
  for (const item of recs) {
    assert.notEqual(item.offer.mentorId, 'mem-aarav');
    assert.ok(Core.getOpenFutureSlots(item.offer, FIXED_NOW).length > 0);
    assert.ok(item.reason.length > 0);
  }

  // Toggle Academics on for Aarav and verify persistence
  state = Core.toggleMemberInterest(state, 'mem-aarav', 'Academics', storage);
  const reloaded = Core.loadState(storage, FIXED_NOW);
  const aarav = Core.getMemberById(reloaded, 'mem-aarav');
  assert.ok(aarav.interests.includes('Academics'));
});

test('combined real-time search, dual filters (category + level), and sorting work together', () => {
  const state = Core.createInitialState(FIXED_NOW);

  const designBeginnerPriya = Core.filterAndSortOffers(state.offers, {
    search: 'priya',
    category: 'Design',
    level: 'Beginner',
    sortBy: 'cost-asc',
  });
  assert.equal(designBeginnerPriya.length, 1);
  assert.equal(designBeginnerPriya[0].id, 'skill-05');

  const sortedByCostAsc = Core.filterAndSortOffers(state.offers, {
    search: '',
    category: 'ALL',
    level: 'ALL',
    sortBy: 'cost-asc',
  });
  for (let i = 1; i < sortedByCostAsc.length; i++) {
    assert.ok(sortedByCostAsc[i].creditCost >= sortedByCostAsc[i - 1].creditCost);
  }
});

test('enforces all 5 mandatory booking validation blocks and executes valid bookings with BK-XXXX and ledger reconciliation', () => {
  const storage = createMemoryStorage();
  let state = Core.loadState(storage, FIXED_NOW);

  // Block 5: Own offer
  const ownOffer = Core.getOfferById(state, 'skill-01');
  const ownOpenSlot = Core.getOpenFutureSlots(ownOffer, FIXED_NOW)[0];
  const ownRes = Core.bookSession(state, 'mem-aarav', ownOffer.id, ownOpenSlot.id, FIXED_NOW, storage);
  assert.equal(ownRes.ok, false);
  assert.equal(ownRes.code, 'OWN_OFFER');

  // Block 2a: Slot already booked (skill-14 is Fully Booked)
  const fullOffer = Core.getOfferById(state, 'skill-14');
  const fullRes = Core.bookSession(
    state,
    'mem-aarav',
    fullOffer.id,
    fullOffer.timeSlots[0].id,
    FIXED_NOW,
    storage
  );
  assert.equal(fullRes.ok, false);
  assert.equal(fullRes.code, 'SLOT_UNAVAILABLE');

  // Block 2b: Slot with startTime <= Date.now()
  const pastRes = Core.bookSession(
    state,
    'mem-rohan',
    'skill-01',
    'skill-01-slot-past',
    FIXED_NOW,
    storage
  );
  assert.equal(pastRes.ok, false);
  assert.equal(pastRes.code, 'SLOT_UNAVAILABLE');

  // Block 4: Overlapping [startTime, endTime] (Aarav has BK-1002 at +5h..+6h; skill-07 has slot at +5h30m..+6h30m)
  const overlapRes = Core.bookSession(
    state,
    'mem-aarav',
    'skill-07',
    'skill-07-slot-overlap',
    FIXED_NOW,
    storage
  );
  assert.equal(overlapRes.ok, false);
  assert.equal(overlapRes.code, 'TIME_OVERLAP');

  // Valid booking #1 for Aarav (balance 7 -> 4)
  const skill07 = Core.getOfferById(state, 'skill-07');
  const nonOverlapSlot = skill07.timeSlots.find((s) => s.id !== 'skill-07-slot-overlap' && !s.isBooked);
  const ok1 = Core.bookSession(state, 'mem-aarav', skill07.id, nonOverlapSlot.id, FIXED_NOW, storage);
  assert.equal(ok1.ok, true);
  assert.match(ok1.booking.id, /^BK-\d{4}$/);
  state = ok1.state;
  assert.equal(Core.getMemberById(state, 'mem-aarav').credits, 4);
  assert.equal(
    Core.getMemberById(state, 'mem-aarav').credits,
    10 + Core.computeLedgerSum(state.ledger, 'mem-aarav')
  );
  assert.equal(ok1.ledgerEntry.type, 'Booking');
  assert.equal(ok1.ledgerEntry.amount, -3);

  // Block 1: Insufficient credits (Aarav has 4 cr, skill-10 costs 5 cr)
  const expensiveOffer = Core.getOfferById(state, 'skill-10');
  const expSlot = Core.getOpenFutureSlots(expensiveOffer, FIXED_NOW)[0];
  const lowCreditRes = Core.bookSession(
    state,
    'mem-aarav',
    expensiveOffer.id,
    expSlot.id,
    FIXED_NOW,
    storage
  );
  assert.equal(lowCreditRes.ok, false);
  assert.equal(lowCreditRes.code, 'INSUFFICIENT_CREDITS');

  // Valid booking #2 for Aarav (now holds 3 active bookings: BK-1002, ok1, ok2; balance 4 -> 3)
  const cheapOffer = Core.getOfferById(state, 'skill-13'); // 1 cr
  const cheapSlot = Core.getOpenFutureSlots(cheapOffer, FIXED_NOW)[0];
  const ok2 = Core.bookSession(state, 'mem-aarav', cheapOffer.id, cheapSlot.id, FIXED_NOW, storage);
  assert.equal(ok2.ok, true);
  state = ok2.state;
  assert.equal(Core.getActiveLearnerBookings(state, 'mem-aarav').length, 3);
  assert.equal(Core.getMemberById(state, 'mem-aarav').credits, 3);

  // Block 3: Max 3 active Booked sessions reached
  const fourthOffer = Core.getOfferById(state, 'skill-06'); // 2 cr (affordable, but cap reached!)
  const fourthSlot = Core.getOpenFutureSlots(fourthOffer, FIXED_NOW)[0];
  const capRes = Core.bookSession(
    state,
    'mem-aarav',
    fourthOffer.id,
    fourthSlot.id,
    FIXED_NOW,
    storage
  );
  assert.equal(capRes.ok, false);
  assert.equal(capRes.code, 'MAX_ACTIVE_SESSIONS');

  // Persistence & Reset Demo Data
  const reloaded = Core.loadState(storage, FIXED_NOW);
  assert.equal(Core.getMemberById(reloaded, 'mem-aarav').credits, 3);
  assert.equal(reloaded.bookings.length, 5);

  const reset = Core.resetDemoState(storage, FIXED_NOW + 60_000);
  assert.equal(reset.bookings.length, 3);
  assert.equal(Core.getMemberById(reset, 'mem-aarav').credits, 7);
});
