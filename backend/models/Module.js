const mongoose = require('mongoose');

const moduleSchema = new mongoose.Schema({
  title: {
    type: String,
    required: [true, 'Module title is required'],
    trim: true,
    maxlength: [100, 'Title cannot be more than 100 characters']
  },
  description: {
    type: String,
    required: [true, 'Module description is required'],
    maxlength: [1000, 'Description cannot be more than 1000 characters']
  },
  category: {
    type: String,
    required: [true, 'Module category is required'],
    enum: ['Reading', 'Spelling', 'Comprehension']
  },
  difficulty: {
    type: String,
    required: [true, 'Module difficulty is required'],
    enum: ['Beginner', 'Intermediate', 'Advanced']
  },
  gradeLevel: {
    type: String,
    required: [true, 'Grade level is required'],
    enum: ['1', '2', '3']
  },
  // Unified estimatedDuration (removed estimatedTime)
  estimatedDuration: {
    type: Number, // in minutes
    required: [true, 'Estimated duration is required'],
    min: [1, 'Estimated duration must be at least 1 minute']
  },
  objectives: {
    type: String,
    maxlength: [1000, 'Objectives cannot be more than 1000 characters']
  },
  photos: [{
    filename: String,
    originalName: String,
    path: String,
    mimetype: String,
    size: Number
  }],
  videos: [{
    filename: String,
    originalName: String,
    path: String,
    mimetype: String,
    size: Number
  }],
  content: {
    type: [{
      type: {
        type: String,
        enum: ['text', 'image', 'audio', 'video', 'interactive', 'quiz']
      },
      data: mongoose.Schema.Types.Mixed,
      order: Number,
      quizData: {
        question: String,
        options: [String],
        correctAnswer: Number,
        points: {
          type: Number,
          default: 10
        }
      },
      comprehensionQuestions: [{
        question: String,
        options: [String],
        correctAnswer: Number,
        points: {
          type: Number,
          default: 10
        }
      }]
    }],
    required: [true, 'Module content is required']
  },
  exercises: [{
    type: {
      type: String,
      enum: ['multiple-choice', 'fill-blank', 'matching', 'drag-drop', 'typing']
    },
    question: String,
    options: [String],
    correctAnswer: mongoose.Schema.Types.Mixed,
    explanation: String,
    points: {
      type: Number,
      default: 10
    }
  }],
  learningObjectives: [{
    type: String,
    maxlength: [200, 'Learning objective cannot be more than 200 characters']
  }],
  accessibility: {
    audioSupport: {
      type: Boolean,
      default: true
    },
    visualSupport: {
      type: Boolean,
      default: true
    },
    textToSpeech: {
      type: Boolean,
      default: true
    },
    highContrast: {
      type: Boolean,
      default: false
    },
    dyslexiaFriendly: {
      type: Boolean,
      default: true
    }
  },
  tags: [String],
  isActive: {
    type: Boolean,
    default: true
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: [true, 'Module creator is required']
  },
  assignedTo: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }],
  completionRate: {
    type: Number,
    default: 0,
    min: 0,
    max: 100
  },
  averageScore: {
    type: Number,
    default: 0,
    min: 0,
    max: 100
  }
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});

// Indexes for better query performance
moduleSchema.index({ category: 1, difficulty: 1 });
moduleSchema.index({ gradeLevel: 1 });
moduleSchema.index({ isActive: 1 });
moduleSchema.index({ createdBy: 1 });

// Virtual for module statistics
moduleSchema.virtual('totalExercises').get(function() {
  return this.exercises ? this.exercises.length : 0;
});

// Instance method to calculate completion rate dynamically (example)
moduleSchema.methods.calculateCompletionRate = async function(progressModel) {
  // `progressModel` should be a Mongoose model for user progress with moduleId references
  // Calculate dynamically by counting completed progress for this module

  if (!progressModel) {
    // fallback to stored value
    return this.completionRate;
  }

  const totalUsers = await progressModel.countDocuments({ moduleId: this._id });
  if (totalUsers === 0) return 0;

  const completedUsers = await progressModel.countDocuments({ moduleId: this._id, status: 'completed' });
  return Math.round((completedUsers / totalUsers) * 100);
};

// Static method to find modules by category and grade, populating creator's name
moduleSchema.statics.findByCategoryAndGrade = function(category, gradeLevel) {
  return this.find({
    category,
    gradeLevel,
    isActive: true
  }).populate('createdBy', 'name');
};

// Static method to find modules for a specific student
moduleSchema.statics.findForStudent = function(studentId, gradeLevel) {
  return this.find({
    $or: [
      { assignedTo: studentId },
      { 
        isActive: true,
        gradeLevel: gradeLevel
      }
    ]
  }).populate('createdBy', 'name');
};

// Optional: static method to populate assignedTo users with selected fields (for teacher views)
moduleSchema.statics.findWithAssignedStudents = function(filters = {}) {
  return this.find(filters)
    .populate('assignedTo', 'name gradeLevel')
    .populate('createdBy', 'name');
};

module.exports = mongoose.model('Module', moduleSchema);
