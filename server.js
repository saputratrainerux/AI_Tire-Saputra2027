import express from 'express';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.disable('x-powered-by');
app.use(express.json({ limit: '20mb' }));

// CORS allowlist agar frontend statis (mis. GitHub Pages) dapat memanggil API backend ini
const DEFAULT_ALLOWED_ORIGINS = ['https://saputratrainerux.github.io'];
const extraOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const ALLOWED_ORIGIN_SET = new Set([...DEFAULT_ALLOWED_ORIGINS, ...extraOrigins]);

app.use('/api', (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGIN_SET.has(origin.replace(/\/+$/, ''))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  return next();
});

// =========================================================================
// KONFIGURASI DEFAULT GOOGLE DRIVE & SHEETS (TIRECHECK AI)
// =========================================================================
const DEFAULT_DRIVE_FOLDER_ID = '1lYg8J6wTq52eRVhUPMz8yoxYGhfd1wbW';
const DEFAULT_SPREADSHEET_ID = '11h2CrEDfjlYphAU4u0qLedQzXps13RUmQ254bfFq6-s';
const DEFAULT_SPREADSHEET_GID = 0;
const SHEET_HEADERS_25 = [
  'Doc ID', 'Tanggal', 'Pelanggan', 'No WA', 'No Polisi', 'Kendaraan', 'Odometer',
  'Pemeriksa/SA', 'Bengkel', 'Status Keseluruhan',
  'FL mm', 'FL DOT', 'FL Status',
  'FR mm', 'FR DOT', 'FR Status',
  'RL mm', 'RL DOT', 'RL Status',
  'RR mm', 'RR DOT', 'RR Status',
  'Catatan Umum', 'File PDF', 'Link Drive'
];

const TIRE_POSITIONS = {
  FL: 'DEPAN KIRI (FL)',
  FR: 'DEPAN KANAN (FR)',
  RL: 'BELAKANG KIRI (RL)',
  RR: 'BELAKANG KANAN (RR)'
};

const ALLOWED_MODELS = new Set([
  'gemini-helium',
  'gemini-2.5-flash'
]);
const DEFAULT_MODEL = 'gemini-helium';

const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp'
]);

const MAX_IMAGE_BASE64_LENGTH = 6_000_000; // ~4.5 MB decoded
const MAX_PDF_BASE64_LENGTH = 16_000_000; // ~12 MB decoded

const TIRE_ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    treadDepthMm: {
      type: 'number',
      description: 'Estimasi kedalaman alur ban dalam milimeter (0 hingga 10). Kosongkan jika foto alur tidak tersedia atau tidak terbaca.'
    },
    dotCode: {
      type: 'string',
      description: 'Kode DOT 4 digit format WWYY (contoh: 4224). Kosongkan jika foto kode DOT tidak tersedia atau tidak terbaca.'
    },
    conditionNote: {
      type: 'string',
      description: 'Ringkasan kondisi ban yang singkat dan jelas dalam Bahasa Indonesia.'
    },
    confidence: {
      type: 'string',
      enum: ['Tinggi', 'Sedang', 'Rendah'],
      description: 'Tingkat keyakinan analisa visual.'
    }
  },
  required: ['conditionNote', 'confidence']
};

function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error('Layanan AI server belum dikonfigurasi. Periksa GEMINI_API_KEY di Settings > Secrets.');
    err.statusCode = 500;
    throw err;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
  });
}

function parseImageDataUrl(input, fieldName) {
  if (input === null || input === undefined || input === '') return null;
  if (typeof input !== 'string') {
    const err = new Error(`Format ${fieldName} tidak valid.`);
    err.statusCode = 400;
    throw err;
  }

  const match = input.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([\s\S]+)$/i);
  if (!match) {
    const err = new Error(`Format ${fieldName} harus berupa gambar JPEG, PNG, atau WebP base64.`);
    err.statusCode = 400;
    throw err;
  }

  const rawMime = match[1].toLowerCase();
  const mime_type = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  if (!ALLOWED_IMAGE_MIMES.has(mime_type)) {
    const err = new Error(`Tipe gambar ${fieldName} tidak didukung.`);
    err.statusCode = 400;
    throw err;
  }

  const data = match[2].replace(/\s+/g, '');
  if (!data || data.length > MAX_IMAGE_BASE64_LENGTH || !/^[A-Za-z0-9+/=]+$/.test(data)) {
    const err = new Error(`Ukuran atau isi gambar ${fieldName} tidak valid.`);
    err.statusCode = 400;
    throw err;
  }

  return { mime_type, data };
}

function isRetryableError(err) {
  const status = err?.status ?? err?.statusCode ?? err?.code;
  if (status === 429 || status === 503 || status === 502 || status === 504) return true;
  const msg = String(err?.message || '');
  return /RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXHAUSTED|fetch failed|ECONNRESET|ETIMEDOUT/i.test(msg);
}

async function createInteractionWithRetry(ai, params, maxRetries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await ai.interactions.create(params);
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && isRetryableError(err)) {
        const delayMs = 600 * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function mapGeminiError(err) {
  if (err?.statusCode) {
    return { status: err.statusCode, message: err.message };
  }
  const rawMsg = String(err?.message || '');
  const code = Number(err?.status ?? err?.code);

  if (code === 400 && /API_KEY_INVALID|API key not valid/i.test(rawMsg)) {
    return { status: 400, message: 'API key Gemini tidak valid. Periksa kunci di Settings > Secrets.' };
  }
  if (code === 403 || /PERMISSION_DENIED/i.test(rawMsg)) {
    return { status: 403, message: 'Akses ke layanan Gemini ditolak. Periksa API key di Settings > Secrets.' };
  }
  if (code === 429 || /RESOURCE_EXHAUSTED/i.test(rawMsg)) {
    return { status: 429, message: 'Kuota Gemini sedang penuh. Coba beberapa saat lagi atau periksa paket di Settings > Secrets.' };
  }
  if (code === 404 || /NOT_FOUND/i.test(rawMsg)) {
    return { status: 404, message: 'Model Gemini tidak ditemukan. Pilih model lain di Pengaturan.' };
  }
  return { status: 502, message: rawMsg || 'Gagal menghubungi layanan AI Vision.' };
}

function sanitizeAnalysisResult(raw) {
  let treadDepthMm = null;
  if (raw && raw.treadDepthMm !== null && raw.treadDepthMm !== undefined && raw.treadDepthMm !== '') {
    const n = Number(raw.treadDepthMm);
    if (Number.isFinite(n) && n >= 0 && n <= 10) {
      treadDepthMm = Number(n.toFixed(1));
    }
  }

  let dotCode = null;
  if (raw && typeof raw.dotCode === 'string') {
    const cleaned = raw.dotCode.replace(/[^0-9A-Za-z]/g, '').toUpperCase().slice(0, 6);
    if (cleaned) dotCode = cleaned;
  }

  const conditionNote = (raw && typeof raw.conditionNote === 'string')
    ? raw.conditionNote.trim().slice(0, 500)
    : '';

  const validConfidence = new Set(['Tinggi', 'Sedang', 'Rendah']);
  const confidence = (raw && validConfidence.has(raw.confidence)) ? raw.confidence : 'Sedang';

  return { treadDepthMm, dotCode, conditionNote, confidence };
}

// =========================================================================
// HELPER GOOGLE WORKSPACE (DRIVE & SHEETS)
// =========================================================================
function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

function extractDriveFolderId(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return DEFAULT_DRIVE_FOLDER_ID;
  const trimmed = raw.trim();
  const folderMatch = trimmed.match(/\/folders\/([A-Za-z0-9_-]{10,120})/);
  if (folderMatch) return folderMatch[1];
  const idMatch = trimmed.match(/[?&]id=([A-Za-z0-9_-]{10,120})/);
  if (idMatch) return idMatch[1];
  if (/^[A-Za-z0-9_-]{10,120}$/.test(trimmed)) return trimmed;
  return null;
}

function extractSpreadsheetId(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return DEFAULT_SPREADSHEET_ID;
  const trimmed = raw.trim();
  const sheetMatch = trimmed.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{10,120})/);
  if (sheetMatch) return sheetMatch[1];
  if (/^[A-Za-z0-9_-]{10,120}$/.test(trimmed)) return trimmed;
  return null;
}

function sanitizePdfFilename(raw) {
  const base = typeof raw === 'string' ? raw.trim() : '';
  const cleaned = base
    .replace(/[/\\:*?"<>|\x00-\x1F]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 120);
  if (!cleaned) return `TireCheck_${Date.now()}.pdf`;
  return cleaned.toLowerCase().endsWith('.pdf') ? cleaned : `${cleaned}.pdf`;
}

function resolveTargetSheet(spreadsheetMeta, preferredName, preferredGid = DEFAULT_SPREADSHEET_GID) {
  const sheets = Array.isArray(spreadsheetMeta?.sheets) ? spreadsheetMeta.sheets : [];
  if (sheets.length === 0) return null;

  if (preferredName) {
    const byName = sheets.find((s) => s?.properties?.title === preferredName);
    if (byName) return byName.properties;
  }
  const byGid = sheets.find((s) => Number(s?.properties?.sheetId) === Number(preferredGid));
  if (byGid) return byGid.properties;

  return sheets[0].properties;
}

function quoteSheetName(name) {
  return `'${String(name).replace(/'/g, "''")}'`;
}

function buildMultipartPdfBody(metadata, pdfBuffer, boundary) {
  const metaPart = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/pdf\r\n\r\n`,
    'utf8'
  );
  const endPart = Buffer.from(`\r\n--${boundary}--`, 'utf8');
  return Buffer.concat([metaPart, pdfBuffer, endPart]);
}

async function fetchJsonWithStatus(url, options = {}) {
  const resp = await fetch(url, options);
  const text = await resp.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = {};
  }
  return { ok: resp.ok, status: resp.status, json, text };
}

function formatGoogleApiError(result, fallback) {
  const msg = result?.json?.error?.message || fallback;
  if (result.status === 401) {
    return { status: 401, message: 'Sesi Google berakhir. Silakan Sign in with Google kembali.' };
  }
  if (result.status === 403) {
    return { status: 403, message: `Akses ditolak oleh Google: ${msg}. Pastikan akun Google Anda memiliki izin Edit ke folder Drive dan Spreadsheet tujuan.` };
  }
  if (result.status === 404) {
    return { status: 404, message: `Folder Drive atau Spreadsheet tidak ditemukan (${msg}). Periksa ID/link dan akses akun Google Anda.` };
  }
  return { status: result.status || 502, message: msg };
}

// =========================================================================
// ROUTES: FIREBASE WEB CONFIG & WORKSPACE CONFIG
// =========================================================================
app.get('/api/firebase-config', async (_req, res) => {
  try {
    const raw = await fs.readFile(path.join(__dirname, 'firebase-applet-config.json'), 'utf8');
    const cfg = JSON.parse(raw);
    return res.json({
      apiKey: cfg.apiKey,
      authDomain: cfg.authDomain,
      projectId: cfg.projectId,
      storageBucket: cfg.storageBucket,
      messagingSenderId: cfg.messagingSenderId,
      appId: cfg.appId,
      oAuthClientId: cfg.oAuthClientId
    });
  } catch {
    return res.status(500).json({ status: 'error', message: 'Konfigurasi Google Sign-In belum tersedia.' });
  }
});

function getValidAppsScriptUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname !== 'script.google.com') return null;
    const match = parsed.pathname.match(/^\/macros\/(?:u\/\d+\/)?s\/([A-Za-z0-9_-]+)\/exec\/?$/);
    if (!match) return null;
    return `https://script.google.com/macros/s/${match[1]}/exec`;
  } catch {
    return null;
  }
}

function sanitizeSheetCell(val) {
  if (val === null || val === undefined) return '-';
  const s = String(val).slice(0, 1000);
  if (/^[=+@\t\r]/.test(s)) return `'${s}`;
  return s;
}

app.get('/api/workspace/config', (_req, res) => {
  return res.json({
    driveFolderId: DEFAULT_DRIVE_FOLDER_ID,
    driveFolderUrl: `https://drive.google.com/drive/folders/${DEFAULT_DRIVE_FOLDER_ID}`,
    autoSaveConfigured: Boolean(getValidAppsScriptUrl(process.env.GOOGLE_APPS_SCRIPT_URL))
  });
});

app.get('/api/workspace/check-auto', async (req, res) => {
  const scriptUrl = getValidAppsScriptUrl(process.env.GOOGLE_APPS_SCRIPT_URL);
  if (!scriptUrl) {
    const envPresent = Boolean(process.env.GOOGLE_APPS_SCRIPT_URL && process.env.GOOGLE_APPS_SCRIPT_URL.trim());
    return res.json({
      configured: false,
      envPresent,
      ok: false,
      reason: envPresent ? 'INVALID_FORMAT' : 'NOT_CONFIGURED'
    });
  }
  const probePost = req.query.mode === 'post';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(
      scriptUrl,
      probePost
        ? {
            method: 'POST',
            redirect: 'follow',
            signal: controller.signal,
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: '{'
          }
        : {
            method: 'GET',
            redirect: 'follow',
            signal: controller.signal
          }
    );
    const contentType = resp.headers.get('content-type') || '';
    const text = await resp.text();
    const finalHost = (() => {
      try { return new URL(resp.url).hostname; } catch { return ''; }
    })();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    const htmlTitleMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const htmlTitle = htmlTitleMatch ? htmlTitleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    const needsPublicAccess =
      finalHost === 'accounts.google.com' ||
      /ServiceLogin|Sign in - Google Accounts|Masuk - Akun Google|You need access|Anda memerlukan akses|Perlu akses|需要存取權|登入/i.test(text);
    const missingDoGet = /Script function not found:\s*doGet|Fungsi skrip tidak ditemukan:\s*doGet|找不到以下指令碼函式：doGet/i.test(text);
    const scriptError = /Authorization is required|Diperlukan otorisasi|需要授權|Exception:|TypeError:|ReferenceError:|SyntaxError:|Unable to open the file|Tidak dapat membuka file/i.test(text);
    const safeBodyHint = parsed
      ? { status: parsed.status || '', app: parsed.app || '', message: typeof parsed.message === 'string' ? parsed.message.slice(0, 180) : '' }
      : text.replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/https?:\/\/\S+/g, '[url]')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 260);

    return res.json({
      configured: true,
      mode: probePost ? 'post' : 'get',
      ok: !needsPublicAccess && (probePost ? Boolean(parsed) : (!scriptError && (Boolean(parsed) || missingDoGet))),
      httpStatus: resp.status,
      contentType,
      finalHost,
      isJson: Boolean(parsed),
      needsPublicAccess,
      missingDoGet,
      scriptError,
      htmlTitle,
      hint: safeBodyHint
    });
  } catch (err) {
    return res.json({
      configured: true,
      mode: probePost ? 'post' : 'get',
      ok: false,
      reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'FETCH_ERROR',
      error: String(err?.message || '').slice(0, 120)
    });
  } finally {
    clearTimeout(timer);
  }
});

app.post('/api/workspace/save-report-auto', async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const scriptUrl = getValidAppsScriptUrl(process.env.GOOGLE_APPS_SCRIPT_URL);
  if (!scriptUrl) {
    return res.status(503).json({
      status: 'error',
      code: 'AUTO_SAVE_NOT_CONFIGURED',
      message: 'Penyimpanan ke Google Drive pemilik belum aktif di server. Hubungi pemilik aplikasi untuk mengaktifkan GOOGLE_APPS_SCRIPT_URL di Settings > Secrets.'
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const fileName = sanitizePdfFilename(body.fileName);
    if (typeof body.pdfBase64 !== 'string' || !body.pdfBase64.trim()) {
      return res.status(400).json({ status: 'error', message: 'Data PDF tidak ditemukan.' });
    }
    const rawBase64 = body.pdfBase64.includes(',')
      ? body.pdfBase64.split(',').pop()
      : body.pdfBase64;
    const cleanBase64 = rawBase64.replace(/\s+/g, '');
    if (cleanBase64.length > MAX_PDF_BASE64_LENGTH || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
      return res.status(400).json({ status: 'error', message: 'Data PDF tidak valid atau melebihi batas ukuran (maks ~12 MB).' });
    }

    const rawRow = Array.isArray(body.logRow) ? body.logRow : [];
    const safeRow = [];
    for (let i = 0; i < 23; i++) {
      safeRow.push(sanitizeSheetCell(rawRow[i]));
    }
    safeRow.push(fileName, '-');

    const resp = await fetch(scriptUrl, {
      method: 'POST',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        fileName,
        folderId: DEFAULT_DRIVE_FOLDER_ID,
        nopol: typeof body.nopol === 'string' ? body.nopol.slice(0, 40) : '',
        pdfBase64: cleanBase64,
        logRow: safeRow
      })
    });

    const text = await resp.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }

    if (!json) {
      return res.status(502).json({
        status: 'error',
        message: 'Respons Google Drive server tidak valid. Pastikan Web App Apps Script diset "Execute as: Me" dan "Who has access: Anyone".'
      });
    }

    if (!resp.ok || json.status === 'error') {
      const rawMsg = String(json.message || '');
      let friendlyMsg = rawMsg || `Gagal menyimpan ke Google Drive pemilik (HTTP ${resp.status}).`;
      if (/You do not have permission|permission to call|Authorization/i.test(rawMsg)) {
        friendlyMsg = `Izin Drive di Code.gs pemilik belum diotorisasi (${rawMsg}).`;
      } else if (/No item with the given ID|not found|Invalid argument: id/i.test(rawMsg)) {
        friendlyMsg = `ID Folder Drive pemilik di Code.gs tidak ditemukan (${rawMsg}).`;
      }
      return res.status(resp.ok ? 502 : resp.status).json({
        status: 'error',
        message: friendlyMsg
      });
    }

    return res.json({
      status: 'success',
      mode: 'auto',
      fileId: json.fileId || '',
      fileName,
      fileUrl: json.fileUrl || json.downloadUrl || '',
      downloadUrl: json.downloadUrl || '',
      sharingWarning: typeof json.sharingWarning === 'string' ? json.sharingWarning : '',
      sheetWarning: typeof json.sheetWarning === 'string' ? json.sheetWarning : '',
      folderId: DEFAULT_DRIVE_FOLDER_ID,
      driveFolderUrl: `https://drive.google.com/drive/folders/${DEFAULT_DRIVE_FOLDER_ID}`
    });
  } catch (err) {
    return res.status(502).json({
      status: 'error',
      message: err?.name === 'AbortError'
        ? 'Koneksi ke Google Apps Script melebihi batas waktu. Coba lagi.'
        : (err?.message || 'Gagal menghubungi layanan Google Apps Script.')
    });
  } finally {
    clearTimeout(timer);
  }
});

// =========================================================================
// ROUTES: GOOGLE DRIVE & SHEETS METADATA + SAVE REPORT
// =========================================================================
app.get('/api/workspace/info', async (req, res) => {
  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({ status: 'error', message: 'Silakan Sign in with Google terlebih dahulu.' });
  }

  const folderId = DEFAULT_DRIVE_FOLDER_ID;
  const spreadsheetId = DEFAULT_SPREADSHEET_ID;

  const authHeaders = { Authorization: `Bearer ${token}` };

  try {
    const [folderRes, sheetRes] = await Promise.all([
      fetchJsonWithStatus(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,name,webViewLink,mimeType&supportsAllDrives=true`,
        { headers: authHeaders }
      ),
      fetchJsonWithStatus(
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=properties.title,spreadsheetUrl,sheets.properties(sheetId,title,index)`,
        { headers: authHeaders }
      )
    ]);

    if (!folderRes.ok) {
      const mapped = formatGoogleApiError(folderRes, 'Gagal membaca folder Google Drive.');
      return res.status(mapped.status).json({ status: 'error', message: mapped.message });
    }
    if (!sheetRes.ok) {
      const mapped = formatGoogleApiError(sheetRes, 'Gagal membaca Google Spreadsheet.');
      return res.status(mapped.status).json({ status: 'error', message: mapped.message });
    }

    if (folderRes.json?.mimeType !== 'application/vnd.google-apps.folder') {
      return res.status(400).json({ status: 'error', message: 'ID Drive yang diberikan bukan sebuah folder.' });
    }

    const sheetsList = Array.isArray(sheetRes.json?.sheets)
      ? sheetRes.json.sheets.map((s) => ({
          sheetId: s.properties.sheetId,
          title: s.properties.title,
          index: s.properties.index
        }))
      : [];

    const selected = resolveTargetSheet(sheetRes.json, null, DEFAULT_SPREADSHEET_GID);

    return res.json({
      status: 'success',
      folder: {
        id: folderRes.json.id,
        name: folderRes.json.name || 'Folder Drive',
        url: folderRes.json.webViewLink || `https://drive.google.com/drive/folders/${folderId}`
      },
      spreadsheet: {
        id: spreadsheetId,
        title: sheetRes.json?.properties?.title || 'Google Sheets',
        url: sheetRes.json?.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
        sheetName: selected?.title || '',
        sheetId: selected?.sheetId ?? 0,
        sheets: sheetsList
      }
    });
  } catch (err) {
    return res.status(502).json({ status: 'error', message: err?.message || 'Gagal terhubung ke Google Drive dan Sheets.' });
  }
});

app.post('/api/workspace/save-report', async (req, res) => {
  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({ status: 'error', message: 'Silakan Sign in with Google terlebih dahulu.' });
  }

  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const folderId = DEFAULT_DRIVE_FOLDER_ID;
    const spreadsheetId = DEFAULT_SPREADSHEET_ID;

    const fileName = sanitizePdfFilename(body.fileName);
    if (typeof body.pdfBase64 !== 'string' || !body.pdfBase64.trim()) {
      return res.status(400).json({ status: 'error', message: 'Data PDF tidak ditemukan.' });
    }
    const cleanBase64 = body.pdfBase64.replace(/\s+/g, '');
    if (cleanBase64.length > MAX_PDF_BASE64_LENGTH || !/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
      return res.status(400).json({ status: 'error', message: 'Data PDF tidak valid atau melebihi batas ukuran.' });
    }
    const pdfBuffer = Buffer.from(cleanBase64, 'base64');

    const authHeaders = { Authorization: `Bearer ${token}` };

    // 1. Upload PDF ke folder Google Drive tujuan
    const boundary = `tirecheck_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const metadata = {
      name: fileName,
      mimeType: 'application/pdf',
      parents: [folderId]
    };
    const multipartBody = buildMultipartPdfBody(metadata, pdfBuffer, boundary);

    const uploadRes = await fetchJsonWithStatus(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink,webContentLink&supportsAllDrives=true',
      {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': `multipart/related; boundary=${boundary}`
        },
        body: multipartBody
      }
    );

    if (!uploadRes.ok || !uploadRes.json?.id) {
      const mapped = formatGoogleApiError(uploadRes, 'Gagal mengunggah PDF ke Google Drive.');
      return res.status(mapped.status).json({ status: 'error', message: mapped.message });
    }

    const fileId = uploadRes.json.id;
    const fileUrl = uploadRes.json.webViewLink || `https://drive.google.com/file/d/${fileId}/view`;
    const downloadUrl = `https://drive.google.com/uc?export=download&id=${fileId}`;

    // 2. Berikan izin lihat via link (best-effort untuk penerima WhatsApp)
    let sharingWarning = '';
    const permRes = await fetchJsonWithStatus(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions?supportsAllDrives=true`,
      {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ role: 'reader', type: 'anyone' })
      }
    );
    if (!permRes.ok) {
      sharingWarning = 'File tersimpan, tetapi izin berbagi publik dibatasi oleh kebijakan Google Drive Anda.';
    }

    // 3. Ambil metadata Spreadsheet & catat baris 25 kolom ke tab tujuan
    const metaRes = await fetchJsonWithStatus(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=properties.title,spreadsheetUrl,sheets.properties(sheetId,title,index)`,
      { headers: authHeaders }
    );
    if (!metaRes.ok) {
      const mapped = formatGoogleApiError(metaRes, 'PDF tersimpan di Drive, tetapi gagal membaca Google Spreadsheet.');
      return res.status(mapped.status).json({
        status: 'error',
        message: mapped.message,
        fileId,
        fileUrl,
        downloadUrl
      });
    }

    const requestedSheetName = typeof body.sheetName === 'string' ? body.sheetName.trim() : '';
    const targetSheet = resolveTargetSheet(metaRes.json, requestedSheetName, DEFAULT_SPREADSHEET_GID);
    if (!targetSheet?.title) {
      return res.status(400).json({ status: 'error', message: 'Spreadsheet tidak memiliki tab yang dapat ditulis.' });
    }
    const sheetName = targetSheet.title;
    const quotedSheet = quoteSheetName(sheetName);

    // Cek apakah baris header A1:Y1 sudah terisi
    const headerCheckRes = await fetchJsonWithStatus(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(`${quotedSheet}!A1:Y1`)}`,
      { headers: authHeaders }
    );
    const hasHeader = headerCheckRes.ok && Array.isArray(headerCheckRes.json?.values) && headerCheckRes.json.values.length > 0 && headerCheckRes.json.values[0].some((c) => String(c || '').trim() !== '');

    const rowsToAppend = [];
    if (!hasHeader) {
      rowsToAppend.push(SHEET_HEADERS_25);
    }

    const rawRow = Array.isArray(body.logRow) ? body.logRow : [];
    const dataRow = [];
    for (let i = 0; i < 23; i++) {
      const v = rawRow[i];
      dataRow.push(v === null || v === undefined ? '-' : String(v).slice(0, 1000));
    }
    dataRow.push(fileName, fileUrl);
    rowsToAppend.push(dataRow);

    const appendRes = await fetchJsonWithStatus(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(`${quotedSheet}!A:Y`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ values: rowsToAppend })
      }
    );

    if (!appendRes.ok) {
      const mapped = formatGoogleApiError(appendRes, 'PDF tersimpan di Drive, tetapi gagal menambahkan baris ke Google Sheets.');
      return res.status(mapped.status).json({
        status: 'error',
        message: mapped.message,
        fileId,
        fileUrl,
        downloadUrl
      });
    }

    return res.json({
      status: 'success',
      fileId,
      fileName,
      fileUrl,
      downloadUrl,
      folderId,
      spreadsheetId,
      spreadsheetTitle: metaRes.json?.properties?.title || 'Google Sheets',
      sheetName,
      sheetUrl: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit?gid=${targetSheet.sheetId ?? 0}#gid=${targetSheet.sheetId ?? 0}`,
      sharingWarning
    });
  } catch (err) {
    return res.status(502).json({ status: 'error', message: err?.message || 'Gagal menyimpan laporan ke Google Drive dan Sheets.' });
  }
});

// =========================================================================
// ROUTE: SERVER-SIDE GEMINI TIRE ANALYSIS
// =========================================================================
app.post('/api/analyze-tire', async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const posKey = typeof body.position === 'string' ? body.position.toUpperCase() : '';
    if (!Object.prototype.hasOwnProperty.call(TIRE_POSITIONS, posKey)) {
      return res.status(400).json({ status: 'error', message: 'Posisi ban harus salah satu dari FL, FR, RL, atau RR.' });
    }

    const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
    const model = ALLOWED_MODELS.has(requestedModel) ? requestedModel : DEFAULT_MODEL;

    const treadImage = parseImageDataUrl(body.treadPhoto, 'treadPhoto');
    const dotImage = parseImageDataUrl(body.dotPhoto, 'dotPhoto');

    if (!treadImage && !dotImage) {
      return res.status(400).json({ status: 'error', message: 'Upload minimal 1 foto (Alur atau DOT) untuk dianalisa.' });
    }

    const prompt = `Anda adalah teknisi inspeksi ban. Analisa foto ban posisi ${TIRE_POSITIONS[posKey]}.
Berikan estimasi ketebalan alur ban (treadDepthMm dalam mm, 0-10) bila foto alur tersedia dan terbaca, kode DOT 4 digit WWYY (dotCode) bila foto kode DOT tersedia dan terbaca, ringkasan singkat kondisi ban dalam Bahasa Indonesia (conditionNote), serta tingkat keyakinan (confidence: Tinggi, Sedang, atau Rendah).`;

    const input = [{ type: 'text', text: prompt }];
    if (treadImage) {
      input.push({ type: 'text', text: 'Foto Alur Ban:' });
      input.push({ type: 'image', mime_type: treadImage.mime_type, data: treadImage.data });
    }
    if (dotImage) {
      input.push({ type: 'text', text: 'Foto Kode DOT:' });
      input.push({ type: 'image', mime_type: dotImage.mime_type, data: dotImage.data });
    }

    const ai = getGeminiClient();
    const interaction = await createInteractionWithRetry(ai, {
      model,
      input,
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: TIRE_ANALYSIS_SCHEMA
      }
    });

    const outputText = (interaction.output_text || '').trim();
    if (!outputText) {
      return res.status(502).json({ status: 'error', message: 'Layanan AI tidak mengembalikan hasil analisa.' });
    }

    const cleanedJson = outputText.replace(/```json/gi, '').replace(/```/g, '').trim();
    let parsed;
    try {
      parsed = JSON.parse(cleanedJson);
    } catch {
      return res.status(502).json({ status: 'error', message: 'Format hasil analisa AI tidak dapat dibaca.' });
    }

    return res.json({
      status: 'success',
      model,
      result: sanitizeAnalysisResult(parsed)
    });
  } catch (err) {
    const mapped = mapGeminiError(err);
    return res.status(mapped.status).json({
      status: 'error',
      message: mapped.message
    });
  }
});

app.use('/api', (_req, res) => {
  res.status(404).json({ status: 'error', message: 'Endpoint API tidak ditemukan.' });
});

app.use((err, _req, res, next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ status: 'error', message: 'Ukuran file terlalu besar. Gunakan file yang lebih kecil.' });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ status: 'error', message: 'Format permintaan JSON tidak valid.' });
  }
  return next(err);
});

app.get('/favicon.ico', (_req, res) => {
  res.status(204).end();
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/index.html', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.use((_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`TireCheck AI running at http://${HOST}:${PORT}`);
});
