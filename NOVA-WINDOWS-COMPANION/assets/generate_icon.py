"""Generate multi-size assets/nova_icon.ico for PyInstaller executable and Windows installer."""

from __future__ import annotations

from pathlib import Path


def generate_icon(output_path: Path | None = None) -> Path:
    from PIL import Image, ImageDraw

    target = output_path or (Path(__file__).resolve().parent / "nova_icon.ico")
    target.parent.mkdir(parents=True, exist_ok=True)

    size = 256
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle((12, 12, size - 12, size - 12), radius=52, fill=(15, 23, 42, 255), outline=(56, 189, 248, 255), width=14)
    # Stylized "N" mark
    draw.polygon(
        [
            (72, 184),
            (72, 72),
            (102, 72),
            (154, 146),
            (154, 72),
            (184, 72),
            (184, 184),
            (154, 184),
            (102, 110),
            (102, 184),
        ],
        fill=(248, 250, 252, 255),
    )
    draw.ellipse((178, 178, 236, 236), fill=(16, 185, 129, 255), outline=(15, 23, 42, 255), width=10)

    img.save(target, format="ICO", sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    return target


if __name__ == "__main__":
    out = generate_icon()
    print(f"Generated icon: {out}")
