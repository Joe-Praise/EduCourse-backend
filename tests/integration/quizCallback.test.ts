import '../helpers/mocks.js';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import app from '../../src/app.js';
import { Quiz } from '../../src/models/quizModel.js';
import { User } from '../../src/models/userModel.js';
import { Enrollment } from '../../src/models/enrollmentModel.js';
import { cacheManager } from '../../src/utils/cacheManager.js';
import { fakeRedis } from '../helpers/fakeRedis.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../helpers/db.js';

// PUT /api/v1/admin/courses/:id/quiz — the quiz-generator persistence contract
// (4I.64). agent-service marks a quiz job `succeeded` only on the acknowledgement
// this route returns, so every case below asserts BOTH the HTTP response AND the
// stored document: a response must never claim a write that did not happen, and a
// rejection must never leave a partial or altered quiz behind.
//
// Everything is real except Redis and the rate limiter (tests/helpers/mocks.ts):
// the Express app, the agent-key middleware, the Quiz model with its soft-delete
// query hook, and the unique {courseId, moduleIndex} index (built by connectTestDb).

const courseId = new Types.ObjectId();
const learnerId = new Types.ObjectId();
const DELIVERY = `${new Types.ObjectId().toString()}:callback:main`;

const q = (n: number, answer = n % 4) => ({
  question: `Question ${n}?`,
  options: [`A${n}`, `B${n}`, `C${n}`, `D${n}`],
  answer,
});
const QUESTIONS = [q(1), q(2), q(3), q(4)];
const body = (overrides: Record<string, unknown> = {}) => ({
  moduleIndex: 1,
  questions: QUESTIONS,
  agent_initiated: true,
  ...overrides,
});

function put(
  payload: unknown,
  opts: { key?: string | null; deliveryId?: string; course?: string } = {},
) {
  let r = request(app).put(`/api/v1/admin/courses/${opts.course ?? courseId.toString()}/quiz`);
  if (opts.key !== null) r = r.set('x-agent-api-key', opts.key ?? process.env.AGENT_API_KEY!);
  if (opts.deliveryId !== undefined) r = r.set('x-delivery-id', opts.deliveryId);
  return r.send(payload as object);
}

const bearer = (id: Types.ObjectId) =>
  `Bearer ${jwt.sign({ id: id.toString() }, process.env.JWT_SECRET!, { expiresIn: '5m' })}`;
const learnerRead = (moduleIndex = 1) =>
  request(app)
    .get(`/api/v1/courses/${courseId.toString()}/modules/${moduleIndex}/quiz`)
    .set('Authorization', bearer(learnerId));

/** Every stored quiz, soft-deleted ones included (bypasses the query hook). */
const allQuizzes = () => Quiz.collection.find({}).toArray();

/**
 * A pass-through observer on the driver-level write Mongoose issues for
 * `Quiz.findOneAndUpdate`. It changes nothing (the real call runs and its real
 * result or error propagates) — it only records errors, so a test can prove which
 * branch the database actually drove.
 */
function observeWriteErrors(): unknown[] {
  const errors: unknown[] = [];
  const real = Quiz.collection.findOneAndUpdate.bind(Quiz.collection) as (...a: unknown[]) => Promise<unknown>;
  vi.spyOn(Quiz.collection, 'findOneAndUpdate').mockImplementation((async (...args: unknown[]) => {
    try {
      return await real(...args);
    } catch (err) {
      errors.push(err);
      throw err;
    }
  }) as never);
  return errors;
}

function softDeletedDoc() {
  return {
    _id: new Types.ObjectId(),
    courseId,
    moduleIndex: 1,
    status: 'ready',
    questions: [{ _id: new Types.ObjectId(), question: 'Old?', options: ['a', 'b', 'c', 'd'], answer: 0 }],
    generatedAt: new Date('2026-01-01T00:00:00Z'),
    deliveryId: null,
    active: false,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-02T00:00:00Z'),
  };
}

async function seedSoftDeleted() {
  const doc = softDeletedDoc();
  await Quiz.collection.insertOne({ ...doc });
  return doc;
}

async function seedActive(status: 'pending' | 'ready' = 'ready') {
  const doc = {
    _id: new Types.ObjectId(),
    courseId,
    moduleIndex: 1,
    status,
    questions:
      status === 'ready'
        ? [{ _id: new Types.ObjectId(), question: 'Existing?', options: ['w', 'x', 'y', 'z'], answer: 3 }]
        : [],
    generatedAt: new Date('2026-02-01T00:00:00Z'),
    active: true,
    createdAt: new Date('2026-02-01T00:00:00Z'),
    updatedAt: new Date('2026-02-01T00:00:00Z'),
  };
  await Quiz.collection.insertOne(doc);
  return doc;
}

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await clearTestDb();
  fakeRedis.flushAll();
  await User.collection.insertOne({
    _id: learnerId, name: 'Learner', email: 'learner@example.com', role: ['user'], active: true,
  });
  await Enrollment.collection.insertOne({ userId: learnerId, courseId, active: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('quiz callback — successful persistence', () => {
  it('1. inserts a new quiz and acknowledges the stored record', async () => {
    const res = await put(body(), { deliveryId: DELIVERY });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      persisted: true,
      duplicate: false,
      quiz: { courseId: courseId.toString(), moduleIndex: 1, questionCount: 4, status: 'ready' },
    });

    const stored = await allQuizzes();
    expect(stored).toHaveLength(1);
    expect(String(stored[0]._id)).toBe(res.body.quiz.id);
    expect(stored[0]).toMatchObject({ moduleIndex: 1, status: 'ready', active: true, deliveryId: DELIVERY });
    expect(stored[0].questions.map((x: { question: string }) => x.question)).toEqual(
      QUESTIONS.map((x) => x.question),
    );
  });

  it('2. updates an existing active quiz in place (the UI pending marker becomes ready)', async () => {
    const marker = await seedActive('pending');

    const res = await put(body(), { deliveryId: DELIVERY });

    expect(res.status).toBe(200);
    expect(res.body.quiz.id).toBe(String(marker._id));
    const stored = await allQuizzes();
    expect(stored).toHaveLength(1);
    expect(String(stored[0]._id)).toBe(String(marker._id));
    expect(stored[0].status).toBe('ready');
    expect(stored[0].generatedAt.getTime()).toBeGreaterThan(marker.generatedAt.getTime());
  });

  it('3. replaces the question set wholesale on a valid write — and only on a valid write', async () => {
    const existing = await seedActive('ready');

    // An invalid payload leaves the stored questions exactly as they were.
    const bad = await put(body({ questions: [{ ...q(1), options: ['only', 'three', 'options'] }] }));
    expect(bad.status).toBe(400);
    expect((await allQuizzes())[0].questions).toEqual(existing.questions);

    // A valid payload replaces the whole array (no merge with the old question).
    const ok = await put(body());
    expect(ok.status).toBe(200);
    const stored = (await allQuizzes())[0];
    expect(stored.questions).toHaveLength(4);
    expect(stored.questions.some((x: { question: string }) => x.question === 'Existing?')).toBe(false);
  });
});

describe('quiz callback — soft-deleted quiz collision', () => {
  it('4. is refused with an explicit 409 QUIZ_SOFT_DELETED, never a success', async () => {
    await seedSoftDeleted();

    const res = await put(body(), { deliveryId: DELIVERY });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ status: 'fail', code: 'QUIZ_SOFT_DELETED' });
    expect(res.body.persisted).toBeUndefined();
    expect(res.body.ok).toBeUndefined();
  });

  it('5. leaves the soft-deleted quiz byte-for-byte unchanged and creates nothing', async () => {
    const original = await seedSoftDeleted();

    await put(body(), { deliveryId: DELIVERY });

    const stored = await allQuizzes();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toEqual(original); // not restored, not overwritten, deliveryId not stamped
  });

  it('6a. a REAL unique-index collision (E11000) is classified as QUIZ_SOFT_DELETED, not a 400', async () => {
    // 4I.66 (A1). The quiz is soft-deleted in the window BETWEEN the handler's
    // pre-write check and its write — the race the post-E11000 re-check exists for,
    // and the 4I.63 failure mode. Nothing here fakes a database answer: the
    // pre-check reads the real (empty) collection, the soft-deleted row is then
    // really inserted, and the real upsert hits the real unique index.
    const original = softDeletedDoc();
    const realFindOne = Quiz.collection.findOne.bind(Quiz.collection);
    const softDeleteChecks: unknown[] = [];
    vi.spyOn(Quiz.collection, 'findOne').mockImplementation((async (filter: Record<string, unknown>, ...rest: unknown[]) => {
      const found = await (realFindOne as (...a: unknown[]) => Promise<unknown>)(filter, ...rest);
      if (filter?.active === false) {
        softDeleteChecks.push(found);
        // The concurrent soft-delete lands right after the pre-check has looked.
        if (softDeleteChecks.length === 1) await Quiz.collection.insertOne({ ...original });
      }
      return found;
    }) as never);
    const writeErrors = observeWriteErrors();

    const res = await put(body(), { deliveryId: DELIVERY });

    expect(softDeleteChecks[0], 'the pre-check truly saw no soft-deleted quiz').toBeNull();
    expect(writeErrors.map((e) => (e as { code?: number }).code), 'the write itself raised a real E11000').toEqual([11000]);
    expect(softDeleteChecks, 'the post-E11000 re-check ran and found the row').toHaveLength(2);
    expect(softDeleteChecks[1]).toMatchObject({ _id: original._id });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('QUIZ_SOFT_DELETED');
    expect(res.body.persisted).toBeUndefined();
    expect(await allQuizzes()).toEqual([original]);
  });

  it('6a-control. the pre-4I.66 one-shot findOne mock never reached the write (why 6a was rewritten)', async () => {
    // The previous 6a hid the soft-deleted row with ONE mocked `Quiz.collection.findOne`.
    // Mongoose routes the dedupe read (`Quiz.findOne`, step 1) through that same
    // collection method, so the dedupe read consumed the mock, the real pre-check
    // found the row, and the 409 came from the PRE-check — the E11000 branch never
    // ran. Pinned so the gap cannot quietly return.
    await seedSoftDeleted();
    vi.spyOn(Quiz.collection, 'findOne').mockResolvedValueOnce(null);
    const write = vi.spyOn(Quiz, 'findOneAndUpdate');

    const res = await put(body(), { deliveryId: DELIVERY });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('QUIZ_SOFT_DELETED');
    expect(write, 'the old mock never let the write run').not.toHaveBeenCalled();
  });

  it('6b. an E11000 with no soft-deleted row behind it is QUIZ_IDENTITY_CONFLICT, and nothing is written', async () => {
    // Every read is blinded (including the post-E11000 re-check), so the handler
    // cannot attribute the collision to a soft-deleted quiz. The collision itself is
    // still the real unique index, observed below. The genuinely concurrent version
    // of this branch is tests/integration/quizCallbackConcurrency.test.ts.
    const original = await seedSoftDeleted();
    vi.spyOn(Quiz.collection, 'findOne').mockResolvedValue(null);
    const writeErrors = observeWriteErrors();

    const res = await put(body(), { deliveryId: DELIVERY });

    expect(writeErrors.map((e) => (e as { code?: number }).code), 'the write raised a real E11000').toEqual([11000]);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('QUIZ_IDENTITY_CONFLICT');
    expect(await allQuizzes()).toEqual([original]);
  });

  it('the learner read is unchanged: a soft-deleted quiz stays hidden after the rejection', async () => {
    await seedSoftDeleted();
    await put(body());

    const res = await learnerRead();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ data: null, generationStatus: 'not_requested' });
  });
});

describe('quiz callback — validation never creates or partially persists a quiz', () => {
  const cases: [string, unknown, { course?: string; deliveryId?: string }?][] = [
    ['a question with 3 options (schema validator)', body({ questions: [{ ...q(1), options: ['a', 'b', 'c'] }] })],
    ['an answer outside 0..3 (schema validator)', body({ questions: [q(1, 4)] })],
    ['a question with no text (schema validator)', body({ questions: [{ options: ['a', 'b', 'c', 'd'], answer: 0 }] })],
    ['moduleIndex 0', body({ moduleIndex: 0 })],
    ['moduleIndex as a string', body({ moduleIndex: '1' })],
    ['a fractional moduleIndex', body({ moduleIndex: 1.5 })],
    ['an empty question list', body({ questions: [] })],
    ['questions that are not an array', body({ questions: 'nope' })],
    ['a malformed course id', body(), { course: 'not-an-object-id' }],
    ['a malformed X-Delivery-Id', body(), { deliveryId: 'bad id with spaces' }],
  ];

  it.each(cases)('7. rejects %s with 400 and writes nothing', async (_label, payload, opts) => {
    const res = await put(payload, opts ?? {});
    expect(res.status).toBe(400);
    expect(res.body.persisted).toBeUndefined();
    expect(await allQuizzes()).toHaveLength(0);
  });
});

describe('quiz callback — authentication', () => {
  it('8. a missing or wrong agent key is 401 and mutates nothing', async () => {
    const existing = await seedActive('ready');

    const missing = await put(body(), { key: null });
    const wrong = await put(body(), { key: 'not-the-agent-key' });

    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(await allQuizzes()).toEqual([existing]);
  });
});

describe('quiz callback — duplicate delivery (X-Delivery-Id idempotency)', () => {
  it('9a. a redelivery of the same delivery is acknowledged as a duplicate and rewrites nothing', async () => {
    const first = await put(body(), { deliveryId: DELIVERY });
    const afterFirst = await allQuizzes();

    const second = await put(body(), { deliveryId: DELIVERY });

    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ persisted: true, duplicate: true });
    expect(second.body.quiz.id).toBe(first.body.quiz.id);
    // Same document, same question sub-ids, same generatedAt: no second write.
    expect(await allQuizzes()).toEqual(afterFirst);
  });

  it('9b. a DIFFERENT delivery (a new generation) replaces the quiz — still one document', async () => {
    await put(body(), { deliveryId: DELIVERY });
    const other = `${new Types.ObjectId().toString()}:callback:main`;

    const res = await put(body({ questions: [q(9), q(10), q(11), q(12)] }), { deliveryId: other });

    expect(res.status).toBe(200);
    expect(res.body.duplicate).toBe(false);
    const stored = await allQuizzes();
    expect(stored).toHaveLength(1);
    expect(stored[0].deliveryId).toBe(other);
    expect(stored[0].questions[0].question).toBe('Question 9?');
  });

  it('9c. without X-Delivery-Id (legacy sender) a repeat still writes one document, never two', async () => {
    await put(body());
    const res = await put(body());

    expect(res.status).toBe(200);
    expect(res.body.duplicate).toBe(false);
    const stored = await allQuizzes();
    expect(stored).toHaveLength(1);
    expect(stored[0].deliveryId).toBeNull();
  });
});

describe('quiz callback — failures are never reported as success', () => {
  it('10. a failed database write is a 500 with no persistence acknowledgement', async () => {
    vi.spyOn(Quiz, 'findOneAndUpdate').mockRejectedValueOnce(new Error('connection reset by peer'));

    const res = await put(body(), { deliveryId: DELIVERY });

    expect(res.status).toBe(500);
    expect(res.body.status).toBe('error');
    expect(res.body.persisted).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/connection reset/); // no internals leaked
    expect(await allQuizzes()).toHaveLength(0);
  });

  it('11a. a write the database did not return is a 500, not a silent success', async () => {
    vi.spyOn(Quiz, 'findOneAndUpdate').mockResolvedValueOnce(null as never);

    const res = await put(body(), { deliveryId: DELIVERY });

    expect(res.status).toBe(500);
    expect(res.body.persisted).toBeUndefined();
  });

  it('11b. a cache failure AFTER the write is a 500 (never a false 200); the redelivery is acknowledged', async () => {
    vi.spyOn(cacheManager, 'remove').mockRejectedValueOnce(new Error('redis down'));

    const failed = await put(body(), { deliveryId: DELIVERY });
    expect(failed.status).toBe(500);
    expect(failed.body.persisted).toBeUndefined();
    expect(await allQuizzes()).toHaveLength(1); // the write DID land — 500 means "not confirmed", not "not written"

    const redelivered = await put(body(), { deliveryId: DELIVERY });
    expect(redelivered.status).toBe(200);
    expect(redelivered.body).toMatchObject({ persisted: true, duplicate: true });
    expect(await allQuizzes()).toHaveLength(1);
  });
});

describe('quiz callback — learner visibility', () => {
  it('12. a persisted quiz is immediately readable by an enrolled learner, without answers or the delivery id', async () => {
    const before = await learnerRead();
    expect(before.body.generationStatus).toBe('not_requested');

    await put(body(), { deliveryId: DELIVERY });

    const res = await learnerRead();
    expect(res.status).toBe(200);
    expect(res.body.generationStatus).toBe('ready');
    expect(res.body.data.questions).toHaveLength(4);
    expect(res.body.data.questions[1].question).toBe(QUESTIONS[1].question);
    expect(JSON.stringify(res.body)).not.toContain('"answer"');
    expect(res.body.data.deliveryId).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(DELIVERY);
  });

  it('12b. a cached quiz is invalidated by a new persisted generation', async () => {
    await put(body(), { deliveryId: DELIVERY });
    await learnerRead(); // populates the cache

    await put(body({ questions: [q(21), q(22), q(23), q(24)] }), {
      deliveryId: `${new Types.ObjectId().toString()}:callback:main`,
    });

    const res = await learnerRead();
    expect(res.body.data.questions[0].question).toBe('Question 21?');
  });
});
