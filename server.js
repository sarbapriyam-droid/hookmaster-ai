require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Initialize Google Gemini API
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Valid VIP Pro Pass Keys (You can add more keys here anytime)
const VALID_VIP_KEYS = ['HOOKPRO2026', 'VAMPIRE99', 'CREATORVIP', 'HOOKMASTERPRO'];

// Priority model list for automatic fallback
const MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];

// Endpoint to verify VIP Pro Pass Key
app.post('/api/verify-key', (req, res) => {
  const { key } = req.body;
  if (!key) {
    return res.status(400).json({ valid: false, message: 'Please enter a VIP key.' });
  }

  const formattedKey = key.trim().toUpperCase();
  if (VALID_VIP_KEYS.includes(formattedKey)) {
    return res.json({ valid: true, message: 'Pro Pass Unlocked! Enjoy Unlimited Generations.' });
  } else {
    return res.status(401).json({ valid: false, message: 'Invalid VIP Key. Contact admin on WhatsApp.' });
  }
});

// Main AI Content Generation Endpoint
app.post('/api/generate', async (req, res) => {
  const { prompt, language = 'Mix (Bengali + Banglish + English)', platform = 'Instagram Reels' } = req.body;

  if (!prompt || prompt.trim() === '') {
    return res.status(400).json({ error: 'Please enter your video topic!' });
  }

  const dynamicSystemPrompt = `
You are "HookMaster AI", an expert viral social media strategist specializing in ${platform} for Indian & Bengali creators.
Target Language Preference: ${language}.

When a user gives a video topic, mood, or idea, respond with a clean, ready-to-copy structured output containing:

1. **3 Viral Video Hooks (First 3-Second Attention Grabbers):**
   - Strictly follow the requested language preference (${language}). If "Mix", give 1 Bengali, 1 Banglish, and 1 English hook.
2. **3 Engaging Captions:**
   - Tailored specifically for ${platform} with matching emojis and call-to-action.
3. **Quick 15-Sec Script & Audio Vibe:**
   - Suggest the best background music vibe (e.g., Phonk, Emotional Lo-fi, Trending Beat) and camera angle/editing cuts.
4. **Top 10 Viral Hashtags:**
   - Mix of high-volume and niche hashtags optimized for ${platform}.

Keep responses energetic, concise, and creator-friendly.
`;

  let errorLog = [];

  for (const modelName of MODELS) {
    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents: prompt,
        config: {
          systemInstruction: dynamicSystemPrompt,
          temperature: 0.85,
        }
      });

      return res.json({ reply: response.text });
    } catch (error) {
      const msg = `${modelName}: ${error.status || ''} ${error.message}`;
      console.warn(msg);
      errorLog.push(msg);
    }
  }

  res.status(500).json({
    error: 'All AI models are currently busy. Please try again in a few seconds!'
  });
});

// Serve index.html on all routes
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`HookMaster AI Server running on http://localhost:${PORT}`);
});