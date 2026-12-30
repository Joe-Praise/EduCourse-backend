import '../helpers/mocks.js';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import app from '../../src/app.js';
import * as agentService from '../../src/services/agentService.js';
import { Quiz } from '../../src/models/quizModel.js';
import { User } from '../../src/models/userModel.js';
import { Enrollment } from '../../src/models/enrollmentModel.js';
import { CourseModule } from '../../src/models/courseModuleModel.js';
import { Lesson } from '../../src/models/lessonModel.js';
import { fakeRedis } from '../helpers/fakeRedis.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../helpers/db.js';

// The learner-facing quiz API (read, submit) and the instructor's generate trigger.

const courseId = new Types.ObjectId();
const learnerId = new Types.ObjectId();
const outsiderId = new Types.ObjectId();
const instructorId = new Types.ObjectId();
const questionIds = [new Types.ObjectId(), new Types.ObjectId()];
const base = `/api/v1/courses/${courseId.toString()}/modules`;

const bearer = (id: Types.ObjectId) =>
  `Bearer ${jwt.sign({ id: id.toString() }, process.env.JWT_SECRET!, { expiresIn: '5m' })}`;
const read = (as: Types.ObjectId, moduleIndex: number | string = 1) =>
  request(app).get(`${base}/${moduleIndex}/quiz`).set('Authorization', bearer(as));
const submit = (as: Types.ObjectId, body: object) =>
  request(app).post(`${base}/1/quiz/submit`).set('Authorization', bearer(as)).send(body);
const generate = (as: Types.ObjectId) =>
  request(app).post(`${base}/1/generate-quiz`).set('Authorization', bearer(as));
const answersFor = (...picks: number[]) => ({
  answers: picks.map((answer, i) => ({ questionId: questionIds[i].toString(), answer })),
});

async function seedQuiz(status: 'pending' | 'ready' | 'failed' = 'ready', updatedAt = new Date(), empty = false) {
  await Quiz.collection.insertOne({
    courseId,
    moduleIndex: 1,
    status,
    questions: empty
      ? []
      : [
          { _id: questionIds[0], question: 'First?', options: ['a', 'b', 'c', 'd'], answer: 2 },
          { _id: questionIds[1], question: 'Second?', options: ['e', 'f', 'g', 'h'], answer: 0 },
        ],
    generatedAt: new Date(),
    active: true,
    createdAt: updatedAt,
    updatedAt,
  });
}

async function seedModule() {
  const moduleId = new Types.ObjectId();
  await CourseModule.collection.insertOne({
    _id: moduleId, courseId, title: 'Basics', moduleIndex: 1, section: 'Section 1', active: true,
  });
  await Lesson.collection.insertOne({
    moduleId, courseId, title: 'Lesson one', url: 'https://example.com', duration: '1:00', lessonIndex: 1, active: true,
  });
}

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await clearTestDb();
  fakeRedis.flushAll();
  await User.collection.insertMany([
    { _id: learnerId, name: 'Learner', email: 'l@example.com', role: ['user'], active: true },
    { _id: outsiderId, name: 'Outsider', email: 'o@example.com', role: ['user'], active: true },
    { _id: instructorId, name: 'Instructor', email: 'i@example.com', role: ['instructor'], active: true },
  ]);
  await Enrollment.collection.insertOne({ userId: learnerId, courseId, active: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('reading a quiz', () => {
  it('gives enrolled learners the questions without answers, cached or not', async () => {
    await seedQuiz();
    for (let i = 0; i < 2; i += 1) {
      const res = await read(learnerId);
      expect(res.status).toBe(200);
      expect(res.body.generationStatus).toBe('ready');
      expect(res.body.data.questions[0]).toEqual({
        _id: questionIds[0].toString(), question: 'First?', options: ['a', 'b', 'c', 'd'],
      });
      expect(JSON.stringify(res.body)).not.toContain('"answer"');
    }
  });

  it('refuses a user who is not enrolled, even when the quiz is cached', async () => {
    await seedQuiz();
    await read(learnerId);
    expect((await read(outsiderId)).status).toBe(403);
    expect((await submit(outsiderId, answersFor(2, 0))).status).toBe(403);
  });

  it('lets an instructor read without enrolling', async () => {
    await seedQuiz();
    expect((await read(instructorId)).status).toBe(200);
  });

  it('rejects a bad module index', async () => {
    expect((await read(learnerId, 'abc')).status).toBe(400);
    expect((await read(learnerId, 0)).status).toBe(400);
  });

  it('reports a pending job that never came back as failed', async () => {
    await seedQuiz('pending', new Date(Date.now() - 11 * 60 * 1000), true);
    expect((await read(instructorId)).body).toMatchObject({ data: null, generationStatus: 'failed' });
  });
});

describe('submitting a quiz', () => {
  beforeEach(() => seedQuiz());

  it('grades on the server and reveals the correct answers', async () => {
    const res = await submit(learnerId, answersFor(2, 3));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      score: 1,
      total: 2,
      results: [
        { questionId: questionIds[0].toString(), correct: true, correctAnswer: 2 },
        { questionId: questionIds[1].toString(), correct: false, correctAnswer: 0 },
      ],
    });
  });

  it('refuses incomplete or malformed answers without revealing anything', async () => {
    for (const body of [{}, { answers: 'x' }, { answers: [null] }, answersFor(2), answersFor(2, 4)]) {
      const res = await submit(learnerId, body);
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain('correctAnswer');
    }
  });

  it('asks for a reload when the quiz was regenerated meanwhile', async () => {
    const res = await submit(learnerId, {
      answers: [{ questionId: new Types.ObjectId().toString(), answer: 0 }],
    });
    expect(res.status).toBe(409);
  });
});

describe('generating a quiz', () => {
  const accepted = { accepted: true, projectId: 'p', agentType: 'quiz-generator' };

  it('is refused for learners', async () => {
    await seedModule();
    const trigger = vi.spyOn(agentService, 'safeTriggerAgent').mockResolvedValue(accepted);
    expect((await generate(learnerId)).status).toBe(403);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('dispatches once while a generation is running', async () => {
    await seedModule();
    const trigger = vi.spyOn(agentService, 'safeTriggerAgent').mockResolvedValue(accepted);
    expect((await generate(instructorId)).status).toBe(202);
    expect((await generate(instructorId)).status).toBe(202);
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('dispatches again once a pending job has timed out', async () => {
    await seedModule();
    await seedQuiz('pending', new Date(Date.now() - 11 * 60 * 1000), true);
    const trigger = vi.spyOn(agentService, 'safeTriggerAgent').mockResolvedValue(accepted);
    expect((await generate(instructorId)).status).toBe(202);
    expect(trigger).toHaveBeenCalledTimes(1);
    expect((await read(instructorId)).body.generationStatus).toBe('pending');
  });

  it('keeps serving the old quiz while a replacement is generated', async () => {
    await seedModule();
    await seedQuiz();
    await read(learnerId); // cache the ready quiz
    vi.spyOn(agentService, 'safeTriggerAgent').mockResolvedValue(accepted);
    await generate(instructorId);

    const res = await read(learnerId);
    expect(res.body.generationStatus).toBe('pending');
    expect(res.body.data.questions).toHaveLength(2);
  });

  it('marks the quiz failed when the agent service is unavailable', async () => {
    await seedModule();
    vi.spyOn(agentService, 'safeTriggerAgent').mockResolvedValue(null);
    expect((await generate(instructorId)).status).toBe(503);
    expect((await read(instructorId)).body.generationStatus).toBe('failed');
  });
});
