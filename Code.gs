// Google Apps Script (Code.gs) — TireCheck AI (PDF A4 Vector HD + Log 25 Kolom)
// Folder Google Drive tujuan: https://drive.google.com/drive/folders/1lYg8J6wTq52eRVhUPMz8yoxYGhfd1wbW
const DRIVE_FOLDER_ID = '1lYg8J6wTq52eRVhUPMz8yoxYGhfd1wbW';
const SPREADSHEET_ID  = '11h2CrEDfjlYphAU4u0qLedQzXps13RUmQ254bfFq6-s';
const SHEET_NAME      = 'Log Inspeksi Ban';

const SHEET_HEADERS = [
  'Doc ID', 'Tanggal', 'Pelanggan', 'No WA', 'No Polisi', 'Kendaraan', 'Odometer',
  'Pemeriksa/SA', 'Bengkel', 'Status Keseluruhan',
  'FL mm', 'FL DOT', 'FL Status',
  'FR mm', 'FR DOT', 'FR Status',
  'RL mm', 'RL DOT', 'RL Status',
  'RR mm', 'RR DOT', 'RR Status',
  'Catatan Umum', 'File PDF', 'Link Drive'
];

function extractDriveId(raw, fallback) {
  const s = String(raw || '').trim();
  if (!s) return fallback || '';
  const folderMatch = s.match(/\/folders\/([A-Za-z0-9_-]{10,120})/);
  if (folderMatch) return folderMatch[1];
  const idMatch = s.match(/[?&]id=([A-Za-z0-9_-]{10,120})/);
  if (idMatch) return idMatch[1];
  // Ambil bagian sebelum '?' atau '&' atau '#' jika pengguna menempel ID dengan query string seperti ?hl=ID
  const stripped = s.split(/[?&#/]/)[0].trim();
  if (/^[A-Za-z0-9_-]{10,120}$/.test(stripped)) return stripped;
  return fallback || '';
}

function sanitizeFileName(raw) {
  const base = String(raw || '').trim()
    .replace(/[/\\:*?"<>|\x00-\x1F]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 120);
  if (!base) return 'TireCheck_' + new Date().getTime() + '.pdf';
  return /\.pdf$/i.test(base) ? base : (base + '.pdf');
}

function sanitizeCell(val) {
  if (val === null || val === undefined || val === '') return '-';
  const s = String(val).slice(0, 1000);
  if (/^[=+@\t\r]/.test(s)) return "'" + s;
  return s;
}

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  const folderId = extractDriveId(DRIVE_FOLDER_ID, '1lYg8J6wTq52eRVhUPMz8yoxYGhfd1wbW');
  return jsonOut({
    status: 'ok',
    app: 'TireCheck AI',
    folderId: folderId,
    folderUrl: 'https://drive.google.com/drive/folders/' + folderId,
    message: 'Web App auto-simpan siap menerima laporan PDF.'
  });
}

// Jalankan fungsi testSetup() sekali di editor Apps Script untuk otorisasi Drive & cek akses folder
function testSetup() {
  const folderId = extractDriveId(DRIVE_FOLDER_ID, '1lYg8J6wTq52eRVhUPMz8yoxYGhfd1wbW');
  const result = { folderId: folderId, folderOk: false, folderName: '', spreadsheetOk: false, spreadsheetName: '', warnings: [] };

  try {
    const folder = DriveApp.getFolderById(folderId);
    result.folderOk = true;
    result.folderName = folder.getName();
    Logger.log('Folder Drive OK: ' + result.folderName + ' (' + folderId + ')');
  } catch (driveErr) {
    result.warnings.push('Drive Error: ' + String(driveErr));
    Logger.log('Drive ERROR: ' + String(driveErr));
  }

  if (SPREADSHEET_ID) {
    try {
      const ss = SpreadsheetApp.openById(extractDriveId(SPREADSHEET_ID, ''));
      result.spreadsheetOk = true;
      result.spreadsheetName = ss.getName();
      Logger.log('Spreadsheet OK: ' + result.spreadsheetName);
    } catch (sheetErr) {
      result.warnings.push('Spreadsheet Error (opsional): ' + String(sheetErr));
      Logger.log('Spreadsheet WARNING (opsional): ' + String(sheetErr));
    }
  }

  return result;
}

function doPost(e) {
  let data;
  try {
    const raw = (e && e.postData && typeof e.postData.contents === 'string')
      ? e.postData.contents
      : '{}';
    data = JSON.parse(raw);
    if (!data || typeof data !== 'object') {
      return jsonOut({ status: 'error', message: 'Payload JSON tidak valid.' });
    }
  } catch (parseErr) {
    return jsonOut({ status: 'error', message: 'Format JSON tidak valid: ' + String(parseErr) });
  }

  const targetFolderId = extractDriveId(DRIVE_FOLDER_ID, '1lYg8J6wTq52eRVhUPMz8yoxYGhfd1wbW');
  if (!targetFolderId) {
    return jsonOut({ status: 'error', message: 'DRIVE_FOLDER_ID belum diisi di Code.gs.' });
  }

  try {
    // 1. Validasi & decode PDF base64 secara aman
    const fileName = sanitizeFileName(data.fileName);
    const rawB64 = String(data.pdfBase64 || '');
    const cleanB64 = rawB64
      .replace(/^data:[^;]+;base64,/i, '')
      .replace(/\s+/g, '');

    if (!cleanB64) {
      return jsonOut({ status: 'error', message: 'Data PDF kosong.' });
    }

    const decoded = Utilities.base64Decode(cleanB64);
    const blob = Utilities.newBlob(decoded, 'application/pdf', fileName);

    // 2. Simpan PDF A4 ke folder Google Drive tujuan
    const folder = DriveApp.getFolderById(targetFolderId);
    const file = folder.createFile(blob);

    let sharingWarning = '';
    try {
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    } catch (shareErr) {
      sharingWarning = 'File tersimpan, tetapi izin berbagi publik dibatasi: ' + String(shareErr);
    }

    const fileId = file.getId();
    const fileUrl = file.getUrl() || ('https://drive.google.com/file/d/' + fileId + '/view');
    const downloadUrl = 'https://drive.google.com/uc?export=download&id=' + fileId;

    // 3. Catat 25 kolom ke Google Sheets (opsional & tidak membatalkan hasil upload Drive jika gagal)
    let sheetWarning = '';
    if (Array.isArray(data.logRow) && data.logRow.length > 0 && SPREADSHEET_ID) {
      const lock = LockService.getScriptLock();
      try {
        lock.waitLock(15000);
        const ss = SpreadsheetApp.openById(extractDriveId(SPREADSHEET_ID, ''));
        let sheet = ss.getSheetByName(SHEET_NAME);
        if (!sheet) {
          sheet = ss.insertSheet(SHEET_NAME);
        }
        if (sheet.getLastRow() === 0) {
          sheet.appendRow(SHEET_HEADERS);
        }
        const row = [];
        for (let i = 0; i < 23; i++) {
          row.push(sanitizeCell(data.logRow[i]));
        }
        row.push(fileName, fileUrl);
        sheet.appendRow(row);
      } catch (sheetErr) {
        sheetWarning = 'PDF tersimpan di Drive, tetapi gagal mencatat ke Spreadsheet: ' + String(sheetErr);
      } finally {
        try { lock.releaseLock(); } catch (ignore) {}
      }
    }

    return jsonOut({
      status: 'success',
      fileId: fileId,
      fileName: fileName,
      fileUrl: fileUrl,
      downloadUrl: downloadUrl,
      folderId: targetFolderId,
      folderUrl: 'https://drive.google.com/drive/folders/' + targetFolderId,
      sharingWarning: sharingWarning,
      sheetWarning: sheetWarning
    });
  } catch (err) {
    return jsonOut({ status: 'error', message: String(err) });
  }
}
