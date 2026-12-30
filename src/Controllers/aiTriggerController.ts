import type { Request, Response, NextFunction } from 'express';
import catchAsync from '../utils/catchAsync.js';
import AppError from '../utils/appError.js';
import { cacheManager } from '../utils/cacheManager.js';
import { safeTriggerAgent } from '../services/agentService.js';

import { Course } from '../models/courseModel.js';
import { CourseModule } from '../models/courseModuleModel.js';
import { Recommendation } from '../models/recommendationModel.js';
import { LearningPath } from '../models/learningPathModel.js';
import { Quiz } from '../models/quizModel.js';
import { CompletedCourse } from '../models/completedcourseModel.js';
import { Enrollment } from '../models/enrollmentModel.js';
import { hasResourcePermission } from '../middlewares/authMiddleware.js';

interface AuthenticatedRequest extends Request {
  user?: {
    _id: string;
    id?: string;
    [key: string]: any;
  };
}

// ---------------------------------------------------------------------------
// Recommendations
// ---------------------------------------------------------------------------

export const triggerRecommendations = catchAsync(
  async (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
    const userId = req.user!._id.toString();

    // Cache hit — return immediately (already-generated, fresh)
    const cached = await cacheManager.get(`ai:recommendations:${userId}`);
    if (cached) {
      return _res.status(200).json({
        status: 'success',
        data: cached,
        cached: true,
      });
    }

    // Upsert a pending marker BEFORE triggering — the client can poll the get
    // endpoint and see status='pending' instead of a misleading null.
    await Recommendation.findOneAndUpdate(
      { userId },
      { $set: { status: 'pending', userId } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    // Context for the agent: the catalog to recommend from + the courses the
    // user has already completed (to exclude). Embedded in the trigger so the
    // agent needs no extra authenticated round-trip.
    const [availableCourses, completed] = await Promise.all([
      Course.find().select('title description level aiTags').limit(100).lean(),
      CompletedCourse.find({ userId }).select('courseId').lean(),
    ]);
    const completedCourseIds = completed
      .map((c: any) => c.courseId?.toString())
      .filter(Boolean);

    const triggered = await safeTriggerAgent(
      'course-recommender',
      {
        userId,
        initiatedBy: `user:${userId}`,
        context: {
          availableCourses: availableCourses.map((c: any) => ({
            courseId: c._id.toString(),
            title: c.title,
            description: c.description,
            level: c.level,
            tags: c.aiTags ?? [],
          })),
          completedCourseIds,
        },
      },
      `triggerRecommendations:${userId}`,
    );

    if (!triggered) {
      // Mark the doc failed so the client doesn't poll forever.
      await Recommendation.updateOne({ userId }, { $set: { status: 'failed' } });
      return next(new AppError('Agent service unavailable. Try again shortly.', 503));
    }

    _res.status(202).json({
      status: 'success',
      message: 'Recommendations are being generated. Check back shortly.',
    });
  },
);

export const getRecommendations = catchAsync(
  async (req: AuthenticatedRequest, res: Response, _next: NextFunction) => {
    const userId = req.user!._id.toString();

    const cached = await cacheManager.get(`ai:recommendations:${userId}`);
    if (cached) {
      return res.status(200).json({ status: 'success', data: cached, generationStatus: 'ready' });
    }

    const doc = await Recommendation.findOne({ userId });
    if (!doc) {
      return res.status(200).json({
        status: 'success',
        data: null,
        generationStatus: 'not_requested',
        message: 'No recommendations generated yet. Trigger generation first.',
      });
    }

    res.status(200).json({
      status: 'success',
      data: doc.status === 'ready' ? doc.recommendations : null,
      generationStatus: doc.status,
    });
  },
);

// ---------------------------------------------------------------------------
// Learning Path
// ---------------------------------------------------------------------------

export const triggerLearningPath = catchAsync(
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const userId = req.user!._id.toString();
    const { goal } = req.body as { goal?: string };

    if (!goal || typeof goal !== 'string' || !goal.trim()) {
      return next(new AppError('goal is required', 400));
    }

    // Fetch available published courses as context for the agent
    const availableCourses = await Course.find()
      .select('title description level aiTags aiSummary')
      .limit(100)
      .lean();

    // Create pending doc up-front so the client has something to poll on.
    const pending = await LearningPath.create({
      userId,
      goal: goal.trim(),
      status: 'pending',
    });

    const triggered = await safeTriggerAgent(
      'learning-path-builder',
      {
        userId,
        goal: goal.trim(),
        learningPathId: pending._id.toString(),
        initiatedBy: `user:${userId}`,
        context: {
          availableCourses: availableCourses.map((c: any) => ({
            courseId: c._id.toString(),
            title: c.title,
            description: c.description,
            level: c.level,
            tags: c.aiTags ?? [],
          })),
        },
      },
      `triggerLearningPath:${userId}`,
    );

    if (!triggered) {
      await LearningPath.updateOne({ _id: pending._id }, { $set: { status: 'failed' } });
      return next(new AppError('Agent service unavailable. Try again shortly.', 503));
    }

    res.status(202).json({
      status: 'success',
      learningPathId: pending._id.toString(),
      message: 'Learning path is being generated. Check back shortly.',
    });
  },
);

export const getLearningPath = catchAsync(
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const { id } = req.params;

    const doc = await LearningPath.findById(id);
    if (!doc) return next(new AppError('Learning path not found', 404));

    res.status(200).json({
      status: 'success',
      data: doc,
      generationStatus: doc.status,
    });
  },
);

export const getMyLearningPaths = catchAsync(
  async (req: AuthenticatedRequest, res: Response, _next: NextFunction) => {
    const userId = req.user!._id.toString();
    const paths = await LearningPath.find({ userId }).sort({ createdAt: -1 });
    res.status(200).json({ status: 'success', data: paths });
  },
);

// ---------------------------------------------------------------------------
// Quiz Generation
// ---------------------------------------------------------------------------

/**
 * agent-service never reports a dead quiz job back, so a `pending` marker older
 * than this is treated as failed. That lets the instructor try again.
 */
const QUIZ_PENDING_TIMEOUT_MS = 10 * 60 * 1000;

const parseModuleIndex = (raw: string): number | null => {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : null;
};

const effectiveQuizStatus = (quiz: { status: string; updatedAt: Date }): string =>
  quiz.status === 'pending' && Date.now() - quiz.updatedAt.getTime() > QUIZ_PENDING_TIMEOUT_MS
    ? 'failed'
    : quiz.status;

/** Learners on the course, plus anyone who may edit courses. */
const canAccessQuiz = async (user: AuthenticatedRequest['user'], courseId: string): Promise<boolean> => {
  if (hasResourcePermission(user?.role ?? [], 'courses', 'update')) return true;
  const filter = { userId: user!._id, courseId };
  const [enrollment, completed] = await Promise.all([
    Enrollment.findOne(filter),
    CompletedCourse.findOne(filter),
  ]);
  return Boolean(enrollment || completed);
};

interface StoredQuestion {
  _id: unknown;
  question: string;
  options: string[];
  answer: number;
}

interface StoredQuiz {
  _id: unknown;
  courseId: unknown;
  moduleIndex: number;
  generatedAt: unknown;
  questions: unknown;
}

/** What the API may show before submission: never includes `answer`. */
const toLearnerQuiz = (quiz: StoredQuiz) => ({
  _id: quiz._id,
  courseId: quiz.courseId,
  moduleIndex: quiz.moduleIndex,
  generatedAt: quiz.generatedAt,
  questions: (quiz.questions as StoredQuestion[]).map(({ _id, question, options }) => ({
    _id,
    question,
    options,
  })),
});

export const triggerQuizGeneration = catchAsync(
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const { id, moduleIndex } = req.params;
    const modIdx = parseModuleIndex(moduleIndex);
    if (modIdx === null) {
      return next(new AppError('moduleIndex must be a positive integer', 400));
    }

    const courseModule = await CourseModule.findOne({
      courseId: id,
      moduleIndex: modIdx,
    });
    if (!courseModule) {
      return next(new AppError('Module not found', 404));
    }

    const moduleDoc = courseModule as any;
    const lessonTitles: string[] = (moduleDoc.lessons ?? []).map(
      (l: any) => l.title,
    );

    if (lessonTitles.length === 0) {
      return next(new AppError('Module has no lessons to generate a quiz from', 400));
    }

    // A generation is already running: don't pay for a second one.
    const current = await Quiz.findOne({ courseId: id, moduleIndex: modIdx });
    if (current && effectiveQuizStatus(current) === 'pending') {
      return res.status(202).json({
        status: 'success',
        message: 'Quiz is already being generated. Check back shortly.',
      });
    }

    // Upsert pending marker. Existing questions stay, so learners keep the old
    // quiz until the callback replaces it.
    await Quiz.findOneAndUpdate(
      { courseId: id, moduleIndex: modIdx },
      { $set: { status: 'pending', courseId: id, moduleIndex: modIdx } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    // Otherwise getQuiz keeps answering 'ready' from cache during a regeneration.
    await cacheManager.remove(`quiz:${id}:${modIdx}`);

    const triggered = await safeTriggerAgent(
      'quiz-generator',
      {
        courseId: id,
        moduleIndex: modIdx,
        initiatedBy: req.user ? `user:${req.user._id}` : 'api',
        context: {
          lessonTitles,
          moduleTitle: (courseModule as any).title,
        },
      },
      `triggerQuizGeneration:${id}:${modIdx}`,
    );

    if (!triggered) {
      await Quiz.updateOne(
        { courseId: id, moduleIndex: modIdx },
        { $set: { status: 'failed' } },
      );
      return next(new AppError('Agent service unavailable. Try again shortly.', 503));
    }

    res.status(202).json({
      status: 'success',
      message: 'Quiz is being generated. Check back shortly.',
    });
  },
);

export const getQuiz = catchAsync(
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const { id, moduleIndex } = req.params;
    const modIdx = parseModuleIndex(moduleIndex);
    if (modIdx === null) {
      return next(new AppError('moduleIndex must be a positive integer', 400));
    }
    if (!(await canAccessQuiz(req.user, id))) {
      return next(new AppError('Enroll in this course to take its quizzes.', 403));
    }

    const cacheKey = `quiz:${id}:${modIdx}`;
    const cached = await cacheManager.get(cacheKey);
    if (cached) {
      return res.status(200).json({
        status: 'success',
        data: toLearnerQuiz(cached),
        generationStatus: 'ready',
      });
    }

    const quiz = await Quiz.findOne({ courseId: id, moduleIndex: modIdx });
    if (!quiz) {
      return res.status(200).json({
        status: 'success',
        data: null,
        generationStatus: 'not_requested',
        message: 'No quiz generated yet for this module.',
      });
    }

    if (quiz.status === 'ready') {
      await cacheManager.set(cacheKey, quiz);
    }

    // During (or after a failed) regeneration the previous questions are still served.
    res.status(200).json({
      status: 'success',
      data: quiz.questions.length > 0 ? toLearnerQuiz(quiz) : null,
      generationStatus: effectiveQuizStatus(quiz),
    });
  },
);

/**
 * Grade a full set of answers. Body: { answers: [{ questionId, answer }] }.
 * Correct answers are only revealed here, after every question is answered.
 * Attempts are not stored.
 */
export const submitQuiz = catchAsync(
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const { id, moduleIndex } = req.params;
    const modIdx = parseModuleIndex(moduleIndex);
    if (modIdx === null) {
      return next(new AppError('moduleIndex must be a positive integer', 400));
    }
    if (!(await canAccessQuiz(req.user, id))) {
      return next(new AppError('Enroll in this course to take its quizzes.', 403));
    }

    const answers: unknown = req.body?.answers;
    if (!Array.isArray(answers)) {
      return next(new AppError('answers must be an array', 400));
    }
    const chosen = new Map<string, number>();
    for (const entry of answers) {
      const { questionId, answer } = (entry ?? {}) as { questionId?: unknown; answer?: unknown };
      if (
        typeof questionId !== 'string' ||
        typeof answer !== 'number' ||
        !Number.isInteger(answer) ||
        answer < 0 ||
        answer > 3
      ) {
        return next(new AppError('Each answer needs a questionId and an answer from 0 to 3', 400));
      }
      chosen.set(questionId, answer);
    }

    const quiz = await Quiz.findOne({ courseId: id, moduleIndex: modIdx });
    if (!quiz || quiz.questions.length === 0) {
      return next(new AppError('No quiz available for this module.', 404));
    }

    const questions = quiz.questions as unknown as StoredQuestion[];
    const known = new Set(questions.map((q) => String(q._id)));
    if ([...chosen.keys()].some((questionId) => !known.has(questionId))) {
      // The quiz was regenerated after the learner loaded it.
      return next(new AppError('This quiz has been updated. Reload it and try again.', 409));
    }
    if (chosen.size !== questions.length) {
      return next(new AppError('Answer every question before submitting.', 400));
    }

    const results = questions.map((q) => {
      const questionId = String(q._id);
      return {
        questionId,
        correct: chosen.get(questionId) === q.answer,
        correctAnswer: q.answer,
      };
    });

    res.status(200).json({
      status: 'success',
      data: {
        score: results.filter((r) => r.correct).length,
        total: results.length,
        results,
      },
    });
  },
);
