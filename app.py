import io
import os
import uuid
import json
import base64
import asyncio
import logging
import urllib.parse
from pathlib import Path
from typing import Optional, List, Dict, Any
import httpx
from pydantic import BaseModel
from fastapi import FastAPI, File, UploadFile, Form, HTTPException, Response, status
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
from starlette.background import BackgroundTask

from engine import font_manager, trainer_manager, template_manager, data_loader, pdf_engine, batch_exporter, github_sync
from engine.excel_template import generate_standard_excel_template

logger = logging.getLogger("certflow.app")

BASE_DIR = Path(__file__).resolve().parent
MAX_UPLOAD_BYTES = 25 * 1024 * 1024  # 25 MB limit per uploaded file


async def read_upload_limited(upload: UploadFile, max_bytes: int = MAX_UPLOAD_BYTES) -> bytes:
    """Reads an uploaded file with an upper size limit to protect server memory."""
    data = await upload.read(max_bytes + 1)
    if len(data) > max_bytes:
        mb = max_bytes // (1024 * 1024)
        raise HTTPException(
            status_code=413,
            detail=f"حجم الملف يتجاوز الحد الأقصى المسموح به ({mb} ميجابايت).",
        )
    return data


def safe_cleanup_file(path_str: str) -> None:
    """Safely cleans up temporary export files after response has finished streaming (FIX 4)."""
    try:
        p = Path(path_str)
        if p.exists() and p.is_file():
            p.unlink()
            logger.info(f"[Export Cleanup] Successfully removed temporary export file: {p.name}")
    except Exception as e:
        logger.warning(f"[Export Cleanup Warning] Could not remove {path_str}: {e}")

def check_storage_write_allowed() -> None:
    """Blocks persistent mutations when GitHub storage is configured but startup hydration was degraded (FIX 1)."""
    if github_sync.is_configured() and not github_sync.is_hydration_healthy():
        status_info = github_sync.get_hydration_status()
        err_detail = status_info.get("error") or "Startup hydration was incomplete or degraded"
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"خدمة التخزين في وضع القراءة فقط: فشلت المزامنة الأولية مع GitHub ({err_detail}). تم حظر التعديلات لحماية البيانات التاريخية. يرجى تجربة إعادة المزامنة عبر /api/sync/pull.",
        )

# Ensure runtime directories exist
for folder in ["fonts", "trainers_store", "templates_store", "exports", "static"]:
    (BASE_DIR / folder).mkdir(parents=True, exist_ok=True)

# Pull/restore latest files from GitHub if configured (Render persistence)
github_sync.sync_pull_on_startup()

trainer_manager.ensure_store_dirs()
template_manager.ensure_store_dirs()
font_manager.ensure_fonts_dir()

app = FastAPI(
    title="CertFlow Studio | منصة الشهادات الطباعية",
    description="Local print certificate generation platform replacing Adobe InDesign Data Merge",
    version="1.0.0"
)

# Enable CORS safely for local & deployed origins (restrict Render wildcard to explicit deployment URL)
_env_origins = [o.strip().rstrip("/") for o in os.getenv("ALLOWED_ORIGINS", "").split(",") if o.strip()]
_render_url = (os.getenv("RENDER_EXTERNAL_URL") or "").strip().rstrip("/")
_allowed_origins = list(dict.fromkeys([
    *([_render_url] if _render_url else []),
    *_env_origins,
]))
app.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed_origins,
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)

# Mount static assets
app.mount("/static", StaticFiles(directory=str(BASE_DIR / "static")), name="static")


@app.get("/")
async def serve_index():
    index_file = BASE_DIR / "static" / "index.html"
    if not index_file.exists():
        raise HTTPException(status_code=404, detail="UI shell not found")
    return FileResponse(str(index_file))


@app.get("/api/status")
async def get_system_status():
    fonts = font_manager.list_fonts()
    trainers = trainer_manager.list_trainers()
    templates = template_manager.load_templates()
    return {
        "status": "online",
        "app_name": "CertFlow Studio | منصة الشهادات الطباعية",
        "version": "1.0.0",
        "fonts_count": len(fonts),
        "trainers_count": len(trainers),
        "templates_count": len(templates),
        "workspace_ready": True,
        "github_sync": {
            "configured": github_sync.is_configured(),
            "repo": github_sync.get_data_repo() if github_sync.is_configured() else None,
            "branch": github_sync.get_branch() if github_sync.is_configured() else None,
            "hydration": github_sync.get_hydration_status(),
        },
    }


@app.post("/api/sync/pull")
async def manual_sync_pull():
    """Manually triggers a pull/sync from GitHub repository."""
    stats = await asyncio.to_thread(github_sync.sync_pull_on_startup)
    if stats.get("status") == "ok":
        trainer_manager.ensure_store_dirs()
        template_manager.ensure_store_dirs()
        font_manager.ensure_fonts_dir()
    return {
        "message": "تم تنفيذ فحص المزامنة مع GitHub بنجاح",
        "stats": stats,
    }


# ==========================================
# Font Manager Endpoints
# ==========================================

@app.get("/api/fonts")
async def get_fonts():
    fonts = font_manager.list_fonts()
    return {"fonts": fonts, "count": len(fonts)}


@app.post("/api/fonts/upload")
async def upload_fonts(
    files: Optional[list[UploadFile]] = File(None),
    file: Optional[UploadFile] = File(None)
):
    check_storage_write_allowed()
    upload_list = []
    if files:
        upload_list.extend(files)
    if file:
        upload_list.append(file)

    if not upload_list:
        raise HTTPException(status_code=400, detail="لم يتم إرسال أي ملف خط")

    saved_fonts = []
    errors = []

    for f in upload_list:
        filename = f.filename or "unknown_font.ttf"
        ext = Path(filename).suffix.lower()
        if ext not in font_manager.ALLOWED_EXTENSIONS:
            errors.append(f"{filename}: صيغة غير مدعومة ({ext}). يُسمح فقط بملفات .ttf أو .otf")
            continue

        content = await read_upload_limited(f)
        if len(content) == 0:
            errors.append(f"{filename}: الملف فارغ")
            continue

        try:
            font_info = await asyncio.to_thread(font_manager.save_font, filename, content)
            saved_fonts.append(font_info)
        except Exception as e:
            errors.append(f"{filename}: فشل الحفظ ({str(e)})")

    if not saved_fonts and errors:
        raise HTTPException(status_code=400, detail="; ".join(errors))

    msg = f"تم رفع وتثبيت {len(saved_fonts)} خط بنجاح" if len(saved_fonts) > 1 else "تم رفع وتثبيت الخط بنجاح"
    return {
        "message": msg,
        "fonts": saved_fonts,
        "count": len(saved_fonts),
        "errors": errors if errors else None
    }


@app.delete("/api/fonts/{filename}")
async def delete_font(filename: str):
    check_storage_write_allowed()
    success = await asyncio.to_thread(font_manager.delete_font, filename)
    if not success:
        raise HTTPException(status_code=404, detail="ملف الخط غير موجود")
    return {"message": "تم حذف الخط بنجاح", "filename": filename}


@app.get("/api/fonts/{filename}")
async def download_font(filename: str):
    font_path = font_manager.get_font_path(filename)
    if not font_path or not font_path.exists():
        raise HTTPException(status_code=404, detail="ملف الخط غير موجود")
    
    media_type = "font/otf" if font_path.suffix.lower() == ".otf" else "font/ttf"
    return FileResponse(
        str(font_path),
        media_type=media_type,
        filename=font_path.name
    )


# ==========================================
# Trainer Profiles Endpoints
# ==========================================

@app.get("/api/trainers")
async def list_trainers():
    trainers = trainer_manager.list_trainers()
    return {"trainers": trainers, "count": len(trainers)}


@app.get("/api/trainers/pending-summary")
async def get_trainers_pending_summary():
    """
    Scans registered trainers with a linked Google Sheet concurrently,
    counts unissued trainees, and returns trainers needing certificate export.
    """
    trainers = trainer_manager.list_trainers()

    async def _check_trainer(tr: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        sheet_url = (tr.get("sheet_url") or "").strip()
        if not sheet_url or "script.google.com" in sheet_url:
            return None
        try:
            res = await asyncio.wait_for(
                data_loader.fetch_google_sheet_records(
                    sheet_url=sheet_url,
                    trainer_name=tr.get("name", ""),
                ),
                timeout=12.0
            )
            records = res.get("unfiltered_records", [])
            unissued = sum(1 for r in records if not r.get("is_issued"))
            if unissued < 1:
                return None
            first_date = ""
            for d in res.get("unique_dates", []):
                if d.get("unissued_count", 0) > 0:
                    first_date = d.get("date_str", "")
                    break
            if not first_date:
                for r in records:
                    if not r.get("is_issued"):
                        first_date = r.get("date_only") or r.get("iso_date") or r.get("raw_date") or r.get("training_date") or ""
                        break
            return {
                "trainer_id": tr["id"],
                "trainer_name": tr.get("name", "مدرب"),
                "unissued_count": unissued,
                "first_pending_date": first_date,
                "sheet_url": sheet_url,
            }
        except Exception as e:
            logger.warning(f"Pending summary check failed for trainer {tr.get('id')}: {e}")
            return None

    tasks = [_check_trainer(t) for t in trainers if t.get("sheet_url")]
    if not tasks:
        return {"pending_trainers": []}

    results = await asyncio.gather(*tasks, return_exceptions=True)
    pending = [r for r in results if isinstance(r, dict) and r is not None]
    pending.sort(key=lambda x: x.get("unissued_count", 0), reverse=True)
    return {"pending_trainers": pending}


@app.get("/api/trainers/{trainer_id}")
async def get_trainer(trainer_id: str):
    trainer = trainer_manager.get_trainer(trainer_id)
    if not trainer:
        raise HTTPException(status_code=404, detail="ملف المدرب غير موجود")
    return trainer


@app.post("/api/trainers")
async def create_trainer(
    name: str = Form(...),
    sheet_url: str = Form(""),
    name_col: str = Form("الاسم"),
    time_col: str = Form("Timestamp"),
    scale: float = Form(100.0),
    offset_x_mm: float = Form(0.0),
    offset_y_mm: float = Form(0.0),
    signature_file: Optional[UploadFile] = File(None),
    script_url: str = Form("")
):
    check_storage_write_allowed()
    if not name or not name.strip():
        raise HTTPException(status_code=400, detail="اسم المدرب حقل إلزامي")

    sig_bytes = None
    sig_filename = None
    if signature_file and signature_file.filename:
        sig_bytes = await read_upload_limited(signature_file)
        sig_filename = signature_file.filename

    try:
        record = await asyncio.to_thread(
            trainer_manager.create_trainer,
            name=name,
            sheet_url=sheet_url,
            name_col=name_col,
            time_col=time_col,
            scale=scale,
            signature_bytes=sig_bytes,
            signature_filename=sig_filename,
            script_url=script_url,
            offset_x_mm=offset_x_mm,
            offset_y_mm=offset_y_mm,
        )
        return {
            "message": "تم إنشاء ملف المدرب ومعالجة التوقيع بنجاح",
            "trainer": record
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"حدث خطأ أثناء حفظ المدرب: {str(e)}")


@app.put("/api/trainers/{trainer_id}")
async def update_trainer(
    trainer_id: str,
    name: Optional[str] = Form(None),
    sheet_url: Optional[str] = Form(None),
    name_col: Optional[str] = Form(None),
    time_col: Optional[str] = Form(None),
    scale: Optional[float] = Form(None),
    offset_x_mm: Optional[float] = Form(None),
    offset_y_mm: Optional[float] = Form(None),
    signature_file: Optional[UploadFile] = File(None),
    script_url: Optional[str] = Form(None)
):
    check_storage_write_allowed()
    sig_bytes = None
    sig_filename = None
    if signature_file and signature_file.filename:
        sig_bytes = await read_upload_limited(signature_file)
        sig_filename = signature_file.filename

    try:
        record = await asyncio.to_thread(
            trainer_manager.update_trainer,
            trainer_id=trainer_id,
            name=name,
            sheet_url=sheet_url,
            name_col=name_col,
            time_col=time_col,
            scale=scale,
            signature_bytes=sig_bytes,
            signature_filename=sig_filename,
            script_url=script_url,
            offset_x_mm=offset_x_mm,
            offset_y_mm=offset_y_mm,
        )

        if not record:
            raise HTTPException(status_code=404, detail="ملف المدرب غير موجود")

        return {
            "message": "تم تحديث بيانات المدرب بنجاح",
            "trainer": record
        }
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"حدث خطأ أثناء تحديث بيانات المدرب: {str(e)}")


class TrainerAliasRequest(BaseModel):
    alias: str


@app.post("/api/trainers/{trainer_id}/aliases")
async def add_trainer_alias_endpoint(trainer_id: str, req: TrainerAliasRequest):
    """Saves an alternative sheet name (alias) for a trainer to enable future auto-matching."""
    check_storage_write_allowed()
    try:
        updated = await asyncio.to_thread(trainer_manager.add_trainer_alias, trainer_id, req.alias)
        if not updated:
            raise HTTPException(status_code=404, detail="لم يتم العثور على المدرب المطلوب")
        return {"status": "ok", "trainer": updated}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e))


@app.delete("/api/trainers/{trainer_id}")
async def delete_trainer(trainer_id: str):
    check_storage_write_allowed()
    try:
        success = await asyncio.to_thread(trainer_manager.delete_trainer, trainer_id)
        if not success:
            raise HTTPException(status_code=404, detail="ملف المدرب غير موجود")
        return {"message": "تم حذف ملف المدرب بنجاح", "trainer_id": trainer_id}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"حدث خطأ أثناء حذف المدرب: {str(e)}")


@app.get("/api/trainers/signature/{filename}")
async def get_trainer_signature(filename: str):
    sig_path = trainer_manager.get_signature_path(filename)
    if not sig_path:
        raise HTTPException(status_code=404, detail="ملف التوقيع غير موجود")
    media_type = "application/pdf" if sig_path.suffix.lower() == ".pdf" else "image/png"
    return FileResponse(str(sig_path), media_type=media_type)


@app.post("/api/trainers/preview-signature")
async def preview_signature(file: UploadFile = File(...)):
    """
    On-the-fly signature cleanup and auto-trim preview without persisting to a trainer.
    Supports Vector PDF, Transparent PNG, and Opaque JPG/PNG.
    Always returns transparent PNG stream with bounding box dimension headers.
    """
    content = await read_upload_limited(file)
    if len(content) == 0:
        raise HTTPException(status_code=400, detail="الملف فارغ")

    filename = file.filename or "signature.png"
    try:
        sig_info = await asyncio.to_thread(
            trainer_manager.save_processed_signature,
            content, filename_hint=filename, prefix="preview_temp"
        )
        thumb_name = sig_info.get("thumbnail_filename") or sig_info["filename"]
        thumb_path = trainer_manager.get_signature_path(thumb_name)
        if not thumb_path or not thumb_path.exists():
            thumb_path = Path(sig_info["path"])

        with open(thumb_path, "rb") as f:
            thumb_bytes = f.read()

        # Clean up temporary preview files
        try:
            if thumb_path.exists():
                thumb_path.unlink()
            main_path = Path(sig_info["path"])
            if main_path.exists() and main_path != thumb_path:
                main_path.unlink()
        except Exception:
            pass

        return Response(
            content=thumb_bytes,
            media_type="image/png",
            headers={
                "X-Signature-Type": sig_info["signature_type"],
                "X-Is-Vector": str(sig_info.get("is_vector", False)),
                "X-Original-Width": str(sig_info["original_width"]),
                "X-Original-Height": str(sig_info["original_height"]),
                "X-Cleaned-Width": str(sig_info["width"]),
                "X-Cleaned-Height": str(sig_info["height"]),
                "Access-Control-Expose-Headers": "X-Signature-Type, X-Is-Vector, X-Original-Width, X-Original-Height, X-Cleaned-Width, X-Cleaned-Height",
            },
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"فشل معالجة التوقيع: {str(e)}")


# ==========================================
# Prepress PDF Engine Endpoints (Task 2)
# ==========================================

class PreviewRequest(BaseModel):
    template_config: Optional[Dict[str, Any]] = None
    record_data: Optional[Dict[str, Any]] = None
    trainer_id: Optional[str] = None
    show_trim_guide: bool = True
    dpi: int = 150


@app.post("/api/pdf/inspect-boxes")
async def inspect_boxes_endpoint(file: UploadFile = File(...)):
    """
    Inspects prepress boxes (MediaBox, BleedBox, TrimBox, CropBox) of an uploaded base PDF.
    """
    content = await read_upload_limited(file)
    if not content:
        raise HTTPException(status_code=400, detail="الملف فارغ")
    try:
        boxes = await asyncio.to_thread(pdf_engine.inspect_pdf_boxes, content)
        return boxes
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"فشل قراءة أبعاد PDF: {str(e)}")


@app.get("/api/preview-certificate")
async def preview_certificate_get(show_trim_guide: bool = True, dpi: int = 150):
    """
    GET preview endpoint rendering a high-DPI sample certificate with TrimBox guides.
    """
    default_config = {
        "name": "Default_Template",
        "page_setup": {"width_mm": 297.0, "height_mm": 210.0, "bleed_mm": 3.0},
        "fields": [
            {
                "id": "certificate_title",
                "default_text": "شهادة إتمام برنامج تدريبي",
                "x_mm": 40.0, "y_mm": 35.0, "width_mm": 217.0, "height_mm": 20.0,
                "font_family": "Cairo Regular", "font_size": 34.0,
                "color": "#004B87", "horizontal_align": "center", "vertical_align": "middle"
            },
            {
                "id": "trainee_label",
                "default_text": "تُمنح هذه الشهادة تقديراً لاجتياز المتدرب/ـة بنجاح:",
                "x_mm": 40.0, "y_mm": 65.0, "width_mm": 217.0, "height_mm": 12.0,
                "font_family": "Cairo Regular", "font_size": 14.0,
                "color": "#64748B", "horizontal_align": "center", "vertical_align": "middle"
            },
            {
                "id": "trainee_name",
                "default_text": "اسم المتدرب",
                "x_mm": 40.0, "y_mm": 80.0, "width_mm": 217.0, "height_mm": 24.0,
                "font_family": "Cairo Regular", "font_size": 32.0,
                "color": {"c": 0, "m": 0, "y": 0, "k": 100}, "horizontal_align": "center",
                "vertical_align": "middle", "max_shrink_percent": 25.0
            },
            {
                "id": "course_desc",
                "default_text": "في المسار المتقدم للتصميم الطباعي وإدارة بيانات الشهادات فائقة الدقة",
                "x_mm": 40.0, "y_mm": 110.0, "width_mm": 217.0, "height_mm": 14.0,
                "font_family": "Cairo Regular", "font_size": 15.0,
                "color": "#1E293B", "horizontal_align": "center", "vertical_align": "middle"
            },
            {
                "id": "training_date",
                "default_text": "تاريخ الاعتماد: 2026-10-29",
                "x_mm": 35.0, "y_mm": 155.0, "width_mm": 80.0, "height_mm": 12.0,
                "font_family": "Cairo Regular", "font_size": 13.0,
                "color": "#475569", "horizontal_align": "right", "vertical_align": "middle"
            }
        ],
        "signature_frame": {
            "id": "trainer_signature",
            "x_mm": 195.0, "y_mm": 140.0, "width_mm": 70.0, "height_mm": 32.0,
            "baseline_offset_mm": 0.0
        }
    }
    sample_data = {
        "trainee_name": "اسم المتدرب",
        "training_date": "تاريخ الاعتماد: 2026-10-29"
    }
    png_bytes, metrics = await asyncio.to_thread(
        pdf_engine.render_certificate_preview,
        default_config, sample_data, show_trim_guide, dpi, True
    )
    headers = {
        "X-Text-Shrunk": "true" if metrics.get("is_shrunk") else "false",
        "X-Shrink-Percent": str(metrics.get("max_shrink_percent", 0.0)),
        "X-Text-Overflow": "true" if metrics.get("is_overflow") else "false",
        "Access-Control-Expose-Headers": "X-Text-Shrunk, X-Shrink-Percent, X-Text-Overflow",
    }
    return Response(content=png_bytes, media_type="image/png", headers=headers)


@app.post("/api/preview-certificate")
async def preview_certificate_post(req: PreviewRequest):
    """
    POST preview endpoint rendering custom template_config and record_data.
    Returns real prepress shrink and overflow metrics via HTTP response headers.
    """
    try:
        config = req.template_config or {
            "page_setup": {"width_mm": 297.0, "height_mm": 210.0, "bleed_mm": 3.0},
            "fields": [
                {
                    "id": "trainee_name", "default_text": "اسم المتدرب التجريبي",
                    "x_mm": 50.0, "y_mm": 85.0, "width_mm": 197.0, "height_mm": 25.0,
                    "font_family": "Cairo Regular", "font_size": 30.0,
                    "color": "#004B87", "horizontal_align": "center"
                }
            ],
            "signature_frame": {
                "id": "sig", "x_mm": 195.0, "y_mm": 140.0, "width_mm": 70.0, "height_mm": 30.0
            }
        }
        data = dict(req.record_data or {})
        if req.trainer_id and not data.get("trainer_id"):
            data["trainer_id"] = req.trainer_id

        png_bytes, metrics = await asyncio.to_thread(
            pdf_engine.render_certificate_preview,
            config, data, req.show_trim_guide, req.dpi, True
        )
        headers = {
            "X-Text-Shrunk": "true" if metrics.get("is_shrunk") else "false",
            "X-Shrink-Percent": str(metrics.get("max_shrink_percent", 0.0)),
            "X-Text-Overflow": "true" if metrics.get("is_overflow") else "false",
            "Access-Control-Expose-Headers": "X-Text-Shrunk, X-Shrink-Percent, X-Text-Overflow",
        }
        return Response(content=png_bytes, media_type="image/png", headers=headers)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"فشل توليد المعاينة: {str(e)}")


class OverflowCheckRequest(BaseModel):
    template_config: Optional[Dict[str, Any]] = None
    template_id: Optional[str] = None
    records: List[Dict[str, Any]]


@app.post("/api/prepress/check-overflow")
async def check_overflow_endpoint(req: OverflowCheckRequest):
    """
    Fast single-line prepress overflow check across all records in a batch.
    Returns exact overflow_indices, shrunk_indices, and per-record metrics.
    """
    config = req.template_config
    if not config and req.template_id:
        config = template_manager.get_template(req.template_id)
    if not config:
        raise HTTPException(status_code=400, detail="يرجى تحديد إعدادات قالب الشهادة")
    try:
        return await asyncio.to_thread(pdf_engine.check_batch_overflow, config, req.records or [])
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"فشل فحص تجاوز النصوص: {str(e)}")


# ==========================================
# Template Manager Endpoints (Task 3)
# ==========================================

@app.get("/api/templates")
async def get_templates():
    """Returns list of all saved certificate templates."""
    return {"templates": template_manager.load_templates()}


@app.get("/api/templates/{template_id}")
async def get_template(template_id: str):
    """Retrieves single template configuration by ID."""
    tpl = template_manager.get_template(template_id)
    if not tpl:
        raise HTTPException(status_code=404, detail="القالب غير موجود")
    return tpl


@app.post("/api/templates")
async def save_template_endpoint(template: Dict[str, Any]):
    """Creates or updates a certificate template configuration."""
    check_storage_write_allowed()
    try:
        saved = await asyncio.to_thread(template_manager.save_template, template)
        return {"message": "تم حفظ القالب بنجاح", "template": saved}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"فشل حفظ القالب: {str(e)}")


@app.post("/api/templates/{template_id}/duplicate")
async def duplicate_template_endpoint(template_id: str):
    """Clones an existing template with a new ID."""
    check_storage_write_allowed()
    try:
        cloned = await asyncio.to_thread(template_manager.duplicate_template, template_id)
        if not cloned:
            raise HTTPException(status_code=404, detail="القالب غير موجود للنسخ")
        return {"message": "تم نسخ القالب بنجاح", "template": cloned}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"فشل نسخ القالب: {str(e)}")


@app.delete("/api/templates/{template_id}")
async def delete_template_endpoint(template_id: str):
    """Deletes a certificate template."""
    check_storage_write_allowed()
    try:
        success = await asyncio.to_thread(template_manager.delete_template, template_id)
        if not success:
            raise HTTPException(status_code=404, detail="القالب غير موجود")
        return {"message": "تم حذف القالب بنجاح", "template_id": template_id}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"حدث خطأ أثناء حذف القالب: {str(e)}")


@app.post("/api/templates/upload-base")
async def upload_base_pdf(file: UploadFile = File(...)):
    """
    Uploads a real user certificate PDF, extracts TrimBox & BleedBox metadata,
    and generates a high-res preview image for the visual canvas.
    """
    check_storage_write_allowed()
    content = await read_upload_limited(file)
    if not content:
        raise HTTPException(status_code=400, detail="الملف فارغ")
    try:
        info = await asyncio.to_thread(template_manager.save_uploaded_base_pdf, content, file.filename or "certificate_base.pdf")
        return info
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"فشل معالجة ملف PDF الأساسي: {str(e)}")


@app.get("/api/templates/base/{filename}")
async def get_base_pdf(filename: str):
    """Serves uploaded or default base PDF file."""
    p = template_manager.get_base_pdf_path(filename)
    if not p or not p.exists():
        raise HTTPException(status_code=404, detail="ملف PDF غير موجود")
    return FileResponse(str(p), media_type="application/pdf")


@app.get("/api/templates/base-preview/{filename}")
async def get_base_preview(filename: str):
    """Serves high-res PNG preview of base PDF page."""
    p = template_manager.get_base_preview_path(filename)
    if not p or not p.exists():
        raise HTTPException(status_code=404, detail="صورة معاينة PDF غير موجودة")
    return FileResponse(str(p), media_type="image/png")



@app.get("/api/companies")
async def get_companies():
    """Returns unique list of all companies from templates."""
    return {"companies": template_manager.list_companies()}


class GoogleSheetRequest(BaseModel):
    sheet_url: str
    name_col: Optional[str] = ""
    time_col: Optional[str] = ""
    trainer_name: Optional[str] = ""
    filter_date: Optional[str] = None
    target_date_format: Optional[str] = "YYYY-MM-DD"


@app.post("/api/data/google-sheet")
async def fetch_google_sheet_endpoint(req: GoogleSheetRequest):
    """
    Fetches live Google Sheet, strips time portion from Timestamp,
    and returns unique dates and clean records.
    """
    try:
        data = await data_loader.fetch_google_sheet_records(
            sheet_url=req.sheet_url,
            name_col=req.name_col or "",
            time_col=req.time_col or "",
            trainer_name=req.trainer_name or "",
            filter_date=req.filter_date,
            target_date_format=req.target_date_format or "YYYY-MM-DD",
        )
        return data
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/data/parse-file")
async def parse_file_endpoint(
    file: UploadFile = File(...),
    sheet_name: Optional[str] = Form(None),
    name_col: Optional[str] = Form(""),
    date_col: Optional[str] = Form(""),
    custom_col: Optional[str] = Form(""),
    fixed_date: Optional[str] = Form(""),
    trainer_name: Optional[str] = Form(""),
    filter_date: Optional[str] = Form(None),
    target_date_format: Optional[str] = Form("YYYY-MM-DD"),
):
    """
    Parses uploaded Excel (.xlsx, .xls) or CSV file with sheet selection,
    auto-column detection, and text hygiene.
    """
    content = await read_upload_limited(file)
    if not content:
        raise HTTPException(status_code=400, detail="الملف فارغ")
    try:
        data = await asyncio.to_thread(
            data_loader.parse_uploaded_file_records,
            file_bytes=content,
            filename=file.filename or "data.xlsx",
            sheet_name=sheet_name,
            name_col=name_col or "",
            date_col=date_col or "",
            custom_col=custom_col or "",
            fixed_date=fixed_date or "",
            trainer_name=trainer_name or "",
            filter_date=filter_date,
            target_date_format=target_date_format or "YYYY-MM-DD",
        )
        return data
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


# ==========================================
# Excel Template Endpoint
# ==========================================

@app.get("/api/excel-template")
async def download_excel_template():
    """
    Generates and downloads the certified standard Excel template (.xlsx)
    pre-formatted with columns:
      - Trainee_Name | اسم المتدرب
      - Training_Date | تاريخ التدريب
      - Custom_Text | نص إضافي
    """
    try:
        excel_stream = generate_standard_excel_template()
        filename = "CertFlow_Standard_Template.xlsx"
        return StreamingResponse(
            excel_stream,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={
                "Content-Disposition": f'attachment; filename="{filename}"',
                "Access-Control-Expose-Headers": "Content-Disposition"
            }
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"فشل إنشاء قالب الإكسل: {str(e)}")


# ==========================================
# Global Settings & Pending Summary Endpoints
# ==========================================

SETTINGS_FILE = BASE_DIR / "templates_store" / "global_settings.json"


def load_global_settings() -> Dict[str, Any]:
    data: Dict[str, Any] = {
        "drive_folder_url": "",
        "drive_folder_id": "",
        "global_apps_script_url": "",
        "drive_inbox_folders": [],
    }
    if SETTINGS_FILE.exists():
        try:
            with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
                loaded = json.load(f)
                if isinstance(loaded, dict):
                    data.update(loaded)
        except Exception as e:
            logger.warning(f"Failed to read global_settings.json: {e}")
    if not isinstance(data.get("drive_inbox_folders"), list):
        data["drive_inbox_folders"] = []
    return data


def save_global_settings(settings: Dict[str, Any]) -> None:
    with github_sync.store_lock("global_settings", SETTINGS_FILE.parent / ".settings.lock"):
        SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
        with open(SETTINGS_FILE, "w", encoding="utf-8") as f:
            json.dump(settings, f, ensure_ascii=False, indent=2)
        if github_sync.is_configured():
            github_sync.sync_file_push(
                SETTINGS_FILE,
                commit_message="Update global settings (Google Drive & Apps Script)",
                raise_on_error=True,
            )


class GlobalSettingsRequest(BaseModel):
    drive_folder_url: Optional[str] = ""
    drive_folder_id: Optional[str] = ""
    global_apps_script_url: Optional[str] = ""
    drive_inbox_folders: Optional[List[Dict[str, Any]]] = None


@app.get("/api/settings")
async def get_settings_endpoint():
    """Returns stored global settings for Google Drive and Apps Script."""
    return load_global_settings()


@app.post("/api/settings")
async def update_settings_endpoint(req: GlobalSettingsRequest):
    """Updates stored global settings and syncs with GitHub if configured."""
    check_storage_write_allowed()
    current = load_global_settings()
    folder_url = (req.drive_folder_url or "").strip()
    folder_id = (req.drive_folder_id or "").strip()
    if folder_url and not folder_id:
        folder_id = batch_exporter.extract_drive_folder_id(folder_url) or ""
    elif folder_id and not folder_url:
        folder_url = f"https://drive.google.com/drive/folders/{folder_id}"

    current["drive_folder_url"] = folder_url
    current["drive_folder_id"] = folder_id
    current["global_apps_script_url"] = (req.global_apps_script_url or "").strip()

    if req.drive_inbox_folders is not None:
        normalized_folders: List[Dict[str, str]] = []
        seen_ids: set = set()
        for item in req.drive_inbox_folders:
            if not isinstance(item, dict):
                continue
            raw_url = str(item.get("folder_url") or item.get("url") or "").strip()
            raw_fid = str(item.get("folder_id") or "").strip()
            fid = batch_exporter.extract_drive_folder_id(raw_fid or raw_url) or ""
            if not fid or fid in seen_ids:
                continue
            seen_ids.add(fid)
            name = str(item.get("name") or "").strip() or "مجلد وارد"
            normalized_folders.append({
                "id": str(item.get("id") or uuid.uuid4().hex[:10]),
                "name": name,
                "folder_id": fid,
                "folder_url": raw_url if raw_url.startswith("http") else f"https://drive.google.com/drive/folders/{fid}",
            })
        current["drive_inbox_folders"] = normalized_folders

    try:
        await asyncio.to_thread(save_global_settings, current)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"فشل حفظ ومزامنة الإعدادات: {str(e)}")
    return {"status": "success", "settings": current}


# ==========================================
# Google Drive Multi-Folder Inbox Endpoints
# ==========================================

class DriveInboxListRequest(BaseModel):
    folder_id: Optional[str] = None  # None or "ALL" lists all configured inbox folders
    apps_script_url: Optional[str] = None


class DriveInboxParseRequest(BaseModel):
    file_id: str
    filename: Optional[str] = ""
    inbox_folder_id: Optional[str] = ""
    apps_script_url: Optional[str] = None
    sheet_name: Optional[str] = None
    name_col: Optional[str] = ""
    date_col: Optional[str] = ""
    custom_col: Optional[str] = ""
    fixed_date: Optional[str] = ""
    target_date_format: Optional[str] = "MONTH_DAY_YEAR_AUTO"


def _resolve_inbox_script_url(explicit_url: Optional[str] = None) -> str:
    settings = load_global_settings()
    raw_url = (explicit_url or settings.get("global_apps_script_url") or "").strip()
    if not raw_url:
        raise HTTPException(
            status_code=400,
            detail="يرجى ضبط رابط Google Apps Script العام أولاً من إعدادات مجلد Google Drive.",
        )
    try:
        return data_loader.validate_google_url(
            raw_url, allowed_hosts=data_loader.ALLOWED_APPS_SCRIPT_HOSTS
        )
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))


@app.post("/api/drive/inbox/list")
async def drive_inbox_list_endpoint(req: DriveInboxListRequest):
    """Lists Excel/CSV/Google Sheets files from one or all configured Google Drive inbox folders."""
    script_url = _resolve_inbox_script_url(req.apps_script_url)
    settings = load_global_settings()
    configured = settings.get("drive_inbox_folders") or []

    target_folders: List[Dict[str, str]] = []
    req_fid = (req.folder_id or "").strip()
    if req_fid and req_fid.upper() != "ALL":
        extracted = batch_exporter.extract_drive_folder_id(req_fid) or req_fid
        matched = next((f for f in configured if f.get("folder_id") == extracted), None)
        target_folders.append({
            "folder_id": extracted,
            "name": (matched.get("name") if matched else "مجلد وارد"),
        })
    else:
        for f in configured:
            fid = (f.get("folder_id") or "").strip()
            if fid:
                target_folders.append({"folder_id": fid, "name": f.get("name") or "مجلد وارد"})

    if not target_folders:
        return {
            "status": "empty",
            "files": [],
            "folders_checked": [],
            "message": "لا توجد مجلدات وارد مضافة. أضف مجلد وارد من إعدادات Google Drive أولاً.",
        }

    payload = {"action": "list_inbox_files", "folders": target_folders}
    timeout_cfg = httpx.Timeout(35.0, connect=15.0)
    headers = {
        "Content-Type": "application/json",
        "User-Agent": "CertFlow-Studio/1.0",
        "Accept": "application/json, text/plain, */*",
    }
    try:
        async with httpx.AsyncClient(timeout=timeout_cfg, follow_redirects=True, headers=headers) as client:
            res = await client.post(script_url, json=payload)
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="انتهت مهلة الاتصال بـ Google Apps Script أثناء جلب ملفات Drive.")
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"فشل الاتصال بـ Google Apps Script: {e}")

    text = (res.text or "").strip()
    if res.status_code == 200 and (text.lower().startswith("<!doctype html") or "<html" in text.lower()[:100]):
        raise HTTPException(
            status_code=400,
            detail="تطبيق Google Apps Script يتطلب تسجيل الدخول أو لم يُنشر بالنسخة الجديدة (Code.gs v2.0) بصلاحية Anyone.",
        )
    if res.status_code not in (200, 201, 302):
        raise HTTPException(status_code=400, detail=f"رد غير متوقع من Apps Script ({res.status_code}): {text[:150]}")
    try:
        data = res.json()
    except Exception:
        raise HTTPException(status_code=400, detail=f"تعذر قراءة رد Apps Script. تأكد من تحديث ونشر الكود الجديد (Code.gs): {text[:120]}")

    if isinstance(data, dict) and data.get("status") == "error":
        raise HTTPException(status_code=400, detail=data.get("message") or "خطأ أثناء قراءة مجلدات Drive")
    if not isinstance(data, dict) or not isinstance(data.get("files"), list):
        raise HTTPException(
            status_code=400,
            detail="رابط Google Apps Script المنشور ما زال على النسخة القديمة ولا يدعم قراءة مجلدات الوارد. افتح Apps Script واضغط Deploy > Manage deployments > Edit > New version > Deploy.",
        )
    return data


@app.post("/api/drive/inbox/parse")
async def drive_inbox_parse_endpoint(req: DriveInboxParseRequest):
    """Downloads a Drive inbox Excel/CSV/Google Sheet file via Apps Script and parses it with sheet metadata."""
    if not req.file_id or not req.file_id.strip():
        raise HTTPException(status_code=400, detail="معرّف الملف (file_id) مطلوب")
    script_url = _resolve_inbox_script_url(req.apps_script_url)

    payload = {"action": "download_inbox_file", "file_id": req.file_id.strip()}
    timeout_cfg = httpx.Timeout(45.0, connect=15.0)
    headers = {
        "Content-Type": "application/json",
        "User-Agent": "CertFlow-Studio/1.0",
        "Accept": "application/json, text/plain, */*",
    }
    try:
        async with httpx.AsyncClient(timeout=timeout_cfg, follow_redirects=True, headers=headers) as client:
            res = await client.post(script_url, json=payload)
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="انتهت مهلة تنزيل الملف من Google Drive.")
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"فشل تنزيل الملف من Google Drive: {e}")

    text = (res.text or "").strip()
    if res.status_code == 200 and (text.lower().startswith("<!doctype html") or "<html" in text.lower()[:100]):
        raise HTTPException(
            status_code=400,
            detail="تطبيق Google Apps Script يتطلب إعادة النشر بالنسخة الجديدة بصلاحية Anyone.",
        )
    try:
        dl_data = res.json()
    except Exception:
        raise HTTPException(status_code=400, detail=f"تعذر قراءة بيانات الملف من Apps Script: {text[:120]}")

    if not isinstance(dl_data, dict) or dl_data.get("status") == "error":
        raise HTTPException(status_code=400, detail=(dl_data.get("message") if isinstance(dl_data, dict) else "فشل تنزيل الملف"))

    b64 = dl_data.get("content_base64") or ""
    if not b64:
        raise HTTPException(status_code=400, detail="لم يتم إرجاع محتوى الملف من Google Drive")
    try:
        file_bytes = base64.b64decode(b64)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"فشل فك ترميز محتوى الملف: {e}")

    if len(file_bytes) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="حجم الملف يتجاوز الحد الأقصى المسموح به (25 ميجابايت).")

    effective_filename = dl_data.get("filename") or req.filename or "drive_file.xlsx"
    try:
        parsed = await asyncio.to_thread(
            data_loader.parse_uploaded_file_records,
            file_bytes=file_bytes,
            filename=effective_filename,
            sheet_name=req.sheet_name,
            name_col=req.name_col or "",
            date_col=req.date_col or "",
            custom_col=req.custom_col or "",
            fixed_date=req.fixed_date or "",
            target_date_format=req.target_date_format or "MONTH_DAY_YEAR_AUTO",
        )
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"فشل تحليل ملف الإكسل ({effective_filename}): {e}")

    saved_trainers = trainer_manager.list_trainers()
    parsed["sheet_summary"] = data_loader.summarize_sheet_metadata(parsed, saved_trainers)
    parsed["source_file_id"] = req.file_id.strip()
    parsed["source_file_name"] = effective_filename
    parsed["inbox_folder_id"] = (req.inbox_folder_id or "").strip()
    return parsed


# ==========================================
# Batch Export & Apps Script Sync Endpoints
# ==========================================

class BatchExportRequest(BaseModel):
    template_config: Optional[Dict[str, Any]] = None
    template_id: Optional[str] = None
    records: List[Dict[str, Any]]
    export_mode: str = "combined_pdf"  # "combined_pdf" | "individual_pdfs_zip" | "individual_jpegs_zip"
    range_str: Optional[str] = "ALL"
    filename_prefix: Optional[str] = "CertFlow"
    dpi: int = 300
    webhook_url: Optional[str] = None
    apps_script_url: Optional[str] = None
    trainer_id: Optional[str] = None
    sheet_url: Optional[str] = None
    drive_folder_url: Optional[str] = None
    drive_folder_id: Optional[str] = None
    skip_cloud_sync: bool = False
    keep_file_for_sync: bool = False
    date_prefix: bool = False
    custom_date_prefix: Optional[str] = None
    custom_base_name: Optional[str] = None
    archive_to_done: bool = False
    inbox_folder_id: Optional[str] = None
    source_file_id: Optional[str] = None
    source_file_name: Optional[str] = None
    archive_folder_name: Optional[str] = None


class CloudSyncRequest(BaseModel):
    filename: str
    disk_filename: Optional[str] = None
    template_name: str
    updates: List[Dict[str, str]]
    total_records: int = 0
    apps_script_url: Optional[str] = None
    trainer_id: Optional[str] = None
    sheet_url: Optional[str] = None
    drive_folder_url: Optional[str] = None
    drive_folder_id: Optional[str] = None
    archive_to_done: bool = False
    inbox_folder_id: Optional[str] = None
    source_file_id: Optional[str] = None
    source_file_name: Optional[str] = None
    archive_folder_name: Optional[str] = None


class AppsScriptSyncRequest(BaseModel):
    script_url: str
    template_name: str
    updates: List[Dict[str, str]]
    sheet_url: Optional[str] = None


@app.post("/api/trainer/sync-apps-script")
async def sync_apps_script_endpoint(req: AppsScriptSyncRequest):
    """
    Synchronizes generated certificate template names back to Google Apps Script (doPost).
    Expected payload: {"sheet_url": "...", "updates": [{"trainee_name": "...", "template_name": "..."}, ...]}
    """
    try:
        clean_url = data_loader.validate_google_url(
            req.script_url, allowed_hosts=data_loader.ALLOWED_APPS_SCRIPT_HOSTS
        )
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))

    clean_sheet_url = req.sheet_url.strip() if req.sheet_url else ""
    if "script.google.com" in clean_sheet_url or "script.googleusercontent.com" in clean_sheet_url:
        clean_sheet_url = ""

    try:
        payload = {
            "sheet_url": clean_sheet_url,
            "updates": req.updates,
            "template_name": req.template_name,
            "count": len(req.updates),
        }
        timeout_cfg = httpx.Timeout(40.0, connect=15.0)
        headers = {
            "Content-Type": "application/json",
            "User-Agent": "CertFlow-Studio/1.0",
            "Accept": "application/json, text/plain, */*",
        }
        async with httpx.AsyncClient(timeout=timeout_cfg, follow_redirects=True) as client:
            res = await client.post(clean_url, json=payload, headers=headers)

        resp_text = (res.text or "").strip()
        if res.status_code == 200 and (resp_text.lower().startswith("<!doctype html") or "<html" in resp_text.lower()[:100]):
            raise HTTPException(
                status_code=400,
                detail="تطبيق Google Apps Script يتطلب تسجيل الدخول. يرجى إعادة النشر مع ضبط: 'Who has access: Anyone'."
            )

        if res.status_code not in (200, 201, 302):
            raise HTTPException(
                status_code=400,
                detail=f"فشل الاتصال بـ Google Apps Script (رمز {res.status_code}): {resp_text[:150]}"
            )

        updated_count = len(req.updates)
        try:
            res_data = res.json()
            if isinstance(res_data, dict):
                if res_data.get("status") == "error":
                    raise HTTPException(
                        status_code=400,
                        detail=res_data.get("message") or "أرجع تطبيق Google Apps Script رسالة خطأ أثناء التحديث"
                    )
                updated_count = int(res_data.get("updated", res_data.get("updated_count", len(req.updates))))
        except json.JSONDecodeError:
            pass

        return {
            "status": "success",
            "script_status": res.status_code,
            "updated_count": updated_count,
            "message": f"تم تحديث {updated_count} متدرب في Google Sheets بنجاح"
        }
    except HTTPException:
        raise
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="انتهت مهلة استجابة Google Apps Script (تجاوز 40 ثانية أثناء الكتابة)")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"فشل إرسال التحديثات لـ Google Apps Script: {e}")


@app.post("/api/export-batch")
async def export_batch_endpoint(req: BatchExportRequest):
    """
    Executes high-speed prepress batch export for certificates.
    Returns generated PDF or ZIP as a direct browser download.
    Also handles automatic doPost write-back to Google Apps Script.
    """
    try:
        config = req.template_config
        if not config and req.template_id:
            config = template_manager.get_template(req.template_id)
        if not config:
            raise HTTPException(status_code=400, detail="يرجى تحديد إعدادات قالب الشهادة")
        if not req.records:
            raise HTTPException(status_code=400, detail="قائمة سجلات البيانات فارغة")

        # Resolve target Google Apps Script URL and Sheet URL strictly for this trainer
        target_apps_script = req.apps_script_url
        target_sheet_url = req.sheet_url
        target_trainer_id = req.trainer_id or (req.records[0].get("trainer_id") if req.records else None)
        if target_trainer_id:
            t = trainer_manager.get_trainer(target_trainer_id)
            if t:
                if not target_sheet_url and t.get("sheet_url"):
                    target_sheet_url = t["sheet_url"]
                if not target_apps_script:
                    if t.get("script_url"):
                        target_apps_script = t["script_url"]
                    elif t.get("sheet_url") and ("script.google.com" in t["sheet_url"] or "script.googleusercontent.com" in t["sheet_url"]):
                        target_apps_script = t["sheet_url"]

        # Check global settings
        global_settings = load_global_settings()
        if not target_apps_script and global_settings.get("global_apps_script_url"):
            target_apps_script = global_settings["global_apps_script_url"].strip()

        drive_folder_url = req.drive_folder_url or global_settings.get("drive_folder_url")
        drive_folder_id = req.drive_folder_id or global_settings.get("drive_folder_id")

        result = await asyncio.to_thread(
            batch_exporter.execute_batch_export,
            template_config=config,
            records=req.records,
            export_mode=req.export_mode,
            range_str=req.range_str,
            filename_prefix=req.filename_prefix or "CertFlow",
            dpi=req.dpi or 300,
            webhook_url=req.webhook_url,
            apps_script_url=target_apps_script,
            sheet_url=target_sheet_url,
            drive_folder_url=drive_folder_url,
            drive_folder_id=drive_folder_id,
            skip_cloud_sync=req.skip_cloud_sync,
            date_prefix=req.date_prefix,
            custom_date_prefix=req.custom_date_prefix,
            custom_base_name=req.custom_base_name,
            archive_to_done=req.archive_to_done,
            inbox_folder_id=req.inbox_folder_id,
            source_file_id=req.source_file_id,
            source_file_name=req.source_file_name,
            archive_folder_name=req.archive_folder_name,
        )

        file_path = result["file_path"]
        filename = result["filename"]
        disk_filename = result.get("disk_filename") or Path(file_path).name
        media_type = result["media_type"]
        apps_script_synced = "true" if result.get("apps_script_synced") else "false"
        apps_script_updated = str(result.get("apps_script_updated", 0))
        apps_script_skipped = "true" if result.get("apps_script_skipped") else "false"
        apps_script_error = urllib.parse.quote(result.get("apps_script_error") or "")
        drive_saved = "true" if result.get("drive_saved") else "false"
        drive_file_url = urllib.parse.quote(result.get("drive_file_url") or "")
        drive_error = urllib.parse.quote(result.get("drive_error") or "")

        ascii_filename = filename.encode("ascii", "ignore").decode("ascii").strip().replace('"', '')
        if not ascii_filename or ascii_filename.startswith("."):
            ascii_filename = "CertFlow_Export.pdf" if media_type == "application/pdf" else "CertFlow_Export.zip"
        encoded_filename = urllib.parse.quote(filename)
        content_disposition = f"attachment; filename=\"{ascii_filename}\"; filename*=UTF-8''{encoded_filename}"

        cleanup_task = None if req.keep_file_for_sync else BackgroundTask(safe_cleanup_file, file_path)

        return FileResponse(
            path=file_path,
            media_type=media_type,
            background=cleanup_task,
            headers={
                "Content-Disposition": content_disposition,
                "Access-Control-Expose-Headers": "Content-Disposition, X-Disk-Filename, X-Exported-Count, X-Warnings-Count, X-Apps-Script-Synced, X-Apps-Script-Updated, X-Apps-Script-Skipped, X-Apps-Script-Error, X-Drive-Saved, X-Drive-File-Url, X-Drive-Error",
                "X-Disk-Filename": urllib.parse.quote(disk_filename),
                "X-Exported-Count": str(result["exported_count"]),
                "X-Warnings-Count": str(result["warnings_count"]),
                "X-Apps-Script-Synced": apps_script_synced,
                "X-Apps-Script-Updated": apps_script_updated,
                "X-Apps-Script-Skipped": apps_script_skipped,
                "X-Apps-Script-Error": apps_script_error,
                "X-Drive-Saved": drive_saved,
                "X-Drive-File-Url": drive_file_url,
                "X-Drive-Error": drive_error,
            }
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"فشل تصدير الشهادات: {str(e)}")


@app.post("/api/export-batch/cloud-sync")
async def export_batch_cloud_sync_endpoint(req: CloudSyncRequest):
    """
    Second stage of batch export pipeline:
    Receives metadata of an exported file, uploads it to Google Drive (if configured),
    updates Google Sheet via Google Apps Script (doPost), and cleans up the temporary file.
    """
    try:
        if not req.filename:
            raise HTTPException(status_code=400, detail="اسم الملف مطلوب للمزامنة السحابية")

        target_apps_script = req.apps_script_url
        target_sheet_url = req.sheet_url
        target_trainer_id = req.trainer_id

        if target_trainer_id:
            t = trainer_manager.get_trainer(target_trainer_id)
            if t:
                if not target_sheet_url and t.get("sheet_url"):
                    target_sheet_url = t["sheet_url"]
                if not target_apps_script:
                    if t.get("script_url"):
                        target_apps_script = t["script_url"]
                    elif t.get("sheet_url") and ("script.google.com" in t["sheet_url"] or "script.googleusercontent.com" in t["sheet_url"]):
                        target_apps_script = t["sheet_url"]

        global_settings = load_global_settings()
        if not target_apps_script and global_settings.get("global_apps_script_url"):
            target_apps_script = global_settings["global_apps_script_url"].strip()

        drive_folder_url = req.drive_folder_url or global_settings.get("drive_folder_url")
        drive_folder_id = req.drive_folder_id or global_settings.get("drive_folder_id")

        result = await asyncio.to_thread(
            batch_exporter.sync_exported_file_to_cloud,
            filename=req.filename,
            disk_filename=req.disk_filename,
            template_name=req.template_name,
            updates=req.updates,
            total_records=req.total_records,
            apps_script_url=target_apps_script,
            sheet_url=target_sheet_url,
            drive_folder_url=drive_folder_url,
            drive_folder_id=drive_folder_id,
            archive_to_done=req.archive_to_done,
            inbox_folder_id=req.inbox_folder_id,
            source_file_id=req.source_file_id,
            source_file_name=req.source_file_name,
            archive_folder_name=req.archive_folder_name,
        )

        return result
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Cloud sync error: {e}")
        raise HTTPException(status_code=500, detail=f"فشل المزامنة السحابية: {str(e)}")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("app:app", host="127.0.0.1", port=8000, reload=True)

