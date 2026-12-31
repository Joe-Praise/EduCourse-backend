import { logger } from '../utils/logger.js';
import { Types } from 'mongoose';
import type { Request, Response, NextFunction } from 'express';
import catchAsync from '../utils/catchAsync.js';
import AppError from '../utils/appError.js';
import { appEvents } from '../events/index.js';
import { CacheEvent } from '../events/cache/cache.events.js';
import { cacheManager } from '../utils/cacheManager.js';
import { CacheKeyBuilder } from '../utils/cacheKeyBuilder.js';
import { safeTriggerAgent } from '../services/agentService.js';

import { Course, type CourseDoc } from '../models/courseModel.js';
import { CourseModule } from '../models/courseModuleModel.js';
import { Lesson } from '../models/lessonModel.js';
import { Instructor } from '../models/instructorModel.js';
import { Review } from '../models/reviewModel.js';
import { Notification } from '../models/notificationModel.js';
import { Recommendation } from '../models/recommendationModel.js';
import { LearningPath } from '../models/learningPathModel.js';
import { Quiz } from '../models/quizModel.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Format seconds as "HH:MM:SS" or "MM:SS". */
function formatDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return '0:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

/** Upsert an Instructor record by channelId; returns its _id. */
interface ChannelEnrichment {
  avatarUrl?:       string;
  bio?:             string;
  customUrl?:       string;
  subscriberCount?: number;
}

async function upsertYouTubeInstructor(
  channelId: string,
  channelName: string,
  enrichment: ChannelEnrichment = {},
): Promise<string> {
  const existing = await Instructor.findOne({ channelId }).setOptions({
    skipPublishedFilter: true,
  });
  if (existing) {
    // Backfill profile fields if this channel was imported before enrichment
    // existed (or if YouTube returned richer data this time).
    let dirty = false;
    if (enrichment.avatarUrl && !existing.channelThumbnailUrl) {
      existing.channelThumbnailUrl = enrichment.avatarUrl;
      dirty = true;
    }
    if (enrichment.customUrl && !existing.channelUrl) {
      existing.channelUrl = enrichment.customUrl;
      dirty = true;
    }
    if (typeof enrichment.subscriberCount === 'number' && !existing.subscriberCount) {
      existing.subscriberCount = enrichment.subscriberCount;
      dirty = true;
    }
    if (enrichment.bio && (!existing.description || existing.description.startsWith('YouTube channel:'))) {
      existing.description = enrichment.bio;
      dirty = true;
    }
    if (dirty) await existing.save();
    return existing._id.toString();
  }

  const created = await Instructor.create({
    channelId,
    channelName,
    source: 'youtube',
    title: channelName,
    description: enrichment.bio || `YouTube channel: ${channelName}`,
    expertise: 'Online Courses',
    channelThumbnailUrl: enrichment.avatarUrl,
    channelUrl: enrichment.customUrl,
    subscriberCount: enrichment.subscriberCount,
  });
  appEvents.emit(CacheEvent.INSTRUCTOR.CREATED, created);
  return created._id.toString();
}

// ---------------------------------------------------------------------------
// Per-course importer used by handleYouTubeImport
// ---------------------------------------------------------------------------

interface YouTubeVideo {
  videoId:         string;
  title:           string;
  thumbnailUrl:    string;
  position:        number;
  durationSeconds: number;
}

interface YouTubeCourseModule {
  title:       string;
  moduleIndex: number;
  videos:      YouTubeVideo[];
}

interface YouTubeImportedCourse {
  youtubePlaylistId: string;
  title:             string;
  description:       string;
  instructor:        string;
  channelId:         string;
  thumbnailUrl:      string;
  videoCount:        number;
  modules:           YouTubeCourseModule[];
  // Channel profile enrichment from the agent (optional)
  instructorAvatarUrl?: string;
  instructorBio?:       string;
  instructorCustomUrl?: string;
  subscriberCount?:     number;
}

/**
 * Strip a numbering prefix the model writes into module titles ("Module 2:
 * Foundations" → "Foundations"). Keeps the raw title if nothing would remain.
 */
export function cleanModuleTitle(title: string): string {
  const stripped = title
    .replace(/^\s*(?:module|section|part|chapter|unit|week|lesson)\s*\d+\s*[:.)\-–—]\s*/i, '')
    .trim();
  return stripped || title.trim();
}

/**
 * The oldest published course built from this playlist, other than `excludeId`
 * (the callback's own draft). "Built" means it has a curriculum; a course still
 * importing has none and is not a match.
 */
async function findBuiltCourseForPlaylist(
  playlistId: string,
  excludeId: string | null,
): Promise<CourseDoc | null> {
  if (!playlistId) return null;
  // Pre-find hook: published + active only, so retired drafts never match.
  const candidates = await Course.find({
    youtubePlaylistId: playlistId,
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  }).sort({ createdAt: 1 });
  for (const candidate of candidates) {
    if (await CourseModule.exists({ courseId: candidate._id })) return candidate;
  }
  return null;
}

/**
 * Resolve a search's draft to the course that already has its playlist: the
 * search becomes an alias of that course and the draft is retired. Polling that
 * search then returns the existing course instead of starting another import.
 */
async function retireDraftInto(
  draftId: string,
  course: CourseDoc,
  importQuery: string,
): Promise<void> {
  await Course.db.transaction(async (session) => {
    if (importQuery && importQuery !== course.importQuery) {
      await Course.updateOne(
        { _id: course._id },
        { $addToSet: { importAliases: importQuery } },
        { session },
      );
    }
    await Course.updateOne(
      { _id: draftId },
      { $set: { active: false, publishedStatus: 'archived' } },
      { session },
    );
  });
  appEvents.emit(CacheEvent.COURSE.UPDATED, course);
}

interface ImportOutcome {
  courseId: string;
  /** The curriculum was written by this call. */
  built: boolean;
  /** The playlist was already published as another course (`courseId`). */
  reused: boolean;
}

/**
 * Import one discovered course — at most one published course per playlist.
 * `built` and `reused` both false means this course's curriculum already
 * existed (a re-delivered callback), so the caller can skip follow-up work.
 */
async function importCourseFromYouTube(
  data: YouTubeImportedCourse,
  existingCourseId: string | null,
  importQuery: string,
): Promise<ImportOutcome> {
  // A draft that already has its curriculum is a re-delivery. Settle it before
  // the playlist check, which must never retire a course that has been built.
  if (existingCourseId && (await CourseModule.exists({ courseId: existingCourseId }))) {
    return { courseId: existingCourseId, built: false, reused: false };
  }

  // Check the playlist before publishing. Another search (or an earlier
  // delivery of this callback) may already have built it: reuse that course.
  const prior = await findBuiltCourseForPlaylist(data.youtubePlaylistId, existingCourseId);
  if (prior) {
    if (existingCourseId) await retireDraftInto(existingCourseId, prior, importQuery);
    return { courseId: prior._id.toString(), built: false, reused: true };
  }

  const instructorId = await upsertYouTubeInstructor(data.channelId, data.instructor, {
    avatarUrl:       data.instructorAvatarUrl,
    bio:             data.instructorBio,
    customUrl:       data.instructorCustomUrl,
    subscriberCount: data.subscriberCount,
  });

  const totalLessons = data.modules.reduce(
    (sum, m) => sum + m.videos.length,
    0,
  );

  const courseFields = {
    title:             data.title,
    description:       data.description,
    imageCover:        data.thumbnailUrl || undefined,
    channelId:         data.channelId,
    youtubePlaylistId: data.youtubePlaylistId,
    aiInstructor:      data.instructor,
    instructors:       [instructorId],
    videoCount:        data.videoCount,
    totalLessons,
    // `as const` keeps the enum literal from widening to `string`: Mongoose 9's
    // create()/insertOne() take Partial<RawDocType>, which types this path as the
    // schema's literal union rather than accepting any string.
    publishedStatus:   'published' as const,
    publishedAt:       new Date(),
    importQuery,
  };

  // Number modules by their order in the payload, 1..n, and drop any number
  // the model baked into the title — the curriculum numbers by position.
  const modules = [...data.modules]
    .sort((a, b) => a.moduleIndex - b.moduleIndex)
    .map((m, i) => ({ ...m, moduleIndex: i + 1, title: cleanModuleTitle(m.title) }));

  let courseId = '';
  let built = false;
  let courseDoc: unknown = null;

  // Course write + whole curriculum commit together. Writing the course doc
  // first makes concurrent re-deliveries conflict on it, so only one builds;
  // the retried one then sees the curriculum and stops.
  await Course.db.transaction(async (session) => {
    built = false;
    if (existingCourseId) {
      const updated = await Course.findByIdAndUpdate(existingCourseId, courseFields, {
        new: true,
        runValidators: true,
        session,
      }).setOptions({ skipPublishedFilter: true });
      if (!updated) throw new Error(`Course ${existingCourseId} not found`);
      courseId = existingCourseId;
      courseDoc = updated;
    } else {
      const [created] = await Course.create([{ ...courseFields, priceCategory: 'Free' as const }], { session });
      courseId = created._id.toString();
      courseDoc = created;
    }

    if (await CourseModule.exists({ courseId }).session(session)) return;

    for (const mod of modules) {
      const [courseModule] = await CourseModule.create(
        [{ courseId, title: mod.title, moduleIndex: mod.moduleIndex, section: `Module ${mod.moduleIndex}` }],
        { session },
      );

      const lessons = [...mod.videos]
        .sort((a, b) => a.position - b.position)
        .map((v, idx) => ({
          moduleId:    courseModule._id,
          courseId,
          url:         `https://www.youtube.com/watch?v=${v.videoId}`,
          title:       v.title,
          duration:    formatDuration(v.durationSeconds),
          lessonIndex: idx + 1,
        }));

      await Lesson.insertMany(lessons, { session });
    }
    built = true;
  });

  appEvents.emit(
    existingCourseId ? CacheEvent.COURSE.UPDATED : CacheEvent.COURSE.CREATED,
    courseDoc,
  );

  return { courseId, built, reused: false };
}

// ---------------------------------------------------------------------------
// handleYouTubeImport
// PUT /api/v1/admin/courses/:id/youtube-import
// ---------------------------------------------------------------------------

export const handleYouTubeImport = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { id } = req.params;
    const body = req.body as {
      primaryCourseId?: string | number;
      courseQuery:      string;
      courses:          YouTubeImportedCourse[];
      agent_initiated?: boolean;
    };

    if (!body.courses || !Array.isArray(body.courses) || body.courses.length === 0) {
      return next(new AppError('courses array is required in callback payload', 400));
    }

    const importQuery = body.courseQuery ?? '';
    const importedIds: string[] = [];
    const reusedIds: string[] = [];

    logger.info(
      `[import] ← YouTube callback for course ${id}: ${body.courses.length} course(s) discovered for "${importQuery}"`,
    );

    const failures: string[] = [];

    for (let i = 0; i < body.courses.length; i++) {
      const courseData = body.courses[i];
      // First course updates the original draft; subsequent courses are new docs
      const targetId = i === 0 ? id : null;
      try {
        const { courseId, built, reused } = await importCourseFromYouTube(courseData, targetId, importQuery);
        if (reused) {
          // Already published from an earlier search: nothing new to chain, but
          // keep going — the rest of the payload may still be new.
          reusedIds.push(courseId);
          logger.info(
            `[import] "${courseData.title}" (playlist ${courseData.youtubePlaylistId}) already published as ${courseId}; reused, not copied`,
          );
          continue;
        }
        importedIds.push(courseId);
        if (!built) {
          // Re-delivery of a payload we already imported. The primary course
          // being built means the whole payload was handled on first delivery.
          logger.warn(
            `[import] duplicate delivery for "${courseData.title}" → ${courseId} already has a curriculum; skipped`,
          );
          if (i === 0) {
            return res.status(200).json({ ok: true, imported: 0, duplicate: true, courseIds: importedIds });
          }
          continue;
        }
        const lessonCount = courseData.modules.reduce((s, m) => s + m.videos.length, 0);
        logger.info(
          `[import] ✓ "${courseData.title}" → ${courseId} (${courseData.modules.length} modules, ${lessonCount} lessons)`,
        );

        // Chain: summariser + tagger for each imported course (non-blocking).
        // Pass the course content as context so the agents don't need a
        // separate authenticated GET back into us.
        const lessonTitles = courseData.modules.flatMap((m) =>
          m.videos.map((v) => v.title),
        );
        const moduleTitles = courseData.modules.map((m) => m.title);
        const summariserContext = {
          title: courseData.title,
          description: courseData.description,
          lessonTitles,
          moduleTitles,
        };
        safeTriggerAgent('course-summariser', {
          courseId,
          initiatedBy: 'agent:youtube-course-discovery',
          context: summariserContext,
        });
        safeTriggerAgent('auto-tagger', {
          courseId,
          initiatedBy: 'agent:youtube-course-discovery',
          context: { title: courseData.title, description: courseData.description, lessonTitles },
        });
      } catch (err) {
        const reason = (err as Error).message;
        failures.push(`course ${i} ("${courseData.title}"): ${reason}`);
        logger.error(
          `[import] ✗ failed to import course index ${i} ("${courseData.title}"): ${reason}`,
        );
      }
    }

    if (importedIds.length === 0 && reusedIds.length === 0) {
      // Surface the actual per-course reason(s) instead of a blank "all failed".
      return next(
        new AppError(
          `All courses in the callback payload failed to import — ${failures.join(' | ')}`,
          500,
        ),
      );
    }

    // Invalidate every cached course list/query variant so the newly published
    // course shows up immediately on the next courses-page fetch (the per-key
    // list helpers can't reach the query-hashed list keys).
    await cacheManager.removePattern(CacheKeyBuilder.pattern('course'));
    // Module lists too — a course page opened while the import was running
    // would otherwise keep serving its cached empty curriculum.
    await cacheManager.removePattern(CacheKeyBuilder.pattern('module'));

    logger.info(
      `[import] ✔ done — ${importedIds.length} course(s) published, ${reusedIds.length} reused for "${importQuery}" (course + module cache invalidated)`,
    );

    res.status(200).json({
      ok: true,
      imported: importedIds.length,
      reused: reusedIds.length,
      courseIds: [...importedIds, ...reusedIds],
    });
  },
);

// ---------------------------------------------------------------------------
// handleCourseSummary
// PUT /api/v1/admin/courses/:id/summary
// ---------------------------------------------------------------------------

export const handleCourseSummary = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { id } = req.params;
    const { difficulty, prerequisites, willBuild, summary } = req.body;

    const course = await Course.findByIdAndUpdate(
      id,
      { aiSummary: { difficulty, prerequisites, willBuild, summary } },
      { new: true, runValidators: false },
    ).setOptions({ skipPublishedFilter: true });

    if (!course) return next(new AppError('Course not found', 404));

    appEvents.emit(CacheEvent.COURSE.UPDATED, course);

    res.status(200).json({ ok: true });
  },
);

// ---------------------------------------------------------------------------
// handleAutoTags
// PUT /api/v1/admin/courses/:id/tags
// ---------------------------------------------------------------------------

export const handleAutoTags = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { id } = req.params;
    const { category: categoryName, tags } = req.body as {
      category?: string;
      tags?: string[];
    };

    const course = await Course.findById(id).setOptions({
      skipPublishedFilter: true,
    });
    if (!course) return next(new AppError('Course not found', 404));

    const update: Record<string, any> = {};
    if (Array.isArray(tags)) update.aiTags = tags;

    // Attach a course category from the agent-supplied name if the course has
    // none yet. We upsert (create-if-missing) rather than only matching an
    // existing category, so every imported course ends up filterable by
    // category instead of silently category-less. Match is case-insensitive on
    // an escaped name to avoid duplicate categories that differ only by case.
    if (categoryName && !course.category) {
      const { Category } = await import('../models/categoryModel.js');
      const name = categoryName.trim();
      if (name) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const cat = await Category.findOneAndUpdate(
          { name: new RegExp(`^${escaped}$`, 'i'), group: 'course' },
          { $setOnInsert: { name, group: 'course' } },
          { new: true, upsert: true, setDefaultsOnInsert: true },
        );
        update.category = cat._id;
        // Invalidate the category list cache so the (possibly new) category
        // shows up as a filter option on the next categories fetch.
        appEvents.emit(CacheEvent.CATEGORY.CREATED, cat);
      }
    }

    const updated = await Course.findByIdAndUpdate(id, update, {
      new: true,
      runValidators: false,
    }).setOptions({ skipPublishedFilter: true });

    appEvents.emit(CacheEvent.COURSE.UPDATED, updated);

    res.status(200).json({ ok: true });
  },
);

// ---------------------------------------------------------------------------
// handleRecommendations
// PUT /api/v1/admin/users/:userId/recommendations
// ---------------------------------------------------------------------------

export const handleRecommendations = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { userId } = req.params;
    const { recommendations } = req.body as {
      recommendations: { courseId: string; reason?: string; order?: number }[];
    };

    if (!Array.isArray(recommendations)) {
      return next(new AppError('recommendations array is required', 400));
    }

    const doc = await Recommendation.findOneAndUpdate(
      { userId },
      {
        userId,
        recommendations: recommendations.map((r, i) => ({
          courseId: r.courseId,
          reason:   r.reason ?? '',
          order:    r.order  ?? i + 1,
        })),
        generatedAt: new Date(),
        status: 'ready',
      },
      { upsert: true, new: true },
    );

    // Warm Redis cache (1-hour TTL)
    await cacheManager.set(
      `ai:recommendations:${userId}`,
      doc.recommendations,
      3600,
    );

    res.status(200).json({ ok: true });
  },
);

// ---------------------------------------------------------------------------
// handleLearningPath
// PUT /api/v1/admin/users/:userId/learning-path
// ---------------------------------------------------------------------------

export const handleLearningPath = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { userId } = req.params;
    const { goal, path, estimatedWeeks, learningPathId } = req.body as {
      goal:           string;
      path:           { courseId: string; order: number; reason?: string }[];
      estimatedWeeks?: number;
      learningPathId?: string;
    };

    if (!goal || !Array.isArray(path)) {
      return next(new AppError('goal and path are required', 400));
    }

    // If the trigger created a pending doc and passed back the ID, hydrate
    // that one rather than creating a new doc — keeps the user's "pending"
    // expectation in sync with the final "ready" result.
    if (learningPathId) {
      const existing = await LearningPath.findById(learningPathId);
      if (existing) {
        existing.path = path as any;
        existing.estimatedWeeks = estimatedWeeks;
        existing.status = 'ready';
        await existing.save();
      } else {
        await LearningPath.create({ userId, goal, path, estimatedWeeks, status: 'ready' });
      }
    } else {
      await LearningPath.create({ userId, goal, path, estimatedWeeks, status: 'ready' });
    }

    // Invalidate any cached learning-path list for this user
    await cacheManager.remove(`ai:learning-path:${userId}`);

    res.status(200).json({ ok: true });
  },
);

// ---------------------------------------------------------------------------
// handleQuiz
// PUT /api/v1/admin/courses/:id/quiz
//
// PERSISTENCE CONTRACT (4I.64). agent-service marks a quiz job `succeeded` only
// when this handler returns the acknowledgement below, so every response states
// what actually happened to the quiz:
//
//   200 { ok, persisted: true, duplicate, quiz: { id, courseId, moduleIndex,
//         questionCount, status } }      the quiz is stored and readable.
//         duplicate: true  → this exact delivery (X-Delivery-Id) was already
//                            applied; nothing was rewritten. This includes the
//                            loser of a concurrent first insert of the SAME
//                            delivery, once it re-reads the stored quiz (4I.67).
//   400 fail                             invalid request; nothing was written.
//   401 fail                             bad agent key (middleware); nothing written.
//   409 { code: QUIZ_SOFT_DELETED }      a soft-deleted quiz occupies this
//         course/module. It is NOT restored, overwritten or duplicated.
//   409 { code: QUIZ_IDENTITY_CONFLICT } the unique {courseId, moduleIndex} index
//         rejected the write (a concurrent insert of ANOTHER delivery, or of a
//         quiz that is not ready, or a sender without X-Delivery-Id); nothing
//         was written.
//   500 error                            unexpected failure. The write may or may
//         not have happened (e.g. the cache bust failed after it); a redelivery
//         with the same X-Delivery-Id is recognised and acknowledged.
//
// Learner visibility is unchanged: a stored quiz is `ready` and immediately
// readable by any logged-in user through getQuiz, answers included.
// ---------------------------------------------------------------------------

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
// `${jobId}:${effectKey}` from agent-service, e.g. 6a2f…:callback:main.
const DELIVERY_ID_RE = /^[A-Za-z0-9:_-]{1,200}$/;

interface StoredQuiz {
  _id: unknown;
  courseId: unknown;
  moduleIndex: number;
  questions: unknown[];
  status: string;
}

function quizAck(quiz: StoredQuiz, duplicate: boolean) {
  return {
    ok: true,
    persisted: true,
    duplicate,
    quiz: {
      id: String(quiz._id),
      courseId: String(quiz.courseId),
      moduleIndex: quiz.moduleIndex,
      questionCount: quiz.questions.length,
      status: quiz.status,
    },
  };
}

/** Bypasses the soft-delete query hook on purpose: it is the one read that must SEE an inactive quiz. */
function softDeletedQuizExists(courseId: string, moduleIndex: number) {
  return Quiz.collection.findOne(
    { courseId: new Types.ObjectId(courseId), moduleIndex, active: false },
    { projection: { _id: 1 } },
  );
}

function softDeletedConflict(res: Response) {
  return res.status(409).json({
    status: 'fail',
    code: 'QUIZ_SOFT_DELETED',
    message:
      'A soft-deleted quiz occupies this course module. It was not restored, overwritten or duplicated.',
  });
}

export const handleQuiz = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { id } = req.params;
    const { moduleIndex, questions } = (req.body ?? {}) as {
      moduleIndex?: unknown;
      questions?: unknown;
    };

    if (!OBJECT_ID_RE.test(id)) {
      return next(new AppError('Invalid course id', 400));
    }
    if (typeof moduleIndex !== 'number' || !Number.isInteger(moduleIndex) || moduleIndex < 1) {
      return next(new AppError('moduleIndex must be a positive integer', 400));
    }
    if (!Array.isArray(questions) || questions.length === 0) {
      return next(new AppError('questions must be a non-empty array', 400));
    }

    const rawDeliveryId = req.get('x-delivery-id');
    if (rawDeliveryId !== undefined && !DELIVERY_ID_RE.test(rawDeliveryId)) {
      return next(new AppError('Invalid X-Delivery-Id header', 400));
    }
    const deliveryId = rawDeliveryId ?? null;
    const cacheKey = `quiz:${id}:${moduleIndex}`;

    // 1. A redelivery of the SAME logical operation (agent retry, lease reclaim):
    //    acknowledge the stored quiz without writing again. The cache is still
    //    busted, because a failed bust is exactly what makes a sender redeliver.
    if (deliveryId) {
      const existing = await Quiz.findOne({ courseId: id, moduleIndex }).select('+deliveryId');
      if (existing && existing.deliveryId === deliveryId && existing.status === 'ready') {
        await cacheManager.remove(cacheKey);
        return res.status(200).json(quizAck(existing as unknown as StoredQuiz, true));
      }
    }

    // 2. A soft-deleted quiz holds this identity under the unique index. Restoring
    //    or replacing it is a product decision nobody has made, so refuse
    //    explicitly and leave it untouched.
    if (await softDeletedQuizExists(id, moduleIndex)) {
      return softDeletedConflict(res);
    }

    // 3. Write. runValidators applies the schema's own question rules (4 options,
    //    answer 0..3, required text) to this path too, so an invalid quiz is
    //    refused whole (400) instead of being partly stored.
    let quiz;
    try {
      quiz = await Quiz.findOneAndUpdate(
        { courseId: id, moduleIndex },
        { courseId: id, moduleIndex, questions, generatedAt: new Date(), status: 'ready', deliveryId },
        { upsert: true, new: true, runValidators: true },
      );
    } catch (err) {
      if ((err as { code?: number })?.code === 11000) {
        // Soft-deleted between the check above and the write, or a concurrent
        // insert won the race. Either way nothing was written by this request.
        if (await softDeletedQuizExists(id, moduleIndex)) return softDeletedConflict(res);
        // 4I.67 (4I.65 L3). The concurrent winner may be THIS delivery: the sender
        // resent it while the first send was still in flight. Re-read with step 1's
        // exact test (the query hook hides a soft-deleted quiz; the stored delivery
        // id must equal this one; the quiz must be ready) and acknowledge the stored
        // quiz as the duplicate it is. No write. Any other occupant stays a conflict,
        // and a failed re-read throws (500), never a success.
        if (deliveryId) {
          const stored = await Quiz.findOne({ courseId: id, moduleIndex }).select('+deliveryId');
          if (stored && stored.deliveryId === deliveryId && stored.status === 'ready') {
            await cacheManager.remove(cacheKey);
            return res.status(200).json(quizAck(stored as unknown as StoredQuiz, true));
          }
        }
        return res.status(409).json({
          status: 'fail',
          code: 'QUIZ_IDENTITY_CONFLICT',
          message: 'Another quiz write for this course module won a concurrent insert. Nothing was written.',
        });
      }
      throw err;
    }
    if (!quiz) {
      // upsert + new always yields the document; anything else is not a confirmed write.
      throw new AppError('Quiz write was not acknowledged by the database', 500);
    }

    await cacheManager.remove(cacheKey);

    res.status(200).json(quizAck(quiz as unknown as StoredQuiz, false));
  },
);

// ---------------------------------------------------------------------------
// getQuizDeliveryStatus
// GET /api/v1/admin/courses/:id/quiz/delivery?moduleIndex=N&deliveryId=X
//
// Lets agent-service settle a delivery whose acknowledgement it never received,
// without resending or regenerating. READ-ONLY, and never returns questions.
//
//   applied → the stored quiz carries this delivery id. Only handleQuiz writes it,
//             together with the questions, so this holds even if a regeneration has
//             since marked the quiz pending or the quiz was soft-deleted.
//   absent  → no questions were ever stored here: no document, or only the empty
//             marker triggerQuizGeneration inserts. A request still being processed
//             also reads as absent, so the CALLER must wait before concluding
//             "not applied".
//   other   → anything else. This delivery was never applied, or was replaced;
//             only the latest delivery id is kept, so the two look the same.
// ---------------------------------------------------------------------------
export const getQuizDeliveryStatus = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { id } = req.params;
    const { moduleIndex: rawModule, deliveryId } = req.query;

    if (!OBJECT_ID_RE.test(id)) {
      return next(new AppError('Invalid course id', 400));
    }
    if (typeof rawModule !== 'string' || !/^[1-9]\d{0,8}$/.test(rawModule)) {
      return next(new AppError('moduleIndex must be a positive integer', 400));
    }
    if (typeof deliveryId !== 'string' || !DELIVERY_ID_RE.test(deliveryId)) {
      return next(new AppError('Invalid deliveryId', 400));
    }
    const moduleIndex = Number(rawModule);

    // The raw collection, like softDeletedQuizExists: the query hook would hide a
    // soft-deleted quiz and make it look absent. Read from the primary, because a
    // lagging secondary could report a quiz that was just written as absent.
    const stored = await Quiz.collection.findOne(
      { courseId: new Types.ObjectId(id), moduleIndex },
      { projection: { deliveryId: 1, active: 1, 'questions._id': 1 }, readPreference: 'primary' },
    );

    let state: 'applied' | 'other' | 'absent';
    if (stored?.deliveryId === deliveryId) state = 'applied';
    else if (!stored || (stored.active !== false && !stored.deliveryId && !stored.questions?.length)) state = 'absent';
    else state = 'other';

    res.set('Cache-Control', 'no-store');
    res.status(200).json({ ok: true, courseId: id.toLowerCase(), moduleIndex, deliveryId, state });
  },
);

// ---------------------------------------------------------------------------
// handleProgressNudge
// PUT /api/v1/admin/users/:userId/nudge
// ---------------------------------------------------------------------------

export const handleProgressNudge = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { userId } = req.params;
    const { message, courseId } = req.body as {
      message:  string;
      courseId?: string;
    };

    if (!message) return next(new AppError('message is required', 400));

    const notification = await Notification.create({
      userId,
      type:    'progress_nudge',
      title:   'Keep Learning!',
      message,
      link:    courseId ? `/courses/${courseId}` : '/dashboard',
    });

    appEvents.emit(CacheEvent.NOTIFICATION.CREATED, notification);

    res.status(200).json({ ok: true });
  },
);

// ---------------------------------------------------------------------------
// handleReviewSentiment
// PUT /api/v1/admin/reviews/:id/sentiment
// ---------------------------------------------------------------------------

const NEGATIVE_SENTIMENT_THRESHOLD = 3;
const NEGATIVE_SENTIMENT_WINDOW_DAYS = 7;

export const handleReviewSentiment = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { id } = req.params;
    const { sentiment, flagged, moderationNote } = req.body as {
      sentiment?:      string;
      flagged?:        boolean;
      moderationNote?: string;
    };

    const review = await Review.findByIdAndUpdate(
      id,
      { sentiment, flagged, moderationNote },
      { new: true, runValidators: false },
    );

    if (!review) return next(new AppError('Review not found', 404));

    const reviewCourseId = (review as { courseId?: unknown }).courseId;
    if (!reviewCourseId) {
      // Review with no courseId is data-integrity broken; emit event so the
      // sentiment update isn't dropped silently, then bail.
      appEvents.emit(CacheEvent.REVIEW.UPDATED, review);
      return res.status(200).json({ ok: true });
    }

    appEvents.emit(CacheEvent.REVIEW.UPDATED, review);

    // If negative, count recent negatives on this course — alert instructor
    if (sentiment === 'negative') {
      const windowStart = new Date(
        Date.now() - NEGATIVE_SENTIMENT_WINDOW_DAYS * 24 * 60 * 60 * 1000,
      );
      const negativeCount = await Review.countDocuments({
        courseId: reviewCourseId,
        sentiment: 'negative',
        createdAt: { $gte: windowStart },
      });

      if (negativeCount >= NEGATIVE_SENTIMENT_THRESHOLD) {
        const course = await Course.findById(reviewCourseId).setOptions({
          skipPublishedFilter: true,
        });
        if (!course) {
          // Course was deleted / archived — nothing to notify on.
          return res.status(200).json({ ok: true });
        }

        const courseRecord = course as unknown as {
          instructors?: unknown[];
          title?: string;
          slug?: string;
        };
        const instructorId = courseRecord.instructors?.[0];
        if (instructorId) {
          // Notification.userId must reference a real User. Resolve the
          // instructor's linked platform user; YouTube instructors have none,
          // so there's nobody to alert — skip rather than create a dangling
          // notification pointing at an Instructor _id.
          const instructorDoc = await Instructor.findById(instructorId).setOptions({
            skipPublishedFilter: true,
          });
          // Populated → the linked user doc (take its _id); unpopulated → the
          // ObjectId itself. Typed concretely because Mongoose 9's create() takes
          // Partial<RawDocType>, which rejects `unknown` on an ObjectId path.
          const linkedUser = (instructorDoc as { userId?: { _id?: Types.ObjectId } } | null)?.userId;
          const targetUserId = (linkedUser?._id ?? linkedUser) as Types.ObjectId | undefined;
          if (targetUserId) {
            const notification = await Notification.create({
              userId: targetUserId,
              type: 'review_alert',
              title: 'Negative Review Alert',
              message: `Your course "${courseRecord.title ?? 'Untitled'}" has received ${negativeCount} negative reviews in the past ${NEGATIVE_SENTIMENT_WINDOW_DAYS} days.`,
              link: courseRecord.slug ? `/courses/${courseRecord.slug}` : '/',
            });
            appEvents.emit(CacheEvent.NOTIFICATION.CREATED, notification);
          }
        }
      }
    }

    res.status(200).json({ ok: true });
  },
);
