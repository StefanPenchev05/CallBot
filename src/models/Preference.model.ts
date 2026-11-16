import { Schema, model } from 'mongoose';
const schema = new Schema(
  {
    ownerId: { type: Number, required: true, unique: true },
    chatId: { type: Number, required: true },
    timezone: { type: String, required: true },
    voiceEnabled: { type: Boolean, default: false },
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
