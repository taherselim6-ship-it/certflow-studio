/**
 * CertFlow Studio — Google Drive Multi-Folder Inbox, Full Review Modal & Multi-File Batch Queue
 * Works alongside main.js without modifying existing Google Sheet / local Excel flows.
 */
(function () {
  "use strict";

  const state = {
    pendingInboxFolders: [],
    inboxFiles: [],
    parsedCache: {}, // fileId -> parsed API response (records, sheet_summary, etc.)
    selectedFileIds: new Set(),
    reviewedFileIds: new Set(), // files actually opened/inspected by user
    fileTrainerOverrides: {}, // fileId -> "" (auto from sheet) or trainer_id
    fileDateOverrides: {}, // fileId -> "YYYY-MM-DD"
    activePreviewFileId: null,
    modalInspectedFileId: null,
    modalRowSearch: "",
    isModalOpen: false,
    isPreExportModalOpen: false,
    isLoadingList: false,
    isExportingQueue: false,
    hasLoadedOnce: false,
  };

  function esc(val) {
    if (typeof escapeHtml === "function") return escapeHtml(val);
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function toast(msg, type = "info", link = null) {
    if (typeof showToast === "function") {
      showToast(msg, type, link);
    }
  }

  function extractDriveFolderId(raw) {
    const val = String(raw || "").trim();
    if (!val) return "";
    const match = val.match(/(?:\/folders\/|[?&]id=)([a-zA-Z0-9_-]+)/);
    if (match) return match[1];
    if (/^[a-zA-Z0-9_-]{15,}$/.test(val)) return val;
    return "";
  }

  function getConfiguredInboxFolders() {
    const cfg = typeof currentGlobalSettings === "object" && currentGlobalSettings ? currentGlobalSettings : {};
    return Array.isArray(cfg.drive_inbox_folders) ? cfg.drive_inbox_folders : [];
  }

  function getTrainersList() {
    return Array.isArray(activeTrainers) ? activeTrainers : [];
  }

  function matchTrainerLocally(rawName) {
    if (!rawName) return null;
    if (typeof resolveTrainerByName === "function") {
      return resolveTrainerByName(rawName);
    }
    const target = String(rawName).trim().toLowerCase();
    return getTrainersList().find((t) => String(t.name || "").trim().toLowerCase() === target) || null;
  }

  function recomputeSummaryTrainers(parsedData) {
    if (!parsedData || parsedData === "LOADING" || !parsedData.sheet_summary) return;
    const summary = parsedData.sheet_summary;
    const list = Array.isArray(summary.trainers_in_sheet) ? summary.trainers_in_sheet : [];
    summary.trainers_in_sheet = list.map((item) => {
      const matched = matchTrainerLocally(item.name);
      return {
        ...item,
        is_matched: Boolean(matched),
        matched_trainer_id: matched ? matched.id : "",
      };
    });
  }

  // ==========================================================
  // 1. Settings Modal: Manage Multiple Shared Inbox Folders
  // ==========================================================

  function renderSettingsInboxFolders() {
    state.pendingInboxFolders = getConfiguredInboxFolders().map((f) => ({ ...f }));
    paintSettingsInboxFoldersList();
  }

  function paintSettingsInboxFoldersList() {
    const listEl = document.getElementById("drive-inbox-folders-list");
    if (!listEl) return;

    if (!state.pendingInboxFolders.length) {
      listEl.innerHTML = `
        <div class="p-2.5 rounded-xl bg-slate-50 border border-dashed border-slate-200 text-[11px] text-slate-400 text-center">
          لا توجد مجلدات وارد مضافة بعد. أضف أول مجلد مشترك أدناه ثم اضغط حفظ الإعدادات.
        </div>
      `;
      return;
    }

    listEl.innerHTML = state.pendingInboxFolders
      .map(
        (f) => `
      <div class="flex items-center justify-between gap-2 p-2 rounded-xl bg-slate-50 border border-slate-200 text-xs">
        <div class="min-w-0 flex-1">
          <div class="font-bold text-slate-800 truncate">${esc(f.name)}</div>
          <div class="text-[10px] font-mono text-slate-400 truncate">${esc(f.folder_id)}</div>
        </div>
        <div class="flex items-center gap-1 shrink-0">
          <a href="${esc(f.folder_url || `https://drive.google.com/drive/folders/${f.folder_id}`)}" target="_blank" rel="noopener noreferrer" class="p-1.5 rounded-lg text-brand-primary hover:bg-blue-50 transition" title="فتح في Drive">
            <i data-lucide="external-link" class="w-3.5 h-3.5"></i>
          </a>
          <button type="button" onclick="window.DriveInbox.removeInboxFolderFromModal('${esc(f.folder_id)}')" class="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50 transition" title="حذف المصدر">
            <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
          </button>
        </div>
      </div>`
      )
      .join("");
    if (window.lucide) lucide.createIcons();
  }

  function addInboxFolderFromModal() {
    const nameEl = document.getElementById("drive-inbox-name-input");
    const urlEl = document.getElementById("drive-inbox-url-input");
    const rawName = (nameEl?.value || "").trim();
    const rawUrl = (urlEl?.value || "").trim();
    const fid = extractDriveFolderId(rawUrl);

    if (!fid) {
      toast("يرجى إدخال رابط مجلد Google Drive صحيح أو Folder ID صالح.", "warning");
      return;
    }
    if (state.pendingInboxFolders.some((f) => f.folder_id === fid)) {
      toast("هذا المجلد مضاف بالفعل في قائمة الوارد.", "info");
      return;
    }

    state.pendingInboxFolders.push({
      id: "inbox_" + Date.now().toString(36),
      name: rawName || "مجلد وارد",
      folder_id: fid,
      folder_url: rawUrl.startsWith("http") ? rawUrl : `https://drive.google.com/drive/folders/${fid}`,
    });

    if (nameEl) nameEl.value = "";
    if (urlEl) urlEl.value = "";
    paintSettingsInboxFoldersList();
  }

  function removeInboxFolderFromModal(folderId) {
    state.pendingInboxFolders = state.pendingInboxFolders.filter((f) => f.folder_id !== folderId);
    paintSettingsInboxFoldersList();
  }

  function getPendingInboxFolders() {
    const urlEl = document.getElementById("drive-inbox-url-input");
    const rawUrl = (urlEl?.value || "").trim();
    if (rawUrl && extractDriveFolderId(rawUrl)) {
      addInboxFolderFromModal();
    }
    return state.pendingInboxFolders.map((f) => ({ ...f }));
  }

  function onSettingsUpdated() {
    populateFolderDropdown();
    if ((typeof activeDataTab !== "undefined" && activeDataTab === "drive") || state.isModalOpen) {
      refreshInboxFiles();
    }
  }

  function onTrainersUpdated() {
    populateGlobalTrainerSelect();
    Object.keys(state.parsedCache).forEach((fid) => {
      recomputeSummaryTrainers(state.parsedCache[fid]);
    });
    if (state.activePreviewFileId && state.parsedCache[state.activePreviewFileId] && state.parsedCache[state.activePreviewFileId] !== "LOADING") {
      loadFileIntoOperatorCanvas(state.activePreviewFileId, state.parsedCache[state.activePreviewFileId]);
    } else {
      renderFilesList();
    }
    if (state.isModalOpen) {
      renderReviewModal();
    }
    if (state.isPreExportModalOpen) {
      renderPreExportModal();
    }
  }

  // ==========================================================
  // 2. Operator Tab: Folder Selector, File List & Metadata
  // ==========================================================

  function populateFolderDropdown() {
    const folders = getConfiguredInboxFolders();
    const ids = ["op-drive-folder-select", "drive-modal-folder-select"];
    const sidebarSel = document.getElementById("op-drive-folder-select");
    const currentVal = sidebarSel ? sidebarSel.value || "ALL" : "ALL";

    ids.forEach((id) => {
      const sel = document.getElementById(id);
      if (!sel) return;
      sel.innerHTML = "";
      const allOpt = document.createElement("option");
      allOpt.value = "ALL";
      allOpt.textContent = folders.length > 1 ? `كل مجلدات الوارد (${folders.length})` : "كل مجلدات الوارد";
      sel.appendChild(allOpt);

      folders.forEach((f) => {
        const opt = document.createElement("option");
        opt.value = f.folder_id;
        opt.textContent = f.name || f.folder_id;
        sel.appendChild(opt);
      });

      if (currentVal !== "ALL" && folders.some((f) => f.folder_id === currentVal)) {
        sel.value = currentVal;
      } else {
        sel.value = "ALL";
      }
    });
  }

  function populateGlobalTrainerSelect() {
    const trainers = getTrainersList();
    ["op-drive-global-trainer-select", "drive-modal-global-trainer-select"].forEach((id) => {
      const sel = document.getElementById(id);
      if (!sel) return;
      const prev = sel.value;
      sel.innerHTML = `<option value="">تلقائي من الشيت (حسب كل صف)</option>`;
      trainers.forEach((tr) => {
        const opt = document.createElement("option");
        opt.value = tr.id;
        opt.textContent = tr.name || "مدرب";
        sel.appendChild(opt);
      });
      if (prev && trainers.some((tr) => tr.id === prev)) {
        sel.value = prev;
      }
    });
  }

  function onTabActivated() {
    populateFolderDropdown();
    populateGlobalTrainerSelect();
    if (!state.hasLoadedOnce) {
      refreshInboxFiles();
    } else {
      renderFilesList();
    }
  }

  function setRefreshSpin(spinning) {
    ["op-drive-refresh-icon", "drive-modal-refresh-icon"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.classList.toggle("animate-spin", spinning);
      const btn = el ? el.closest("button") : null;
      if (btn) btn.disabled = spinning;
    });
  }

  async function refreshInboxFiles() {
    if (state.isLoadingList) return;
    populateFolderDropdown();
    populateGlobalTrainerSelect();

    const folders = getConfiguredInboxFolders();
    const listEl = document.getElementById("op-drive-files-list");
    const controlsEl = document.getElementById("op-drive-queue-controls");
    const globalSigBar = document.getElementById("op-drive-global-sig-bar");

    if (!folders.length) {
      state.inboxFiles = [];
      state.selectedFileIds.clear();
      if (controlsEl) controlsEl.classList.add("hidden");
      if (globalSigBar) globalSigBar.classList.add("hidden");
      if (listEl) {
        listEl.innerHTML = `
          <div class="text-center py-5 px-3 rounded-xl border border-dashed border-amber-300 bg-amber-50/60 space-y-2">
            <i data-lucide="folder-plus" class="w-6 h-6 text-amber-500 mx-auto"></i>
            <p class="text-[11px] font-bold text-amber-900">لم يتم إضافة أي مجلد وارد مشترك بعد</p>
            <button type="button" onclick="openDriveSettingsModal()" class="px-3 py-1.5 rounded-lg bg-brand-primary text-white text-[11px] font-bold hover:bg-[#003866] transition">
              إضافة مجلد وارد من إعدادات Drive
            </button>
          </div>`;
        if (window.lucide) lucide.createIcons();
      }
      if (state.isModalOpen) renderReviewModal();
      return;
    }

    const folderSel = document.getElementById("op-drive-folder-select");
    const selectedFolderId = folderSel ? folderSel.value : "ALL";
    state.isLoadingList = true;
    setRefreshSpin(true);

    if (listEl) {
      listEl.innerHTML = `
        <div class="py-6 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
          <i data-lucide="loader-2" class="w-4 h-4 animate-spin text-brand-secondary"></i>
          <span>جاري قراءة ملفات Google Drive...</span>
        </div>`;
      if (window.lucide) lucide.createIcons();
    }

    try {
      const res = await fetch("/api/drive/inbox/list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          folder_id: selectedFolderId,
          apps_script_url: (typeof getGlobalAppsScriptUrl === "function" ? getGlobalAppsScriptUrl() : "") || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.detail || "تعذر جلب ملفات الوارد من Google Drive");
      }

      state.hasLoadedOnce = true;
      state.inboxFiles = Array.isArray(data.files) ? data.files : [];

      const liveIds = new Set(state.inboxFiles.map((f) => f.id));
      for (const sid of Array.from(state.selectedFileIds)) {
        if (!liveIds.has(sid)) state.selectedFileIds.delete(sid);
      }
      if (state.activePreviewFileId && !liveIds.has(state.activePreviewFileId)) {
        state.activePreviewFileId = null;
      }
      if (state.modalInspectedFileId && !liveIds.has(state.modalInspectedFileId)) {
        state.modalInspectedFileId = null;
      }

      renderFilesList();
      if (state.isModalOpen) {
        renderReviewModal();
      }
      if (Array.isArray(data.errors) && data.errors.length) {
        toast(`تنبيه في أحد المجلدات: ${data.errors[0].error || "تعذر الوصول"}`, "warning");
      }
    } catch (err) {
      console.error("refreshInboxFiles error:", err);
      if (listEl) {
        listEl.innerHTML = `
          <div class="p-3 rounded-xl bg-rose-50 border border-rose-200 text-[11px] text-rose-800 space-y-1.5">
            <div class="font-bold flex items-center gap-1.5">
              <i data-lucide="alert-circle" class="w-4 h-4 text-rose-500 shrink-0"></i>
              <span>تعذر جلب ملفات الوارد</span>
            </div>
            <p class="text-[10px] leading-relaxed">${esc(err.message)}</p>
          </div>`;
        if (window.lucide) lucide.createIcons();
      }
      if (state.isModalOpen) renderReviewModal();
    } finally {
      state.isLoadingList = false;
      setRefreshSpin(false);
    }
  }

  function syncFooterExportButton() {
    const driveBtn = document.getElementById("op-drive-export-queue-btn");
    const driveLabel = document.getElementById("op-drive-export-queue-label");
    const singleBtn = document.getElementById("op-btn-generate-batch");
    const selectedCount = state.selectedFileIds.size;
    const isDriveMode = typeof activeDataTab !== "undefined" && activeDataTab === "drive";
    const showDriveQueueBtn = isDriveMode && selectedCount > 0;

    if (driveBtn) {
      driveBtn.classList.toggle("hidden", !showDriveQueueBtn);
      driveBtn.disabled = selectedCount === 0 || state.isExportingQueue;
    }
    if (driveLabel) {
      driveLabel.textContent = `تصدير ملفات Drive المحددة (${selectedCount})`;
    }
    if (singleBtn) {
      singleBtn.classList.toggle("hidden", showDriveQueueBtn);
    }
  }

  function renderFilesList() {
    const listEl = document.getElementById("op-drive-files-list");
    const controlsEl = document.getElementById("op-drive-queue-controls");
    const globalSigBar = document.getElementById("op-drive-global-sig-bar");
    if (!listEl) return;

    const files = state.inboxFiles || [];
    const selectedCount = state.selectedFileIds.size;

    if (controlsEl) controlsEl.classList.toggle("hidden", files.length === 0);
    if (globalSigBar) globalSigBar.classList.toggle("hidden", selectedCount < 2);
    syncFooterExportButton();

    if (!files.length) {
      listEl.innerHTML = `
        <div class="text-center py-6 px-3 rounded-xl border border-dashed border-emerald-200 bg-emerald-50/40 space-y-1.5">
          <i data-lucide="check-circle-2" class="w-6 h-6 text-emerald-500 mx-auto"></i>
          <p class="text-xs font-bold text-emerald-800">لا توجد ملفات جديدة في الوارد</p>
          <p class="text-[10px] text-slate-500">جميع الملفات تم الانتهاء منها أو لم يتم رفع ملفات إكسل بعد.</p>
        </div>`;
      if (window.lucide) lucide.createIcons();
      return;
    }

    const trainers = getTrainersList();
    const showFolderBadge = getConfiguredInboxFolders().length > 1;

    listEl.innerHTML = files
      .map((f) => {
        const isChecked = state.selectedFileIds.has(f.id);
        const isPreviewing = state.activePreviewFileId === f.id;
        const cached = state.parsedCache[f.id];
        const isParsing = cached === "LOADING";
        const summary = cached && cached !== "LOADING" ? cached.sheet_summary : null;
        const chosenTrainerId = state.fileTrainerOverrides[f.id] || "";

        const cardBorder = isPreviewing
          ? "border-brand-secondary bg-sky-50/40 ring-1 ring-brand-secondary/40"
          : isChecked
          ? "border-brand-primary/40 bg-blue-50/20"
          : "border-slate-200 bg-white hover:border-slate-300";

        let summaryHtml = "";
        if (isParsing) {
          summaryHtml = `
            <div class="mt-2 flex items-center gap-1.5 text-[10px] text-brand-secondary font-semibold">
              <i data-lucide="loader-2" class="w-3 h-3 animate-spin"></i>
              <span>جاري قراءة بيانات الشيت والمدربين...</span>
            </div>`;
        } else if (summary) {
          const progsText = (summary.programs || []).length ? summary.programs.join(" / ") : "";
          const datesText = (summary.dates || []).length ? summary.dates.slice(0, 2).join("، ") : "";
          const trList = summary.trainers_in_sheet || [];

          let trainersBadgeHtml = "";
          if (trList.length === 0) {
            trainersBadgeHtml = `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-semibold">بدون عمود مدرب</span>`;
          } else {
            const headerTag = summary.has_multiple_trainers
              ? `<span class="px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 font-bold text-[10px]">أكثر من مدرب (${summary.trainer_count})</span>`
              : `<span class="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-bold text-[10px]">مدرب واحد</span>`;

            const pills = trList
              .map((t) => {
                const pillCls = t.is_matched
                  ? "bg-emerald-50 text-emerald-800 border-emerald-200"
                  : "bg-rose-50 text-rose-800 border-rose-200";
                const icon = t.is_matched ? "✓" : "⚠️";
                return `<span class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border ${pillCls} text-[10px] font-semibold">${icon} ${esc(t.name)} (${t.count})</span>`;
              })
              .join(" ");
            trainersBadgeHtml = `<div class="flex flex-wrap items-center gap-1">${headerTag} ${pills}</div>`;
          }

          const trainerOpts = [
            `<option value="" ${chosenTrainerId === "" ? "selected" : ""}>تلقائي من الشيت (حسب كل صف)</option>`,
            ...trainers.map(
              (tr) =>
                `<option value="${esc(tr.id)}" ${chosenTrainerId === tr.id ? "selected" : ""}>توقيع: ${esc(tr.name)}</option>`
            ),
          ].join("");

          summaryHtml = `
            <div class="mt-2 pt-2 border-t border-slate-200/70 space-y-1.5 text-[10px]">
              <div class="flex flex-wrap items-center gap-1.5 text-slate-600">
                <span class="px-1.5 py-0.5 rounded bg-brand-primary/10 text-brand-primary font-bold">${summary.row_count} متدرب</span>
                ${datesText ? `<span class="font-mono text-slate-500">📅 ${esc(datesText)}</span>` : ""}
              </div>
              ${progsText ? `<div class="text-slate-700 font-semibold truncate" title="${esc(progsText)}">📘 ${esc(progsText)}</div>` : ""}
              ${trainersBadgeHtml}
              <div class="pt-1">
                <select onchange="window.DriveInbox.setPerFileTrainer('${esc(f.id)}', this.value)" class="w-full px-2 py-1 text-[10px] rounded-lg border border-slate-200 bg-white font-semibold text-slate-700 focus:outline-none focus:border-brand-secondary">
                  ${trainerOpts}
                </select>
              </div>
            </div>`;
        }

        return `
        <div class="p-2.5 rounded-xl border transition ${cardBorder}">
          <div class="flex items-start gap-2">
            <input type="checkbox" ${isChecked ? "checked" : ""} onchange="window.DriveInbox.toggleFileSelection('${esc(f.id)}', this.checked)" class="mt-0.5 w-4 h-4 rounded text-brand-primary border-slate-300 cursor-pointer shrink-0">
            <div class="min-w-0 flex-1">
              <div class="flex items-center justify-between gap-1">
                <span class="text-[11px] font-bold text-slate-800 truncate" title="${esc(f.name)}">${esc(f.name)}</span>
                <div class="flex items-center gap-1 shrink-0">
                  <button type="button" onclick="window.DriveInbox.openReviewModal('${esc(f.id)}')" class="p-1 rounded-lg bg-slate-100 hover:bg-sky-100 text-brand-primary transition" title="مراجعة الجدول الكامل وتعديل البيانات">
                    <i data-lucide="maximize-2" class="w-3 h-3"></i>
                  </button>
                  <button type="button" onclick="window.DriveInbox.previewFile('${esc(f.id)}')" class="px-2 py-0.5 rounded-lg text-[10px] font-bold shrink-0 transition ${
                    isPreviewing
                      ? "bg-brand-secondary text-white"
                      : "bg-slate-100 hover:bg-brand-secondary hover:text-white text-slate-700"
                  }">
                    ${isPreviewing ? "قيد المعاينة" : "معاينة"}
                  </button>
                </div>
              </div>
              <div class="flex items-center gap-2 mt-0.5 text-[10px] text-slate-400">
                ${showFolderBadge && f.inbox_folder_name ? `<span class="px-1.5 py-0.2 rounded bg-amber-50 text-amber-800 border border-amber-200 font-semibold">${esc(f.inbox_folder_name)}</span>` : ""}
                <span class="font-mono">${esc((f.updated_at || "").slice(0, 10))}</span>
              </div>
              ${summaryHtml}
            </div>
          </div>
        </div>`;
      })
      .join("");

    if (window.lucide) lucide.createIcons();
  }

  async function parseAndCacheFile(fileId) {
    const fileObj = state.inboxFiles.find((f) => f.id === fileId);
    if (!fileObj) return null;
    if (state.parsedCache[fileId] && state.parsedCache[fileId] !== "LOADING") {
      return state.parsedCache[fileId];
    }

    state.parsedCache[fileId] = "LOADING";
    renderFilesList();
    if (state.isModalOpen) renderReviewModal();

    try {
      const res = await fetch("/api/drive/inbox/parse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          file_id: fileObj.id,
          filename: fileObj.name,
          inbox_folder_id: fileObj.inbox_folder_id || "",
          apps_script_url: (typeof getGlobalAppsScriptUrl === "function" ? getGlobalAppsScriptUrl() : "") || undefined,
          target_date_format: typeof operatorDateFormat !== "undefined" ? operatorDateFormat : "MONTH_DAY_YEAR_AUTO",
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.detail || `فشل قراءة الملف ${fileObj.name}`);
      }
      recomputeSummaryTrainers(data);
      state.parsedCache[fileId] = data;
      renderFilesList();
      if (state.isModalOpen) renderReviewModal();
      return data;
    } catch (err) {
      delete state.parsedCache[fileId];
      renderFilesList();
      if (state.isModalOpen) renderReviewModal();
      toast(err.message || "فشل قراءة ملف Drive", "error");
      return null;
    }
  }

  function buildPreparedRecordsForFile(fileId, parsedData) {
    const overrideTrainerId = state.fileTrainerOverrides[fileId] || "";
    const overrideTrainer = overrideTrainerId
      ? getTrainersList().find((t) => t.id === overrideTrainerId)
      : null;

    return (parsedData.records || []).map((rec) => {
      const rTrName = rec.trainer_name || rec.Trainer_Name || "";
      let resolvedId = "";
      let resolvedName = rTrName;

      if (overrideTrainer) {
        resolvedId = overrideTrainer.id;
        resolvedName = overrideTrainer.name || rTrName;
      } else if (rTrName) {
        const matched = matchTrainerLocally(rTrName);
        if (matched) resolvedId = matched.id;
      }

      const fmt = typeof operatorDateFormat !== "undefined" ? operatorDateFormat : "MONTH_DAY_YEAR_AUTO";
      const rawDate = rec._edited_date
        ? rec.training_date
        : rec.iso_date || rec.date_only || rec.raw_date || rec.training_date || "";
      const formattedDate =
        rec._edited_date
          ? rec.training_date
          : typeof formatDisplayDate === "function"
          ? formatDisplayDate(rawDate, fmt, rec.trainee_name || rec.Trainee_Name || "")
          : rec.training_date || rawDate;

      return {
        ...rec,
        training_date: formattedDate,
        Training_Date: formattedDate,
        trainer_name: resolvedName,
        Trainer_Name: resolvedName,
        trainer_id: resolvedId || rec.trainer_id || "",
      };
    });
  }

  function loadFileIntoOperatorCanvas(fileId, parsedData, targetRowIndex = 0) {
    if (!parsedData) return;
    state.activePreviewFileId = fileId;
    const prepared = buildPreparedRecordsForFile(fileId, parsedData);

    operatorRecords = prepared;
    currentRecordIndex = Math.max(0, Math.min(targetRowIndex, Math.max(0, prepared.length - 1)));
    operatorOverflowFilterActive = false;

    const overrideTrainerId = state.fileTrainerOverrides[fileId] || "";
    if (overrideTrainerId) {
      operatorActiveTrainerId = overrideTrainerId;
    } else if (prepared.length && prepared[currentRecordIndex]?.trainer_id) {
      operatorActiveTrainerId = prepared[currentRecordIndex].trainer_id;
    } else if (prepared.length && prepared[0].trainer_id) {
      operatorActiveTrainerId = prepared[0].trainer_id;
    }

    if (typeof updateRecordControls === "function") updateRecordControls();
    if (typeof updateTrainerBottomInfo === "function") updateTrainerBottomInfo();
    if (typeof refreshOperatorCanvas === "function") refreshOperatorCanvas(true);
    if (typeof scheduleBatchOverflowCheck === "function") scheduleBatchOverflowCheck(true);

    renderFilesList();
  }

  async function toggleFileSelection(fileId, checked) {
    if (checked) {
      state.selectedFileIds.add(fileId);
      renderFilesList();
      if (state.isModalOpen) renderReviewModal();
      const parsed = await parseAndCacheFile(fileId);
      if (parsed && !state.activePreviewFileId) {
        loadFileIntoOperatorCanvas(fileId, parsed);
      }
    } else {
      state.selectedFileIds.delete(fileId);
      renderFilesList();
      if (state.isModalOpen) renderReviewModal();
    }
  }

  async function previewFile(fileId) {
    const parsed = await parseAndCacheFile(fileId);
    if (!parsed) return;
    state.reviewedFileIds.add(fileId);
    loadFileIntoOperatorCanvas(fileId, parsed);
    const fObj = state.inboxFiles.find((f) => f.id === fileId);
    toast(`تم تحميل ${parsed.records?.length || 0} سجل للمعاينة من ${fObj?.name || "الملف"}`, "success");
  }

  function setPerFileTrainer(fileId, trainerId) {
    state.fileTrainerOverrides[fileId] = trainerId || "";
    if (state.activePreviewFileId === fileId && state.parsedCache[fileId] && state.parsedCache[fileId] !== "LOADING") {
      loadFileIntoOperatorCanvas(fileId, state.parsedCache[fileId]);
    } else {
      renderFilesList();
    }
    if (state.isModalOpen) renderReviewModal();
    if (state.isPreExportModalOpen) renderPreExportModal();
  }

  function applyGlobalTrainerValue(chosenId) {
    if (state.selectedFileIds.size === 0) {
      toast("يرجى تحديد ملف واحد على الأقل أولاً.", "warning");
      return;
    }
    state.selectedFileIds.forEach((fid) => {
      state.fileTrainerOverrides[fid] = chosenId;
    });
    renderFilesList();
    if (state.activePreviewFileId && state.selectedFileIds.has(state.activePreviewFileId)) {
      const cached = state.parsedCache[state.activePreviewFileId];
      if (cached && cached !== "LOADING") {
        loadFileIntoOperatorCanvas(state.activePreviewFileId, cached);
      }
    }
    if (state.isModalOpen) renderReviewModal();
    const tr = chosenId ? getTrainersList().find((t) => t.id === chosenId) : null;
    toast(
      tr
        ? `تم تطبيق توقيع "${tr.name}" على ${state.selectedFileIds.size} ملفات محددة`
        : `تم إعادة التوقيع إلى الوضع التلقائي من الشيت لـ ${state.selectedFileIds.size} ملفات`,
      "success"
    );
  }

  function applyGlobalTrainerToSelected() {
    const sel = document.getElementById("op-drive-global-trainer-select");
    applyGlobalTrainerValue(sel ? sel.value : "");
  }

  // ==========================================================
  // 3. Full-Width Drive Inbox Review & Editing Workspace Modal
  // ==========================================================

  async function openReviewModal(focusFileId = null) {
    const modal = document.getElementById("drive-inbox-review-modal");
    if (!modal) return;
    state.isModalOpen = true;
    modal.classList.remove("hidden");

    populateFolderDropdown();
    populateGlobalTrainerSelect();
    syncExportCheckboxes("sidebar");

    if (!state.hasLoadedOnce) {
      await refreshInboxFiles();
    }

    if (focusFileId) {
      state.modalInspectedFileId = focusFileId;
    } else if (!state.modalInspectedFileId || !state.inboxFiles.some((f) => f.id === state.modalInspectedFileId)) {
      state.modalInspectedFileId =
        state.activePreviewFileId ||
        Array.from(state.selectedFileIds)[0] ||
        (state.inboxFiles[0] ? state.inboxFiles[0].id : null);
    }

    renderReviewModal();

    if (state.modalInspectedFileId && !state.parsedCache[state.modalInspectedFileId]) {
      await parseAndCacheFile(state.modalInspectedFileId);
    }
  }

  function closeReviewModal() {
    const modal = document.getElementById("drive-inbox-review-modal");
    if (modal) modal.classList.add("hidden");
    state.isModalOpen = false;
  }

  function handleModalFolderChange(folderId) {
    const sidebarSel = document.getElementById("op-drive-folder-select");
    if (sidebarSel) sidebarSel.value = folderId;
    refreshInboxFiles();
  }

  function syncExportCheckboxes(source) {
    const sDate = document.getElementById("op-drive-date-prefix");
    const sDone = document.getElementById("op-drive-archive-done");
    const mDate = document.getElementById("drive-modal-date-prefix");
    const mDone = document.getElementById("drive-modal-archive-done");
    if (source === "modal") {
      if (sDate && mDate) sDate.checked = mDate.checked;
      if (sDone && mDone) sDone.checked = mDone.checked;
    } else {
      if (mDate && sDate) mDate.checked = sDate.checked;
      if (mDone && sDone) mDone.checked = sDone.checked;
    }
  }

  async function inspectModalFile(fileId) {
    state.modalInspectedFileId = fileId;
    state.modalRowSearch = "";
    state.reviewedFileIds.add(fileId);
    renderReviewModal();
    if (!state.parsedCache[fileId]) {
      await parseAndCacheFile(fileId);
    }
  }

  async function selectAllModalFiles(selectAll) {
    const searchVal = (document.getElementById("drive-modal-file-search")?.value || "").trim().toLowerCase();
    const visibleFiles = (state.inboxFiles || []).filter(
      (f) => !searchVal || String(f.name || "").toLowerCase().includes(searchVal)
    );
    if (selectAll) {
      visibleFiles.forEach((f) => state.selectedFileIds.add(f.id));
      renderFilesList();
      renderReviewModal();
      for (const f of visibleFiles) {
        if (!state.parsedCache[f.id]) {
          await parseAndCacheFile(f.id);
        }
      }
    } else {
      visibleFiles.forEach((f) => state.selectedFileIds.delete(f.id));
      renderFilesList();
      renderReviewModal();
    }
  }

  function applyGlobalTrainerFromModal() {
    const sel = document.getElementById("drive-modal-global-trainer-select");
    const val = sel ? sel.value : "";
    const sidebarSel = document.getElementById("op-drive-global-trainer-select");
    if (sidebarSel) sidebarSel.value = val;
    applyGlobalTrainerValue(val);
  }

  function quickAddMissingTrainer(trainerName) {
    if (typeof openTrainersModal === "function") {
      openTrainersModal("new");
      const nameInput = document.getElementById("trainer-name-input");
      if (nameInput) {
        nameInput.value = trainerName || "";
        nameInput.focus();
      }
      toast(`تم تجهيز نموذج إضافة المدرب "${trainerName}" — ارفع التوقيع واضغط حفظ وسيتم الربط تلقائياً.`, "info");
    }
  }

  function updateModalRowField(fileId, rowIndex, field, value) {
    const cached = state.parsedCache[fileId];
    if (!cached || cached === "LOADING" || !Array.isArray(cached.records)) return;
    const rec = cached.records[rowIndex];
    if (!rec) return;

    if (field === "name") {
      rec.trainee_name = value;
      rec.Trainee_Name = value;
    } else if (field === "date") {
      rec.training_date = value;
      rec.Training_Date = value;
      rec._edited_date = true;
    }

    if (state.activePreviewFileId === fileId && Array.isArray(operatorRecords) && operatorRecords[rowIndex]) {
      if (field === "name") {
        operatorRecords[rowIndex].trainee_name = value;
        operatorRecords[rowIndex].Trainee_Name = value;
      } else if (field === "date") {
        operatorRecords[rowIndex].training_date = value;
        operatorRecords[rowIndex].Training_Date = value;
      }
      if (currentRecordIndex === rowIndex && typeof refreshOperatorCanvas === "function") {
        refreshOperatorCanvas(false);
      }
    }
  }

  function dropLastWordInModalRow(fileId, rowIndex) {
    const cached = state.parsedCache[fileId];
    if (!cached || cached === "LOADING" || !Array.isArray(cached.records)) return;
    const rec = cached.records[rowIndex];
    if (!rec) return;
    const cur = String(rec.trainee_name || rec.Trainee_Name || "").trim();
    const parts = cur.split(/\s+/).filter(Boolean);
    if (parts.length <= 1) return;
    parts.pop();
    const shortened = parts.join(" ");
    updateModalRowField(fileId, rowIndex, "name", shortened);
    const inputEl = document.getElementById(`drive-modal-row-name-${rowIndex}`);
    if (inputEl) inputEl.value = shortened;
  }

  async function previewRowOnCanvas(fileId, rowIndex) {
    const parsed = await parseAndCacheFile(fileId);
    if (!parsed) return;
    loadFileIntoOperatorCanvas(fileId, parsed, rowIndex);
    closeReviewModal();
    const rec = parsed.records?.[rowIndex];
    toast(`معاينة الشهادة لـ: ${rec?.trainee_name || rec?.Trainee_Name || `سجل #${rowIndex + 1}`}`, "success");
  }

  async function previewActiveInspectorFileOnCanvas() {
    const fid = state.modalInspectedFileId || Array.from(state.selectedFileIds)[0];
    if (!fid) {
      toast("اختر ملفاً أولاً للمعاينة.", "warning");
      return;
    }
    await previewRowOnCanvas(fid, 0);
  }

  function setModalRowSearch(val) {
    state.modalRowSearch = val || "";
    renderModalInspectorTableOnly();
  }

  function renderReviewModal() {
    if (!state.isModalOpen) return;

    const files = state.inboxFiles || [];
    const searchVal = (document.getElementById("drive-modal-file-search")?.value || "").trim().toLowerCase();
    const filteredFiles = files.filter((f) => !searchVal || String(f.name || "").toLowerCase().includes(searchVal));

    const subtitleEl = document.getElementById("drive-modal-subtitle");
    const counterEl = document.getElementById("drive-modal-files-counter");
    const globalSigBar = document.getElementById("drive-modal-global-sig-bar");
    const listEl = document.getElementById("drive-modal-files-list");
    const footerSummary = document.getElementById("drive-modal-footer-summary");
    const exportBtn = document.getElementById("drive-modal-export-btn");
    const exportLabel = document.getElementById("drive-modal-export-label");
    const missingWarnBox = document.getElementById("drive-modal-missing-sig-warning");
    const missingWarnText = document.getElementById("drive-modal-missing-sig-text");

    const selectedCount = state.selectedFileIds.size;
    if (subtitleEl) {
      subtitleEl.textContent = `${files.length} ملف في الوارد • ${selectedCount} محدد للتصدير`;
    }
    if (counterEl) {
      counterEl.textContent = `${selectedCount} / ${filteredFiles.length} محدد`;
    }
    if (globalSigBar) {
      globalSigBar.classList.toggle("hidden", selectedCount < 2);
    }

    // Compute totals & missing signature warnings across selected files
    let totalSelectedRows = 0;
    const missingTrainerNames = new Set();
    state.selectedFileIds.forEach((fid) => {
      const cached = state.parsedCache[fid];
      if (cached && cached !== "LOADING") {
        totalSelectedRows += (cached.records || []).length;
        const hasOverride = Boolean(state.fileTrainerOverrides[fid]);
        if (!hasOverride && cached.sheet_summary && Array.isArray(cached.sheet_summary.trainers_in_sheet)) {
          cached.sheet_summary.trainers_in_sheet.forEach((t) => {
            if (!t.is_matched && t.name) missingTrainerNames.add(t.name);
          });
        }
      }
    });

    if (footerSummary) {
      footerSummary.textContent =
        selectedCount > 0
          ? `${selectedCount} ملفات محددة • ${totalSelectedRows} متدرب`
          : "لم يتم تحديد ملفات للتصدير بعد";
    }
    if (exportLabel) exportLabel.textContent = `تصدير الملفات المحددة (${selectedCount})`;
    if (exportBtn) exportBtn.disabled = selectedCount === 0 || state.isExportingQueue;

    if (missingWarnBox && missingWarnText) {
      if (missingTrainerNames.size > 0) {
        missingWarnBox.classList.remove("hidden");
        missingWarnText.textContent = `توقيع غير مسجل: ${Array.from(missingTrainerNames).join("، ")}`;
      } else {
        missingWarnBox.classList.add("hidden");
      }
    }

    // Render left/start files list
    if (listEl) {
      if (!filteredFiles.length) {
        listEl.innerHTML = `
          <div class="text-center py-10 px-4 text-slate-400 text-xs space-y-2">
            <i data-lucide="folder-open" class="w-8 h-8 mx-auto text-slate-300"></i>
            <p class="font-bold text-slate-500">لا توجد ملفات مطابقة</p>
          </div>`;
      } else {
        const showFolderBadge = getConfiguredInboxFolders().length > 1;
        listEl.innerHTML = filteredFiles
          .map((f) => {
            const isChecked = state.selectedFileIds.has(f.id);
            const isInspected = state.modalInspectedFileId === f.id;
            const cached = state.parsedCache[f.id];
            const isParsing = cached === "LOADING";
            const summary = cached && cached !== "LOADING" ? cached.sheet_summary : null;
            const overrideId = state.fileTrainerOverrides[f.id] || "";
            const overrideTrainer = overrideId ? getTrainersList().find((t) => t.id === overrideId) : null;

            const cardCls = isInspected
              ? "border-brand-secondary bg-sky-50/70 ring-2 ring-brand-secondary/30 shadow-xs"
              : isChecked
              ? "border-brand-primary/40 bg-white hover:border-brand-secondary/60"
              : "border-slate-200 bg-white hover:border-slate-300";

            let metaHtml = "";
            if (isParsing) {
              metaHtml = `
                <div class="mt-2 flex items-center gap-1.5 text-[11px] text-brand-secondary font-semibold">
                  <i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin"></i>
                  <span>جاري قراءة الشيت...</span>
                </div>`;
            } else if (summary) {
              const trList = summary.trainers_in_sheet || [];
              const hasUnmatched = !overrideTrainer && trList.some((t) => !t.is_matched);
              const sigBadge = overrideTrainer
                ? `<span class="px-1.5 py-0.5 rounded bg-sky-100 text-brand-primary text-[10px] font-bold">توقيع يدوي: ${esc(overrideTrainer.name)}</span>`
                : hasUnmatched
                ? `<span class="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 text-[10px] font-bold">⚠️ توقيع ناقص</span>`
                : trList.length
                ? `<span class="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold">✓ التواقيع جاهزة</span>`
                : `<span class="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-semibold">بدون عمود مدرب</span>`;

              const datesText = (summary.dates || []).slice(0, 2).join("، ");
              metaHtml = `
                <div class="mt-2 flex flex-wrap items-center gap-1.5 text-[10px]">
                  <span class="px-1.5 py-0.5 rounded bg-brand-primary/10 text-brand-primary font-bold">${summary.row_count} متدرب</span>
                  ${sigBadge}
                  ${datesText ? `<span class="font-mono text-slate-500">📅 ${esc(datesText)}</span>` : ""}
                </div>`;
            }

            return `
            <div onclick="window.DriveInbox.inspectModalFile('${esc(f.id)}')" class="p-3 rounded-2xl border cursor-pointer transition ${cardCls}">
              <div class="flex items-start gap-2.5">
                <input type="checkbox" ${isChecked ? "checked" : ""} onclick="event.stopPropagation()" onchange="window.DriveInbox.toggleFileSelection('${esc(f.id)}', this.checked)" class="mt-0.5 w-4 h-4 rounded text-brand-primary border-slate-300 cursor-pointer shrink-0">
                <div class="min-w-0 flex-1">
                  <div class="text-xs font-bold text-slate-800 break-words leading-snug">${esc(f.name)}</div>
                  <div class="flex flex-wrap items-center gap-2 mt-1 text-[10px] text-slate-400">
                    ${showFolderBadge && f.inbox_folder_name ? `<span class="px-1.5 py-0.2 rounded bg-amber-50 text-amber-800 border border-amber-200 font-semibold">${esc(f.inbox_folder_name)}</span>` : ""}
                    <span class="font-mono">${esc((f.updated_at || "").slice(0, 10))}</span>
                  </div>
                  ${metaHtml}
                </div>
              </div>
            </div>`;
          })
          .join("");
      }
    }

    renderModalInspector();
    if (window.lucide) lucide.createIcons();
  }

  function renderModalInspector() {
    const pane = document.getElementById("drive-modal-inspector");
    if (!pane) return;

    const fid = state.modalInspectedFileId;
    const fObj = (state.inboxFiles || []).find((f) => f.id === fid);

    if (!fObj) {
      pane.innerHTML = `
        <div class="flex-1 flex flex-col items-center justify-center p-8 text-center text-slate-400 space-y-3">
          <div class="w-14 h-14 rounded-2xl bg-slate-100 flex items-center justify-center">
            <i data-lucide="file-spreadsheet" class="w-7 h-7 text-slate-300"></i>
          </div>
          <div class="space-y-1">
            <p class="text-sm font-bold text-slate-600">اختر ملفاً من القائمة لاستعراض بياناته الكاملة</p>
            <p class="text-xs text-slate-400">ستظهر هنا جميع أسماء المتدربين والتواريخ وحالة تواقيع المدربين مع إمكانية التعديل المباشر.</p>
          </div>
        </div>`;
      return;
    }

    const cached = state.parsedCache[fid];
    if (!cached || cached === "LOADING") {
      pane.innerHTML = `
        <div class="flex-1 flex flex-col items-center justify-center p-8 text-center text-brand-primary space-y-3">
          <i data-lucide="loader-2" class="w-8 h-8 animate-spin text-brand-secondary"></i>
          <p class="text-sm font-bold">جاري قراءة وتحليل ملف "${esc(fObj.name)}"...</p>
        </div>`;
      return;
    }

    const summary = cached.sheet_summary || {};
    const trList = summary.trainers_in_sheet || [];
    const progsText = (summary.programs || []).join(" / ");
    const datesText = (summary.dates || []).join("، ");
    const chosenTrainerId = state.fileTrainerOverrides[fid] || "";
    const trainers = getTrainersList();

    let trainersAuditHtml = "";
    if (!trList.length) {
      trainersAuditHtml = `<span class="px-2 py-1 rounded-lg bg-slate-100 text-slate-600 text-[11px] font-semibold">لا يوجد عمود مدرب داخل الشيت — يمكنك اختيار توقيع للملف من القائمة أدناه</span>`;
    } else {
      trainersAuditHtml = trList
        .map((t) => {
          if (t.is_matched) {
            return `
              <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-bold">
                <span>✓ ${esc(t.name)}</span>
                <span class="px-1.5 py-0.2 rounded-full bg-emerald-100 text-[10px]">${t.count}</span>
              </span>`;
          }
          return `
            <span class="inline-flex items-center gap-2 px-2.5 py-1 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-bold">
              <span>⚠️ ${esc(t.name)} (${t.count}) — غير مسجل</span>
              <button type="button" onclick="window.DriveInbox.quickAddMissingTrainer('${esc(t.name)}')" class="px-2 py-0.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[10px] font-extrabold transition flex items-center gap-1 shadow-2xs">
                <i data-lucide="user-plus" class="w-3 h-3"></i>
                <span>إضافة توقيع</span>
              </button>
            </span>`;
        })
        .join(" ");
    }

    const trainerOpts = [
      `<option value="" ${chosenTrainerId === "" ? "selected" : ""}>تلقائي من الشيت (حسب كل صف)</option>`,
      ...trainers.map(
        (tr) => `<option value="${esc(tr.id)}" ${chosenTrainerId === tr.id ? "selected" : ""}>استخدام توقيع: ${esc(tr.name)}</option>`
      ),
    ].join("");

    pane.innerHTML = `
      <!-- Inspector Header -->
      <div class="p-4 border-b border-slate-200 bg-slate-50/50 space-y-3 shrink-0">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="min-w-0 flex-1">
            <h4 class="text-sm font-black text-slate-800 break-words leading-snug">${esc(fObj.name)}</h4>
            <div class="flex flex-wrap items-center gap-2 mt-1.5 text-[11px] text-slate-600">
              <span class="px-2 py-0.5 rounded-full bg-brand-primary/10 text-brand-primary font-bold">${(cached.records || []).length} متدرب</span>
              ${datesText ? `<span class="font-mono bg-white border border-slate-200 px-2 py-0.5 rounded-full">📅 ${esc(datesText)}</span>` : ""}
              ${progsText ? `<span class="bg-sky-50 border border-sky-200 text-sky-900 font-semibold px-2 py-0.5 rounded-full">📘 ${esc(progsText)}</span>` : ""}
            </div>
          </div>
        </div>

        <!-- Signatures Audit Strip -->
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-[11px] font-bold text-slate-500">تواقيع المدربين في الشيت:</span>
          ${trainersAuditHtml}
        </div>

        <!-- Per-File Override & Row Search Toolbar -->
        <div class="grid grid-cols-1 sm:grid-cols-12 gap-2 pt-1">
          <div class="sm:col-span-6 flex items-center gap-2">
            <label class="text-[11px] font-bold text-slate-600 whitespace-nowrap" for="drive-modal-file-trainer-select">توقيع هذا الملف:</label>
            <select id="drive-modal-file-trainer-select" onchange="window.DriveInbox.setPerFileTrainer('${esc(fid)}', this.value)" class="flex-1 px-2.5 py-1.5 text-xs rounded-xl border border-slate-200 bg-white font-semibold text-slate-800 focus:outline-none focus:border-brand-secondary">
              ${trainerOpts}
            </select>
          </div>
          <div class="sm:col-span-6 relative">
            <input type="text" id="drive-modal-row-search" value="${esc(state.modalRowSearch)}" oninput="window.DriveInbox.setModalRowSearch(this.value)" placeholder="بحث سريع باسم المتدرب أو التاريخ..." class="w-full ps-8 pe-3 py-1.5 text-xs rounded-xl border border-slate-200 bg-white focus:outline-none focus:border-brand-secondary">
            <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute start-2.5 top-2 pointer-events-none"></i>
          </div>
        </div>
      </div>

      <!-- Editable Records Table -->
      <div class="flex-1 overflow-auto">
        <table class="w-full text-start border-collapse text-xs">
          <thead class="sticky top-0 z-10 bg-slate-100 text-slate-600 border-b border-slate-200 text-[11px]">
            <tr>
              <th class="py-2.5 px-3 font-bold w-12 text-center">#</th>
              <th class="py-2.5 px-3 font-bold">اسم المتدرب (تعديل مباشر)</th>
              <th class="py-2.5 px-3 font-bold w-40">التاريخ</th>
              <th class="py-2.5 px-3 font-bold w-44">المدرب / التوقيع</th>
              <th class="py-2.5 px-3 font-bold w-24 text-center">معاينة</th>
            </tr>
          </thead>
          <tbody id="drive-modal-records-tbody" class="divide-y divide-slate-100">
          </tbody>
        </table>
      </div>
    `;

    renderModalInspectorTableOnly();
  }

  function renderModalInspectorTableOnly() {
    const tbody = document.getElementById("drive-modal-records-tbody");
    if (!tbody) return;
    const fid = state.modalInspectedFileId;
    const cached = state.parsedCache[fid];
    if (!cached || cached === "LOADING") return;

    const records = cached.records || [];
    const q = (state.modalRowSearch || "").trim().toLowerCase();
    const overrideId = state.fileTrainerOverrides[fid] || "";
    const overrideTrainer = overrideId ? getTrainersList().find((t) => t.id === overrideId) : null;

    const rowsHtml = [];
    records.forEach((rec, idx) => {
      const nameVal = String(rec.trainee_name || rec.Trainee_Name || "");
      const dateVal = String(rec.training_date || rec.Training_Date || rec.raw_date || "");
      const rowTrainerName = String(rec.trainer_name || rec.Trainer_Name || "");

      if (q && !nameVal.toLowerCase().includes(q) && !dateVal.toLowerCase().includes(q) && !rowTrainerName.toLowerCase().includes(q)) {
        return;
      }

      let sigHtml = "";
      if (overrideTrainer) {
        sigHtml = `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-sky-50 border border-sky-200 text-brand-primary text-[11px] font-bold">✓ ${esc(overrideTrainer.name)}</span>`;
      } else if (rowTrainerName) {
        const matched = matchTrainerLocally(rowTrainerName);
        if (matched) {
          sigHtml = `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] font-semibold">✓ ${esc(matched.name)}</span>`;
        } else {
          sigHtml = `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-[11px] font-bold">⚠️ ${esc(rowTrainerName)}</span>`;
        }
      } else {
        sigHtml = `<span class="text-[11px] text-slate-400">افتراضي</span>`;
      }

      rowsHtml.push(`
        <tr class="hover:bg-slate-50/80 transition">
          <td class="py-2 px-3 text-center font-mono text-[11px] text-slate-400 font-bold">${idx + 1}</td>
          <td class="py-1.5 px-3">
            <div class="flex items-center gap-1.5">
              <input id="drive-modal-row-name-${idx}" type="text" value="${esc(nameVal)}" oninput="window.DriveInbox.updateModalRowField('${esc(fid)}', ${idx}, 'name', this.value)" class="flex-1 px-2.5 py-1 text-xs rounded-lg border border-transparent hover:border-slate-200 focus:border-brand-secondary focus:bg-white bg-transparent font-bold text-slate-800 focus:outline-none transition">
              <button type="button" onclick="window.DriveInbox.dropLastWordInModalRow('${esc(fid)}', ${idx})" class="p-1 rounded-lg text-amber-600 hover:bg-amber-50 transition shrink-0" title="حذف آخر كلمة لتقصير الاسم">
                <i data-lucide="scissors" class="w-3.5 h-3.5"></i>
              </button>
            </div>
          </td>
          <td class="py-1.5 px-3">
            <input type="text" value="${esc(dateVal)}" oninput="window.DriveInbox.updateModalRowField('${esc(fid)}', ${idx}, 'date', this.value)" class="w-full px-2 py-1 text-[11px] font-mono rounded-lg border border-transparent hover:border-slate-200 focus:border-brand-secondary focus:bg-white bg-transparent text-slate-700 focus:outline-none transition">
          </td>
          <td class="py-1.5 px-3">${sigHtml}</td>
          <td class="py-1.5 px-3 text-center">
            <button type="button" onclick="window.DriveInbox.previewRowOnCanvas('${esc(fid)}', ${idx})" class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-brand-secondary hover:text-white text-slate-700 text-[11px] font-bold transition">
              معاينة
            </button>
          </td>
        </tr>
      `);
    });

    tbody.innerHTML =
      rowsHtml.length > 0
        ? rowsHtml.join("")
        : `<tr><td colspan="5" class="py-8 text-center text-slate-400 text-xs">لا توجد صفوف مطابقة للبحث</td></tr>`;

    if (window.lucide) lucide.createIcons();
  }

  // ==========================================================
  // 4. Sequential Multi-File Queue Export + Dual Copy + Done Archive
  // ==========================================================

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function extractDownloadFilename(res, fallbackName) {
    const cd = res.headers.get("Content-Disposition") || "";
    const utf8Match = cd.match(/filename\*=UTF-8''([^;]+)/i);
    if (utf8Match) {
      try {
        return decodeURIComponent(utf8Match[1].trim());
      } catch (_) {}
    }
    const asciiMatch = cd.match(/filename="?([^"]+)"?/i);
    if (asciiMatch) return asciiMatch[1].trim();
    return fallbackName;
  }

  function updateQueueProgressUI(visible, text, pct) {
    const sBox = document.getElementById("op-drive-queue-progress");
    const sText = document.getElementById("op-drive-queue-status-text");
    const sPct = document.getElementById("op-drive-queue-pct");
    const sBar = document.getElementById("op-drive-queue-bar");

    const mBox = document.getElementById("drive-modal-queue-progress");
    const mText = document.getElementById("drive-modal-queue-status-text");
    const mPct = document.getElementById("drive-modal-queue-pct");

    if (sBox) sBox.classList.toggle("hidden", !visible);
    if (mBox) mBox.classList.toggle("hidden", !visible);
    if (visible) {
      if (sText) sText.textContent = text;
      if (mText) mText.textContent = text;
      if (sPct) sPct.textContent = `${pct}%`;
      if (mPct) mPct.textContent = `${pct}%`;
      if (sBar) sBar.style.width = `${Math.max(5, pct)}%`;
    }
  }

  function getTodayIso() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function getEffectiveTrainingDate(fileId) {
    const manual = String(state.fileDateOverrides[fileId] || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(manual)) {
      return { date: manual, source: "manual" };
    }
    const cached = state.parsedCache[fileId];
    const sheetDate =
      cached && cached !== "LOADING" ? String(cached.sheet_summary?.primary_training_date || "").trim() : "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(sheetDate)) {
      return { date: sheetDate, source: "training" };
    }
    return { date: getTodayIso(), source: "today" };
  }

  function setFileDateOverride(fileId, val) {
    state.fileDateOverrides[fileId] = String(val || "").trim();
    if (state.isPreExportModalOpen) renderPreExportModal();
  }

  async function saveAliasFromPreExport(fileId, rawSheetName, trainerId) {
    if (!trainerId) {
      toast("اختر المدرب أولاً من القائمة قبل الحفظ كاسم بديل.", "warning");
      return;
    }
    try {
      const res = await fetch(`/api/trainers/${encodeURIComponent(trainerId)}/aliases`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alias: rawSheetName }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || "تعذر حفظ الاسم البديل");
      }
      state.fileTrainerOverrides[fileId] = "";
      if (typeof fetchTrainers === "function") {
        await fetchTrainers();
      }
      toast(`تم حفظ "${rawSheetName}" كاسم بديل للمدرب — سيتم التعرف عليه تلقائياً مستقبلاً.`, "success");
    } catch (err) {
      toast(err.message || "فشل حفظ الاسم البديل", "error");
    }
  }

  function reviewFileFromPreExport(fileId) {
    closePreExportModal();
    openReviewModal(fileId);
  }

  function closePreExportModal() {
    const modal = document.getElementById("drive-pre-export-modal");
    if (modal) modal.classList.add("hidden");
    state.isPreExportModalOpen = false;
  }

  async function openPreExportCheckModal() {
    if (state.isExportingQueue) return;
    if (typeof operatorActiveTemplate === "undefined" || !operatorActiveTemplate) {
      toast("يرجى اختيار الشركة وقالب الشهادة أولاً قبل التصدير.", "warning");
      return;
    }
    const queueIds = Array.from(state.selectedFileIds);
    if (!queueIds.length) {
      toast("يرجى تحديد ملف واحد على الأقل من قائمة وارد Drive.", "warning");
      return;
    }

    const modal = document.getElementById("drive-pre-export-modal");
    if (!modal) {
      await executeConfirmedQueueExport();
      return;
    }
    state.isPreExportModalOpen = true;
    modal.classList.remove("hidden");

    const listEl = document.getElementById("drive-pre-export-list");
    if (listEl) {
      listEl.innerHTML = `
        <div class="py-10 text-center text-xs text-brand-primary font-bold flex items-center justify-center gap-2">
          <i data-lucide="loader-2" class="w-5 h-5 animate-spin text-brand-secondary"></i>
          <span>جاري فحص الملفات والتواقيع وتواريخ التدريب...</span>
        </div>`;
      if (window.lucide) lucide.createIcons();
    }

    for (const fid of queueIds) {
      if (!state.parsedCache[fid] || state.parsedCache[fid] === "LOADING") {
        await parseAndCacheFile(fid);
      }
    }
    renderPreExportModal();
  }

  function renderPreExportModal() {
    if (!state.isPreExportModalOpen) return;
    const queueIds = Array.from(state.selectedFileIds);
    const listEl = document.getElementById("drive-pre-export-list");
    const summaryBar = document.getElementById("drive-pre-export-summary-bar");
    const confirmBtn = document.getElementById("drive-pre-export-confirm-btn");
    const confirmLabel = document.getElementById("drive-pre-export-confirm-label");
    const useDatePrefix = document.getElementById("op-drive-date-prefix")?.checked !== false;
    const trainers = getTrainersList();

    let errorCount = 0;
    let warnCount = 0;
    let totalRows = 0;

    const cardsHtml = queueIds.map((fid) => {
      const fObj = state.inboxFiles.find((f) => f.id === fid);
      const fName = fObj ? fObj.name : fid;
      const cleanBase = String(fName).replace(/\.(xlsx|xls|csv|pdf|zip)$/i, "");
      const cached = state.parsedCache[fid];
      const summary = cached && cached !== "LOADING" ? cached.sheet_summary : null;
      const rowCount = cached && cached !== "LOADING" ? (cached.records || []).length : 0;
      totalRows += rowCount;

      const isReviewed = state.reviewedFileIds.has(fid);
      if (!isReviewed) warnCount += 1;

      const dateInfo = getEffectiveTrainingDate(fid);
      const previewName =
        useDatePrefix && !/^\d{4}-\d{2}-\d{2}\b/.test(cleanBase)
          ? `${dateInfo.date} - ${cleanBase}`
          : cleanBase;

      const dateSourceBadge =
        dateInfo.source === "training"
          ? `<span class="px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-bold">من تاريخ التدريب</span>`
          : dateInfo.source === "manual"
          ? `<span class="px-2 py-0.5 rounded-full bg-sky-50 border border-sky-200 text-brand-primary text-[10px] font-bold">تاريخ مخصص</span>`
          : `<span class="px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-bold">تاريخ اليوم (احتياطي)</span>`;

      const overrideId = state.fileTrainerOverrides[fid] || "";
      const overrideTrainer = overrideId ? trainers.find((t) => t.id === overrideId) : null;
      const trList = summary?.trainers_in_sheet || [];
      const unmatchedList = trList.filter((t) => !t.is_matched);
      const matchedList = trList.filter((t) => t.is_matched);

      let statusHtml = "";
      let cardBorder = "border-emerald-200 bg-white";

      if (!overrideTrainer && unmatchedList.length > 0) {
        errorCount += 1;
        cardBorder = "border-rose-300 bg-rose-50/30";
        statusHtml = unmatchedList
          .map((u, uIdx) => {
            const aliasSelectId = `pre-export-alias-sel-${fid.replace(/[^a-zA-Z0-9_-]/g, "")}-${uIdx}`;
            const trainerOpts = [
              `<option value="">— اختر مدرب مسجل للربط —</option>`,
              ...trainers.map((tr) => `<option value="${esc(tr.id)}">${esc(tr.name)}</option>`),
            ].join("");
            return `
              <div class="p-2.5 rounded-xl bg-rose-50 border border-rose-200 space-y-2">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="text-xs font-bold text-rose-800">⚠️ المدرب "${esc(u.name)}" (${u.count} صف) غير مسجل في قاعدة التواقيع</span>
                  <button type="button" onclick="window.DriveInbox.quickAddMissingTrainer('${esc(u.name)}')" class="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-bold transition flex items-center gap-1">
                    <i data-lucide="user-plus" class="w-3.5 h-3.5"></i>
                    <span>إضافة توقيع جديد</span>
                  </button>
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                  <select id="${aliasSelectId}" onchange="window.DriveInbox.setPerFileTrainer('${esc(fid)}', this.value)" class="flex-1 min-w-[180px] px-2.5 py-1.5 text-xs rounded-lg border border-rose-200 bg-white font-semibold text-slate-800">
                    ${trainerOpts}
                  </select>
                  <button type="button" onclick="window.DriveInbox.saveAliasFromPreExport('${esc(fid)}', '${esc(u.name)}', document.getElementById('${aliasSelectId}')?.value)" class="px-2.5 py-1.5 rounded-lg bg-brand-primary hover:bg-[#003866] text-white text-[11px] font-bold transition whitespace-nowrap" title="حفظ هذا الاسم كاسم بديل للمدرب المختار ليتم التعرف عليه تلقائياً مستقبلاً">
                    حفظ كاسم بديل للمستقبل
                  </button>
                </div>
              </div>`;
          })
          .join("");
      } else if (
        overrideTrainer &&
        matchedList.length > 0 &&
        !matchedList.some((m) => m.matched_trainer_id === overrideTrainer.id)
      ) {
        warnCount += 1;
        cardBorder = "border-amber-300 bg-amber-50/30";
        const sheetNames = matchedList.map((m) => m.name).join("، ");
        statusHtml = `
          <div class="p-2.5 rounded-xl bg-amber-50 border border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900">
            <span>⚠️ <strong>تعارض توقيع:</strong> الشيت مكتوب فيه <strong>${esc(sheetNames)}</strong>، لكنك اخترت توقيع <strong>${esc(overrideTrainer.name)}</strong>.</span>
            <button type="button" onclick="window.DriveInbox.setPerFileTrainer('${esc(fid)}', '')" class="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-bold transition">
              إرجاع للتلقائي من الشيت
            </button>
          </div>`;
      } else if (overrideTrainer) {
        statusHtml = `<div class="text-xs font-bold text-brand-primary bg-sky-50 border border-sky-200 px-3 py-1.5 rounded-xl">✓ سيُستخدم توقيع: ${esc(overrideTrainer.name)}</div>`;
      } else if (matchedList.length > 0) {
        const names = matchedList.map((m) => `${m.name} (${m.count})`).join("، ");
        statusHtml = `<div class="text-xs font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-xl">✓ التوقيع مطابق تلقائياً: ${esc(names)}</div>`;
      } else {
        warnCount += 1;
        cardBorder = "border-amber-200 bg-amber-50/20";
        const trainerOpts = [
          `<option value="">— اختر توقيع للملف (الشيت بدون عمود مدرب) —</option>`,
          ...trainers.map((tr) => `<option value="${esc(tr.id)}">${esc(tr.name)}</option>`),
        ].join("");
        statusHtml = `
          <div class="flex items-center gap-2">
            <span class="text-[11px] font-bold text-amber-800 whitespace-nowrap">⚠️ بدون عمود مدرب:</span>
            <select onchange="window.DriveInbox.setPerFileTrainer('${esc(fid)}', this.value)" class="flex-1 px-2.5 py-1 text-xs rounded-lg border border-amber-200 bg-white font-semibold text-slate-800">
              ${trainerOpts}
            </select>
          </div>`;
      }

      const reviewBadge = isReviewed
        ? `<span class="px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-bold">✓ تمت المراجعة</span>`
        : `<span class="px-2 py-0.5 rounded-full bg-amber-100 border border-amber-300 text-amber-900 text-[10px] font-bold">⚠️ لم يُراجع بعد</span>`;

      return `
        <div class="p-4 rounded-2xl border shadow-2xs space-y-3 ${cardBorder}">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div class="min-w-0 flex-1">
              <div class="text-xs sm:text-sm font-black text-slate-800 break-words">${esc(fName)}</div>
              <div class="flex flex-wrap items-center gap-2 mt-1">
                <span class="px-2 py-0.5 rounded-full bg-brand-primary/10 text-brand-primary text-[10px] font-bold">${rowCount} متدرب</span>
                ${reviewBadge}
                ${dateSourceBadge}
              </div>
            </div>
            <button type="button" onclick="window.DriveInbox.reviewFileFromPreExport('${esc(fid)}')" class="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-sky-100 text-brand-primary text-[11px] font-bold transition flex items-center gap-1 shrink-0">
              <i data-lucide="table-2" class="w-3.5 h-3.5"></i>
              <span>مراجعة الجدول</span>
            </button>
          </div>

          ${statusHtml}

          <div class="pt-2 border-t border-slate-200/70 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div class="flex items-center gap-2">
              <label class="font-bold text-slate-600">تاريخ التسمية:</label>
              <input type="date" value="${esc(dateInfo.date)}" onchange="window.DriveInbox.setFileDateOverride('${esc(fid)}', this.value)" class="px-2 py-1 rounded-lg border border-slate-200 bg-white font-mono text-xs font-bold text-slate-800">
            </div>
            <div class="text-[11px] text-slate-500 font-mono truncate max-w-full" title="${esc(previewName)}">
              📁 <span class="font-bold text-slate-700">${esc(previewName)}</span>
            </div>
          </div>
        </div>`;
    });

    if (listEl) listEl.innerHTML = cardsHtml.join("");

    const totalIssues = errorCount + warnCount;
    if (summaryBar) {
      summaryBar.innerHTML = `
        <div class="flex flex-wrap items-center gap-2 font-bold">
          <span class="text-slate-700">${queueIds.length} ملفات • ${totalRows} متدرب</span>
          ${errorCount > 0 ? `<span class="px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-800 border border-rose-200">${errorCount} خطأ توقيع</span>` : ""}
          ${warnCount > 0 ? `<span class="px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 border border-amber-200">${warnCount} تنبيه مراجعة/تعارض</span>` : ""}
          ${totalIssues === 0 ? `<span class="px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200">✓ جميع الملفات مراجعة ومطابقة 100%</span>` : ""}
        </div>
        <span class="text-[11px] text-slate-500">القالب: <strong class="text-brand-primary">${esc(operatorActiveTemplate?.name || "—")}</strong></span>
      `;
    }

    if (confirmBtn && confirmLabel) {
      if (totalIssues > 0) {
        confirmBtn.className =
          "px-5 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-extrabold transition shadow-sm flex items-center gap-2";
        confirmLabel.textContent = `تجاهل التحذيرات والمتابعة بالتصدير (${queueIds.length})`;
      } else {
        confirmBtn.className =
          "px-5 py-2.5 rounded-xl bg-brand-primary hover:bg-[#003866] text-white text-xs font-extrabold transition shadow-sm flex items-center gap-2";
        confirmLabel.textContent = `تأكيد وبدء التصدير (${queueIds.length})`;
      }
    }

    if (window.lucide) lucide.createIcons();
  }

  async function exportSelectedQueue() {
    await openPreExportCheckModal();
  }

  async function executeConfirmedQueueExport() {
    if (state.isExportingQueue) return;

    if (typeof operatorActiveTemplate === "undefined" || !operatorActiveTemplate) {
      toast("يرجى اختيار الشركة وقالب الشهادة أولاً قبل التصدير.", "warning");
      return;
    }

    const queueIds = Array.from(state.selectedFileIds);
    if (!queueIds.length) {
      toast("يرجى تحديد ملف واحد على الأقل من قائمة وارد Drive.", "warning");
      return;
    }

    closePreExportModal();

    const useDatePrefix = document.getElementById("op-drive-date-prefix")?.checked !== false;
    const archiveToDone = document.getElementById("op-drive-archive-done")?.checked !== false;

    state.isExportingQueue = true;
    renderFilesList();
    if (state.isModalOpen) renderReviewModal();
    updateQueueProgressUI(true, "جاري تجهيز الطابور...", 5);

    const scriptUrl = (typeof getGlobalAppsScriptUrl === "function" ? getGlobalAppsScriptUrl() : "") || "";
    const cfg = typeof currentGlobalSettings === "object" && currentGlobalSettings ? currentGlobalSettings : {};

    let succeeded = 0;
    let archivedCount = 0;
    const errors = [];

    try {
      for (let i = 0; i < queueIds.length; i++) {
        const fid = queueIds[i];
        const fObj = state.inboxFiles.find((f) => f.id === fid);
        const fName = fObj ? fObj.name : `File_${i + 1}`;
        const basePct = Math.round((i / queueIds.length) * 100);

        updateQueueProgressUI(true, `ملف ${i + 1} من ${queueIds.length}: جاري تجهيز ${fName}`, basePct);

        let parsed = state.parsedCache[fid];
        if (!parsed || parsed === "LOADING") {
          parsed = await parseAndCacheFile(fid);
        }
        if (!parsed || !parsed.records || !parsed.records.length) {
          errors.push(`${fName}: الملف فارغ أو تعذر قراءته`);
          continue;
        }

        const recordsToExport =
          state.activePreviewFileId === fid && Array.isArray(operatorRecords) && operatorRecords.length
            ? operatorRecords
            : buildPreparedRecordsForFile(fid, parsed);

        const effectiveDateInfo = getEffectiveTrainingDate(fid);

        try {
          updateQueueProgressUI(true, `ملف ${i + 1} من ${queueIds.length}: رندرة PDF لـ ${fName}`, basePct + 10);
          const exportRes = await fetch("/api/export-batch", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              template_config: operatorActiveTemplate,
              records: recordsToExport,
              export_mode: "combined_pdf",
              range_str: "ALL",
              dpi: 300,
              skip_cloud_sync: true,
              keep_file_for_sync: true,
              date_prefix: useDatePrefix,
              custom_date_prefix: effectiveDateInfo.date,
              custom_base_name: fName,
              archive_to_done: archiveToDone,
              inbox_folder_id: fObj?.inbox_folder_id || "",
              source_file_id: fid,
              source_file_name: fName,
            }),
          });

          if (!exportRes.ok) {
            let errMsg = "فشل توليد ملف PDF";
            try {
              const errJson = await exportRes.json();
              errMsg = errJson.detail || errMsg;
            } catch (_) {}
            throw new Error(errMsg);
          }

          const outFilename = extractDownloadFilename(exportRes, `${fName}.pdf`);
          const diskFilenameHeader = exportRes.headers.get("X-Disk-Filename");
          const diskFilename = diskFilenameHeader ? decodeURIComponent(diskFilenameHeader) : outFilename;
          const pdfBlob = await exportRes.blob();
          triggerBlobDownload(pdfBlob, outFilename);

          const midPct = Math.round(((i + 0.55) / queueIds.length) * 100);
          updateQueueProgressUI(true, `ملف ${i + 1} من ${queueIds.length}: رفع Drive وأرشفة Done...`, midPct);

          const archiveFolderBase = outFilename.replace(/\.(pdf|zip)$/i, "");
          const syncRes = await fetch("/api/export-batch/cloud-sync", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              filename: outFilename,
              disk_filename: diskFilename,
              template_name: operatorActiveTemplate.name || "Certificate",
              updates: [],
              total_records: recordsToExport.length,
              apps_script_url: scriptUrl || undefined,
              drive_folder_url: cfg.drive_folder_url || undefined,
              drive_folder_id: cfg.drive_folder_id || undefined,
              archive_to_done: archiveToDone,
              inbox_folder_id: fObj?.inbox_folder_id || "",
              source_file_id: fid,
              source_file_name: fName,
              archive_folder_name: archiveFolderBase,
            }),
          });

          const syncData = await syncRes.json().catch(() => ({}));
          if (!syncRes.ok) {
            errors.push(`${fName}: تم تنزيل PDF لكن فشلت المزامنة السحابية (${syncData.detail || syncRes.status})`);
          } else {
            if (syncData.drive_error) errors.push(`${fName} (المجلد العام): ${syncData.drive_error}`);
            if (syncData.archive_error) errors.push(`${fName} (أرشفة Done): ${syncData.archive_error}`);
            if (syncData.done_archived) archivedCount += 1;
          }

          succeeded += 1;
          state.selectedFileIds.delete(fid);
          delete state.parsedCache[fid];
        } catch (fileErr) {
          console.error(`Queue export error for ${fName}:`, fileErr);
          errors.push(`${fName}: ${fileErr.message}`);
        }
      }

      updateQueueProgressUI(true, `اكتمل تصدير ${succeeded} من ${queueIds.length} ملفات`, 100);

      if (succeeded > 0) {
        const archiveNote = archiveToDone ? ` وتمت أرشفة ${archivedCount} في Done` : "";
        toast(`تم تصدير ${succeeded} من ${queueIds.length} ملفات بنجاح${archiveNote}.`, errors.length ? "warning" : "success");
      }
      if (errors.length) {
        toast(errors[0], "error");
      }

      if (archivedCount > 0) {
        await refreshInboxFiles();
      }
    } finally {
      state.isExportingQueue = false;
      renderFilesList();
      if (state.isModalOpen) renderReviewModal();
      setTimeout(() => {
        updateQueueProgressUI(false, "", 0);
      }, 3500);
    }
  }

  window.DriveInbox = {
    renderSettingsInboxFolders,
    addInboxFolderFromModal,
    removeInboxFolderFromModal,
    getPendingInboxFolders,
    onSettingsUpdated,
    onTrainersUpdated,
    onTabActivated,
    refreshInboxFiles,
    toggleFileSelection,
    previewFile,
    setPerFileTrainer,
    applyGlobalTrainerToSelected,
    openReviewModal,
    closeReviewModal,
    handleModalFolderChange,
    syncExportCheckboxes,
    inspectModalFile,
    selectAllModalFiles,
    applyGlobalTrainerFromModal,
    quickAddMissingTrainer,
    updateModalRowField,
    dropLastWordInModalRow,
    previewRowOnCanvas,
    previewActiveInspectorFileOnCanvas,
    setModalRowSearch,
    renderReviewModal,
    syncFooterExportButton,
    openPreExportCheckModal,
    closePreExportModal,
    setFileDateOverride,
    saveAliasFromPreExport,
    reviewFileFromPreExport,
    executeConfirmedQueueExport,
    exportSelectedQueue,
  };
})();
