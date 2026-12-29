/**
 * CertFlow Studio — Google Apps Script Web App Bridge (v2.0)
 *
 * Capabilities:
 * 1. doGet: Exports active/target Google Sheet as CSV for CertFlow Studio.
 * 2. doPost (action: "list_inbox_files"): Lists Excel/CSV/Google Sheets files inside one or more shared Drive inbox folders.
 * 3. doPost (action: "download_inbox_file"): Downloads an Excel/CSV/Google Sheet file as base64 for parsing in CertFlow Studio.
 * 4. doPost (default):
 *    - Updates Google Sheet rows with issued template name (if updates provided).
 *    - Uploads exported PDF/ZIP to the Global Output Folder (drive_folder_id).
 *    - Optionally archives into <InboxFolder>/Done/<YYYY-MM-DD - FileName>/ with a copy of the PDF (makeCopy, no double upload)
 *      and moves the original Excel file into that archive folder (moveTo).
 *
 * Deployment settings:
 *   Deploy > New deployment > Web app
 *   Execute as: Me
 *   Who has access: Anyone
 */

function doGet(e) {
  try {
    var sheetUrl = (e && e.parameter && e.parameter.sheet_url) ? String(e.parameter.sheet_url).trim() : "";
    var ss = sheetUrl ? SpreadsheetApp.openByUrl(sheetUrl) : SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) {
      return ContentService.createTextOutput("No active spreadsheet found").setMimeType(ContentService.MimeType.TEXT);
    }
    var sheet = ss.getSheets()[0];
    var data = sheet.getDataRange().getDisplayValues();
    var csvLines = data.map(function (row) {
      return row.map(function (cell) {
        var s = String(cell == null ? "" : cell);
        if (s.indexOf('"') !== -1 || s.indexOf(",") !== -1 || s.indexOf("\n") !== -1) {
          return '"' + s.replace(/"/g, '""') + '"';
        }
        return s;
      }).join(",");
    });
    return ContentService.createTextOutput(csvLines.join("\n")).setMimeType(ContentService.MimeType.CSV);
  } catch (err) {
    return ContentService.createTextOutput("Error: " + err.message).setMimeType(ContentService.MimeType.TEXT);
  }
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse({ status: "error", message: "Empty request body" });
    }
    var payload = JSON.parse(e.postData.contents);
    var action = String(payload.action || "").trim();

    if (action === "list_inbox_files") {
      return jsonResponse(handleListInboxFiles(payload));
    }
    if (action === "download_inbox_file") {
      return jsonResponse(handleDownloadInboxFile(payload));
    }

    return jsonResponse(handleExportAndSync(payload));
  } catch (err) {
    return jsonResponse({ status: "error", message: String(err && err.message ? err.message : err) });
  }
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function isSupportedDataFile(file) {
  var mime = String(file.getMimeType() || "").toLowerCase();
  var name = String(file.getName() || "").toLowerCase();
  if (
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    mime === "application/vnd.ms-excel" ||
    mime === "text/csv" ||
    mime === "application/csv" ||
    mime === MimeType.GOOGLE_SHEETS.toLowerCase()
  ) {
    return true;
  }
  return name.endsWith(".xlsx") || name.endsWith(".xls") || name.endsWith(".csv");
}

function handleListInboxFiles(payload) {
  var folders = [];
  if (Array.isArray(payload.folders) && payload.folders.length > 0) {
    folders = payload.folders;
  } else if (payload.folder_id) {
    folders = [{ folder_id: String(payload.folder_id).trim(), name: String(payload.folder_name || "Inbox") }];
  }

  if (folders.length === 0) {
    return { status: "error", message: "لم يتم تحديد أي مجلد وارد (folder_id)" };
  }

  var results = [];
  var folderErrors = [];

  for (var i = 0; i < folders.length; i++) {
    var fInfo = folders[i] || {};
    var fid = String(fInfo.folder_id || "").trim();
    var fname = String(fInfo.name || fid);
    if (!fid) continue;

    try {
      var folder = DriveApp.getFolderById(fid);
      var filesIter = folder.getFiles();
      while (filesIter.hasNext()) {
        var file = filesIter.next();
        if (file.isTrashed()) continue;
        if (!isSupportedDataFile(file)) continue;

        results.push({
          id: file.getId(),
          name: file.getName(),
          mime_type: file.getMimeType(),
          size_bytes: file.getSize(),
          modified_time: file.getLastUpdated() ? file.getLastUpdated().toISOString() : "",
          url: file.getUrl(),
          inbox_folder_id: fid,
          inbox_folder_name: fname
        });
      }
    } catch (err) {
      folderErrors.push({
        folder_id: fid,
        folder_name: fname,
        error: String(err && err.message ? err.message : err)
      });
    }
  }

  results.sort(function (a, b) {
    return String(b.modified_time || "").localeCompare(String(a.modified_time || ""));
  });

  return {
    status: "success",
    files: results,
    folder_errors: folderErrors
  };
}

function handleDownloadInboxFile(payload) {
  var fileId = String(payload.file_id || "").trim();
  if (!fileId) {
    return { status: "error", message: "معرّف الملف (file_id) مفقود" };
  }

  var file = DriveApp.getFileById(fileId);
  var mime = String(file.getMimeType() || "");
  var filename = String(file.getName() || "data.xlsx");
  var bytes = null;

  if (mime === MimeType.GOOGLE_SHEETS) {
    var exportUrl = "https://docs.google.com/spreadsheets/d/" + encodeURIComponent(fileId) + "/export?format=xlsx";
    var resp = UrlFetchApp.fetch(exportUrl, {
      headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
      muteHttpExceptions: true
    });
    if (resp.getResponseCode() !== 200) {
      return { status: "error", message: "فشل تصدير ملف Google Sheet كـ Excel (HTTP " + resp.getResponseCode() + ")" };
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
    content_base64: Utilities.base64Encode(bytes)
  };
}

function getOrCreateSubfolder(parentFolder, folderName) {
  var iter = parentFolder.getFoldersByName(folderName);
  if (iter.hasNext()) {
    return iter.next();
  }
  return parentFolder.createFolder(folderName);
}

function createUniqueSubfolder(parentFolder, baseName) {
  var candidate = baseName;
  var counter = 2;
  while (parentFolder.getFoldersByName(candidate).hasNext()) {
    candidate = baseName + " (" + counter + ")";
    counter++;
  }
  return parentFolder.createFolder(candidate);
}

function handleExportAndSync(payload) {
  var result = {
    status: "success",
    updated: 0,
    drive_saved: false,
    drive_file_url: "",
    drive_error: "",
    done_archived: false,
    done_folder_url: "",
    done_pdf_url: "",
    source_moved: false,
    archive_error: ""
  };

  // 1. Optional Google Sheet write-back
  var updates = Array.isArray(payload.updates) ? payload.updates : [];
  var sheetUrl = String(payload.sheet_url || "").trim();
  if (updates.length > 0 && sheetUrl) {
    try {
      var ss = SpreadsheetApp.openByUrl(sheetUrl);
      var sheet = ss.getSheets()[0];
      var values = sheet.getDataRange().getValues();
      if (values.length > 1) {
        var headers = values[0].map(function (h) { return String(h || "").trim(); });
        var nameColIdx = -1;
        var certColIdx = -1;

        for (var c = 0; c < headers.length; c++) {
          var low = headers[c].toLowerCase().replace(/[_\s-]/g, "");
          if (nameColIdx === -1 && (low === "name" || low.indexOf("traineename") !== -1 || low.indexOf("fullname") !== -1 || low.indexOf("اسمالمتدرب") !== -1 || low === "الاسم")) {
            nameColIdx = c;
          }
          if (certColIdx === -1 && (low === "certificatetemplate" || low === "issuedtemplate" || low === "قالبالشهادة" || low === "تمالإصدار")) {
            certColIdx = c;
          }
        }
        if (nameColIdx === -1) nameColIdx = 0;
        if (certColIdx === -1) {
          certColIdx = headers.length;
          sheet.getRange(1, certColIdx + 1).setValue("Certificate_Template");
        }

        var lookup = {};
        for (var u = 0; u < updates.length; u++) {
          var tName = String(updates[u].trainee_name || "").trim().toLowerCase();
          if (tName) {
            lookup[tName] = String(updates[u].template_name || payload.template_name || "Issued");
          }
        }

        var updatedCount = 0;
        for (var r = 1; r < values.length; r++) {
          var cellName = String(values[r][nameColIdx] || "").trim().toLowerCase();
          if (cellName && lookup[cellName]) {
            sheet.getRange(r + 1, certColIdx + 1).setValue(lookup[cellName]);
            updatedCount++;
          }
        }
        result.updated = updatedCount;
      }
    } catch (sheetErr) {
      result.sheet_error = String(sheetErr && sheetErr.message ? sheetErr.message : sheetErr);
    }
  }

  // 2. Decode exported PDF/ZIP blob once (if provided)
  var fileBlob = null;
  var filename = String(payload.filename || "Certificates.pdf").trim();
  var mimeType = String(payload.mime_type || "application/pdf").trim();
  if (payload.file_base64) {
    try {
      var decodedBytes = Utilities.base64Decode(payload.file_base64);
      fileBlob = Utilities.newBlob(decodedBytes, mimeType, filename);
    } catch (blobErr) {
      result.drive_error = "فشل فك تشفير الملف المرفوع: " + blobErr.message;
      result.archive_error = result.drive_error;
      return result;
    }
  }

  // 3. Save copy to Global Output Folder (existing behavior preserved)
  var globalCreatedFile = null;
  var driveFolderId = String(payload.drive_folder_id || "").trim();
  if (payload.save_to_drive && driveFolderId && fileBlob) {
    try {
      var globalFolder = DriveApp.getFolderById(driveFolderId);
      globalCreatedFile = globalFolder.createFile(fileBlob);
      result.drive_saved = true;
      result.drive_file_url = globalCreatedFile.getUrl();
    } catch (driveErr) {
      result.drive_error = "فشل الحفظ في مجلد الإخراج العام: " + driveErr.message;
    }
  }

  // 4. Archive to <InboxFolder>/Done/<archive_folder_name>/ (copy PDF + move source Excel)
  var archiveToDone = Boolean(payload.archive_to_done);
  var inboxFolderId = String(payload.inbox_folder_id || "").trim();
  if (archiveToDone && inboxFolderId) {
    try {
      var inboxFolder = DriveApp.getFolderById(inboxFolderId);
      var doneFolder = getOrCreateSubfolder(inboxFolder, "Done");

      var defaultArchiveName = filename.replace(/\.[^.]+$/, "");
      var archiveFolderName = String(payload.archive_folder_name || defaultArchiveName).trim() || defaultArchiveName;
      var jobFolder = createUniqueSubfolder(doneFolder, archiveFolderName);
      result.done_folder_url = jobFolder.getUrl();

      // Copy PDF into Done/<jobFolder> without double upload
      if (globalCreatedFile) {
        var copiedPdf = globalCreatedFile.makeCopy(filename, jobFolder);
        result.done_pdf_url = copiedPdf.getUrl();
      } else if (fileBlob) {
        var savedPdf = jobFolder.createFile(fileBlob);
        result.done_pdf_url = savedPdf.getUrl();
      }

      // Move source Excel file into Done/<jobFolder>
      var sourceFileId = String(payload.source_file_id || "").trim();
      if (sourceFileId) {
        var srcFile = DriveApp.getFileById(sourceFileId);
        srcFile.moveTo(jobFolder);
        result.source_moved = true;
      }

      result.done_archived = true;
    } catch (archErr) {
      result.archive_error = "فشل الأرشفة في مجلد Done: " + archErr.message;
    }
  }

  return result;
}
