from io import BytesIO
import openpyxl
from openpyxl.styles import PatternFill, Font, Alignment, Border, Side
from openpyxl.utils import get_column_letter


def generate_standard_excel_template() -> BytesIO:
    """
    Generates the certified standard empty Excel template (.xlsx)
    matching the studio's operational workflow columns:
      - name          (Trainee full name)
      - @seg          (Trainer / Signature name per row — supports multiple trainers in one file)
      - Date          (Training date per row, e.g. 29-12-2026)
      - Program Name  (Program / Course name)
    """
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Sheet1"

    headers = [
        "name",
        "@seg",
        "Date",
        "Program Name",
    ]
    ws.append(headers)

    # Styling definitions (CertFlow Studio Deep Navy #004B87)
    navy_fill = PatternFill(start_color="004B87", end_color="004B87", fill_type="solid")
    header_font = Font(name="Arial", size=11, bold=True, color="FFFFFF")
    align_header = Alignment(horizontal="center", vertical="center", wrap_text=True)
    align_text = Alignment(horizontal="left", vertical="center")
    align_center = Alignment(horizontal="center", vertical="center")

    thin_border_side = Side(border_style="thin", color="CBD5E1")
    cell_border = Border(
        top=thin_border_side,
        bottom=thin_border_side,
        left=thin_border_side,
        right=thin_border_side,
    )

    # Style header row
    ws.row_dimensions[1].height = 30
    for col_num in range(1, len(headers) + 1):
        cell = ws.cell(row=1, column=col_num)
        cell.fill = navy_fill
        cell.font = header_font
        cell.alignment = align_header
        cell.border = cell_border

    # Freeze header row for easy data entry
    ws.freeze_panes = "A2"

    # Pre-format 50 clean empty rows ready for immediate data entry
    data_font = Font(name="Arial", size=10, color="1E293B")
    alt_fill = PatternFill(start_color="F8FAFC", end_color="F8FAFC", fill_type="solid")

    for row_idx in range(2, 52):
        ws.row_dimensions[row_idx].height = 22
        is_alt = (row_idx % 2 == 1)
        for col_idx in range(1, len(headers) + 1):
            cell = ws.cell(row=row_idx, column=col_idx, value=None)
            cell.font = data_font
            cell.border = cell_border
            if col_idx == 3:
                cell.alignment = align_center
                cell.number_format = "@"
            else:
                cell.alignment = align_text
            if is_alt:
                cell.fill = alt_fill

    # Column widths matching the certified workflow layout
    column_widths = [44, 24, 20, 30]
    for i, width in enumerate(column_widths, start=1):
        col_letter = get_column_letter(i)
        ws.column_dimensions[col_letter].width = width

    buffer = BytesIO()
    wb.save(buffer)
    buffer.seek(0)
    return buffer
