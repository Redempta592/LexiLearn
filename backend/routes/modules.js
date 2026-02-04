
const express = require('express');
const { body, validationResult } = require('express-validator');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const Module = require('../models/Module');
const QuizSubmission = require('../models/QuizSubmission'); 
const { protect, authorize, isTeacher } = require('../middleware/auth');

const router = express.Router();

// -------------------- Multer (file uploads) --------------------
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    const uploadDir = path.join(__dirname, '../uploads');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB
  fileFilter: function (req, file, cb) {
    if (file.fieldname === 'photos') {
      if (file.mimetype.startsWith('image/')) cb(null, true);
      else cb(new Error('Only image files are allowed for photos'), false);
    } else if (file.fieldname === 'videos') {
      if (file.mimetype.startsWith('video/')) cb(null, true);
      else cb(new Error('Only video files are allowed for videos'), false);
    } else {
      cb(new Error('Unexpected field'), false);
    }
  }
});

const handleMulterError = (error, req, res, next) => {
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'File too large. Maximum size is 100MB.' });
    if (error.code === 'LIMIT_FILE_COUNT') return res.status(400).json({ error: 'Too many files uploaded.' });
    return res.status(400).json({ error: error.message });
  }
  if (error) return res.status(400).json({ error: error.message });
  next();
};

const mongoose = require('mongoose'); // For ObjectId conversion

router.get('/recommended', protect, async (req, res) => {
  try {
    if (req.user.role !== 'student') {
      return res.status(403).json({ error: 'Only students can access recommended modules' });
    }

    const studentGradeLevel = req.user.grade?.replace(/\D/g, '');
    if (!studentGradeLevel) {
      return res.status(400).json({ error: 'Student grade level not specified' });
    }

    const quizSubmissions = await QuizSubmission.find({ student: req.user._id }).populate('module');

    const PASSING_SCORE = 50;
    const passedModuleIds = new Set();

    let hasQuizHistory = false;
    for (const s of quizSubmissions) {
      if (!s) continue;
      let percentage = null;
      if (typeof s.percentage === 'number' && !Number.isNaN(s.percentage)) {
        percentage = s.percentage;
      } else if (typeof s.totalScore === 'number' && typeof s.maxScore === 'number' && s.maxScore > 0) {
        percentage = (s.totalScore / s.maxScore) * 100;
      }
      if (percentage !== null) {
        hasQuizHistory = true;
        if (percentage >= PASSING_SCORE && s.module && s.module._id) {
          passedModuleIds.add(mongoose.Types.ObjectId(s.module._id));

        }
      }
    }

    const baseQuery = {
      isActive: true,
      gradeLevel: studentGradeLevel,
      _id: { $nin: Array.from(passedModuleIds) }
    };

    if (!hasQuizHistory) {
      // No quiz history — recommend Beginner modules only (excluding passed)
      const beginnerModules = await Module.find({ ...baseQuery, difficulty: 'Beginner' }).populate('createdBy', 'name');
      return res.json({
        success: true,
        modules: beginnerModules,
        recommendations: {},
        message: 'No quiz history found. Showing beginner modules only.'
      });
    }

    // Calculate best percentage per category
    const categoryBest = {};
    for (const s of quizSubmissions) {
      if (!s) continue;
      let percentage = null;
      if (typeof s.percentage === 'number' && !Number.isNaN(s.percentage)) {
        percentage = s.percentage;
      } else if (typeof s.totalScore === 'number' && typeof s.maxScore === 'number' && s.maxScore > 0) {
        percentage = (s.totalScore / s.maxScore) * 100;
      }
      const category = s.category;  // using s.category from submission
      if (category && percentage !== null) {
        if (!categoryBest[category] || percentage > categoryBest[category]) {
          categoryBest[category] = percentage;
        }
      }
    }

    const recommendedModules = [];
    const recommendationsSummary = {};

    for (const [category, bestPct] of Object.entries(categoryBest)) {
      let difficulty = 'Beginner';
      if (bestPct >= 80) difficulty = 'Advanced';
      else if (bestPct >= 50) difficulty = 'Intermediate';

      recommendationsSummary[category] = { bestPct: Math.round(bestPct), difficulty };

      // First try: get modules at the recommended difficulty (Intermediate/Advanced)
      let mods = await Module.find({
        ...baseQuery,
        category,
        difficulty,
        _id: { $nin: Array.from(passedModuleIds) }
      }).populate('createdBy', 'name');

      // Fallback: If none found, try any difficulty but exclude passed
      if (!mods || mods.length === 0) {
        mods = await Module.find({
          ...baseQuery,
          category,
          _id: { $nin: Array.from(passedModuleIds) }
        }).populate('createdBy', 'name');
      }

      recommendedModules.push(...mods);
    }

    // Deduplicate by _id
    const moduleMap = new Map();
    recommendedModules.forEach(m => {
      if (m) moduleMap.set(m._id.toString(), m);
    });

    return res.json({
      success: true,
      modules: Array.from(moduleMap.values()),
      recommendations: recommendationsSummary
    });

  } catch (error) {
    console.error('Get recommended modules error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
});



// -------------------- GET /api/modules --------------------
// Main modules listing. Student-specific behavior:
//  - If student has NO valid quiz submissions -> only Beginner modules for their grade (plus assigned modules).
//  - If student has submissions -> assigned modules OR all modules matching their grade.
router.get('/', protect, async (req, res) => {
  try {
    const { category, difficulty, gradeLevel, page = 1, limit = 10 } = req.query;

    // Base filter (active modules)
    const filter = { isActive: true };
    if (category) filter.category = category;
    if (difficulty) filter.difficulty = difficulty;
    if (gradeLevel) filter.gradeLevel = gradeLevel;

    // Student-specific behavior
    if (req.user.role === 'student') {
      const studentGradeLevel = req.user.grade ? req.user.grade.replace(/\D/g, '') : null;

      // Count valid quiz submissions (we only care if they have at least one valid scored quiz)
      const quizSubmissions = await QuizSubmission.find({ student: req.user._id }).lean();
      const hasQuizHistory = Array.isArray(quizSubmissions) && quizSubmissions.some(s => {
        if (!s) return false;
        if (typeof s.percentage === 'number' && !Number.isNaN(s.percentage)) return true;
        if (typeof s.totalScore === 'number' && typeof s.maxScore === 'number' && s.maxScore > 0) return true;
        return false;
      });

      if (!hasQuizHistory) {
        // New student: show only Beginner modules for their grade + assigned modules.
        // Remove any externally supplied difficulty filter and enforce Beginner for grade modules.
        if (filter.difficulty) delete filter.difficulty;

    const studentFilter = {
    isActive: true,
    gradeLevel: studentGradeLevel,
    difficulty: 'Beginner'
     };
        // Find modules and return immediately (no recommendations in this endpoint)
        const beginnerModules = await Module.find(studentFilter)
          .populate('createdBy', 'name')
          .sort({ createdAt: -1 });

        return res.json({
          success: true,
          modules: beginnerModules,
          totalPages: 1,
          currentPage: 1,
          total: beginnerModules.length,
          recommendations: [] // explicit empty recommendations for new students
        });
      }

      
      filter.isActive = true;
     filter.gradeLevel = studentGradeLevel;

    }

    // For non-students or students with history, apply pagination and return matching modules
    const modules = await Module.find(filter)
      .populate('createdBy', 'name')
      .limit(Number(limit))
      .skip((Number(page) - 1) * Number(limit))
      .sort({ createdAt: -1 });

    const total = await Module.countDocuments(filter);

    return res.json({
      success: true,
      modules,
      totalPages: Math.ceil(total / Number(limit)),
      currentPage: parseInt(page, 10),
      total
    });
  } catch (error) {
    console.error('Get modules error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
});

// -------------------- GET /api/modules/:id --------------------
router.get('/:id', protect, async (req, res) => {
  try {
    const module = await Module.findById(req.params.id)
      .populate('createdBy', 'name')
      .populate('assignedTo', 'name grade');

    if (!module) {
      return res.status(404).json({ error: 'Module not found' });
    }

    return res.json({ success: true, module });
  } catch (error) {
    console.error('Get module error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
});

// -------------------- POST /api/modules (create) --------------------
router.post('/', [
  protect,
  isTeacher,
  upload.fields([
    { name: 'photos', maxCount: 10 },
    { name: 'videos', maxCount: 5 }
  ]),
  handleMulterError,
  body('title').trim().isLength({ min: 3, max: 100 }).withMessage('Title must be between 3 and 100 characters'),
  body('description').trim().isLength({ min: 10, max: 1000 }).withMessage('Description must be between 10 and 1000 characters'),
  body('category').isIn(['Reading', 'Spelling', 'Comprehension']).withMessage('Invalid category'),
  body('difficulty').isIn(['Beginner', 'Intermediate', 'Advanced']).withMessage('Invalid difficulty'),
  body('gradeLevel').isIn(['1', '2', '3']).withMessage('Invalid grade level'),
  body('estimatedTime').isInt({ min: 1 }).withMessage('Estimated time must be a positive number')
], async (req, res) => {
  try {
    // Validation
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    // Process uploaded files
    const photos = [];
    const videos = [];

    if (req.files) {
      if (req.files.photos) {
        req.files.photos.forEach(file => {
          photos.push({
            filename: file.filename,
            originalName: file.originalname,
            path: file.path,
            mimetype: file.mimetype,
            size: file.size
          });
        });
      }

      if (req.files.videos) {
        req.files.videos.forEach(file => {
          videos.push({
            filename: file.filename,
            originalName: file.originalname,
            path: file.path,
            mimetype: file.mimetype,
            size: file.size
          });
        });
      }
    }

    // Parse JSON fields if provided
    let content = [];
    if (req.body.content) {
      try {
        content = JSON.parse(req.body.content);
      } catch (err) {
        return res.status(400).json({ error: 'Invalid content format' });
      }
    }

    // Put videos first in content if present
    if (videos.length > 0) {
      const videoContent = videos.map((video, index) => ({
        type: 'video',
        data: video.filename,
        order: index + 1,
        videoInfo: {
          originalName: video.originalName,
          mimetype: video.mimetype,
          size: video.size
        }
      }));
      content = [...videoContent, ...content];
    }

    let exercises = [];
    if (req.body.exercises) {
      try {
        exercises = JSON.parse(req.body.exercises);
      } catch (err) {
        return res.status(400).json({ error: 'Invalid exercises format' });
      }
    }

    const moduleData = {
      ...req.body,
      photos,
      videos,
      content,
      exercises,
      createdBy: req.user._id,
      estimatedDuration: req.body.estimatedTime
    };

    const newModule = await Module.create(moduleData);
    return res.status(201).json({ success: true, module: newModule });
  } catch (error) {
    console.error('Create module error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
});

// -------------------- PUT /api/modules/:id (update) --------------------
router.put('/:id', [
  protect,
  isTeacher,
  upload.fields([
    { name: 'photos', maxCount: 10 },
    { name: 'videos', maxCount: 10 }
  ]),
  body('title').optional().trim().isLength({ min: 3, max: 100 }).withMessage('Title must be between 3 and 100 characters'),
  body('description').optional().trim().isLength({ min: 10, max: 500 }).withMessage('Description must be between 10 and 500 characters'),
  body('category').optional().isIn(['Reading', 'Spelling', 'Comprehension']).withMessage('Invalid category'),
  body('difficulty').optional().isIn(['Beginner', 'Intermediate', 'Advanced']).withMessage('Invalid difficulty'),
  body('gradeLevel').optional().isIn(['1', '2', '3']).withMessage('Invalid grade level'),
  body('isActive').optional().isBoolean().withMessage('isActive must be boolean')
], handleMulterError, async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const module = await Module.findById(req.params.id);
    if (!module) return res.status(404).json({ error: 'Module not found' });

    if (module.createdBy.toString() !== req.user._id.toString() && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Not authorized to update this module' });
    }

    // Handle content/uploads
    let photos = [];
    let videos = [];
    let content = [];

    if (req.body.content) {
      try {
        content = JSON.parse(req.body.content);
      } catch (err) {
        return res.status(400).json({ error: 'Invalid content format' });
      }
    }

    if (req.files && req.files.photos) {
      photos = req.files.photos.map(photo => ({
        filename: photo.filename,
        originalName: photo.originalname,
        path: photo.path,
        mimetype: photo.mimetype,
        size: photo.size
      }));

      const photoContent = photos.map((photo, index) => ({
        type: 'image',
        data: photo.filename,
        order: content.length + index + 1,
        imageInfo: {
          originalName: photo.originalName,
          mimetype: photo.mimetype,
          size: photo.size
        }
      }));

      content = [...content, ...photoContent];
    }

    if (req.files && req.files.videos) {
      videos = req.files.videos.map(video => ({
        filename: video.filename,
        originalName: video.originalname,
        path: video.path,
        mimetype: video.mimetype,
        size: video.size
      }));

      const videoContent = videos.map((video, index) => ({
        type: 'video',
        data: video.filename,
        order: index + 1,
        videoInfo: {
          originalName: video.originalName,
          mimetype: video.mimetype,
          size: video.size
        }
      }));

      content = [...videoContent, ...content];
    }

    let exercises = module.exercises || [];
    if (req.body.exercises) {
      try {
        exercises = JSON.parse(req.body.exercises);
      } catch (err) {
        return res.status(400).json({ error: 'Invalid exercises format' });
      }
    }

    const updateData = {
      ...req.body,
      content,
      exercises
    };
    if (photos.length > 0) updateData.photos = photos;
    if (videos.length > 0) updateData.videos = videos;

    const updatedModule = await Module.findByIdAndUpdate(req.params.id, updateData, { new: true, runValidators: true });
    return res.json({ success: true, module: updatedModule });
  } catch (error) {
    console.error('Update module error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
});

// -------------------- DELETE /api/modules/:id (soft delete) --------------------
router.delete('/:id', protect, isTeacher, async (req, res) => {
  try {
    const module = await Module.findById(req.params.id);
    if (!module) return res.status(404).json({ error: 'Module not found' });

    if (module.createdBy.toString() !== req.user._id.toString() && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Not authorized to delete this module' });
    }

    await Module.findByIdAndUpdate(req.params.id, { isActive: false });
    return res.json({ success: true, message: 'Module deleted successfully' });
  } catch (error) {
    console.error('Delete module error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
});

// -------------------- POST /api/modules/:id/assign --------------------
router.post('/:id/assign', [
  protect,
  isTeacher,
  body('studentIds').isArray({ min: 1 }).withMessage('At least one student must be selected')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const { studentIds } = req.body;
    const module = await Module.findById(req.params.id);
    if (!module) return res.status(404).json({ error: 'Module not found' });

    const updatedModule = await Module.findByIdAndUpdate(
      req.params.id,
      { $addToSet: { assignedTo: { $each: studentIds } } },
      { new: true }
    );

    return res.json({ success: true, module: updatedModule });
  } catch (error) {
    console.error('Assign module error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
});

// -------------------- DELETE /api/modules/:id/assign --------------------
router.delete('/:id/assign', [
  protect,
  isTeacher,
  body('studentIds').isArray({ min: 1 }).withMessage('At least one student must be selected')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const { studentIds } = req.body;
    const module = await Module.findById(req.params.id);
    if (!module) return res.status(404).json({ error: 'Module not found' });

    const updatedModule = await Module.findByIdAndUpdate(
      req.params.id,
      { $pull: { assignedTo: { $in: studentIds } } },
      { new: true }
    );

    return res.json({ success: true, module: updatedModule });
  } catch (error) {
    console.error('Remove module assignment error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
});

// -------------------- Serve uploaded files --------------------
router.get('/uploads/:filename', (req, res) => {
  const filename = req.params.filename;
  const filePath = path.join(__dirname, '../uploads', filename);

  if (fs.existsSync(filePath)) {
    return res.sendFile(filePath);
  } else {
    return res.status(404).json({ error: 'File not found' });
  }
});

module.exports = router;
