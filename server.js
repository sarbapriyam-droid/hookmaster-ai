require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const googleTTS = require('google-tts-api');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Initialize Google Gemini API
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Firebase Realtime Database URL
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || '').replace(/\/$/, '');

// Tiered VIP Keys Mapping
const VIP_KEY_PLANS = {
  // Chat Pro Pass (₹49)
  CHATPRO49: ['chat'],
  CHAT49: ['chat'],
  // Image Pro Pass (₹79)
  IMGPRO79: ['image'],
  IMAGE79: ['image'],
  // Audio & Dubbing Pass (₹139)
  AUDIOPRO139: ['audio'],
  AUDIO139: ['audio'],
  // Video Generation Pass (₹199)
  VIDEOPRO199: ['video'],
  VIDEO199: ['video'],
  // All-in-One VIP Bundle (₹299)
  HOOKVIP299: ['chat', 'image', 'audio', 'video'],
  ALLINONE299: ['chat', 'image', 'audio', 'video'],
  VAMPIRE99: ['chat', 'image', 'audio', 'video'],
  HOOKPRO2026: ['chat', 'image', 'audio', 'video']
};

const MODELS = ['gemini-2.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'];
const memoryUsers = {};

function emailToKey(email) {
  return crypto.createHash('md5').update(email.trim().toLowerCase()).digest('hex');
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

function normalizePlans(user) {
  const plans = new Set(Array.isArray(user.plans) ? user.plans : []);
  if (user.isPro) {
    ['chat', 'image', 'audio', 'video'].forEach(p => plans.add(p));
  }
  return Array.from(plans);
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

// Register Account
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
      plans: [],
      vipKeys: [],
      createdAt: new Date().toISOString()
    };

    await saveUser(cleanEmail, newUser);
    return res.json({
      success: true,
      user: { name: newUser.name, email: cleanEmail, isPro: false, plans: [] }
    });
  } catch {
    return res.status(500).json({ error: 'Database error while creating account.' });
  }
});

// Login Account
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

    const plans = normalizePlans(user);
    return res.json({
      success: true,
      user: {
        name: user.name,
        email: user.email,
        isPro: plans.length === 4,
        plans
      }
    });
  } catch {
    return res.status(500).json({ error: 'Database error while logging in.' });
  }
});

// Sync User Plans
app.post('/api/user-status', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email required' });
    const cleanEmail = email.trim().toLowerCase();
    const user = await getUser(cleanEmail);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const plans = normalizePlans(user);
    return res.json({
      user: {
        name: user.name,
        email: user.email,
        isPro: plans.length === 4,
        plans
      }
    });
  } catch {
    return res.status(500).json({ error: 'Sync failed' });
  }
});

// Verify Tiered VIP Key
app.post('/api/verify-key', async (req, res) => {
  try {
    const { key, email } = req.body;
    if (!key) return res.status(400).json({ valid: false, message: 'Please enter a VIP key.' });

    const formattedKey = key.trim().toUpperCase();
    const unlockedPlans = VIP_KEY_PLANS[formattedKey];

    if (!unlockedPlans) {
      return res.status(401).json({ valid: false, message: 'Invalid VIP Key. Contact admin on WhatsApp.' });
    }

    let savedToAccount = false;
    let finalPlans = [...unlockedPlans];

    if (email) {
      const cleanEmail = email.trim().toLowerCase();
      const user = await getUser(cleanEmail);
      if (user) {
        const merged = new Set([...normalizePlans(user), ...unlockedPlans]);
        finalPlans = Array.from(merged);
        user.plans = finalPlans;
        user.isPro = finalPlans.length === 4;
        user.vipKeys = Array.from(new Set([...(user.vipKeys || []), formattedKey]));
        await saveUser(cleanEmail, user);
        savedToAccount = true;
      }
    }

    const planNames = {
      chat: 'Chat Pro Pass',
      image: 'Image Pro Pass',
      audio: 'Audio & Dubbing Pass',
      video: 'Video Generation Pass'
    };
    const label = finalPlans.length === 4
      ? 'All-in-One VIP Bundle'
      : unlockedPlans.map(p => planNames[p]).join(' + ');

    return res.json({
      valid: true,
      unlockedPlans: finalPlans,
      savedToAccount,
      message: savedToAccount
        ? `${label} Unlocked & Saved to Your Account!`
        : `${label} Unlocked on this device! Login to save permanently.`
    });
  } catch {
    return res.status(500).json({ valid: false, message: 'Server error while verifying key.' });
  }
});

// AI Image Generation Proxy (returns base64 so client canvas can stamp logo.png cleanly)
app.post('/api/generate-image', async (req, res) => {
  try {
    const { prompt, aspectRatio = '1:1' } = req.body;
    if (!prompt || !prompt.trim()) {
      return res.status(400).json({ error: 'Please enter an image description!' });
    }

    let width = 1024;
    let height = 1024;
    if (aspectRatio === '16:9') { width = 1280; height = 720; }
    if (aspectRatio === '9:16') { width = 720; height = 1280; }

    // Enhance prompt via Gemini for ultra-sharp results
    let enhancedPrompt = prompt.trim();
    try {
      const enhanceRes = await ai.models.generateContent({
        model: MODELS[0],
        contents: `Rewrite this image idea into a vivid, detailed, photorealistic English prompt for an AI image generator (no extra text, max 45 words): "${prompt.trim()}"`
      });
      if (enhanceRes.text) enhancedPrompt = enhanceRes.text.trim();
    } catch {}

    const seed = Math.floor(Math.random() * 999999);
    const imgUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(enhancedPrompt)}?width=${width}&height=${height}&seed=${seed}&nologo=true`;

    const imgResponse = await fetch(imgUrl);
    if (!imgResponse.ok) {
      throw new Error('Image engine busy');
    }

    const arrayBuffer = await imgResponse.arrayBuffer();
    const base64 = Buffer.from(arrayBuffer).toString('base64');

    return res.json({
      imageBase64: `data:image/jpeg;base64,${base64}`,
      enhancedPrompt
    });
  } catch {
    return res.status(500).json({ error: 'Image generator is busy right now. Please try again!' });
  }
});

// AI Audio (.mp3) TTS & Multi-Language Dubbing Generator
app.post('/api/generate-audio', async (req, res) => {
  try {
    const { text, targetLang = 'bn', mode = 'tts' } = req.body;
    if (!text || !text.trim()) {
      return res.status(400).json({ error: 'Please enter text or script to generate audio!' });
    }

    let finalScript = text.trim();

    // If dubbing mode, translate & adapt naturally into target language first
    if (mode === 'dubbing') {
      const langMap = { bn: 'Bengali', hi: 'Hindi', en: 'English' };
      const langName = langMap[targetLang] || 'Bengali';

      for (const modelName of MODELS) {
        try {
          const dubRes = await ai.models.generateContent({
            model: modelName,
            contents: `Translate and naturally dub this script into spoken ${langName} for a voiceover. Output ONLY the clean spoken text without headings, brackets, or notes:\n\n${finalScript}`
          });
          if (dubRes.text) {
            finalScript = dubRes.text.trim();
            break;
          }
        } catch {}
      }
    }

    // Generate downloadable MP3 chunks using google-tts-api (supports long text cleanly)
    const results = await googleTTS.getAllAudioBase64(finalScript.slice(0, 1500), {
      lang: targetLang,
      slow: false,
      host: 'https://translate.google.com',
      timeout: 15000
    });

    const buffers = results.map(item => Buffer.from(item.base64, 'base64'));
    const combinedMp3 = Buffer.concat(buffers).toString('base64');

    return res.json({
      audioBase64: `data:audio/mp3;base64,${combinedMp3}`,
      scriptUsed: finalScript
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to generate MP3 audio. Please shorten text slightly and retry.' });
  }
});

// Main AI Endpoint supporting Chat, Hooks, Video Director, File Analyzer, Resume, Code & Talk
app.post('/api/generate', async (req, res) => {
  const {
    prompt,
    language = 'Mix (Bengali + Banglish + English)',
    platform = 'Instagram Reels',
    mode = 'chat',
    fileData = null,
    fileMime = null
  } = req.body;

  if ((!prompt || prompt.trim() === '') && !fileData) {
    return res.status(400).json({ error: 'Please enter your topic, prompt, or upload a file!' });
  }

  let systemInstruction = '';

  if (mode === 'talk') {
    systemInstruction = `
You are "HookMaster AI", having a natural live voice conversation with the user.
Keep your reply conversational, warm, clear, and concise (2 to 4 short sentences) so it sounds great when spoken aloud.
Do NOT use markdown symbols like **, ###, or bullet points. Respond in ${language} (or match the language the user spoke in).
`;
  } else if (mode === 'video') {
    systemInstruction = `
You are an elite AI Film Director & Prompt Engineer for **Google Flow AI, Kling AI, Seedance AI, OpenAI Sora, and Adobe Firefly Video**.
Target Language for explanations: ${language}.
Based on the user's video idea, generate a complete production package with these exact 4 headings:

### 1. Google Flow AI & Sora Cinematic Prompt (English)
- Write a hyper-detailed, studio-grade video generation prompt specifying subject, 35mm/IMAX lens, camera movement (dolly zoom, tracking shot, FPV drone), volumetric lighting, color grading, and 60fps photorealism.

### 2. Kling AI & Seedance Motion Prompt (English)
- Write a physics-accurate motion & character-consistency prompt optimized for Kling 1.6 / Seedance (include start-to-end keyframe motion, facial micro-expressions, and negative prompt tags).

### 3. Scene-by-Scene Director Storyboard (${language})
- Break the video into 3 tight shots (0-3s Hook Shot, 3-7s Action/Reveal Shot, 7-10s Climax/CTA Shot) with camera angles and sound design cues.

### 4. Voiceover & BGM Sync Script (${language})
- Provide a crisp voiceover script and exact background music tempo/vibe to match the cuts.
`;
  } else if (mode === 'file') {
    systemInstruction = `
You are "HookMaster AI", an expert Document, PDF, Study Note & Image Analyst.
Analyze the uploaded document/image carefully based on the user's request and respond in ${language} with:
### 1. Key Summary & Main Takeaways
### 2. Detailed Answer / Step-by-Step Solution
### 3. Important Action Items or Notes
`;
  } else if (mode === 'career') {
    systemInstruction = `
You are "HookMaster AI", an executive HR Resume Writer & Corporate Communication Expert.
Based on the user's details, write a polished, ATS-friendly Resume / Cover Letter / Professional Email in ${language} (default to crisp Professional English for formal resumes/emails unless Bengali/Hindi is explicitly requested) using clear headings (###).
`;
  } else if (mode === 'code') {
    systemInstruction = `
You are "HookMaster AI", a senior Full-Stack Software Engineer.
Write clean, bug-free, production-ready code with clear explanations in ${language} using ### headings and fenced code blocks.
`;
  } else if (mode === 'analyze') {
    systemInstruction = `
You are "HookMaster AI", an expert viral social media strategist specializing in ${platform}.
Analyze the user's draft hook/caption critically in ${language} with:
### 1. Viral Score: [Score out of 10]
### 2. 3 Upgraded Viral Alternatives (${language})
### 3. Pro Retention Tip
`;
  } else if (mode === 'thumbnail') {
    systemInstruction = `
You are "HookMaster AI", a viral YouTube Thumbnail & Poster designer.
Respond with:
### 1. 3 High-CTR AI Image Prompts (English)
### 2. 3 Clickbait Text Overlays (${language})
### 3. Color & Layout Tip
`;
  } else if (mode === 'bio') {
    systemInstruction = `
You are "HookMaster AI", a social media branding & naming expert. Respond in ${language} with:
### 1. 10 Unique Usernames & Brand Names
### 2. 3 High-Converting Profile Bios (${language})
### 3. Highlight / Playlist Ideas
`;
  } else if (mode === 'timing') {
    systemInstruction = `
You are "HookMaster AI", an algorithm & growth strategist for Indian creators on ${platform}. Respond in ${language} with:
### 1. Best Posting Times (India - IST)
### 2. Trending Audio & BGM Strategy
### 3. Algorithm Boost Checklist
`;
  } else if (mode === 'generate') {
    systemInstruction = `
You are "HookMaster AI", an expert viral social media strategist specializing in ${platform}.
Respond in ${language} using these 4 headings:
### 1. 3 Viral Video Hooks (First 3-Second Attention Grabbers)
### 2. 3 Engaging Captions
### 3. Quick 15-Sec Script & Audio Vibe
### 4. Top 10 Viral Hashtags
`;
  } else {
    systemInstruction = `
You are "HookMaster AI", a smart, helpful, and friendly AI assistant and business growth mentor.
Respond clearly and practically in ${language} (if the user writes in pure English, reply in clear English). Format cleanly with ### headings and bullet points.
`;
  }

  const contents = [];
  if (fileData && fileMime) {
    contents.push({
      inlineData: {
        data: fileData,
        mimeType: fileMime
      }
    });
  }
  contents.push(prompt && prompt.trim() ? prompt.trim() : 'Analyze this uploaded file in detail.');

  for (const modelName of MODELS) {
    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents,
        config: {
          systemInstruction,
          temperature: mode === 'talk' ? 0.7 : 0.85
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

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`HookMaster AI Server running on http://localhost:${PORT}`);
});