import '../helpers/mocks.js';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import app from '../../src/app.js';
import { Quiz } from '../../src/models/quizModel.js';
import { cacheManager } from '../../src/utils/cacheManager.js';
import { fakeRedis } from '../helpers/fakeRedis.js';

// ---------------------------------------------------------------------------
// 4I.66 (M-H A4) — the quiz callback under REAL concurrency.
//
// Succor can deliver the same quiz twice at once (a lease reclaim while the first
// worker is still sending), and two generations can race. These cases drive the
// real Express handler against a real MongoDB and its real unique
// {courseId, moduleIndex} index. Nothing fakes a database answer. Interleavings are
// made deterministic two ways:
//
//   • a pass-through GATE on the driver write: every request reaches its write
//     before any write runs (so both dedupe reads see the same state);
//   • the server's own `hangBeforeUpsertPerformsInsert` failpoint, which parks an
//     upsert AFTER its query found nothing and BEFORE it inserts — the exact window
//     of a first-insert race. It needs `enableTestCommands`, so this file starts its
//     own disposable in-memory replica set instead of tests/helpers/db.ts.
//
// The 4I.65 open question — "does MongoDB retry the losing upsert server-side?" —
// is answered empirically in the last block: it does for a pure-equality filter,
// and does NOT for handleQuiz's filter, because the Quiz soft-delete hook adds
// `active: { $ne: false }` (not an equality predicate).
//
// 4I.67 (L3 fix): the first-insert block no longer pins the defect. It proves the
// loser of a same-delivery race is acknowledged as a duplicate, and that every
// other occupant (another delivery, no delivery id, soft-deleted, not ready) and a
// failed re-check are still refused — each with a real E11000 observed at the write.
// ---------------------------------------------------------------------------

const FAILPOINT = 'hangBeforeUpsertPerformsInsert';
let replSet: MongoMemoryReplSet;

const courseId = new Types.ObjectId();
const delivery = () => `${new Types.ObjectId().toString()}:callback:main`;
const q = (n: number) => ({ question: `Question ${n}?`, options: [`A${n}`, `B${n}`, `C${n}`, `D${n}`], answer: n % 4 });
const QUESTIONS = [q(1), q(2), q(3), q(4)];
const OTHER = [q(5), q(6), q(7), q(8)];

/** Starts the request immediately (supertest is lazy until `.then`). `null` = a legacy sender with no X-Delivery-Id. */
function put(questions: unknown[], deliveryId: string | null) {
  let r = request(app)
    .put(`/api/v1/admin/courses/${courseId.toString()}/quiz`)
    .set('x-agent-api-key', process.env.AGENT_API_KEY!);
  if (deliveryId !== null) r = r.set('x-delivery-id', deliveryId);
  return r.send({ moduleIndex: 1, questions, agent_initiated: true }).then((res) => res);
}

const allQuizzes = () => Quiz.collection.find({}).toArray();
const admin = () => mongoose.connection.db!.admin();

/** Parks every upsert that is about to insert, until released. */
async function holdUpsertInserts() {
  const on = await admin().command({ configureFailPoint: FAILPOINT, mode: 'alwaysOn' });
  const base = on.count as number;
  return {
    reached: (n: number) =>
      admin().command({ waitForFailPoint: FAILPOINT, timesEntered: base + n, maxTimeMS: 15_000 }),
    release: () => admin().command({ configureFailPoint: FAILPOINT, mode: 'off' }),
  };
}

/** Pass-through gate: the real driver write runs, but only once `n` requests are waiting at it. */
function gateWrites(n: number) {
  const real = Quiz.collection.findOneAndUpdate.bind(Quiz.collection) as (...a: unknown[]) => Promise<unknown>;
  let arrived = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  vi.spyOn(Quiz.collection, 'findOneAndUpdate').mockImplementation((async (...args: unknown[]) => {
    arrived += 1;
    if (arrived >= n) open();
    await opened;
    return real(...args);
  }) as never);
  return { arrived: () => arrived };
}

const WRITE_METHODS = [
  'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'bulkWrite',
  'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'deleteOne', 'deleteMany',
] as const;

/**
 * Pass-through record of every write issued through the Quiz model's collection
 * (where the handler's writes go). Changes nothing: each real call runs and its real
 * result or error propagates. `code` is set when the database refused the write.
 */
function observeWrites() {
  const writes: { method: string; code?: number }[] = [];
  const coll = Quiz.collection as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  for (const method of WRITE_METHODS) {
    if (typeof coll[method] !== 'function') continue;
    const real = coll[method].bind(Quiz.collection);
    vi.spyOn(coll, method).mockImplementation((async (...args: unknown[]) => {
      try {
        const out = await real(...args);
        writes.push({ method });
        return out;
      } catch (err) {
        writes.push({ method, code: (err as { code?: number }).code });
        throw err;
      }
    }) as never);
  }
  return writes;
}

async function seedPendingMarker() {
  const doc = {
    _id: new Types.ObjectId(),
    courseId,
    moduleIndex: 1,
    status: 'pending',
    questions: [],
    generatedAt: new Date('2026-02-01T00:00:00Z'),
    active: true,
    createdAt: new Date('2026-02-01T00:00:00Z'),
    updatedAt: new Date('2026-02-01T00:00:00Z'),
  };
  await Quiz.collection.insertOne({ ...doc });
  return doc;
}

const questionTexts = (doc: { questions: { question: string }[] }) => doc.questions.map((x) => x.question);

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--setParameter', 'enableTestCommands=1'] }],
  });
  await mongoose.connect(replSet.getUri());
  await Quiz.init(); // the unique index must exist for any of this to be real
});
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});
beforeEach(async () => {
  await Quiz.collection.deleteMany({});
  fakeRedis.flushAll();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await admin().command({ configureFailPoint: FAILPOINT, mode: 'off' });
});

// ---------------------------------------------------------------------------
describe('production-shaped: the UI pending marker exists (the normal Generate Quiz flow)', () => {
  it('two simultaneous deliveries of the SAME delivery id both converge on one ready quiz, both acknowledged', async () => {
    const marker = await seedPendingMarker();
    const D = delivery();
    const gate = gateWrites(2);

    const [a, b] = await Promise.all([put(QUESTIONS, D), put(QUESTIONS, D)]);

    expect(gate.arrived(), 'both requests passed the dedupe read before either wrote').toBe(2);
    for (const r of [a, b]) {
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ ok: true, persisted: true, quiz: { id: String(marker._id), moduleIndex: 1, questionCount: 4, status: 'ready' } });
    }
    const stored = await allQuizzes();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ _id: marker._id, status: 'ready', deliveryId: D, active: true });
    expect(questionTexts(stored[0] as never)).toEqual(QUESTIONS.map((x) => x.question));
  });

  it('two simultaneous DIFFERENT generations: both acknowledged, one document, and it is never a torn mix', async () => {
    await seedPendingMarker();
    const [D1, D2] = [delivery(), delivery()];
    gateWrites(2);

    const [a, b] = await Promise.all([put(QUESTIONS, D1), put(OTHER, D2)]);

    expect([a.status, b.status]).toEqual([200, 200]);
    const stored = await allQuizzes();
    expect(stored).toHaveLength(1);
    // Last writer wins, atomically: the stored questions belong to the stored delivery id.
    const expected = stored[0].deliveryId === D1 ? QUESTIONS : OTHER;
    expect([D1, D2]).toContain(stored[0].deliveryId);
    expect(questionTexts(stored[0] as never)).toEqual(expected.map((x) => x.question));
  });
});

// ---------------------------------------------------------------------------
describe('first-insert race: NO quiz stored yet (4I.65 L3, fixed in 4I.67)', () => {
  // 4I.66 measured the defect here: the loser of a same-delivery first insert was
  // refused 409 QUIZ_IDENTITY_CONFLICT although ITS OWN delivery was the one stored,
  // and Succor recorded that as `rejected` (job dead, quiz readable). 4I.67 re-reads
  // the stored quiz after E11000 and acknowledges it as a duplicate ONLY when it is
  // this exact delivery, active and ready. Every other occupant stays a refusal.

  /** Native driver handle: arranges state without passing through the Quiz model (or the write observer below). */
  const raw = () => mongoose.connection.db!.collection(Quiz.collection.collectionName);

  /** A quiz document as handleQuiz stores it, with overrides for the occupant under test. */
  const occupant = (over: Record<string, unknown>) => ({
    _id: new Types.ObjectId(),
    courseId,
    moduleIndex: 1,
    status: 'ready',
    questions: QUESTIONS.map((x) => ({ _id: new Types.ObjectId(), ...x })),
    generatedAt: new Date('2026-03-01T00:00:00Z'),
    deliveryId: null as string | null,
    active: true,
    createdAt: new Date('2026-03-01T00:00:00Z'),
    updatedAt: new Date('2026-03-01T00:00:00Z'),
    ...over,
  });

  // Deterministic: the handler request's upsert has looked (nothing there) and is
  // parked just before inserting; `occupier` is then committed for the same course
  // module — exactly what a concurrent winner leaves behind; the request is released
  // and its insert hits the real unique index.
  async function loseFirstInsertRace(D: string | null, occupier: Record<string, unknown>, onParked?: () => void) {
    const hold = await holdUpsertInserts();
    const loser = put(QUESTIONS, D);
    await hold.reached(1);
    await raw().insertOne({ ...occupier });
    onParked?.();
    await hold.release();
    return loser;
  }

  it('L3: the loser of a same-delivery first insert is acknowledged as a duplicate of the stored quiz, with no second write', async () => {
    const D = delivery();
    const winner = occupant({ deliveryId: D });
    const writes = observeWrites();
    const bust = vi.spyOn(cacheManager, 'remove');

    const res = await loseFirstInsertRace(D, winner);

    expect(writes, 'the loser issued ONE write (its upsert) and it hit the real unique index').toEqual([
      { method: 'findOneAndUpdate', code: 11000 },
    ]);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      persisted: true,
      duplicate: true,
      quiz: { id: String(winner._id), courseId: courseId.toString(), moduleIndex: 1, questionCount: 4, status: 'ready' },
    });
    expect(await allQuizzes(), 'the stored quiz is byte-for-byte the winner').toEqual([winner]);
    expect(bust, 'the cache is busted exactly as on the step-1 duplicate path').toHaveBeenCalledWith(`quiz:${courseId.toString()}:1`);
  });

  it('produces the shared contract case concurrent_first_insert_same_delivery exactly (fixture revised in 4I.67)', async () => {
    const contract = JSON.parse(readFileSync('tests/fixtures/edcourse-quiz-ack-contract.v1.json', 'utf8')) as {
      cases: { id: string; response: { status: number; body: unknown; match: string }; consumer: unknown }[];
    };
    const c = contract.cases.find((x) => x.id === 'concurrent_first_insert_same_delivery');
    expect(c, 'the case is in the shared fixture').toBeDefined();
    const D = delivery();
    const winner = occupant({ deliveryId: D });

    const res = await loseFirstInsertRace(D, winner);

    expect(c!.response.match).toBe('exact');
    expect(res.status).toBe(c!.response.status);
    const vars: Record<string, string> = { '{quizId}': String(winner._id), '{courseId}': courseId.toString() };
    const expected = JSON.parse(JSON.stringify(c!.response.body), (_k, v) => (typeof v === 'string' && v in vars ? vars[v] : v));
    expect(res.body).toEqual(expected);
  });

  it('two genuinely simultaneous handler requests for the same delivery: both acknowledged, one quiz, one successful write', async () => {
    const D = delivery();
    const writes = observeWrites();
    const hold = await holdUpsertInserts();
    const pending = [put(QUESTIONS, D), put(QUESTIONS, D)];
    await hold.reached(2); // both passed the dedupe read and the soft-delete check, neither has inserted
    await hold.release();
    const results = await Promise.all(pending);

    expect(writes, 'two upserts: one inserted, the other hit the real unique index').toHaveLength(2);
    expect(writes.filter((w) => w.method === 'findOneAndUpdate' && w.code === undefined)).toHaveLength(1);
    expect(writes.filter((w) => w.method === 'findOneAndUpdate' && w.code === 11000)).toHaveLength(1);
    const stored = await allQuizzes();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ status: 'ready', deliveryId: D, active: true });
    expect(questionTexts(stored[0] as never)).toEqual(QUESTIONS.map((x) => x.question));
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(results.map((r) => r.body.duplicate).sort(), 'the winner wrote; the loser is the duplicate').toEqual([false, true]);
    for (const r of results) {
      expect(r.body).toEqual({
        ok: true,
        persisted: true,
        duplicate: r.body.duplicate,
        quiz: { id: String(stored[0]._id), courseId: courseId.toString(), moduleIndex: 1, questionCount: 4, status: 'ready' },
      });
    }
    // Recorded for the 4I.67 report (4I.66 recorded `HTTP 200, 409` here).
    console.info(`[4I.67 L3 probe] simultaneous same-delivery first inserts → HTTP ${results.map((r) => r.status).join(', ')}`);
  });

  it('a DIFFERENT delivery stored by the winner is not acknowledged: 409 QUIZ_IDENTITY_CONFLICT, winner untouched, no second write', async () => {
    const winner = occupant({ deliveryId: delivery(), questions: OTHER.map((x) => ({ _id: new Types.ObjectId(), ...x })) });
    const writes = observeWrites();

    const res = await loseFirstInsertRace(delivery(), winner);

    expect(writes).toEqual([{ method: 'findOneAndUpdate', code: 11000 }]);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ status: 'fail', code: 'QUIZ_IDENTITY_CONFLICT' });
    expect(res.body.persisted).toBeUndefined();
    expect(await allQuizzes()).toEqual([winner]);
  });

  it('a legacy sender (no X-Delivery-Id) is never matched to a stored quiz that has none: 409, not a duplicate', async () => {
    // null must never equal null: a delivery without an identity cannot prove it is the stored one.
    const winner = occupant({ deliveryId: null });
    const writes = observeWrites();

    const res = await loseFirstInsertRace(null, winner);

    expect(writes).toEqual([{ method: 'findOneAndUpdate', code: 11000 }]);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ status: 'fail', code: 'QUIZ_IDENTITY_CONFLICT' });
    expect(res.body.persisted).toBeUndefined();
    expect(await allQuizzes()).toEqual([winner]);
  });

  it('a SOFT-DELETED quiz carrying the same delivery id is never acknowledged, restored or overwritten: 409 QUIZ_SOFT_DELETED', async () => {
    const D = delivery();
    const deleted = occupant({ deliveryId: D, active: false });
    const writes = observeWrites();

    const res = await loseFirstInsertRace(D, deleted);

    expect(writes).toEqual([{ method: 'findOneAndUpdate', code: 11000 }]);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ status: 'fail', code: 'QUIZ_SOFT_DELETED' });
    expect(res.body.persisted).toBeUndefined();
    expect(await allQuizzes(), 'still soft-deleted, byte for byte').toEqual([deleted]);
  });

  it('a NOT-READY record carrying the same delivery id is not acknowledged as persisted: 409, record untouched', async () => {
    const D = delivery();
    const notReady = occupant({ deliveryId: D, status: 'pending', questions: [] });
    const writes = observeWrites();

    const res = await loseFirstInsertRace(D, notReady);

    expect(writes).toEqual([{ method: 'findOneAndUpdate', code: 11000 }]);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ status: 'fail', code: 'QUIZ_IDENTITY_CONFLICT' });
    expect(res.body.persisted).toBeUndefined();
    expect(await allQuizzes()).toEqual([notReady]);
  });

  it('a FAILED re-check fails safe: 500 with no acknowledgement and nothing written; the redelivery then converges', async () => {
    // The race is real; only the post-E11000 re-read is made to fail (a dropped
    // connection), because that failure cannot be produced on demand otherwise.
    const D = delivery();
    const winner = occupant({ deliveryId: D });
    const realFindOne = Quiz.collection.findOne.bind(Quiz.collection) as (...a: unknown[]) => Promise<unknown>;
    let armed = false;
    let failedRechecks = 0;
    vi.spyOn(Quiz.collection, 'findOne').mockImplementation((async (filter: Record<string, unknown>, ...rest: unknown[]) => {
      // Only a hooked read (`active: { $ne: false }`) issued after the race: the re-check.
      // The raw soft-delete check (`active: false`) passes through.
      if (armed && typeof filter?.active === 'object') {
        failedRechecks += 1;
        throw new Error('connection reset by peer');
      }
      return realFindOne(filter, ...rest);
    }) as never);
    const writes = observeWrites();

    const res = await loseFirstInsertRace(D, winner, () => (armed = true));

    expect(failedRechecks, 'the re-check ran and failed').toBe(1);
    expect(writes).toEqual([{ method: 'findOneAndUpdate', code: 11000 }]);
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ status: 'error' });
    expect(res.body.ok).toBeUndefined();
    expect(res.body.persisted).toBeUndefined();
    expect(await allQuizzes()).toEqual([winner]);

    // Succor retries a 5xx with the SAME X-Delivery-Id; that redelivery is recognised
    // by the step-1 dedupe read and acknowledged without a write.
    vi.restoreAllMocks();
    const again = await put(QUESTIONS, D);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ persisted: true, duplicate: true, quiz: { id: String(winner._id) } });
    expect(await allQuizzes()).toEqual([winner]);
  });
});

// ---------------------------------------------------------------------------
describe('4I.65 open question: does MongoDB retry the losing upsert itself?', () => {
  async function raceRawUpsert(filter: Record<string, unknown>) {
    const hold = await holdUpsertInserts();
    const upsert = Quiz.collection
      .findOneAndUpdate(filter, { $set: { status: 'ready', questions: [] } }, { upsert: true, returnDocument: 'after' })
      .then((doc) => ({ ok: true as const, doc }), (err) => ({ ok: false as const, err }));
    await hold.reached(1);
    await Quiz.collection.insertOne({ courseId, moduleIndex: 1, status: 'pending', questions: [], active: true });
    await hold.release();
    return upsert;
  }

  it('YES for a pure-equality filter on the unique key: the server retries and updates the winner', async () => {
    const r = await raceRawUpsert({ courseId, moduleIndex: 1 });
    expect(r.ok).toBe(true);
    expect(await Quiz.collection.countDocuments({})).toBe(1);
  });

  it("NO for handleQuiz's filter: the soft-delete hook's `active: { $ne: false }` makes it ineligible → E11000", async () => {
    const r = await raceRawUpsert({ courseId, moduleIndex: 1, active: { $ne: false } });
    expect(r.ok).toBe(false);
    expect(!r.ok && (r.err as { code?: number }).code).toBe(11000);
    expect(await Quiz.collection.countDocuments({})).toBe(1);
  });
});
