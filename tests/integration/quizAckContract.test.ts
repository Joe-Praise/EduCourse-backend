import '../helpers/mocks.js';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { Types } from 'mongoose';
import app from '../../src/app.js';
import { Quiz } from '../../src/models/quizModel.js';
import { fakeRedis } from '../helpers/fakeRedis.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../helpers/db.js';

// ---------------------------------------------------------------------------
// 4I.66 (M-H A6) — the shared quiz acknowledgement contract, PRODUCER side.
//
// tests/fixtures/edcourse-quiz-ack-contract.v1.json is a byte-for-byte copy of
// Succor's test/fixtures/edcourse-quiz-ack-contract.v1.json. Succor proves it
// CLASSIFIES every case as the fixture states (test/agents/quiz-ack-contract.test.ts);
// this file proves EdCourse PRODUCES every producer case, through the real Express
// app, the real handler and a real database.
//
// Both repositories pin the same SHA-256 (line endings normalised). There is no
// shared package or cross-repository CI, so the pin is the drift alarm: change the
// fixture in one repository and that repository's pin fails until the change is
// made deliberately — mirror it in the other.
// ---------------------------------------------------------------------------

const RAW = readFileSync('tests/fixtures/edcourse-quiz-ack-contract.v1.json', 'utf8').replace(/\r\n/g, '\n');
// 4I.67: re-pinned after the L3 fix moved concurrent_first_insert_same_delivery from
// `unsupported` into the producer cases (was 857b52b9…787e9c in 4I.66).
const PINNED_SHA256 = '0b376f6d5c833ee373920b72178f36441f29e45dda11e3fd253986be04840883';

interface ContractCase {
  id: string;
  producer: string | null;
  requestCourseIdCase?: 'upper';
  response: { status: number; body: unknown; match?: 'exact' | 'subset' };
}
const FIXTURE = JSON.parse(RAW) as { contract: string; version: number; cases: ContractCase[] };
const PRODUCER_CASES = FIXTURE.cases.filter((c) => c.producer !== null);

const courseId = new Types.ObjectId();
const DELIVERY = `${new Types.ObjectId().toString()}:callback:main`;
const q = (n: number) => ({ question: `Question ${n}?`, options: [`A${n}`, `B${n}`, `C${n}`, `D${n}`], answer: n % 4 });
const FOUR = [q(1), q(2), q(3), q(4)];

interface Arrangement {
  arrange?: () => Promise<void>;
  questions?: unknown[];
  key?: string;
}

function put(opts: { course: string; questions: unknown[]; key?: string }) {
  return request(app)
    .put(`/api/v1/admin/courses/${opts.course}/quiz`)
    .set('x-agent-api-key', opts.key ?? process.env.AGENT_API_KEY!)
    .set('x-delivery-id', DELIVERY)
    .send({ moduleIndex: 1, questions: opts.questions, agent_initiated: true });
}

const baseQuiz = (over: Record<string, unknown>) => ({
  _id: new Types.ObjectId(),
  courseId,
  moduleIndex: 1,
  status: 'ready',
  questions: [{ _id: new Types.ObjectId(), question: 'Old?', options: ['a', 'b', 'c', 'd'], answer: 0 }],
  generatedAt: new Date('2026-01-01T00:00:00Z'),
  deliveryId: null,
  active: true,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  ...over,
});

/** How to bring about the state each producer case describes. One per producer case, no more, no less. */
const ARRANGEMENTS: Record<string, Arrangement> = {
  persisted: {},
  persisted_over_pending_marker: {
    arrange: async () => {
      await Quiz.collection.insertOne(baseQuiz({ status: 'pending', questions: [] }));
    },
  },
  duplicate_delivery: {
    arrange: async () => {
      const first = await put({ course: courseId.toString(), questions: FOUR });
      expect(first.status).toBe(200);
    },
  },
  uppercase_course_id: {},
  soft_deleted: {
    arrange: async () => {
      await Quiz.collection.insertOne(baseQuiz({ active: false }));
    },
  },
  invalid_request: { questions: [{ ...q(1), options: ['only', 'three', 'options'] }, q(2), q(3), q(4)] },
  unauthorized: { key: 'not-the-agent-key' },
  receiver_error: {
    arrange: async () => {
      vi.spyOn(Quiz, 'findOneAndUpdate').mockRejectedValueOnce(new Error('connection reset by peer'));
    },
  },
};

/**
 * Producer cases that only a real concurrent race can bring about. They need the
 * server's `hangBeforeUpsertPerformsInsert` failpoint (`enableTestCommands`), which the
 * shared test database does not enable, so they are produced — against this same
 * fixture case — in the named suite instead of here.
 */
const PRODUCED_UNDER_RACE: Record<string, string> = {
  concurrent_first_insert_same_delivery: 'tests/integration/quizCallbackConcurrency.test.ts',
};

function substitute(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === 'string' && value in vars) return vars[value];
  if (Array.isArray(value)) return value.map((v) => substitute(v, vars));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, substitute(v, vars)]));
  }
  return value;
}

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await clearTestDb();
  fakeRedis.flushAll();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('4I.66 shared quiz-ack contract — EdCourse (producer)', () => {
  it('the fixture is the pinned v1 contract, and every producer case has exactly one arrangement', () => {
    expect(createHash('sha256').update(RAW).digest('hex')).toBe(PINNED_SHA256);
    expect(FIXTURE.contract).toBe('edcourse.quiz-persistence-ack');
    expect(FIXTURE.version).toBe(1);
    expect([...Object.keys(ARRANGEMENTS), ...Object.keys(PRODUCED_UNDER_RACE)].sort()).toEqual(PRODUCER_CASES.map((c) => c.id).sort());
    for (const id of Object.keys(ARRANGEMENTS)) expect(PRODUCED_UNDER_RACE[id], id).toBeUndefined();
  });

  it.each(PRODUCER_CASES.filter((c) => !(c.id in PRODUCED_UNDER_RACE)).map((c) => [c.id, c] as const))('produces %s exactly as the contract states', async (id, c) => {
    const a = ARRANGEMENTS[id];
    await a.arrange?.();
    const course = c.requestCourseIdCase === 'upper' ? courseId.toString().toUpperCase() : courseId.toString();

    const res = await put({ course, questions: a.questions ?? FOUR, key: a.key });

    expect(res.status).toBe(c.response.status);
    // The acknowledged quiz id must be the STORED quiz's id, read back from the database.
    const active = await Quiz.collection.find({ active: { $ne: false } }).toArray();
    const vars = { '{quizId}': active.length === 1 ? String(active[0]._id) : '<no single stored quiz>', '{courseId}': courseId.toString() };
    const expected = substitute(c.response.body, vars);
    if (c.response.match === 'exact') expect(res.body).toEqual(expected);
    else expect(res.body).toMatchObject(expected as object);
  });
});
