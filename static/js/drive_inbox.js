/**
 * CertFlow Studio — Google Drive Multi-Folder Inbox & Multi-File Batch Queue
 * Works alongside main.js without modifying existing Google Sheet / local Excel flows.
 */
(function () {
  "use strict";

  const state = {
    pendingInboxFolders: [],
    inboxFiles: [],
    parsedCache: {}, // fileId -> parsed API response (records, sheet_summary, etc.)
    selectedFileIds: new Set(),
    fileTrainerOverrides: {}, // fileId -> "" (auto from sheet) or trainer_id
    activePreviewFileId: null,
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
    const cfg = (typeof currentGlobalSettings === "object" && currentGlobalSettings) ? currentGlobalSettings : {};
    return Array.isArray(cfg.drive_inbox_folders) ? cfg.drive_inbox_folders : [];
  }

  function getTrainersList() {
    return Array.isArray(activeTrainers) ? activeTrainers : [];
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
    if (typeof activeDataTab !== "undefined" && activeDataTab === "drive") {
      refreshInboxFiles();
    }
  }

  // ==========================================================
  // 2. Operator Tab: Folder Selector, File List & Metadata
  // ==========================================================

  function populateFolderDropdown() {
    const sel = document.getElementById("op-drive-folder-select");
    if (!sel) return;
    const prev = sel.value || "ALL";
    const folders = getConfiguredInboxFolders();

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

    if (prev !== "ALL" && folders.some((f) => f.folder_id === prev)) {
      sel.value = prev;
    } else {
      sel.value = "ALL";
    }
  }

  function populateGlobalTrainerSelect() {
    const sel = document.getElementById("op-drive-global-trainer-select");
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = `<option value="">تلقائي من الشيت (حسب كل صف)</option>`;
    getTrainersList().forEach((tr) => {
      const opt = document.createElement("option");
      opt.value = tr.id;
      opt.textContent = tr.name || "مدرب";
      sel.appendChild(opt);
    });
    if (prev && getTrainersList().some((tr) => tr.id === prev)) {
      sel.value = prev;
    }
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
      return;
    }

    const folderSel = document.getElementById("op-drive-folder-select");
    const selectedFolderId = folderSel ? folderSel.value : "ALL";
    const setRefreshSpin = (spinning) => {
      const el = document.getElementById("op-drive-refresh-icon");
      if (el) el.classList.toggle("animate-spin", spinning);
      const btn = el ? el.closest("button") : null;
      if (btn) btn.disabled = spinning;
    };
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

      // Keep only selections/cache for files still present in inbox
      const liveIds = new Set(state.inboxFiles.map((f) => f.id));
      for (const sid of Array.from(state.selectedFileIds)) {
        if (!liveIds.has(sid)) state.selectedFileIds.delete(sid);
      }
      if (state.activePreviewFileId && !liveIds.has(state.activePreviewFileId)) {
        state.activePreviewFileId = null;
      }

      renderFilesList();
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
    } finally {
      state.isLoadingList = false;
      setRefreshSpin(false);
    }
  }

  function renderFilesList() {
    const listEl = document.getElementById("op-drive-files-list");
    const controlsEl = document.getElementById("op-drive-queue-controls");
    const globalSigBar = document.getElementById("op-drive-global-sig-bar");
    const queueLabel = document.getElementById("op-drive-export-queue-label");
    const queueBtn = document.getElementById("op-drive-export-queue-btn");
    if (!listEl) return;

    const files = state.inboxFiles || [];
    const selectedCount = state.selectedFileIds.size;

    if (controlsEl) controlsEl.classList.toggle("hidden", files.length === 0);
    if (globalSigBar) globalSigBar.classList.toggle("hidden", selectedCount < 2);
    if (queueLabel) queueLabel.textContent = `تصدير الملفات المحددة (${selectedCount})`;
    if (queueBtn) queueBtn.disabled = selectedCount === 0 || state.isExportingQueue;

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
              <div class="flex items-center justify-between gap-1.5">
                <span class="text-[11px] font-bold text-slate-800 truncate" title="${esc(f.name)}">${esc(f.name)}</span>
                <button type="button" onclick="window.DriveInbox.previewFile('${esc(f.id)}')" class="px-2 py-0.5 rounded-lg text-[10px] font-bold shrink-0 transition ${
                  isPreviewing
                    ? "bg-brand-secondary text-white"
                    : "bg-slate-100 hover:bg-brand-secondary hover:text-white text-slate-700"
                }">
                  ${isPreviewing ? "قيد المعاينة" : "معاينة"}
                </button>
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
      state.parsedCache[fileId] = data;
      renderFilesList();
      return data;
    } catch (err) {
      delete state.parsedCache[fileId];
      renderFilesList();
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
      } else if (rTrName && typeof resolveTrainerByName === "function") {
        const matched = resolveTrainerByName(rTrName);
        if (matched) resolvedId = matched.id;
      }

      const fmt = typeof operatorDateFormat !== "undefined" ? operatorDateFormat : "MONTH_DAY_YEAR_AUTO";
      const rawDate = rec.iso_date || rec.date_only || rec.raw_date || rec.training_date || "";
      const formattedDate =
        typeof formatDisplayDate === "function"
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

  function loadFileIntoOperatorCanvas(fileId, parsedData) {
    if (!parsedData) return;
    state.activePreviewFileId = fileId;
    const prepared = buildPreparedRecordsForFile(fileId, parsedData);

    // Sync with main.js operator workspace globals
    operatorRecords = prepared;
    currentRecordIndex = 0;
    operatorOverflowFilterActive = false;

    const overrideTrainerId = state.fileTrainerOverrides[fileId] || "";
    if (overrideTrainerId) {
      operatorActiveTrainerId = overrideTrainerId;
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
      const parsed = await parseAndCacheFile(fileId);
      if (parsed && !state.activePreviewFileId) {
        loadFileIntoOperatorCanvas(fileId, parsed);
      }
    } else {
      state.selectedFileIds.delete(fileId);
      renderFilesList();
    }
  }

  async function previewFile(fileId) {
    const parsed = await parseAndCacheFile(fileId);
    if (!parsed) return;
    loadFileIntoOperatorCanvas(fileId, parsed);
    const fObj = state.inboxFiles.find((f) => f.id === fileId);
    toast(`تم تحميل ${parsed.records?.length || 0} سجل للمعاينة من ${fObj?.name || "الملف"}`, "success");
  }

  function setPerFileTrainer(fileId, trainerId) {
    state.fileTrainerOverrides[fileId] = trainerId || "";
    if (state.activePreviewFileId === fileId && state.parsedCache[fileId] && state.parsedCache[fileId] !== "LOADING") {
      loadFileIntoOperatorCanvas(fileId, state.parsedCache[fileId]);
    }
  }

  function applyGlobalTrainerToSelected() {
    const sel = document.getElementById("op-drive-global-trainer-select");
    const chosenId = sel ? sel.value : "";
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
    const tr = chosenId ? getTrainersList().find((t) => t.id === chosenId) : null;
    toast(
      tr
        ? `تم تطبيق توقيع "${tr.name}" على ${state.selectedFileIds.size} ملفات محددة`
        : `تم إعادة التوقيع إلى الوضع التلقائي من الشيت لـ ${state.selectedFileIds.size} ملفات`,
      "success"
    );
  }

  // ==========================================================
  // 3. Sequential Multi-File Queue Export + Dual Copy + Done Archive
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

  async function exportSelectedQueue() {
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

    const useDatePrefix = document.getElementById("op-drive-date-prefix")?.checked !== false;
    const archiveToDone = document.getElementById("op-drive-archive-done")?.checked !== false;
    const progBox = document.getElementById("op-drive-queue-progress");
    const progText = document.getElementById("op-drive-queue-status-text");
    const progPct = document.getElementById("op-drive-queue-pct");
    const progBar = document.getElementById("op-drive-queue-bar");

    state.isExportingQueue = true;
    renderFilesList();
    if (progBox) progBox.classList.remove("hidden");

    const scriptUrl = (typeof getGlobalAppsScriptUrl === "function" ? getGlobalAppsScriptUrl() : "") || "";
    const cfg = (typeof currentGlobalSettings === "object" && currentGlobalSettings) ? currentGlobalSettings : {};

    let succeeded = 0;
    let archivedCount = 0;
    const errors = [];

    try {
      for (let i = 0; i < queueIds.length; i++) {
        const fid = queueIds[i];
        const fObj = state.inboxFiles.find((f) => f.id === fid);
        const fName = fObj ? fObj.name : `File_${i + 1}`;
        const basePct = Math.round((i / queueIds.length) * 100);

        if (progText) progText.textContent = `ملف ${i + 1} من ${queueIds.length}: جاري تجهيز ${fName}`;
        if (progPct) progPct.textContent = `${basePct}%`;
        if (progBar) progBar.style.width = `${Math.max(5, basePct)}%`;

        let parsed = state.parsedCache[fid];
        if (!parsed || parsed === "LOADING") {
          parsed = await parseAndCacheFile(fid);
        }
        if (!parsed || !parsed.records || !parsed.records.length) {
          errors.push(`${fName}: الملف فارغ أو تعذر قراءته`);
          continue;
        }

        // If user edited records while previewing this exact file, use their live edited operatorRecords
        const recordsToExport =
          state.activePreviewFileId === fid && Array.isArray(operatorRecords) && operatorRecords.length
            ? operatorRecords
            : buildPreparedRecordsForFile(fid, parsed);

        try {
          // Stage 1: Generate PDF on server & download locally
          if (progText) progText.textContent = `ملف ${i + 1} من ${queueIds.length}: رندرة PDF لـ ${fName}`;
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

          // Stage 2: Cloud sync (Global Output Folder + Done Archive + Move Excel)
          const midPct = Math.round(((i + 0.55) / queueIds.length) * 100);
          if (progText) progText.textContent = `ملف ${i + 1} من ${queueIds.length}: رفع Drive وأرشفة Done...`;
          if (progPct) progPct.textContent = `${midPct}%`;
          if (progBar) progBar.style.width = `${midPct}%`;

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

      if (progPct) progPct.textContent = "100%";
      if (progBar) progBar.style.width = "100%";
      if (progText) progText.textContent = `اكتمل تصدير ${succeeded} من ${queueIds.length} ملفات`;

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
      setTimeout(() => {
        if (progBox) progBox.classList.add("hidden");
      }, 3500);
    }
  }

  window.DriveInbox = {
    renderSettingsInboxFolders,
    addInboxFolderFromModal,
    removeInboxFolderFromModal,
    getPendingInboxFolders,
    onSettingsUpdated,
    onTabActivated,
    refreshInboxFiles,
    toggleFileSelection,
    previewFile,
    setPerFileTrainer,
    applyGlobalTrainerToSelected,
    exportSelectedQueue,
  };
})();
