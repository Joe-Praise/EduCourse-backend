import '../helpers/mocks.js';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { Types } from 'mongoose';
import app from '../../src/app.js';
import { Quiz } from '../../src/models/quizModel.js';
import { fakeRedis } from '../helpers/fakeRedis.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../helpers/db.js';

// GET /api/v1/admin/courses/:id/quiz/delivery, PRODUCER side of the shared contract.
// The fixture is a byte-for-byte copy of Succor's; both repositories pin its SHA-256
// (line endings normalised), as for the quiz acknowledgement contract.
const RAW = readFileSync('tests/fixtures/edcourse-quiz-delivery-status-contract.v1.json', 'utf8').replace(/\r\n/g, '\n');
const PINNED_SHA256 = '72b9eb07869a5c3478c556776b11a34d502ccdc3369a1c105e94bd63f89d9515';
interface ContractCase { id: string; response: { status: number; match?: string; body: unknown } }
const FIXTURE = JSON.parse(RAW) as { cases: ContractCase[] };

const courseId = new Types.ObjectId();
const DELIVERY = `${new Types.ObjectId().toString()}:callback:main`;
const SECRET = 'question-text-marker';
const QUESTIONS = [{ _id: new Types.ObjectId(), question: SECRET, options: ['a', 'b', 'c', 'd'], answer: 2 }];

const get = (query: Record<string, unknown> = {}, opts: { key?: string; course?: string } = {}) =>
  request(app)
    .get(`/api/v1/admin/courses/${opts.course ?? courseId}/quiz/delivery`)
    .set('x-agent-api-key', opts.key ?? process.env.AGENT_API_KEY!)
    .query({ moduleIndex: 1, deliveryId: DELIVERY, ...query });
const put = (deliveryId: string) =>
  request(app)
    .put(`/api/v1/admin/courses/${courseId}/quiz`)
    .set('x-agent-api-key', process.env.AGENT_API_KEY!)
    .set('x-delivery-id', deliveryId)
    .send({ moduleIndex: 1, questions: QUESTIONS.map(({ _id, ...q }) => q) });
const store = (over: Record<string, unknown>) =>
  Quiz.collection.insertOne({ courseId, moduleIndex: 1, status: 'ready', questions: QUESTIONS, deliveryId: null, active: true, ...over } as never);
/** The marker exactly as triggerQuizGeneration writes it. */
const marker = () =>
  Quiz.findOneAndUpdate(
    { courseId, moduleIndex: 1 },
    { $set: { status: 'pending', courseId, moduleIndex: 1 } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

const ARRANGE: Record<string, () => Promise<unknown>> = {
  applied: () => put(DELIVERY).expect(200),
  applied_then_regenerating: async () => { await put(DELIVERY).expect(200); await marker(); },
  other_delivery: async () => { await put(DELIVERY).expect(200); await put('newer:callback:main').expect(200); },
  other_without_delivery_id: () => store({}),
  other_soft_deleted: () => store({ active: false, questions: [] }),
  absent_no_quiz: async () => {},
  absent_empty_marker: marker,
  unauthorized: async () => {},
};
const fill = (v: unknown) =>
  JSON.parse(JSON.stringify(v).replaceAll('{courseId}', String(courseId)).replaceAll('{deliveryId}', DELIVERY));

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => { await clearTestDb(); fakeRedis.flushAll(); });

describe('quiz delivery status contract (producer)', () => {
  it('the fixture is pinned and every case is arranged', () => {
    expect(createHash('sha256').update(RAW).digest('hex')).toBe(PINNED_SHA256);
    expect(Object.keys(ARRANGE)).toEqual(FIXTURE.cases.map((c) => c.id));
  });

  it.each(FIXTURE.cases.map((c) => [c.id, c] as const))('%s', async (id, c) => {
    await ARRANGE[id]();
    const before = await Quiz.collection.find({}).toArray();
    const res = await get({}, id === 'unauthorized' ? { key: 'wrong' } : {});
    expect(res.status).toBe(c.response.status);
    if (c.response.match === 'subset') expect(res.body).toMatchObject(fill(c.response.body));
    else expect(res.body).toEqual(fill(c.response.body)); // exact: nothing extra is disclosed
    expect(res.text).not.toContain(SECRET);
    expect(await Quiz.collection.find({}).toArray()).toEqual(before); // read-only
  });
});

describe('quiz delivery status: request handling', () => {
  it('recognises an applied delivery that was later soft-deleted', async () => {
    await store({ deliveryId: DELIVERY, active: false });
    expect((await get()).body.state).toBe('applied');
  });

  it('answers per module, and accepts an uppercase course id', async () => {
    await put(DELIVERY).expect(200);
    expect((await get({ moduleIndex: 2 })).body.state).toBe('absent');
    const upper = await get({}, { course: String(courseId).toUpperCase() });
    expect(upper.body).toMatchObject({ state: 'applied', courseId: String(courseId) });
    expect(upper.headers['cache-control']).toBe('no-store');
  });

  it.each<[string, Record<string, unknown>, string?]>([
    ['module 0', { moduleIndex: 0 }],
    ['module 1.5', { moduleIndex: '1.5' }],
    ['module missing', { moduleIndex: undefined }],
    ['delivery missing', { deliveryId: undefined }],
    ['delivery repeated', { deliveryId: ['a', 'b'] }],
    ['delivery as an operator object', { 'deliveryId[$ne]': 'x', deliveryId: undefined }],
    ['delivery malformed', { deliveryId: 'a b' }],
    ['course malformed', {}, 'not-an-id'],
  ])('refuses %s', async (_label, query, course) => {
    expect((await get(query, { course })).status).toBe(400);
  });
});
