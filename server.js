require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Initialize Google Gemini API
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Firebase Realtime Database URL from Render Environment Variables
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || '').replace(/\/$/, '');

// Valid VIP Pro Pass Keys
const VALID_VIP_KEYS = ['HOOKPRO2026', 'VAMPIRE99', 'CREATORVIP', 'HOOKMASTERPRO'];

// Priority model list for automatic fallback
const MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];

// Fallback in-memory store if Firebase URL is not yet configured
const memoryUsers = {};

function emailToKey(email) {
  return crypto.createHash('md5').update(email.trim().toLowerCase()).digest('hex');
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

async function getUser(email) {
  const userId = emailToKey(email);
  if (!FIREBASE_DB_URL) return memoryUsers[userId] || null;

  const res = await fetch(`${FIREBASE_DB_URL}/users/${userId}.json`);
  if (!res.ok) return null;
  return await res.json();
}

async function saveUser(email, userData) {
  const userId = emailToKey(email);
  if (!FIREBASE_DB_URL) {
    memoryUsers[userId] = userData;
    return;
  }

  await fetch(`${FIREBASE_DB_URL}/users/${userId}.json`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(userData)
  });
}

// Register New Account
app.post('/api/register', async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Name, email, and password are required.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const existing = await getUser(cleanEmail);

    if (existing) {
      return res.status(409).json({ error: 'Account already exists! Please login instead.' });
    }

    const newUser = {
      name: name.trim(),
      email: cleanEmail,
      password: hashPassword(password),
      isPro: false,
      vipKey: null,
      createdAt: new Date().toISOString()
    };

    await saveUser(cleanEmail, newUser);
    return res.json({
      success: true,
      user: { name: newUser.name, email: cleanEmail, isPro: false }
    });
  } catch (err) {
    return res.status(500).json({ error: 'Database error while creating account.' });
  }
});

// Login to Existing Account
app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const user = await getUser(cleanEmail);

    if (!user || user.password !== hashPassword(password)) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    return res.json({
      success: true,
      user: { name: user.name, email: user.email, isPro: Boolean(user.isPro) }
    });
  } catch (err) {
    return res.status(500).json({ error: 'Database error while logging in.' });
  }
});

// Sync User Profile on Page Reload
app.post('/api/user-status', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email required' });

    const cleanEmail = email.trim().toLowerCase();
    const user = await getUser(cleanEmail);

    if (!user) return res.status(404).json({ error: 'User not found' });

    return res.json({
      user: { name: user.name, email: user.email, isPro: Boolean(user.isPro) }
    });
  } catch {
    return res.status(500).json({ error: 'Sync failed' });
  }
});

// Endpoint to verify VIP Pro Pass Key & save permanently to Firebase
app.post('/api/verify-key', async (req, res) => {
  try {
    const { key, email } = req.body;
    if (!key) {
      return res.status(400).json({ valid: false, message: 'Please enter a VIP key.' });
    }

    const formattedKey = key.trim().toUpperCase();
    if (VALID_VIP_KEYS.includes(formattedKey)) {
      let savedToAccount = false;

      if (email) {
        const cleanEmail = email.trim().toLowerCase();
        const user = await getUser(cleanEmail);
        if (user) {
          user.isPro = true;
          user.vipKey = formattedKey;
          await saveUser(cleanEmail, user);
          savedToAccount = true;
        }
      }

      return res.json({
        valid: true,
        savedToAccount,
        message: savedToAccount
          ? 'Pro Pass Unlocked & Permanently Saved to Your Account!'
          : 'Pro Pass Unlocked on this device! Login to save it permanently.'
      });
    } else {
      return res.status(401).json({ valid: false, message: 'Invalid VIP Key. Contact admin on WhatsApp.' });
    }
  } catch {
    return res.status(500).json({ valid: false, message: 'Server error while verifying key.' });
  }
});

// Main AI Endpoint supporting all 6 creator & chat modes
app.post('/api/generate', async (req, res) => {
  const {
    prompt,
    language = 'Mix (Bengali + Banglish + English)',
    platform = 'Instagram Reels',
    mode = 'generate'
  } = req.body;

  if (!prompt || prompt.trim() === '') {
    return res.status(400).json({ error: 'Please enter your topic, hook, or question!' });
  }

  let systemInstruction = '';

  if (mode === 'chat') {
    systemInstruction = `
You are "HookMaster AI", a smart, helpful, and friendly AI assistant and business growth mentor.
Respond clearly and practically to any general question, business growth query, coding doubt, or advice requested by the user.
Target Language Preference: ${language} (if the user asks in pure English, respond in clear English unless a specific regional language is selected).
Format your response cleanly with clear headings (using ###) and actionable bullet points.
`;
  } else if (mode === 'analyze') {
    systemInstruction = `
You are "HookMaster AI", an expert viral social media strategist specializing in ${platform} for Indian & Bengali creators.
The user will give you their draft hook, title, or caption. Analyze it critically and respond in ${language} with:

### 1. Viral Score: [Give a strict score out of 10, e.g., 7.5/10]
- Briefly explain what works well and what is missing in the first 3 seconds.

### 2. 3 Upgraded Viral Alternatives
- Rewrite their hook/caption into 3 high-retention variations (${language}) designed to stop scrolling on ${platform}.

### 3. Pro Retention Tip
- Give 1 actionable tip on visuals, pacing, or call-to-action to boost watch time.
`;
  } else if (mode === 'thumbnail') {
    systemInstruction = `
You are "HookMaster AI", a viral YouTube Thumbnail & Instagram Cover designer.
Based on the user's video topic, provide ready-to-use visual concepts:

### 1. 3 High-CTR AI Image Prompts (English)
- Write 3 detailed, cinematic, high-contrast prompts ready to copy-paste into Midjourney, Leonardo AI, or Gemini Image Generator (include lighting, facial expression/subject, background, and 8k quality tags).

### 2. 3 Clickbait Thumbnail Text Overlays (${language})
- Give 3 punchy 2-to-4 word text options to put on the thumbnail image that spark curiosity.

### 3. Color & Layout Tip
- Recommend the best contrasting color combination (e.g., Yellow + Black, Red + White) and element placement.
`;
  } else if (mode === 'bio') {
    systemInstruction = `
You are "HookMaster AI", a social media branding & naming expert.
Based on the user's niche, page type, or business idea, respond in ${language} with:

### 1. 10 Unique Usernames & Brand Names
- Give 10 catchy, memorable, and aesthetic name ideas (mix of clean, gaming/creator, and brandable names).

### 2. 3 High-Converting Profile Bios (${language})
- Write 3 ready-to-paste bios (under 150 characters) with clean line breaks, emojis, and a strong Call-To-Action (CTA).

### 3. Pinned Story / Highlight Ideas
- Suggest 4 Instagram Highlight or YouTube Playlist titles to build instant trust.
`;
  } else if (mode === 'timing') {
    systemInstruction = `
You are "HookMaster AI", an algorithm & growth strategist for Indian creators on ${platform}.
Based on the user's content niche, respond in ${language} with:

### 1. Best Posting Times (India - IST)
- Give the top 3 peak engagement time slots for weekdays and weekends for this specific niche.

### 2. Trending Audio & BGM Strategy
- Suggest the exact style of trending audio/music (e.g., slowed+reverb, phonk beat, emotional piano, viral dialogue) and volume balance tips.

### 3. Algorithm Boost Checklist
- Give 3 quick actions to take 10 minutes before and after posting on ${platform} to maximize reach.
`;
  } else {
    systemInstruction = `
You are "HookMaster AI", an expert viral social media strategist specializing in ${platform} for Indian & Bengali creators.
Target Language Preference: ${language}.

When a user gives a video topic, mood, or idea, respond with a clean, ready-to-copy structured output using these exact 4 headings:

### 1. 3 Viral Video Hooks (First 3-Second Attention Grabbers)
- Strictly follow the requested language preference (${language}). If "Mix", give 1 Bengali, 1 Banglish, and 1 English hook.

### 2. 3 Engaging Captions
- Tailored specifically for ${platform} with matching emojis and call-to-action.

### 3. Quick 15-Sec Script & Audio Vibe
- Suggest the best background music vibe (e.g., Phonk, Emotional Lo-fi, Trending Beat) and camera angle/editing cuts.

### 4. Top 10 Viral Hashtags
- Mix of high-volume and niche hashtags optimized for ${platform}.

Keep responses energetic, concise, and creator-friendly.
`;
  }

  for (const modelName of MODELS) {
    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents: prompt,
        config: {
          systemInstruction,
          temperature: 0.85,
        }
      });

      return res.json({ reply: response.text });
    } catch (error) {
      console.warn(`${modelName} failed (${error.status || 'Error'}), trying fallback...`);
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