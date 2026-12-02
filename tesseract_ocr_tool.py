#!/usr/bin/env python3
"""
Tesseract OCR Tool - Hermes Assistant Helper
Script serbaguna untuk ekstraksi teks dari gambar dan dokumen PDF menggunakan Tesseract OCR.

Fitur:
- Mendukung gambar: JPG, PNG, WEBP, TIFF, BMP
- Mendukung PDF (konversi halaman ke gambar via pdftoppm lalu OCR per halaman)
- Pilihan bahasa (default: ind+eng)
- Mode Segmentasi Halaman (PSM):
    3: Fully automatic page segmentation (default umum)
    6: Single uniform block of text (terbaik untuk poster/flyer, tabel, brosur)
    11: Sparse text (teks tersebar)
- Pra-pemrosesan gambar (opsional: grayscale, contrast enhancement, binarization/thresholding)
- Ekspor output ke teks (.txt) atau JSON (.json)

Penggunaan CLI:
    python3 tesseract_ocr_tool.py gambar.jpg
    python3 tesseract_ocr_tool.py poster.png --lang ind --psm 6
    python3 tesseract_ocr_tool.py berkas.pdf --output hasil.txt
    python3 tesseract_ocr_tool.py struk.jpg --preprocess --json

Penggunaan sebagai Modul Python:
    from tesseract_ocr_tool import ocr_image, ocr_pdf
    teks = ocr_image("poster.jpg", lang="ind+eng", psm=6)
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

DEFAULT_LANG = "ind+eng"
DEFAULT_PSM = "6"


def check_tesseract_installed() -> bool:
    return shutil.which("tesseract") is not None


def preprocess_image(image_path: str, output_path: str) -> bool:
    """Meningkatkan kontras dan binarisasi gambar menggunakan PIL (jika tersedia)."""
    try:
        from PIL import Image, ImageEnhance, ImageFilter

        with Image.open(image_path) as img:
            # Ubah ke Grayscale
            gray = img.convert("L")
            # Tingkatkan kontras
            enhancer = ImageEnhance.Contrast(gray)
            enhanced = enhancer.enhance(2.0)
            # Thresholding sederhana (Otsu-like)
            threshold = 140
            binary = enhanced.point(lambda p: 255 if p > threshold else 0)
            binary.save(output_path)
            return True
    except Exception:
        return False


def ocr_image(
    image_path: str,
    lang: str = DEFAULT_LANG,
    psm: str = DEFAULT_PSM,
    preprocess: bool = False,
    timeout: int = 60,
) -> str:
    """Ekstrak teks dari file gambar menggunakan Tesseract OCR."""
    if not check_tesseract_installed():
        raise RuntimeError("Tesseract OCR tidak ditemukan di sistem (PATH). Silakan install 'tesseract-ocr'.")

    path = Path(image_path)
    if not path.is_file():
        raise FileNotFoundError(f"File gambar tidak ditemukan: {image_path}")

    target_file = str(path)
    tmp_file = None

    if preprocess:
        fd, tmp_file = tempfile.mkstemp(prefix="ocr_prep_", suffix=".png")
        os.close(fd)
        if preprocess_image(target_file, tmp_file):
            target_file = tmp_file

    try:
        cmd = ["tesseract", target_file, "stdout", "-l", lang, "--psm", str(psm)]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
        if res.returncode != 0 and not res.stdout.strip():
            err_msg = res.stderr.strip() or f"Tesseract error (exit code {res.returncode})"
            raise RuntimeError(err_msg)
        return res.stdout
    finally:
        if tmp_file and os.path.exists(tmp_file):
            try:
                os.unlink(tmp_file)
            except OSError:
                pass


def ocr_pdf(
    pdf_path: str,
    lang: str = DEFAULT_LANG,
    psm: str = DEFAULT_PSM,
    dpi: int = 300,
    timeout: int = 120,
) -> list[dict]:
    """Ekstrak teks dari PDF pindaian dengan merasterisasi per halaman lalu di-OCR."""
    path = Path(pdf_path)
    if not path.is_file():
        raise FileNotFoundError(f"File PDF tidak ditemukan: {pdf_path}")

    temp_dir = tempfile.mkdtemp(prefix="ocr_pdf_")
    results = []

    try:
        # Gunakan pdftoppm jika ada, atau fallback pymupdf
        if shutil.which("pdftoppm"):
            prefix = os.path.join(temp_dir, "page")
            subprocess.run(
                ["pdftoppm", "-png", "-r", str(dpi), str(path), prefix],
                check=True,
                capture_output=True,
                timeout=timeout,
            )
            page_images = sorted(Path(temp_dir).glob("page-*.png"))
        else:
            # Fallback pymupdf
            import pymupdf
            doc = pymupdf.open(str(path))
            page_images = []
            for i, page in enumerate(doc):
                pix = page.get_pixmap(dpi=dpi)
                p_out = os.path.join(temp_dir, f"page-{i+1:03d}.png")
                pix.save(p_out)
                page_images.append(Path(p_out))

        for idx, img in enumerate(page_images, start=1):
            text = ocr_image(str(img), lang=lang, psm=psm, timeout=timeout)
            results.append({"page": idx, "text": text.strip()})

        return results
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(
        description="Hermes Tesseract OCR Tool - Ekstraksi teks dari gambar dan PDF."
    )
    parser.add_argument("input_file", help="Path file gambar (.jpg, .png, .webp) atau dokumen (.pdf)")
    parser.add_argument("-l", "--lang", default=DEFAULT_LANG, help="Bahasa tesseract (default: ind+eng)")
    parser.add_argument("-p", "--psm", default=DEFAULT_PSM, help="Page segmentation mode (default: 6)")
    parser.add_argument("--preprocess", action="store_true", help="Aktifkan perbaikan kontras gambar")
    parser.add_argument("-o", "--output", help="Simpan hasil ke file teks/json")
    parser.add_argument("--json", action="store_true", help="Output dalam format JSON")

    args = parser.parse_args()

    input_path = Path(args.input_file)
    if not input_path.exists():
        print(f"Error: File '{args.input_file}' tidak ditemukan.", file=sys.stderr)
        sys.exit(1)

    is_pdf = input_path.suffix.lower() == ".pdf"

    try:
        if is_pdf:
            pages = ocr_pdf(str(input_path), lang=args.lang, psm=args.psm)
            if args.json:
                data = json.dumps({"file": str(input_path), "pages": pages}, ensure_ascii=False, indent=2)
            else:
                chunks = []
                for p in pages:
                    chunks.append(f"--- HALAMAN {p['page']} ---\n{p['text']}")
                data = "\n\n".join(chunks)
        else:
            text = ocr_image(str(input_path), lang=args.lang, psm=args.psm, preprocess=args.preprocess)
            if args.json:
                data = json.dumps({"file": str(input_path), "text": text.strip()}, ensure_ascii=False, indent=2)
            else:
                data = text.strip()

        if args.output:
            out_p = Path(args.output)
            out_p.parent.mkdir(parents=True, exist_ok=True)
            out_p.write_text(data, encoding="utf-8")
            print(f"Hasil OCR berhasil disimpan ke: {args.output}")
        else:
            print(data)

    except Exception as e:
        print(f"Gagal melakukan OCR: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
