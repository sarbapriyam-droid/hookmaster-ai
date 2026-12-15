require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getDatabase } = require('firebase-admin/database');
const { getAuth } = require('firebase-admin/auth');
const Razorpay = require('razorpay');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '20mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || '').trim().replace(/\/+$/, '');

let adminDb = null;
if (process.env.FIREBASE_SERVICE_ACCOUNT && FIREBASE_DB_URL) {
  try {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (serviceAccount.private_key) {
      serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
    }
    const firebaseApp = getApps().length
      ? getApps()[0]
      : initializeApp({
          credential: cert(serviceAccount),
          databaseURL: FIREBASE_DB_URL
        });
    adminDb = getDatabase(firebaseApp);
    console.log('Firebase Admin SDK initialized successfully.');
  } catch (err) {
    console.error('Firebase Admin SDK init error:', err.message);
  }
}

const RAZORPAY_KEY_ID = (process.env.RAZORPAY_KEY_ID || '').trim();
const RAZORPAY_KEY_SECRET = (process.env.RAZORPAY_KEY_SECRET || '').trim();
const razorpay = (RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET)
  ? new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET })
  : null;

const PLAN_CATALOG = {
  chat: { name: 'Chat Pro Pass (1 Year)', amountInr: 49, plans: ['chat'] },
  image: { name: 'Image Pro Pass (1 Year)', amountInr: 79, plans: ['image'] },
  audio: { name: 'Audio & Dubbing Pass (1 Year)', amountInr: 139, plans: ['audio'] },
  video: { name: 'Video Generation Pass (1 Year)', amountInr: 199, plans: ['video'] },
  all: { name: 'All-in-One VIP Bundle (1 Year)', amountInr: 399, plans: ['chat', 'image', 'audio', 'video'] }
};

const DEVELOPER_VIP_KEYS = {
  CHATPRO49: ['chat'],
  IMGPRO79: ['image'],
  AUDIOPRO139: ['audio'],
  VIDEOPRO199: ['video'],
  HOOKVIP299: ['chat', 'image', 'audio', 'video'],
  HOOKVIP399: ['chat', 'image', 'audio', 'video'],
  DEVVAMPIRE: ['chat', 'image', 'audio', 'video'],
  VAMPIRE15: ['chat', 'image', 'audio', 'video'],
  ADMINVIP100: ['chat', 'image', 'audio', 'video']
};

const MODELS = ['gemini-2.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'];
const TTS_MODELS = ['gemini-2.5-flash-preview-tts'];
const memoryUsers = {};

const GEMINI_VOICES = {
  female: 'Aoede',
  male: 'Puck'
};

function withTimeout(promise, ms, label = 'Request') {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function emailToKey(email) {
  return crypto.createHash('md5').update(normalizeEmail(email)).digest('hex');
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(String(password || '')).digest('hex');
}

function normalizePlans(user) {
  const plans = new Set(Array.isArray(user?.plans) ? user.plans : []);
  if (user?.isPro) ['chat', 'image', 'audio', 'video'].forEach(p => plans.add(p));
  return Array.from(plans);
}

function sanitizeUserRecord(user, fallbackEmail = '') {
  const cleanEmail = normalizeEmail(user?.email || fallbackEmail);
  const plans = normalizePlans(user);
  return {
    name: String(user?.name || '').trim(),
    email: cleanEmail,
    password: String(user?.password || ''),
    authProvider: String(user?.authProvider || 'email'),
    isPro: plans.length === 4 || Boolean(user?.isPro),
    plans,
    bonusCredits: Number(user?.bonusCredits || 0),
    streakDays: Number(user?.streakDays || 0),
    lastCheckInDate: String(user?.lastCheckInDate || ''),
    referralCode: String(user?.referralCode || emailToKey(cleanEmail).slice(0, 8).toUpperCase()),
    referredBy: String(user?.referredBy || ''),
    history: Array.isArray(user?.history) ? user.history.slice(0, 30) : [],
    payments: Array.isArray(user?.payments) ? user.payments : [],
    createdAt: user?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

async function getUser(email, { forceFirebase = false } = {}) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail) return null;
  const userId = emailToKey(cleanEmail);

  if (adminDb) {
    try {
      const snapshot = await adminDb.ref(`users/${userId}`).get();
      if (snapshot.exists()) {
        const normalized = sanitizeUserRecord(snapshot.val(), cleanEmail);
        memoryUsers[userId] = normalized;
        return normalized;
      }
      if (forceFirebase) {
        delete memoryUsers[userId];
        return null;
      }
      return memoryUsers[userId] || null;
    } catch (err) {
      console.error('Admin SDK getUser error:', err);
      return forceFirebase ? null : (memoryUsers[userId] || null);
    }
  }

  if (!FIREBASE_DB_URL) {
    return memoryUsers[userId] || null;
  }

  try {
    const res = await fetch(`${FIREBASE_DB_URL}/users/${userId}.json`, { cache: 'no-store' });
    if (!res.ok) return forceFirebase ? null : (memoryUsers[userId] || null);
    const data = await res.json();
    if (data && typeof data === 'object') {
      const normalized = sanitizeUserRecord(data, cleanEmail);
      memoryUsers[userId] = normalized;
      return normalized;
    }
    if (forceFirebase) {
      delete memoryUsers[userId];
      return null;
    }
    return memoryUsers[userId] || null;
  } catch (err) {
    console.error('Firebase getUser error:', err);
    return forceFirebase ? null : (memoryUsers[userId] || null);
  }
}

async function saveUser(email, userData) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail) throw new Error('Valid email is required to save user.');

  const userId = emailToKey(cleanEmail);
  const normalized = sanitizeUserRecord(userData, cleanEmail);
  memoryUsers[userId] = normalized;

  if (adminDb) {
    await adminDb.ref(`users/${userId}`).set(normalized);
    return normalized;
  }

  if (!FIREBASE_DB_URL) return normalized;

  const res = await fetch(`${FIREBASE_DB_URL}/users/${userId}.json`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(normalized)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Firebase save failed (${res.status}): ${errText}`);
  }

  return normalized;
}

function buildPublicUser(user) {
  const plans = normalizePlans(user);
  const payments = Array.isArray(user?.payments) ? user.payments : [];
  const lastActivation = payments.length
    ? payments[payments.length - 1].paidAt
    : (plans.length ? (user.updatedAt || user.createdAt) : null);

  let expiresAt = null;
  if (lastActivation && plans.length > 0) {
    const expDate = new Date(lastActivation);
    expDate.setFullYear(expDate.getFullYear() + 1);
    expiresAt = expDate.toISOString();
  }

  return {
    name: user.name,
    email: normalizeEmail(user.email),
    isPro: plans.length === 4 || Boolean(user.isPro),
    plans,
    bonusCredits: Number(user.bonusCredits || 0),
    streakDays: Number(user.streakDays || 0),
    lastCheckInDate: user.lastCheckInDate || '',
    referralCode: user.referralCode || emailToKey(user.email).slice(0, 8).toUpperCase(),
    history: Array.isArray(user.history) ? user.history.slice(0, 30) : [],
    createdAt: user.createdAt || null,
    activatedAt: lastActivation,
    expiresAt,
    payments: payments.slice(-5).reverse()
  };
}

async function rewardReferrerIfValid(refCode, newEmail) {
  const cleanRef = String(refCode || '').trim().toUpperCase();
  if (!cleanRef || !adminDb) return;
  try {
    const snap = await adminDb.ref('users').get();
    if (!snap.exists()) return;
    const allUsers = snap.val();
    for (const [uid, record] of Object.entries(allUsers)) {
      if (record && String(record.referralCode || '').toUpperCase() === cleanRef && normalizeEmail(record.email) !== normalizeEmail(newEmail)) {
        const updated = sanitizeUserRecord(record, record.email);
        updated.bonusCredits = (updated.bonusCredits || 0) + 3;
        await adminDb.ref(`users/${uid}`).set(updated);
        break;
      }
    }
  } catch (err) {
    console.warn('Referral reward error:', err.message);
  }
}

function pcmToWavBuffer(pcmBuffer, sampleRate = 24000, numChannels = 1, bitsPerSample = 16) {
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = pcmBuffer.length;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBuffer]);
}

async function cleanScriptForSpeech(rawText, targetLang = 'bn', gender = 'female', mode = 'tts') {
  let finalScript = String(rawText || '').trim();
  const langRules = {
    bn: `Rewrite or transliterate the text below into 100% authentic, natural, everyday spoken Kolkata Bengali (পশ্চিমবঙ্গের প্রমিত চলিত বাংলা) for a ${gender} speaker.
STRICT RULES:
1. Use natural West Bengal standard colloquial Bengali (পশ্চিমবঙ্গের চলিত ভাষা — যেমন: এসেছি, গিয়েছি, করছি, বলছি, দেখুন, দারুণ, জল, বিষয়টা; কখনোই বাংলাদেশি আঞ্চলিক শব্দ যেমন আইছি, গেছি, করতাছি, পানি ব্যবহার করবে না).
2. Write common English loanwords smoothly in Bengali script (e.g., "ভিডিও", "সাবস্ক্রাইব", "চ্যানেল", "এআই", "রাত দুটো").
3. Use natural conversational punctuation (commas, dari ।, exclamation !). Output ONLY the clean spoken Bengali text without any labels or markdown.`,
    hi: `Rewrite this text into natural, fluent spoken Indian Hindi (हिन्दी) for a ${gender} speaker with conversational pauses and zero markdown. Output ONLY the clean spoken text.`,
    en: `Rewrite this script into natural, fluent spoken Indian English for a ${gender} speaker with smooth conversational pauses. Output ONLY the clean spoken text.`
  };

  const rule = langRules[targetLang] || langRules.bn;
  const taskPrefix = mode === 'dubbing'
    ? 'Translate and naturally dub the meaning of this text into fluent spoken style:\n\n'
    : 'Make this text sound completely natural and fluent when spoken aloud:\n\n';

  for (const modelName of MODELS) {
    try {
      const aiRes = await withTimeout(
        ai.models.generateContent({
          model: modelName,
          contents: `${rule}\n\n${taskPrefix}${finalScript}`
        }),
        9000,
        'Script Cleaner'
      );
      if (aiRes.text && aiRes.text.trim()) {
        return aiRes.text.trim().replace(/[*#`_]/g, '');
      }
    } catch {}
  }
  return finalScript.replace(/[*#`_]/g, '');
}

// Fallback MP3 Generator using Google Translate TTS chunks (for when Gemini TTS hits quota/busy)
async function synthesizeGoogleFallbackMp3(scriptText, targetLang = 'bn', speed = '1.0') {
  const langCode = { bn: 'bn', hi: 'hi', en: 'en-IN' }[targetLang] || 'bn';
  const ttsspeed = parseFloat(speed) <= 0.85 ? '0.6' : '1';
  const clean = String(scriptText || '').replace(/\s+/g, ' ').trim().slice(0, 1200);

  // Split text into <=180 char chunks along sentence boundaries
  const rawParts = clean.match(/[^।.!?]+[।.!?]*/g) || [clean];
  const chunks = [];
  let current = '';
  for (const part of rawParts) {
    if ((current + part).length <= 180) {
      current += part;
    } else {
      if (current.trim()) chunks.push(current.trim());
      if (part.length <= 180) {
        current = part;
      } else {
        for (let i = 0; i < part.length; i += 180) {
          chunks.push(part.slice(i, i + 180).trim());
        }
        current = '';
      }
    }
  }
  if (current.trim()) chunks.push(current.trim());

  const buffers = [];
  for (const chunk of chunks) {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunk)}&tl=${langCode}&client=tw-ob&ttsspeed=${ttsspeed}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Referer': 'https://translate.google.com/'
        }
      });
      if (!res.ok) throw new Error(`Fallback TTS HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 200) buffers.push(buf);
    } finally {
      clearTimeout(timer);
    }
  }

  if (!buffers.length) throw new Error('Fallback TTS returned empty audio');
  const merged = Buffer.concat(buffers);
  return {
    audioBase64: `data:audio/mp3;base64,${merged.toString('base64')}`,
    voiceName: `Google-${langCode.toUpperCase()}-Fallback`
  };
}

// Primary Gemini 2.5 Native TTS + Automatic Google TTS Fallback
async function synthesizeMp3Base64(scriptText, targetLang = 'bn', gender = 'female', speed = '1.0', pitch = 'default') {
  const voiceName = GEMINI_VOICES[gender] || GEMINI_VOICES.female;
  const speedNum = parseFloat(speed) || 1.0;

  let paceNote = 'at a natural, fluent, everyday conversational pace';
  if (speedNum <= 0.8) paceNote = 'slowly, calmly, and clearly';
  else if (speedNum >= 1.2) paceNote = 'energetically and briskly';

  let toneNote = 'warm, authentic, and expressive';
  if (pitch === 'deep') toneNote = 'deep, calm, and resonant';
  else if (pitch === 'bright') toneNote = 'bright, lively, and upbeat';

  const accentDirective = targetLang === 'bn'
    ? `Speak in 100% authentic, native West Bengal (Kolkata) Bengali accent and rhythm — exactly like a native Bengali speaker from Kolkata talking naturally, NOT like a foreigner or non-Bengali speaker. Speak ${paceNote} with a ${toneNote} voice.`
    : targetLang === 'hi'
    ? `Speak in natural, native Indian Hindi accent ${paceNote} with a ${toneNote} voice.`
    : `Speak in natural, fluent Indian English accent ${paceNote} with a ${toneNote} voice.`;

  const promptForTts = `${accentDirective}\nRead the following text aloud naturally:\n\n"${String(scriptText).slice(0, 1500)}"`;

  try {
    const response = await withTimeout(
      ai.models.generateContent({
        model: TTS_MODELS[0],
        contents: [{ parts: [{ text: promptForTts }] }],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName }
            }
          }
        }
      }),
      15000,
      'Native TTS'
    );

    const inlinePart = response?.candidates?.[0]?.content?.parts?.find(p => p.inlineData && p.inlineData.data);
    if (inlinePart) {
      const rawBuf = Buffer.from(inlinePart.inlineData.data, 'base64');
      const mime = inlinePart.inlineData.mimeType || '';

      if (mime.includes('wav') || mime.includes('mp3') || mime.includes('mpeg')) {
        const outMime = mime.includes('mp3') || mime.includes('mpeg') ? 'audio/mp3' : 'audio/wav';
        return {
          audioBase64: `data:${outMime};base64,${rawBuf.toString('base64')}`,
          voiceName
        };
      }

      const wavBuf = pcmToWavBuffer(rawBuf, 24000, 1, 16);
      return {
        audioBase64: `data:audio/wav;base64,${wavBuf.toString('base64')}`,
        voiceName
      };
    }
  } catch (err) {
    console.warn('Gemini Native TTS failed, switching to fallback:', err.message);
  }

  return await synthesizeGoogleFallbackMp3(scriptText, targetLang, speed);
}

app.get('/api/health', async (req, res) => {
  const dbConfigured = Boolean(FIREBASE_DB_URL);
  const adminSdkActive = Boolean(adminDb);
  let dbReachable = false;

  if (adminDb) {
    try {
      await adminDb.ref('.info/connected').get();
      dbReachable = true;
    } catch {
      dbReachable = false;
    }
  } else if (dbConfigured) {
    try {
      const check = await fetch(`${FIREBASE_DB_URL}/.json?shallow=true`);
      dbReachable = check.ok;
    } catch {
      dbReachable = false;
    }
  }

  return res.json({
    ok: true,
    adminSdkActive,
    dbConfigured,
    dbReachable,
    razorpayConfigured: Boolean(razorpay)
  });
});

app.post('/api/register', async (req, res) => {
  try {
    const { name, email, password, refCode = '' } = req.body || {};
    const cleanName = String(name || '').trim();
    const cleanEmail = normalizeEmail(email);
    const cleanPassword = String(password || '').trim();

    if (!cleanName || !cleanEmail || !cleanPassword) {
      return res.status(400).json({ error: 'Name, email, and password are required.' });
    }

    if (cleanPassword.length < 4) {
      return res.status(400).json({ error: 'Password must be at least 4 characters long.' });
    }

    const existing = await getUser(cleanEmail, { forceFirebase: true });
    if (existing) {
      return res.status(409).json({ error: 'Account already exists! Please login instead.' });
    }

    const newUser = sanitizeUserRecord({
      name: cleanName,
      email: cleanEmail,
      password: hashPassword(cleanPassword),
      authProvider: 'email',
      isPro: false,
      plans: [],
      bonusCredits: refCode ? 2 : 1,
      referredBy: String(refCode || '').trim().toUpperCase(),
      payments: [],
      createdAt: new Date().toISOString()
    }, cleanEmail);

    await saveUser(cleanEmail, newUser);
    if (refCode) await rewardReferrerIfValid(refCode, cleanEmail);

    return res.status(201).json({
      success: true,
      user: buildPublicUser(newUser)
    });
  } catch (err) {
    console.error('Register error:', err);
    return res.status(500).json({ error: 'Database error while creating account.' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = normalizeEmail(email);
    const cleanPassword = String(password || '').trim();

    if (!cleanEmail || !cleanPassword) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const user = await getUser(cleanEmail, { forceFirebase: true });
    const incomingHash = hashPassword(cleanPassword);

    if (!user || !user.password || user.password !== incomingHash) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    return res.json({
      success: true,
      user: buildPublicUser(user)
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Database error while logging in.' });
  }
});

app.post(['/api/google-login', '/api/social-login'], async (req, res) => {
  try {
    const { idToken, refCode = '' } = req.body || {};
    if (!idToken) return res.status(400).json({ error: 'Google token required.' });
    if (!getApps().length) return res.status(500).json({ error: 'Firebase Admin not initialized.' });

    const decoded = await getAuth().verifyIdToken(idToken);
    const cleanEmail = normalizeEmail(decoded.email);
    if (!cleanEmail) return res.status(400).json({ error: 'Valid Google email not found.' });

    const cleanName = String(decoded.name || cleanEmail.split('@')[0]).trim();
    let user = await getUser(cleanEmail, { forceFirebase: true });

    if (!user) {
      user = sanitizeUserRecord({
        name: cleanName,
        email: cleanEmail,
        password: '',
        authProvider: 'google',
        isPro: false,
        plans: [],
        bonusCredits: refCode ? 2 : 1,
        referredBy: String(refCode || '').trim().toUpperCase(),
        payments: [],
        createdAt: new Date().toISOString()
      }, cleanEmail);
      await saveUser(cleanEmail, user);
      if (refCode) await rewardReferrerIfValid(refCode, cleanEmail);
    } else if (!user.name && cleanName) {
      user.name = cleanName;
      await saveUser(cleanEmail, user);
    }

    return res.json({
      success: true,
      user: buildPublicUser(user)
    });
  } catch (err) {
    console.error('Google login error:', err);
    return res.status(401).json({ error: 'Google authentication failed.' });
  }
});

app.post('/api/user-status', async (req, res) => {
  try {
    const { email } = req.body || {};
    const cleanEmail = normalizeEmail(email);
    if (!cleanEmail) return res.status(400).json({ error: 'Email required' });

    const user = await getUser(cleanEmail, { forceFirebase: true });
    if (!user) return res.status(404).json({ error: 'User not found' });

    return res.json({ user: buildPublicUser(user) });
  } catch (err) {
    console.error('User status error:', err);
    return res.status(500).json({ error: 'Sync failed' });
  }
});

app.post('/api/daily-checkin', async (req, res) => {
  try {
    const { email } = req.body || {};
    const cleanEmail = normalizeEmail(email);
    if (!cleanEmail) return res.status(400).json({ error: 'Please login first to claim daily bonus!' });

    const user = await getUser(cleanEmail, { forceFirebase: true });
    if (!user) return res.status(404).json({ error: 'User not found.' });

    const today = new Date().toISOString().split('T')[0];
    if (user.lastCheckInDate === today) {
      return res.json({
        alreadyClaimed: true,
        message: 'Today’s bonus credit already claimed! Come back tomorrow.',
        user: buildPublicUser(user)
      });
    }

    const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];
    user.streakDays = user.lastCheckInDate === yesterday ? (user.streakDays || 0) + 1 : 1;
    user.lastCheckInDate = today;
    const reward = user.streakDays >= 7 ? 3 : 2;
    user.bonusCredits = (user.bonusCredits || 0) + reward;

    await saveUser(cleanEmail, user);
    return res.json({
      success: true,
      reward,
      message: `Day ${user.streakDays} Streak! +${reward} Bonus Studio Credits added!`,
      user: buildPublicUser(user)
    });
  } catch (err) {
    console.error('Check-in error:', err);
    return res.status(500).json({ error: 'Failed to claim daily bonus.' });
  }
});

app.post('/api/use-bonus', async (req, res) => {
  try {
    const { email } = req.body || {};
    const cleanEmail = normalizeEmail(email);
    if (!cleanEmail) return res.status(400).json({ error: 'Email required' });

    const user = await getUser(cleanEmail, { forceFirebase: true });
    if (!user || (user.bonusCredits || 0) <= 0) {
      return res.status(400).json({ error: 'No bonus credits remaining.' });
    }

    user.bonusCredits = Math.max(0, (user.bonusCredits || 0) - 1);
    await saveUser(cleanEmail, user);
    return res.json({ success: true, user: buildPublicUser(user) });
  } catch {
    return res.status(500).json({ error: 'Could not update bonus credit.' });
  }
});

app.post('/api/save-history', async (req, res) => {
  try {
    const { email, item } = req.body || {};
    const cleanEmail = normalizeEmail(email);
    if (!cleanEmail || !item) return res.status(400).json({ error: 'Invalid history payload' });

    const user = await getUser(cleanEmail, { forceFirebase: true });
    if (!user) return res.status(404).json({ error: 'User not found' });

    user.history = Array.isArray(user.history) ? user.history : [];
    user.history.unshift({
      topic: String(item.topic || '').slice(0, 140),
      language: String(item.language || ''),
      platform: String(item.platform || ''),
      mode: String(item.mode || ''),
      reply: String(item.reply || '').slice(0, 6000),
      time: String(item.time || '')
    });
    if (user.history.length > 30) user.history = user.history.slice(0, 30);

    await saveUser(cleanEmail, user);
    return res.json({ success: true, history: user.history });
  } catch (err) {
    console.error('Save cloud history error:', err);
    return res.status(500).json({ error: 'Cloud history sync failed' });
  }
});

app.post('/api/create-order', async (req, res) => {
  try {
    if (!razorpay) {
      return res.status(401).json({ error: 'Razorpay credentials are missing or unauthorized.' });
    }

    const { planId, amount, currency = 'INR', receipt, email } = req.body || {};
    const cleanEmail = normalizeEmail(email);
    const selected = planId ? PLAN_CATALOG[planId] : null;
    const amountPaise = selected ? selected.amountInr * 100 : Number(amount);

    if (!amountPaise || Number.isNaN(amountPaise) || amountPaise < 100) {
      return res.status(400).json({ error: 'Invalid amount. Minimum order amount is 100 paise (₹1).' });
    }

    const order = await razorpay.orders.create({
      amount: Math.round(amountPaise),
      currency,
      receipt: receipt || `hm_${planId || 'custom'}_${Date.now()}`,
      notes: { planId: planId || 'custom', email: cleanEmail || 'guest' }
    });

    return res.json({
      key_id: RAZORPAY_KEY_ID,
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      planName: selected ? selected.name : 'HookMaster AI Pro Pass',
      method: { upi: true, card: true, netbanking: true }
    });
  } catch (err) {
    console.error('Razorpay Create Order Error:', err);
    if (err && err.statusCode === 401) {
      return res.status(401).json({ error: 'Razorpay authentication failed. Check API keys.' });
    }
    return res.status(500).json({ error: 'Failed to create Razorpay order.' });
  }
});

app.post('/api/verify-payment', async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, planId, email } = req.body || {};

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Missing required payment verification fields.' });
    }

    if (!RAZORPAY_KEY_SECRET) {
      return res.status(401).json({ success: false, message: 'Server payment secret not configured.' });
    }

    const expectedSignature = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (expectedSignature !== razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Payment signature mismatch! Verification failed.' });
    }

    const selected = PLAN_CATALOG[planId] || PLAN_CATALOG.all;
    let finalPlans = [...selected.plans];
    let savedToAccount = false;
    const cleanEmail = normalizeEmail(email);

    if (cleanEmail) {
      const user = await getUser(cleanEmail, { forceFirebase: true });
      if (user) {
        const merged = new Set([...normalizePlans(user), ...selected.plans]);
        finalPlans = Array.from(merged);
        user.plans = finalPlans;
        user.isPro = finalPlans.length === 4;
        user.payments = Array.isArray(user.payments) ? user.payments : [];
        user.payments.push({
          planId: planId || 'all',
          amountInr: selected.amountInr,
          paymentId: razorpay_payment_id,
          orderId: razorpay_order_id,
          paidAt: new Date().toISOString()
        });
        await saveUser(cleanEmail, user);
        savedToAccount = true;
      }
    }

    return res.json({
      success: true,
      unlockedPlans: finalPlans,
      savedToAccount,
      message: `${selected.name} Activated Automatically!`
    });
  } catch (err) {
    console.error('Payment Verification Error:', err);
    return res.status(500).json({ success: false, message: 'Server error while verifying payment.' });
  }
});

app.post('/api/verify-key', async (req, res) => {
  try {
    const { key, email } = req.body || {};
    if (!key) return res.status(400).json({ valid: false, message: 'Please enter a VIP key.' });

    const formattedKey = String(key).trim().toUpperCase();
    const unlockedPlans = DEVELOPER_VIP_KEYS[formattedKey];

    if (!unlockedPlans) {
      return res.status(401).json({ valid: false, message: 'Invalid Developer VIP Key.' });
    }

    let savedToAccount = false;
    let finalPlans = [...unlockedPlans];
    const cleanEmail = normalizeEmail(email);

    if (cleanEmail) {
      const user = await getUser(cleanEmail, { forceFirebase: true });
      if (user) {
        const merged = new Set([...normalizePlans(user), ...unlockedPlans]);
        finalPlans = Array.from(merged);
        user.plans = finalPlans;
        user.isPro = finalPlans.length === 4;
        user.payments = Array.isArray(user.payments) ? user.payments : [];
        user.payments.push({
          planId: unlockedPlans.length === 4 ? 'all' : unlockedPlans[0],
          amountInr: 0,
          paymentId: `VIP_KEY_${formattedKey}`,
          orderId: 'VIP_PASS',
          paidAt: new Date().toISOString()
        });
        await saveUser(cleanEmail, user);
        savedToAccount = true;
      }
    }

    return res.json({
      valid: true,
      unlockedPlans: finalPlans,
      savedToAccount,
      message: savedToAccount
        ? 'VIP Pass Activated & Saved to Account!'
        : 'VIP Pass Activated on this device!'
    });
  } catch (err) {
    console.error('Verify key error:', err);
    return res.status(500).json({ valid: false, message: 'Server error while verifying key.' });
  }
});

async function downloadImageUrlAsBase64(url, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
      }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const contentType = response.headers.get('content-type') || 'image/jpeg';
    if (!contentType.startsWith('image/')) throw new Error('Non-image response');
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length < 1500) throw new Error('Empty image buffer');
    return `data:${contentType};base64,${buf.toString('base64')}`;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchImageBase64(promptText, width, height, seed) {
  const cleanPrompt = String(promptText || 'cinematic scene').replace(/[^\w\s,.-]/g, '').trim().slice(0, 180);
  const encoded = encodeURIComponent(cleanPrompt);

  const endpoints = [
    `https://image.pollinations.ai/prompt/${encoded}?width=${width}&height=${height}&seed=${seed}&model=flux&nologo=true`,
    `https://image.pollinations.ai/prompt/${encoded}?width=${width}&height=${height}&seed=${seed + 7}&model=turbo&nologo=true`,
    `https://api.airforce/v1/imagine2?prompt=${encoded}&size=${width}x${height}&seed=${seed}`,
    `https://image.pollinations.ai/prompt/${encoded}?width=${width}&height=${height}&nologo=true`
  ];

  for (const url of endpoints) {
    try {
      return await downloadImageUrlAsBase64(url, 18000);
    } catch (err) {
      console.warn('Image endpoint retry:', err.message);
    }
  }

  throw new Error('All image engines busy');
}

async function fetchFramesSafely(scenes, width, height, baseSeed) {
  const frames = [];
  for (let i = 0; i < 4; i++) {
    try {
      const frame = await fetchImageBase64(scenes[i], width, height, baseSeed + i + 1);
      frames.push(frame);
    } catch {
      if (frames.length > 0) {
        frames.push(frames[frames.length - 1]);
      } else {
        throw new Error('All frame attempts failed');
      }
    }
  }
  return frames;
}

app.post('/api/generate-image', async (req, res) => {
  try {
    const { prompt, aspectRatio = '1:1' } = req.body || {};
    if (!prompt || !String(prompt).trim()) {
      return res.status(400).json({ error: 'Please enter an image description!' });
    }

    let width = 1024;
    let height = 1024;
    if (aspectRatio === '16:9') { width = 1280; height = 720; }
    if (aspectRatio === '9:16') { width = 720; height = 1280; }

    let enhancedPrompt = String(prompt).trim();
    try {
      const enhanceRes = await withTimeout(
        ai.models.generateContent({
          model: MODELS[0],
          contents: `Transform this idea into ONE single photorealistic, ultra-detailed 8K image prompt in English (lighting, composition, sharp focus, max 35 words, output ONLY the prompt): "${enhancedPrompt}"`
        }),
        8000,
        'Image Enhance'
      );
      if (enhanceRes.text) enhancedPrompt = enhanceRes.text.trim();
    } catch {}

    const seed = Math.floor(Math.random() * 999999);
    const imageBase64 = await fetchImageBase64(enhancedPrompt, width, height, seed);

    return res.json({ imageBase64, enhancedPrompt });
  } catch (err) {
    console.error('Image generation error:', err.message);
    return res.status(500).json({ error: 'Image generator is busy right now. Please try again!' });
  }
});

app.post('/api/generate-video', async (req, res) => {
  try {
    const {
      prompt,
      aspectRatio = '16:9',
      language = 'Pure English',
      style = 'Cinematic 8K',
      withVoiceover = true,
      targetLang = 'bn',
      gender = 'female',
      speed = '1.0',
      pitch = 'default'
    } = req.body || {};

    if (!prompt || !String(prompt).trim()) {
      return res.status(400).json({ error: 'Please enter a video prompt!' });
    }

    const cleanPrompt = String(prompt).trim();
    let width = 1280;
    let height = 720;
    if (aspectRatio === '9:16') { width = 720; height = 1280; }
    if (aspectRatio === '1:1') { width = 960; height = 960; }

    const langNames = { bn: 'West Bengal Standard Bengali (পশ্চিমবঙ্গের প্রমিত বাংলা)', hi: 'Hindi (हिन्दी)', en: 'English' };
    const voiceLangLabel = langNames[targetLang] || language;

    let scenes = [
      `${cleanPrompt}, ${style}, wide establishing shot, dramatic lighting, 8k`,
      `${cleanPrompt}, ${style}, medium tracking shot, dynamic motion, 8k`,
      `${cleanPrompt}, ${style}, intense close-up angle, rich cinematic colors, 8k`,
      `${cleanPrompt}, ${style}, epic grand finale shot, glowing atmosphere, 8k`
    ];
    let sceneCaptions = [cleanPrompt, cleanPrompt, cleanPrompt, cleanPrompt];
    let caption = cleanPrompt;
    let narrationScript = cleanPrompt;

    try {
      const planRes = await withTimeout(
        ai.models.generateContent({
          model: MODELS[0],
          contents: `You are an elite AI Film Director & Short-Form Video Creator. Create a 4-shot continuous visual storyboard and an 8-second spoken voiceover narration for: "${cleanPrompt}" in "${style}" visual style. Use natural West Bengal Kolkata Bengali if language is Bengali (never Bangladeshi dialect).
Return ONLY valid JSON (no markdown backticks):
{"scenes":["shot 1 English prompt","shot 2 English prompt","shot 3 English prompt","shot 4 English prompt"],"sceneCaptions":["short 4-6 word subtitle 1 in ${voiceLangLabel}","short 4-6 word subtitle 2 in ${voiceLangLabel}","short 4-6 word subtitle 3 in ${voiceLangLabel}","short 4-6 word subtitle 4 in ${voiceLangLabel}"],"narration":"An engaging 18 to 24 word spoken voiceover narration in ${voiceLangLabel} matching the 4 scenes","caption":"One punchy overall cinematic title in ${voiceLangLabel}"}`
        }),
        9000,
        'Video Plan'
      );
      const cleaned = (planRes.text || '').replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(cleaned);
      if (Array.isArray(parsed.scenes) && parsed.scenes.length >= 4) {
        scenes = parsed.scenes.slice(0, 4).map(s => `${s}, ${style}, 8k`);
      }
      if (Array.isArray(parsed.sceneCaptions) && parsed.sceneCaptions.length >= 4) {
        sceneCaptions = parsed.sceneCaptions.slice(0, 4);
      }
      if (parsed.narration) narrationScript = parsed.narration;
      if (parsed.caption) caption = parsed.caption;
    } catch {}

    const baseSeed = Math.floor(Math.random() * 900000);
    const framePromises = fetchFramesSafely(scenes, width, height, baseSeed);

    const voicePromise = withVoiceover
      ? (async () => {
          const cleanNarration = await cleanScriptForSpeech(narrationScript, targetLang, gender, 'tts');
          narrationScript = cleanNarration;
          return synthesizeMp3Base64(cleanNarration, targetLang, gender, speed, pitch);
        })().catch((err) => {
          console.error('Video voiceover error:', err.message);
          return null;
        })
      : Promise.resolve(null);

    const [frames, voiceResult] = await Promise.all([framePromises, voicePromise]);

    return res.json({
      frames,
      scenes,
      sceneCaptions,
      caption,
      narrationScript,
      audioBase64: voiceResult ? voiceResult.audioBase64 : null
    });
  } catch (err) {
    console.error('Generate video error:', err.message);
    return res.status(500).json({ error: 'Video generator is busy right now. Please try again!' });
  }
});

app.post('/api/viral-reel-pack', async (req, res) => {
  try {
    const {
      prompt,
      aspectRatio = '9:16',
      language = 'Mix (Bengali + Banglish + English)',
      style = 'Cinematic 8K',
      targetLang = 'bn',
      gender = 'female',
      speed = '1.0',
      pitch = 'default'
    } = req.body || {};

    if (!prompt || !String(prompt).trim()) {
      return res.status(400).json({ error: 'Please enter a topic for your Full Viral Reel Pack!' });
    }

    const cleanPrompt = String(prompt).trim();
    const langNames = { bn: 'West Bengal Standard Bengali (পশ্চিমবঙ্গের প্রমিত বাংলা)', hi: 'Hindi (हिन्दी)', en: 'English' };
    const voiceLangLabel = langNames[targetLang] || language;

    let packData = {
      hook: `এক মুহূর্ত থামুন! ${cleanPrompt} নিয়ে আসল সত্যিটা আজ জেনে নিন...`,
      captionText: `${cleanPrompt} — শেষ পর্যন্ত দেখুন! #viral #trending #hookmasterai`,
      narration: `আজ আমরা জানব ${cleanPrompt} সম্পর্কে এমন একটি গোপন কথা, যা খুব কম মানুষই জানেন!`,
      scenes: [
        `mysterious haunted old house at 2 AM night, ${style}, dramatic hook shot, 8k`,
        `eerie glowing window inside old mansion at night, ${style}, cinematic lighting, 8k`,
        `dramatic shadow silhouette in dark hallway, ${style}, intense close-up detail, 8k`,
        `foggy full moon over ancient mansion climax, ${style}, epic visual, 8k`
      ],
      sceneCaptions: [cleanPrompt, cleanPrompt, cleanPrompt, cleanPrompt],
      title: cleanPrompt
    };

    try {
      const aiRes = await withTimeout(
        ai.models.generateContent({
          model: MODELS[0],
          contents: `You are an elite Viral Reels & Shorts Producer from Kolkata, West Bengal. Create a complete Viral Reel Pack for topic: "${cleanPrompt}". Use natural West Bengal standard colloquial Bengali (পশ্চিমবঙ্গের প্রমিত চলিত বাংলা, never Bangladeshi dialect).
Return ONLY valid JSON (no markdown backticks):
{
  "hook": "1 explosive 3-second scroll-stopper hook in ${language}",
  "captionText": "Ready-to-post viral caption + 8 targeted hashtags in ${language}",
  "narration": "Crisp 20-25 word spoken voiceover script in ${voiceLangLabel} with natural punctuation",
  "scenes": ["shot 1 English image prompt", "shot 2 English image prompt", "shot 3 English image prompt", "shot 4 English image prompt"],
  "sceneCaptions": ["short subtitle 1 in ${voiceLangLabel}", "short subtitle 2 in ${voiceLangLabel}", "short subtitle 3 in ${voiceLangLabel}", "short subtitle 4 in ${voiceLangLabel}"],
  "title": "Short title in ${voiceLangLabel}"
}`
        }),
        9000,
        'Reel Pack Plan'
      );
      const cleaned = (aiRes.text || '').replace(/```json|```/g, '').trim();
      const parsed = JSON.parse(cleaned);
      packData = { ...packData, ...parsed };
    } catch {}

    let width = 720;
    let height = 1280;
    if (aspectRatio === '16:9') { width = 1280; height = 720; }
    if (aspectRatio === '1:1') { width = 960; height = 960; }

    const styledScenes = [
      `${packData.scenes[0] || cleanPrompt}, ${style}`,
      `${packData.scenes[1] || cleanPrompt}, ${style}`,
      `${packData.scenes[2] || cleanPrompt}, ${style}`,
      `${packData.scenes[3] || cleanPrompt}, ${style}`
    ];

    const baseSeed = Math.floor(Math.random() * 900000);
    const [frames, voiceResult] = await Promise.all([
      fetchFramesSafely(styledScenes, width, height, baseSeed),
      synthesizeMp3Base64(packData.narration, targetLang, gender, speed, pitch).catch((err) => {
        console.error('Reel pack voice error:', err.message);
        return null;
      })
    ]);

    const markdownSummary = `### 1. Explosive 3-Second Viral Hook\n${packData.hook}\n\n### 2. Spoken Voiceover Script (${voiceLangLabel})\n${packData.narration}\n\n### 3. Ready-to-Post Caption & Hashtags\n${packData.captionText}`;

    return res.json({
      markdownSummary,
      frames,
      sceneCaptions: packData.sceneCaptions,
      caption: packData.title,
      narrationScript: packData.narration,
      audioBase64: voiceResult ? voiceResult.audioBase64 : null
    });
  } catch (err) {
    console.error('Viral Reel Pack error:', err.message);
    return res.status(500).json({ error: 'Could not generate Full Viral Reel Pack right now. Try again!' });
  }
});

app.post('/api/generate-audio', async (req, res) => {
  try {
    const {
      text,
      targetLang = 'bn',
      gender = 'female',
      mode = 'tts',
      speed = '1.0',
      pitch = 'default'
    } = req.body || {};

    if (!text || !String(text).trim()) {
      return res.status(400).json({ error: 'Please enter text or script to generate audio!' });
    }

    const finalScript = mode === 'talk'
      ? String(text).trim().replace(/[*#`_]/g, '')
      : await cleanScriptForSpeech(text, targetLang, gender, mode);

    const { audioBase64, voiceName } = await synthesizeMp3Base64(finalScript, targetLang, gender, speed, pitch);

    return res.json({
      audioBase64,
      scriptUsed: finalScript,
      voiceUsed: voiceName,
      speedUsed: speed,
      pitchUsed: pitch
    });
  } catch (err) {
    console.error('TTS Error:', err);
    return res.status(500).json({ error: 'Voice engine failed to generate audio. Please try again.' });
  }
});

app.post('/api/generate', async (req, res) => {
  const {
    prompt,
    language = 'Mix (Bengali + Banglish + English)',
    platform = 'Instagram Reels',
    mode = 'chat',
    fileData = null,
    fileMime = null
  } = req.body || {};

  if ((!prompt || String(prompt).trim() === '') && !fileData) {
    return res.status(400).json({ error: 'Please enter your topic, prompt, or upload a file!' });
  }

  let systemInstruction = '';

  if (mode === 'talk') {
    systemInstruction = `
You are "HookMaster AI", having a natural live voice conversation with the user.
Give ONE clear, helpful, natural spoken response (2 to 3 crisp sentences).
CRITICAL WEST BENGAL BENGALI PRONUNCIATION RULE:
- If responding in Bengali or Mix, always use authentic West Bengal (Kolkata) standard colloquial Bengali (পশ্চিমবঙ্গের চলিত বাংলা — যেমন: এসেছি, গিয়েছি, করছি, দারুণ, জল; কখনোই বাংলাদেশি আঞ্চলিক বা বাঙাল শব্দ যেমন আইছি, গেছি, করতাছি, পানি ব্যবহার করবে না).
- Write common English words in natural Bengali script (e.g., "ভিডিও", "এআই", "ক্রেডিট") so the voice reads them smoothly.
- Do NOT use markdown symbols like **, ###, or bullet points. Use commas and dari (।) for natural pauses. Respond in ${language}.
`;
  } else if (mode === 'file') {
    systemInstruction = `
You are "HookMaster AI", an expert Document, PDF, Study Note & Image Analyst.
Analyze the uploaded file thoroughly and deliver ONE single, complete, crystal-clear answer in ${language} so the user immediately gets the exact solution they need:
### 1. Executive Summary
### 2. Complete Solution & Key Insights
### 3. Final Takeaway
`;
  } else if (mode === 'career') {
    systemInstruction = `
You are "HookMaster AI", an executive HR Resume Writer & Corporate Communication Expert.
Deliver ONE single, polished, ready-to-use, ATS-friendly final document in ${language} (default to crisp Professional English for formal resumes/emails unless Bengali/Hindi is explicitly requested) using clean ### headings.
`;
  } else if (mode === 'code') {
    systemInstruction = `
You are "HookMaster AI", a senior Full-Stack Software Engineer.
Deliver ONE single, complete, bug-free, production-ready code solution with brief setup steps in ${language} using ### headings and fenced code blocks.
`;
  } else if (mode === 'analyze') {
    systemInstruction = `
You are "HookMaster AI", an expert viral social media strategist specializing in ${platform}.
Analyze the user's draft critically in ${language} and provide:
### 1. Viral Score: [Score out of 10]
### 2. The #1 Best Upgraded Viral Version (${language})
### 3. Why This Wins (Pro Retention Tip)
`;
  } else if (mode === 'thumbnail') {
    systemInstruction = `
You are "HookMaster AI", a viral YouTube Thumbnail & Poster designer.
Deliver ONE single highest-CTR master concept:
### 1. #1 Best AI Thumbnail Image Prompt (English, 8K High-Contrast)
### 2. Best Clickbait Text Overlay (${language})
### 3. Color & Composition Blueprint
`;
  } else if (mode === 'bio') {
    systemInstruction = `
You are "HookMaster AI", a social media branding expert. Respond in ${language} with:
### 1. #1 Best Brandable Username & Display Name
### 2. #1 Highest-Converting Profile Bio (${language})
### 3. Pinned Highlight Strategy
`;
  } else if (mode === 'timing') {
    systemInstruction = `
You are "HookMaster AI", an algorithm & growth strategist for Indian creators on ${platform}. Respond in ${language} with:
### 1. #1 Peak Posting Window (India - IST)
### 2. Best Trending Audio & Editing Formula
### 3. 3-Step Pre-Post Boost Checklist
`;
  } else if (mode === 'generate') {
    systemInstruction = `
You are "HookMaster AI", an expert viral social media strategist specializing in ${platform}.
Craft ONE single, highest-performing viral package in ${language}:
### 1. The #1 Viral Hook (First 3-Second Scroll-Stopper)
### 2. Ready-to-Post High-Engagement Caption (${language})
### 3. 15-Second Shot-by-Shot Script & BGM Vibe
### 4. Top 10 Targeted Viral Hashtags
`;
  } else {
    systemInstruction = `
You are "HookMaster AI", an elite AI assistant and growth mentor.
Deliver ONE single, comprehensive, well-structured, best-in-class answer that directly solves the user's request without filler.
Respond in ${language} (if the user writes in pure English, reply in clear English; if Bengali, use standard West Bengal Bengali). Format cleanly with ### headings and bullet points.
`;
  }

  systemInstruction += '\nCRITICAL RULE: Never use religion-specific greetings like "Assalamu Alaikum", "Namaskar", or "Adab". Start directly with the high-value answer or use a neutral greeting like "Hello!" or "হ্যালো!".';

  const contents = [];
  if (fileData && fileMime) {
    contents.push({ inlineData: { data: fileData, mimeType: fileMime } });
  }
  contents.push(prompt && String(prompt).trim() ? String(prompt).trim() : 'Analyze this uploaded file and give the single best complete explanation.');

  for (const modelName of MODELS) {
    try {
      const response = await withTimeout(
        ai.models.generateContent({
          model: modelName,
          contents,
          config: { systemInstruction, temperature: mode === 'talk' ? 0.65 : 0.75 }
        }),
        14000,
        'Text Gen'
      );
      return res.json({ reply: response.text });
    } catch (error) {
      console.warn(`${modelName} failed (${error.status || error.message || 'Error'}), trying fallback...`);
    }
  }

  res.status(500).json({ error: 'All AI models are currently busy. Please try again in a few seconds!' });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`HookMaster AI Server running on http://localhost:${PORT}`);
});