import { Schema, model } from 'mongoose';
const schema = new Schema(
  {
    ownerId: { type: Number, required: true, unique: true },
    chatId: { type: Number, required: true },
    timezone: { type: String, required: true },
    voiceEnabled: { type: Boolean, default: false },
    replyMode: { type: String, enum: ['match_input', 'always_voice', 'text_only'] },
    accompanyingText: { type: Boolean, default: false },
    cancelThrough: Number,
    lastVoiceSetting: Number,
    sessionActive: { type: Boolean, default: false },
    historyMigrated: { type: Boolean, default: false },
    lastSessionCommand: Number,
    pendingSession: {
      type: new Schema(
        { messageId: { type: Number, required: true }, previous: String, next: String },
        { _id: false },
      ),
    },
    // Legacy source retained for recovery after the one-time conversation import.
    history: {
      type: [
        {
          role: { type: String, enum: ['user', 'assistant'], required: true },
          content: { type: String, required: true },
        },
      ],
      default: [],
    },
  },
  { timestamps: true },
);
export const Preference = model('Preference', schema);
