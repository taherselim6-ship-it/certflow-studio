"""
engine/batch_exporter.py
High-throughput Prepress Batch Export Engine for CertFlow Studio.
Handles:
- Combined multi-page print PDF generation (Page Box & Vector preservation)
- Individual PDF ZIP bundling with sanitized names and job reports
- Individual 300 DPI JPEG ZIP bundling
- Flexible Range Selector (ALL, 1-10, 5-, -15, 1,3,5-8)
- Prepress metrics auditing & Export_Report.txt generation
- Optional Webhook callback integration
"""

import io
import re
import os
import time
import uuid
import json
import base64
import socket
import zipfile
import logging
import ipaddress
import urllib.parse
from datetime import datetime
from pathlib import Path
from typing import Dict, Any, List, Optional, Tuple, Union
import pymupdf
import httpx

from engine import pdf_engine, data_loader

logger = logging.getLogger("certflow.batch_exporter")
EXPORTS_DIR = Path(__file__).resolve().parent.parent / "exports"
EXPORTS_DIR.mkdir(parents=True, exist_ok=True)


def _validate_public_webhook_url(raw_url: str) -> Optional[str]:
    """Validates that a webhook URL uses HTTPS and resolves only to public global IPs (SSRF guard)."""
    if not raw_url:
        return None
    parsed = urllib.parse.urlparse(raw_url.strip())
    if parsed.scheme != "https" or not parsed.hostname:
        return None
    host = parsed.hostname.lower()
    if host in ("localhost", "127.0.0.1", "::1") or host.endswith(".local") or host.endswith(".internal"):
        return None
    try:
        infos = socket.getaddrinfo(host, parsed.port or 443, type=socket.SOCK_STREAM)
        if not infos:
            return None
        for _, _, _, _, sockaddr in infos:
            ip = ipaddress.ip_address(sockaddr[0])
            if not ip.is_global:
                return None
    except Exception:
        return None
    return raw_url.strip()


def cleanup_stale_exports(max_age_minutes: int = 30) -> int:
    """Removes leftover temporary export files older than max_age_minutes."""
    removed = 0
    cutoff = time.time() - (max_age_minutes * 60)
    try:
        for item in EXPORTS_DIR.iterdir():
            if not item.is_file() or item.name == ".gitkeep":
                continue
            try:
                if item.stat().st_mtime < cutoff:
                    item.unlink()
                    removed += 1
            except Exception:
                pass
    except Exception as e:
        logger.warning(f"Stale export cleanup warning: {e}")
    return removed


def extract_drive_folder_id(url_or_id: Optional[str]) -> Optional[str]:
    """
    Extracts a Google Drive folder ID from various Google Drive folder URLs or returns the raw ID.
    Supports:
      - https://drive.google.com/drive/folders/{ID}
      - https://drive.google.com/drive/u/0/folders/{ID}
      - https://drive.google.com/open?id={ID}
      - Raw IDs like 1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs
    """
    if not url_or_id or not str(url_or_id).strip():
        return None
    val = str(url_or_id).strip()
    match = re.search(r"(?:/folders/|[?&]id=)([a-zA-Z0-9_-]+)", val)
    if match:
        return match.group(1)
    if re.fullmatch(r"[a-zA-Z0-9_-]{15,}", val):
        return val
    return None


def sanitize_filename(name: str) -> str:
    """Removes invalid filesystem characters while preserving Arabic & Latin names."""
    if not name:
        return "Certificate"
    cleaned = re.sub(r'[\\/*?:"<>|]', "_", str(name).strip())
    cleaned = re.sub(r"\s+", "_", cleaned)
    return cleaned[:80] if cleaned else "Certificate"


def sanitize_drive_display_name(name: str) -> str:
    """Produces a clean human-readable filename/folder name for Google Drive (keeps spaces and hyphens)."""
    if not name:
        return "Certificate"
    cleaned = re.sub(r'[\\/*?:"<>|]', " ", str(name).strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned[:120] if cleaned else "Certificate"


def parse_record_indices(range_str: Optional[str], total_count: int) -> List[int]:
    """
    Parses user range specifications into a sorted list of 0-based record indices.
    Examples:
      - None, '', 'ALL' -> all records [0 ... total_count - 1]
      - '1-10' -> [0, 1, ..., 9]
      - '5-' -> [4, 5, ..., total_count - 1]
      - '-15' -> [0, 1, ..., 14]
      - '1, 3, 5-7' -> [0, 2, 4, 5, 6]
    """
    if total_count <= 0:
        return []

    if not range_str or not range_str.strip() or range_str.strip().upper() == "ALL":
        return list(range(total_count))

    indices = set()
    parts = [p.strip() for p in range_str.split(",") if p.strip()]

    for part in parts:
        # Match "start-end" or "start-" or "-end"
        if "-" in part:
            dash_idx = part.find("-")
            start_s = part[:dash_idx].strip()
            end_s = part[dash_idx + 1:].strip()

            start = int(start_s) if start_s.isdigit() else 1
            end = int(end_s) if end_s.isdigit() else total_count

            # Convert 1-based to 0-based
            idx_start = max(0, start - 1)
            idx_end = min(total_count - 1, end - 1)

            for i in range(idx_start, idx_end + 1):
                indices.add(i)
        elif part.isdigit():
            idx = int(part) - 1
            if 0 <= idx < total_count:
                indices.add(idx)

    result = sorted(list(indices))
    return result if result else list(range(total_count))


def generate_export_report(
    template_config: Dict[str, Any],
    processed_records: List[Dict[str, Any]],
    export_mode: str,
    output_filename: str,
    warnings: List[str],
) -> str:
    """Creates a structured prepress audit text report."""
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    tpl_name = template_config.get("name", "Certificate Template")
    page_setup = template_config.get("page_setup", {})
    w_mm = page_setup.get("width_mm", 297.0)
    h_mm = page_setup.get("height_mm", 210.0)
    bleed_mm = page_setup.get("bleed_mm", 3.0)

    report = [
        "============================================================",
        "          CertFlow Studio | تقرير تصدير الشهادات الطباعية    ",
        "============================================================",
        f"تاريخ ووقت التصدير: {now}",
        f"اسم القالب: {tpl_name}",
        f"أبعاد الصفحة: {w_mm} × {h_mm} مم (TrimBox) + {bleed_mm} مم (Bleed)",
        f"صيغة التصدير: {export_mode}",
        f"اسم الملف المخرج: {output_filename}",
        f"إجمالي الشهادات المكتملة: {len(processed_records)}",
        "------------------------------------------------------------",
    ]

    if warnings:
        report.append("تنبيهات ما قبل الطباعة (Prepress Warnings):")
        for w in warnings:
            report.append(f"  * {w}")
        report.append("------------------------------------------------------------")
    else:
        report.append("حالة ما قبل الطباعة: جميع الشهادات مطابقة للمعايير الطباعية بنجاح 100%.")
        report.append("------------------------------------------------------------")

    report.append("سجل الشهادات المصدرة:")
    for idx, rec in enumerate(processed_records, start=1):
        name = rec.get("trainee_name") or rec.get("Trainee_Name") or "بدون اسم"
        date_val = rec.get("training_date") or rec.get("Training_Date") or "بدون تاريخ"
        trainer = rec.get("trainer_name") or rec.get("Trainer_Name") or "المدرب المعتمد"
        report.append(f"  [{idx:03d}] المتدرب: {name:<35} | التاريخ: {date_val:<18} | المدرب: {trainer}")

    report.append("============================================================")
    report.append("تم التوليد بواسطة CertFlow Studio Prepress Engine v2.0")
    report.append("============================================================")

    return "\n".join(report)


def execute_batch_export(
    template_config: Dict[str, Any],
    records: List[Dict[str, Any]],
    export_mode: str = "combined_pdf",  # 'combined_pdf' | 'individual_pdfs_zip' | 'individual_jpegs_zip'
    range_str: Optional[str] = "ALL",
    filename_prefix: str = "Cert",
    dpi: int = 300,
    webhook_url: Optional[str] = None,
    apps_script_url: Optional[str] = None,
    sheet_url: Optional[str] = None,
    drive_folder_url: Optional[str] = None,
    drive_folder_id: Optional[str] = None,
    skip_cloud_sync: bool = False,
    date_prefix: bool = False,
    custom_date_prefix: Optional[str] = None,
    custom_base_name: Optional[str] = None,
    archive_to_done: bool = False,
    inbox_folder_id: Optional[str] = None,
    source_file_id: Optional[str] = None,
    source_file_name: Optional[str] = None,
    archive_folder_name: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Executes high-speed batch export.
    """
    total_records = len(records)
    selected_indices = parse_record_indices(range_str, total_records)
    if not selected_indices:
        raise ValueError("لم يتم تحديد أي سجلات صالحة للتصدير.")

    now = datetime.now()
    timestamp = now.strftime("%Y%m%d_%H%M%S")
    today_iso = now.strftime("%Y-%m-%d")

    # Prefer explicit training date (YYYY-MM-DD) when provided, fallback to today's date
    effective_prefix_date = today_iso
    if custom_date_prefix and re.match(r"^\d{4}-\d{2}-\d{2}$", str(custom_date_prefix).strip()):
        effective_prefix_date = str(custom_date_prefix).strip()

    # Extract training date from first selected record, fallback to YYYY-MM-DD
    first_rec = records[selected_indices[0]] if selected_indices and len(records) > selected_indices[0] else {}
    raw_training_date = (
        first_rec.get("date_only")
        or first_rec.get("iso_date")
        or first_rec.get("training_date")
        or first_rec.get("Training_Date")
        or today_iso
    )
    clean_date = sanitize_filename(str(raw_training_date).strip())
    tpl_name = sanitize_filename(template_config.get("name", "Certificate"))

    # Determine user-facing output base name (supports YYYY-MM-DD prefix for chronological Drive sorting)
    if custom_base_name and str(custom_base_name).strip():
        raw_base = re.sub(r"\.(xlsx|xls|csv|pdf|zip)$", "", str(custom_base_name).strip(), flags=re.IGNORECASE)
        display_base = sanitize_drive_display_name(raw_base)
        if date_prefix and not re.match(r"^\d{4}-\d{2}-\d{2}\b", display_base):
            display_base = f"{effective_prefix_date} - {display_base}"
    elif date_prefix:
        display_base = sanitize_drive_display_name(f"{effective_prefix_date} - {template_config.get('name', 'Certificate')}")
    else:
        display_base = f"{tpl_name}_{clean_date}"

    cleanup_stale_exports(max_age_minutes=30)
    processed_records = []
    warnings = []
    unique_token = uuid.uuid4().hex[:8]

    if export_mode == "combined_pdf":
        out_filename = f"{display_base}.pdf"
        disk_filename = f"{tpl_name}_{clean_date}_{unique_token}.pdf"
    elif export_mode == "individual_pdfs_zip":
        out_filename = f"{display_base}_PDFs.zip"
        disk_filename = f"{tpl_name}_{clean_date}_PDFs_{unique_token}.zip"
    elif export_mode == "individual_jpegs_zip":
        out_filename = f"{display_base}_JPEGs.zip"
        disk_filename = f"{tpl_name}_{clean_date}_JPEGs_{unique_token}.zip"
    else:
        raise ValueError(f"صيغة التصدير غير مدعومة: {export_mode}")

    out_path = EXPORTS_DIR / disk_filename

    try:
        if export_mode == "combined_pdf":
            master_doc = pymupdf.open()

            for seq, idx in enumerate(selected_indices, start=1):
                rec = records[idx]
                cert_doc = pdf_engine.build_certificate_pdf(
                    template_config=template_config,
                    record_data=rec,
                    show_trim_guide=False,
                )

                metrics = getattr(cert_doc, "_render_metrics", {})
                name = rec.get("trainee_name") or rec.get("Trainee_Name") or f"Record {idx+1}"
                if metrics.get("is_shrunk"):
                    warnings.append(
                        f"الشهادة #{seq} ({name}): تم تقليص الخط بنسبة {metrics.get('max_shrink_percent', 0)}% ليتناسب مع الإطار"
                    )
                if metrics.get("is_overflow"):
                    warnings.append(
                        f"الشهادة #{seq} ({name}): تنبيه! النص يتجاوز إطار الطباعة عند الحد الأدنى للحجم"
                    )

                # Insert single page into master document
                master_doc.insert_pdf(cert_doc)
                cert_doc.close()
                processed_records.append(rec)

            master_doc.save(str(out_path), garbage=4, deflate=True)
            master_doc.close()

            media_type = "application/pdf"

        elif export_mode == "individual_pdfs_zip":
            with zipfile.ZipFile(out_path, mode="w", compression=zipfile.ZIP_DEFLATED) as zipf:
                for seq, idx in enumerate(selected_indices, start=1):
                    rec = records[idx]
                    cert_doc = pdf_engine.build_certificate_pdf(
                        template_config=template_config,
                        record_data=rec,
                        show_trim_guide=False,
                    )

                    metrics = getattr(cert_doc, "_render_metrics", {})
                    name = rec.get("trainee_name") or rec.get("Trainee_Name") or f"Record_{idx+1}"
                    if metrics.get("is_shrunk"):
                        warnings.append(
                            f"الشهادة #{seq} ({name}): تم تقليص الخط بنسبة {metrics.get('max_shrink_percent', 0)}%"
                        )
                    if metrics.get("is_overflow"):
                        warnings.append(
                            f"الشهادة #{seq} ({name}): تنبيه! النص يتجاوز الإطار"
                        )

                    pdf_data = cert_doc.tobytes(garbage=4, deflate=True)
                    cert_doc.close()

                    safe_name = sanitize_filename(name)
                    entry_name = f"{tpl_name}_{clean_date}_{seq:03d}_{safe_name}.pdf"
                    zipf.writestr(entry_name, pdf_data)
                    processed_records.append(rec)

                # Add Prepress Report
                report_text = generate_export_report(
                    template_config, processed_records, export_mode, out_filename, warnings
                )
                zipf.writestr("Export_Report.txt", report_text.encode("utf-8"))

            media_type = "application/zip"

        elif export_mode == "individual_jpegs_zip":
            with zipfile.ZipFile(out_path, mode="w", compression=zipfile.ZIP_DEFLATED) as zipf:
                for seq, idx in enumerate(selected_indices, start=1):
                    rec = records[idx]
                    cert_doc = pdf_engine.build_certificate_pdf(
                        template_config=template_config,
                        record_data=rec,
                        show_trim_guide=False,
                    )

                    metrics = getattr(cert_doc, "_render_metrics", {})
                    name = rec.get("trainee_name") or rec.get("Trainee_Name") or f"Record_{idx+1}"
                    if metrics.get("is_shrunk"):
                        warnings.append(
                            f"الشهادة #{seq} ({name}): تم تقليص الخط بنسبة {metrics.get('max_shrink_percent', 0)}%"
                        )
                    if metrics.get("is_overflow"):
                        warnings.append(
                            f"الشهادة #{seq} ({name}): تنبيه! النص يتجاوز الإطار"
                        )

                    page = cert_doc[0]
                    pix = page.get_pixmap(dpi=dpi, alpha=False)
                    jpeg_data = pix.tobytes("jpeg", jpg_quality=95)
                    cert_doc.close()

                    safe_name = sanitize_filename(name)
                    entry_name = f"{tpl_name}_{clean_date}_{seq:03d}_{safe_name}.jpg"
                    zipf.writestr(entry_name, jpeg_data)
                    processed_records.append(rec)

                report_text = generate_export_report(
                    template_config, processed_records, export_mode, out_filename, warnings
                )
                zipf.writestr("Export_Report.txt", report_text.encode("utf-8"))

            media_type = "application/zip"
        else:
            raise ValueError(f"صيغة التصدير غير مدعومة: {export_mode}")
    except Exception:
        # FIX 4: Clean up any partial output file if generation fails
        if out_path.exists():
            try:
                out_path.unlink()
            except Exception:
                pass
        raise

    # Prepare updates payload for Google Apps Script doPost (use original sheet name if edited)
    updates = []
    template_name = template_config.get("name", "")
    for r in processed_records:
        t_name = r.get("_original_name") or r.get("Trainee_Name") or r.get("trainee_name") or r.get("name") or ""
        if t_name:
            updates.append({"trainee_name": t_name, "template_name": template_name})

    apps_script_synced = False
    apps_script_updated = 0
    apps_script_error = None
    apps_script_skipped = False
    drive_saved = False
    drive_file_url = ""
    drive_error = ""
    done_archived = False
    done_folder_url = ""
    done_pdf_url = ""
    source_moved = False
    archive_error = ""

    if not skip_cloud_sync:
        cloud_res = _perform_cloud_sync(
            file_path=out_path,
            filename=out_filename,
            media_type=media_type,
            template_name=template_name,
            updates=updates,
            total_records=total_records,
            exported_count=len(processed_records),
            apps_script_url=apps_script_url,
            sheet_url=sheet_url,
            drive_folder_url=drive_folder_url,
            drive_folder_id=drive_folder_id,
            archive_to_done=archive_to_done,
            inbox_folder_id=inbox_folder_id,
            source_file_id=source_file_id,
            source_file_name=source_file_name,
            archive_folder_name=archive_folder_name or display_base,
        )
        apps_script_synced = cloud_res["apps_script_synced"]
        apps_script_updated = cloud_res["apps_script_updated"]
        apps_script_skipped = cloud_res["apps_script_skipped"]
        apps_script_error = cloud_res["apps_script_error"]
        drive_saved = cloud_res["drive_saved"]
        drive_file_url = cloud_res["drive_file_url"]
        drive_error = cloud_res["drive_error"]
        done_archived = cloud_res["done_archived"]
        done_folder_url = cloud_res["done_folder_url"]
        done_pdf_url = cloud_res["done_pdf_url"]
        source_moved = cloud_res["source_moved"]
        archive_error = cloud_res["archive_error"]

        target_script_url = apps_script_url.strip() if (apps_script_url and apps_script_url.strip()) else None
        if not target_script_url and webhook_url and ("script.google.com" in webhook_url or "script.googleusercontent.com" in webhook_url):
            target_script_url = webhook_url.strip()

        # General Webhook Notification if provided and different from script_url (SSRF-guarded)
        if webhook_url and webhook_url.strip() and webhook_url.strip() != target_script_url:
            safe_webhook = _validate_public_webhook_url(webhook_url.strip())
            if not safe_webhook:
                logger.warning(f"Blocked unsafe or non-public webhook URL: {webhook_url}")
            else:
                try:
                    httpx.post(
                        safe_webhook,
                        json={
                            "event": "certflow_export_completed",
                            "template_name": template_name,
                            "exported_count": len(processed_records),
                            "total_count": total_records,
                            "filename": out_filename,
                            "export_mode": export_mode,
                            "timestamp": timestamp,
                            "updates": updates,
                        },
                        timeout=5.0,
                        follow_redirects=False,
                    )
                except Exception as e:
                    logger.warning(f"Failed to trigger webhook {safe_webhook}: {e}")

    report_summary = f"تم تصدير {len(processed_records)} شهادة بنجاح بصيغة {export_mode}."
    return {
        "file_path": str(out_path),
        "filename": out_filename,
        "disk_filename": disk_filename,
        "media_type": media_type,
        "total_records": total_records,
        "exported_count": len(processed_records),
        "warnings_count": len(warnings),
        "warnings": warnings,
        "report_summary": report_summary,
        "apps_script_synced": apps_script_synced,
        "apps_script_updated": apps_script_updated,
        "apps_script_skipped": apps_script_skipped,
        "apps_script_error": apps_script_error or "",
        "drive_saved": drive_saved,
        "drive_file_url": drive_file_url,
        "drive_error": drive_error or "",
        "done_archived": done_archived,
        "done_folder_url": done_folder_url,
        "done_pdf_url": done_pdf_url,
        "source_moved": source_moved,
        "archive_error": archive_error or "",
        "updates": updates,
    }


def _perform_cloud_sync(
    file_path: Optional[Path],
    filename: str,
    media_type: str,
    template_name: str,
    updates: List[Dict[str, str]],
    total_records: int,
    exported_count: int,
    apps_script_url: Optional[str] = None,
    sheet_url: Optional[str] = None,
    drive_folder_url: Optional[str] = None,
    drive_folder_id: Optional[str] = None,
    archive_to_done: bool = False,
    inbox_folder_id: Optional[str] = None,
    source_file_id: Optional[str] = None,
    source_file_name: Optional[str] = None,
    archive_folder_name: Optional[str] = None,
) -> Dict[str, Any]:
    """Internal helper to execute Google Apps Script write-back, Drive upload, and Done archiving."""
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    resolved_drive_id = drive_folder_id or extract_drive_folder_id(drive_folder_url)
    resolved_inbox_id = extract_drive_folder_id(inbox_folder_id) if inbox_folder_id else None
    should_save_to_drive = bool(resolved_drive_id and file_path and file_path.exists())
    should_archive_to_done = bool(archive_to_done and resolved_inbox_id)
    should_upload_file = bool((resolved_drive_id or should_archive_to_done) and file_path and file_path.exists())

    apps_script_synced = False
    apps_script_updated = 0
    apps_script_error = None
    apps_script_skipped = False
    drive_saved = False
    drive_file_url = ""
    drive_error = ""
    done_archived = False
    done_folder_url = ""
    done_pdf_url = ""
    source_moved = False
    archive_error = ""

    target_script_url = apps_script_url.strip() if (apps_script_url and apps_script_url.strip()) else None
    if not target_script_url:
        try:
            settings_path = Path(__file__).resolve().parent.parent / "templates_store" / "global_settings.json"
            if settings_path.exists():
                with open(settings_path, "r", encoding="utf-8") as sf:
                    cfg = json.load(sf)
                    if cfg.get("global_apps_script_url"):
                        target_script_url = cfg["global_apps_script_url"].strip()
        except Exception:
            pass

    if target_script_url:
        try:
            target_script_url = data_loader.validate_google_url(
                target_script_url, allowed_hosts=data_loader.ALLOWED_APPS_SCRIPT_HOSTS
            )
        except ValueError as ve:
            apps_script_error = str(ve)
            target_script_url = None

    if target_script_url:
        if not updates and not should_upload_file and not should_archive_to_done:
            apps_script_skipped = True
            apps_script_error = "لم يتم العثور على أي أسماء متدربين لتحديثها في جدول قوقل شيت"
            logger.info("[Apps Script Sync Info] Skipped Google Apps Script write-back: zero trainee names found in batch records.")
        else:
            try:
                clean_sheet_url = sheet_url.strip() if sheet_url else ""
                if "script.google.com" in clean_sheet_url or "script.googleusercontent.com" in clean_sheet_url:
                    clean_sheet_url = ""

                script_payload: Dict[str, Any] = {
                    "sheet_url": clean_sheet_url,
                    "updates": updates,
                    "template_name": template_name,
                    "exported_count": exported_count,
                    "total_count": total_records or exported_count,
                    "timestamp": timestamp,
                }

                if should_upload_file:
                    try:
                        file_bytes = file_path.read_bytes()
                        script_payload["filename"] = filename
                        script_payload["mime_type"] = media_type
                        script_payload["file_base64"] = base64.b64encode(file_bytes).decode("utf-8")
                        if should_save_to_drive:
                            script_payload["save_to_drive"] = True
                            script_payload["drive_folder_id"] = resolved_drive_id
                    except Exception as fe:
                        drive_error = f"فشل تجهيز الملف للرفع إلى Google Drive: {fe}"
                        logger.error(f"[Drive Upload Error] {drive_error}")

                if should_archive_to_done:
                    script_payload["archive_to_done"] = True
                    script_payload["inbox_folder_id"] = resolved_inbox_id
                    if source_file_id:
                        script_payload["source_file_id"] = str(source_file_id).strip()
                    if source_file_name:
                        script_payload["source_file_name"] = str(source_file_name).strip()
                    if archive_folder_name:
                        script_payload["archive_folder_name"] = sanitize_drive_display_name(str(archive_folder_name))

                timeout_cfg = httpx.Timeout(55.0, connect=15.0)
                headers = {
                    "Content-Type": "application/json",
                    "User-Agent": "CertFlow-Studio/1.0",
                    "Accept": "application/json, text/plain, */*",
                }

                with httpx.Client(timeout=timeout_cfg, follow_redirects=True, headers=headers) as client:
                    post_res = client.post(target_script_url, json=script_payload)

                resp_text = (post_res.text or "").strip()
                logger.info(f"Google Apps Script doPost response (HTTP {post_res.status_code}): {resp_text[:300]}")

                if post_res.status_code == 200 and (resp_text.lower().startswith("<!doctype html") or "<html" in resp_text.lower()[:100]):
                    apps_script_error = "تطبيق Google Apps Script يتطلب تسجيل الدخول. يرجى إعادة النشر كـ Web App مع ضبط: 'Who has access: Anyone'."
                    logger.error(f"[Apps Script Sync Error] {apps_script_error}")
                    if should_save_to_drive and not drive_error:
                        drive_error = apps_script_error
                    if should_archive_to_done and not archive_error:
                        archive_error = apps_script_error
                elif post_res.status_code not in (200, 201, 302):
                    apps_script_error = f"أرجع Google Apps Script رمز استجابة غير متوقع ({post_res.status_code}): {resp_text[:150]}"
                    logger.error(f"[Apps Script Sync Error] {apps_script_error}")
                    if should_save_to_drive and not drive_error:
                        drive_error = apps_script_error
                    if should_archive_to_done and not archive_error:
                        archive_error = apps_script_error
                else:
                    try:
                        res_data = post_res.json()
                        if isinstance(res_data, dict):
                            if res_data.get("status") == "error":
                                apps_script_error = res_data.get("message") or "أرجع Google Apps Script رسالة خطأ أثناء التحديث"
                                logger.error(f"[Apps Script Sync Error] {apps_script_error}")
                            else:
                                apps_script_updated = int(res_data.get("updated", res_data.get("updated_count", len(updates))))
                                apps_script_synced = True
                                logger.info(f"[Apps Script Sync Success] Updated {apps_script_updated}/{len(updates)} records in Google Sheet")

                            if should_save_to_drive:
                                drive_saved = bool(res_data.get("drive_saved", False))
                                drive_file_url = str(res_data.get("drive_file_url") or "")
                                if res_data.get("drive_error"):
                                    drive_error = str(res_data.get("drive_error"))
                                elif not drive_saved and res_data.get("status") == "error":
                                    drive_error = apps_script_error

                            if should_archive_to_done:
                                done_archived = bool(res_data.get("done_archived", False))
                                done_folder_url = str(res_data.get("done_folder_url") or "")
                                done_pdf_url = str(res_data.get("done_pdf_url") or "")
                                source_moved = bool(res_data.get("source_moved", False))
                                if res_data.get("archive_error"):
                                    archive_error = str(res_data.get("archive_error"))
                                elif not done_archived and res_data.get("status") == "error":
                                    archive_error = apps_script_error
                        else:
                            apps_script_synced = True
                            apps_script_updated = len(updates)
                    except Exception:
                        if "success" in resp_text.lower() or "ok" in resp_text.lower():
                            apps_script_synced = True
                            apps_script_updated = len(updates)
                        else:
                            apps_script_error = f"تعذر قراءة رد تطبيق Google Apps Script: {resp_text[:120]}"
                            logger.warning(f"[Apps Script Sync Warning] {apps_script_error}")
                            if should_save_to_drive and not drive_error:
                                drive_error = apps_script_error
                            if should_archive_to_done and not archive_error:
                                archive_error = apps_script_error

            except httpx.TimeoutException:
                apps_script_error = "انتهت مهلة استجابة Google Apps Script (تجاوز 55 ثانية أثناء الكتابة)"
                logger.error(f"[Apps Script Sync Timeout] {apps_script_error}")
                if should_save_to_drive and not drive_error:
                    drive_error = apps_script_error
                if should_archive_to_done and not archive_error:
                    archive_error = apps_script_error
            except Exception as e:
                apps_script_error = f"فشل الاتصال بـ Google Apps Script: {str(e)}"
                logger.error(f"[Apps Script Sync Exception] {apps_script_error}")
                if should_save_to_drive and not drive_error:
                    drive_error = apps_script_error
                if should_archive_to_done and not archive_error:
                    archive_error = apps_script_error

    return {
        "apps_script_synced": apps_script_synced,
        "apps_script_updated": apps_script_updated,
        "apps_script_skipped": apps_script_skipped,
        "apps_script_error": apps_script_error or "",
        "drive_saved": drive_saved,
        "drive_file_url": drive_file_url,
        "drive_error": drive_error or "",
        "done_archived": done_archived,
        "done_folder_url": done_folder_url,
        "done_pdf_url": done_pdf_url,
        "source_moved": source_moved,
        "archive_error": archive_error or "",
    }


def sync_exported_file_to_cloud(
    filename: str,
    template_name: str,
    updates: List[Dict[str, str]],
    total_records: int,
    apps_script_url: Optional[str] = None,
    sheet_url: Optional[str] = None,
    drive_folder_url: Optional[str] = None,
    drive_folder_id: Optional[str] = None,
    disk_filename: Optional[str] = None,
    archive_to_done: bool = False,
    inbox_folder_id: Optional[str] = None,
    source_file_id: Optional[str] = None,
    source_file_name: Optional[str] = None,
    archive_folder_name: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Executes Google Apps Script write-back, Google Drive upload, and optional Done archiving
    for an already exported file, then safely cleans up the temporary file from EXPORTS_DIR.
    """
    actual_disk_name = Path(disk_filename).name if disk_filename else Path(filename).name
    file_path = EXPORTS_DIR / actual_disk_name
    media_type = "application/pdf" if filename.lower().endswith(".pdf") else "application/zip"
    try:
        return _perform_cloud_sync(
            file_path=file_path,
            filename=Path(filename).name,
            media_type=media_type,
            template_name=template_name,
            updates=updates,
            total_records=total_records,
            exported_count=len(updates),
            apps_script_url=apps_script_url,
            sheet_url=sheet_url,
            drive_folder_url=drive_folder_url,
            drive_folder_id=drive_folder_id,
            archive_to_done=archive_to_done,
            inbox_folder_id=inbox_folder_id,
            source_file_id=source_file_id,
            source_file_name=source_file_name,
            archive_folder_name=archive_folder_name,
        )
    finally:
        if file_path.exists():
            try:
                file_path.unlink()
                logger.info(f"[Export Cleanup] Cleaned up temporary export file: {file_path.name}")
            except Exception as e:
                logger.warning(f"Could not delete temporary export file {file_path}: {e}")

