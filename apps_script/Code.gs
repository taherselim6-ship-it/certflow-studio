/**
 * CertFlow Studio — Unified Google Apps Script Web App (v2.1)
 * Preserves 100% of existing functionality (LockService, gid-aware Sheet updates,
 * Global Output Folder upload, authorizeDrive, testDriveFolder, doGet health check)
 * AND adds Phase 2 Multi-Folder Drive Inbox + Dual-Copy & Done Archiving.
 *
 * Deploy as Web App:
 *   - Execute as: Me
 *   - Who has access: Anyone
 */

function normalizeName(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي");
}

function extractDriveFolderId(input) {
  if (!input) return "";
  var s = String(input).trim();
  var match = s.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (match && match[1]) return match[1];
  var idParam = s.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (idParam && idParam[1]) return idParam[1];
  return s;
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ==========================================================
// دالة التفويض: شغّلها يدوياً مرة واحدة من المحرر (Run) ووافق على الصلاحيات
// ==========================================================
function authorizeDrive() {
  var root = DriveApp.getRootFolder();
  Logger.log("Drive OK: " + root.getName());
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    Logger.log("Sheets OK: " + (ss ? ss.getName() : "no active spreadsheet (ok for standalone)"));
  } catch (e) {
    Logger.log("Sheets scope requested: " + e);
  }
}

// ==========================================================
// دالة اختبار: غيّر الـ ID لفولدرك وشغّلها للتأكد من الوصول والإنشاء
// ==========================================================
function testDriveFolder() {
  var FOLDER_ID_OR_URL = "1LSIhIQYSxi5FMwzUeEVC8w0Fax25A1cd";
  var folder = DriveApp.getFolderById(extractDriveFolderId(FOLDER_ID_OR_URL));
  var f = folder.createFile("test_certflow.txt", "اختبار رفع من CertFlow", MimeType.PLAIN_TEXT);
  Logger.log("Created: " + f.getUrl());
  f.setTrashed(true);
}

// ==========================================================
// فحص سريع: افتح رابط الـ Web App في المتصفح (GET) للتأكد إنه شغال
// ==========================================================
function doGet() {
  return jsonOut({ status: "ok", version: "2.1", message: "CertFlow web app is running" });
}

// ==========================================================
// Point of Entry for all POST actions
// ==========================================================
function doPost(e) {
  var rawContent = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
  var data;
  try {
    data = JSON.parse(rawContent);
  } catch (parseErr) {
    return jsonOut({ status: "error", message: "Invalid JSON payload: " + parseErr });
  }

  var action = String(data.action || "").trim();

  // Read-only actions do not need the write lock
  if (action === "list_inbox_files") {
    return jsonOut(handleListInboxFiles(data));
  }
  if (action === "download_inbox_file") {
    return jsonOut(handleDownloadInboxFile(data));
  }

  // Write / Export / Archive action uses ScriptLock for concurrency safety
  var lock = LockService.getScriptLock();
  var gotLock = lock.tryLock(30000);
  if (!gotLock) {
    return jsonOut({
      status: "error",
      message: "Server busy: could not acquire lock, please retry"
    });
  }

  try {
    return jsonOut(handleExportSyncAndArchive(data));
  } catch (err) {
    return jsonOut({
      status: "error",
      message: err.toString()
    });
  } finally {
    lock.releaseLock();
  }
}

// ==========================================================
// ACTION 1: List Excel / CSV / Google Sheets files in Inbox Folders
// ==========================================================
function handleListInboxFiles(data) {
  var folders = [];
  if (Array.isArray(data.folders) && data.folders.length > 0) {
    folders = data.folders;
  } else if (data.folder_id || data.folder_url) {
    folders = [{
      folder_id: extractDriveFolderId(data.folder_id || data.folder_url),
      name: String(data.folder_name || "Inbox")
    }];
  }

  if (folders.length === 0) {
    return { status: "error", message: "لم يتم تحديد أي مجلد وارد (folder_id)" };
  }

  var allowedMimes = {
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": true,
    "application/vnd.ms-excel": true,
    "text/csv": true,
    "application/csv": true,
    "application/vnd.google-apps.spreadsheet": true
  };

  var filesOut = [];
  var foldersChecked = [];
  var errors = [];

  for (var i = 0; i < folders.length; i++) {
    var fInfo = folders[i] || {};
    var fid = extractDriveFolderId(fInfo.folder_id || fInfo.folder_url || "");
    var fLabel = String(fInfo.name || "").trim();
    if (!fid) continue;

    try {
      var folder = DriveApp.getFolderById(fid);
      var actualName = fLabel || folder.getName();
      foldersChecked.push({ folder_id: fid, name: actualName });

      var iter = folder.getFiles();
      while (iter.hasNext()) {
        var file = iter.next();
        if (file.isTrashed()) continue;

        var mime = String(file.getMimeType() || "");
        var fname = String(file.getName() || "");
        var lower = fname.toLowerCase();
        var isSpreadsheet =
          Boolean(allowedMimes[mime]) ||
          lower.endsWith(".xlsx") ||
          lower.endsWith(".xls") ||
          lower.endsWith(".csv");

        if (!isSpreadsheet) continue;

        filesOut.push({
          id: file.getId(),
          name: fname,
          mime_type: mime,
          size_bytes: file.getSize(),
          updated_at: file.getLastUpdated() ? file.getLastUpdated().toISOString() : "",
          url: file.getUrl(),
          inbox_folder_id: fid,
          inbox_folder_name: actualName
        });
      }
    } catch (err) {
      errors.push({
        folder_id: fid,
        name: fLabel || fid,
        error: String(err)
      });
    }
  }

  filesOut.sort(function (a, b) {
    return String(b.updated_at || "").localeCompare(String(a.updated_at || ""));
  });

  return {
    status: errors.length > 0 && filesOut.length === 0 ? "error" : "success",
    files: filesOut,
    folders_checked: foldersChecked,
    errors: errors,
    message: errors.length > 0 && filesOut.length === 0 ? errors[0].error : ""
  };
}

// ==========================================================
// ACTION 2: Download an Inbox File as Base64 for Parsing
// ==========================================================
function handleDownloadInboxFile(data) {
  var fileId = String(data.file_id || "").trim();
  if (!fileId) {
    return { status: "error", message: "معرّف الملف (file_id) مفقود" };
  }

  try {
    var file = DriveApp.getFileById(fileId);
    var mime = String(file.getMimeType() || "");
    var filename = String(file.getName() || "sheet.xlsx");
    var bytes;

    if (mime === "application/vnd.google-apps.spreadsheet") {
      var exportUrl = "https://docs.google.com/spreadsheets/d/" + fileId + "/export?format=xlsx";
      var resp = UrlFetchApp.fetch(exportUrl, {
        headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
        muteHttpExceptions: true
      });
      if (resp.getResponseCode() !== 200) {
        return {
          status: "error",
          message: "فشل تصدير ملف Google Sheet (" + resp.getResponseCode() + ")"
        };
      }
      bytes = resp.getContent();
      if (!filename.toLowerCase().endsWith(".xlsx")) {
        filename = filename + ".xlsx";
      }
      mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    } else {
      bytes = file.getBlob().getBytes();
    }

    return {
      status: "success",
      file_id: fileId,
      filename: filename,
      mime_type: mime,
      size_bytes: bytes.length,
      content_base64: Utilities.base64Encode(bytes)
    };
  } catch (err) {
    return { status: "error", message: "تعذر تنزيل الملف من Drive: " + err };
  }
}

// ==========================================================
// ACTION 3 (Default): Global Drive Upload + Done Archive + Sheet Write-Back
// ==========================================================
function handleExportSyncAndArchive(data) {
  var driveSaved = false;
  var driveFileUrl = "";
  var driveFileId = "";
  var driveError = "";
  var driveFolderName = "";
  var globalCreatedFile = null;

  var doneArchived = false;
  var doneFolderUrl = "";
  var donePdfUrl = "";
  var sourceMoved = false;
  var archiveError = "";

  var hasFilePayload = !!(data.file_base64 && data.filename);
  var archiveToDone = Boolean(data.archive_to_done);
  var inboxFolderId = extractDriveFolderId(data.inbox_folder_id || "");
  var globalFolderId = extractDriveFolderId(data.drive_folder_id || data.drive_folder_url || "");

  // Save to Global Output Folder if configured (or if legacy caller sent file without archive_to_done)
  var wantsGlobalDriveUpload = hasFilePayload && (Boolean(globalFolderId) || !archiveToDone);
  var blob = null;

  if (hasFilePayload) {
    var decodedBytes = Utilities.base64Decode(data.file_base64);
    blob = Utilities.newBlob(
      decodedBytes,
      data.mime_type || "application/pdf",
      data.filename
    );
  }

  // 1. Upload copy to Global Output Folder (preserved behavior)
  if (wantsGlobalDriveUpload && blob) {
    try {
      var folder;
      if (globalFolderId) {
        try {
          folder = DriveApp.getFolderById(globalFolderId);
        } catch (errFolder) {
          throw new Error(
            "Cannot access Drive folder (" + globalFolderId + "). " +
            "تأكد أن الحساب المالك للسكريبت لديه صلاحية Editor على الفولدر، وأن الـ ID صحيح. " +
            "Details: " + errFolder
          );
        }
      } else {
        folder = DriveApp.getRootFolder();
      }

      globalCreatedFile = folder.createFile(blob);
      driveFileUrl = globalCreatedFile.getUrl();
      driveFileId = globalCreatedFile.getId();
      driveFolderName = folder.getName();
      driveSaved = true;
    } catch (errDrive) {
      driveError = errDrive.toString();
      Logger.log("Drive upload failed: " + driveError);
    }
  }

  // 2. Archive to <InboxFolder>/Done/<archive_folder_name>/ (PDF copy + move Excel)
  if (archiveToDone && inboxFolderId) {
    try {
      var inboxFolder = DriveApp.getFolderById(inboxFolderId);
      var doneFolder = getOrCreateSubfolder(inboxFolder, "Done");

      var baseJobName = String(data.archive_folder_name || "").trim();
      if (!baseJobName) {
        var fallbackName = String(data.source_file_name || data.filename || "Certificates");
        fallbackName = fallbackName.replace(/\.(xlsx|xls|csv|pdf|zip)$/i, "");
        var today = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || "Asia/Riyadh", "yyyy-MM-dd");
        baseJobName = today + " - " + fallbackName;
      }

      var jobFolder = getOrCreateSubfolder(doneFolder, baseJobName);
      doneFolderUrl = jobFolder.getUrl();

      if (globalCreatedFile) {
        var copiedPdf = globalCreatedFile.makeCopy(data.filename || globalCreatedFile.getName(), jobFolder);
        donePdfUrl = copiedPdf.getUrl();
      } else if (blob) {
        var savedPdf = jobFolder.createFile(blob);
        donePdfUrl = savedPdf.getUrl();
      }

      var sourceFileId = String(data.source_file_id || "").trim();
      if (sourceFileId) {
        var srcFile = DriveApp.getFileById(sourceFileId);
        srcFile.moveTo(jobFolder);
        sourceMoved = true;
      }

      doneArchived = true;
    } catch (errArchive) {
      archiveError = errArchive.toString();
      Logger.log("Done archiving failed: " + archiveError);
    }
  }

  // 3. Update Google Sheet Certificate_Template column (preserved behavior)
  var updates = data.updates || [];
  var updatedCount = 0;

  if (updates.length > 0) {
    var hasValidSheetUrl = data.sheet_url && data.sheet_url.indexOf("docs.google.com/spreadsheets") !== -1;
    var ss = hasValidSheetUrl ? SpreadsheetApp.openByUrl(data.sheet_url) : SpreadsheetApp.getActiveSpreadsheet();

    if (ss) {
      var sheet = ss.getSheets()[0];
      if (hasValidSheetUrl) {
        var gidMatch = String(data.sheet_url).match(/[#&?]gid=([0-9]+)/);
        if (gidMatch && gidMatch[1]) {
          var targetGid = parseInt(gidMatch[1], 10);
          var allSheets = ss.getSheets();
          for (var sIdx = 0; sIdx < allSheets.length; sIdx++) {
            if (allSheets[sIdx].getSheetId() === targetGid) {
              sheet = allSheets[sIdx];
              break;
            }
          }
        }
      }

      var rows = sheet.getDataRange().getValues();
      var headers = rows[0] || [];
      var nameColIndex = -1;
      var templateColIndex = -1;

      for (var i = 0; i < headers.length; i++) {
        var h = String(headers[i]).trim().toLowerCase();
        if (nameColIndex === -1 && h.indexOf("trainer") === -1 && h.indexOf("مدرب") === -1 && h.indexOf("program") === -1) {
          if (h.indexOf("name") !== -1 || h.indexOf("الاسم") !== -1 || h.indexOf("اسم المتدرب") !== -1 || h.indexOf("مشارك") !== -1) {
            nameColIndex = i;
          }
        }
        if (
          h === "certificate_template" ||
          h === "template" ||
          h === "template_name" ||
          h === "قالب الشهادة" ||
          h === "اسم القالب" ||
          (h.indexOf("certificate") !== -1 && h.indexOf("name") === -1)
        ) {
          templateColIndex = i;
        }
      }

      if (templateColIndex === -1) {
        templateColIndex = headers.length;
        sheet.getRange(1, templateColIndex + 1).setValue("Certificate_Template");
      }

      if (nameColIndex === -1) {
        return {
          status: "error",
          message: "Column name not found",
          detected_headers: headers,
          drive_saved: driveSaved,
          drive_file_url: driveFileUrl,
          drive_error: driveError,
          done_archived: doneArchived,
          done_folder_url: doneFolderUrl,
          done_pdf_url: donePdfUrl,
          source_moved: sourceMoved,
          archive_error: archiveError
        };
      }

      for (var u = 0; u < updates.length; u++) {
        var targetName = normalizeName(updates[u].trainee_name);
        var templateName = updates[u].template_name || data.template_name || "";
        if (!targetName) continue;

        for (var r = 1; r < rows.length; r++) {
          var currentName = normalizeName(rows[r][nameColIndex]);
          if (currentName === targetName) {
            sheet.getRange(r + 1, templateColIndex + 1).setValue(templateName);
            updatedCount++;
          }
        }
      }

      SpreadsheetApp.flush();
    }
  }

  var finalStatus = "success";
  if ((wantsGlobalDriveUpload && !driveSaved) || (archiveToDone && inboxFolderId && !doneArchived)) {
    finalStatus = "partial";
  }

  return {
    status: finalStatus,
    updated: updatedCount,
    drive_requested: wantsGlobalDriveUpload,
    drive_saved: driveSaved,
    drive_file_url: driveFileUrl,
    drive_file_id: driveFileId,
    drive_folder_name: driveFolderName,
    drive_error: driveError,
    done_archived: doneArchived,
    done_folder_url: doneFolderUrl,
    done_pdf_url: donePdfUrl,
    source_moved: sourceMoved,
    archive_error: archiveError
  };
}

function getOrCreateSubfolder(parentFolder, folderName) {
  var iter = parentFolder.getFoldersByName(folderName);
  if (iter.hasNext()) {
    return iter.next();
  }
  return parentFolder.createFolder(folderName);
}
