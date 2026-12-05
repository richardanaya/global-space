#!/usr/bin/env python3
"""Trim transparent PNG vegetation sprites and bleed edge colors into alpha.

This reduces whitespace, improves point-ground alignment, and prevents white
fringes from transparent texel RGB leaking through linear filtering.
"""

from __future__ import annotations

import argparse
import shutil
from pathlib import Path

import numpy as np
from PIL import Image


def alpha_bounds(image: Image.Image, threshold: int) -> tuple[int, int, int, int] | None:
    alpha = image.getchannel("A")
    mask = alpha.point(lambda value: 255 if value > threshold else 0)
    return mask.getbbox()


def trim_image(image: Image.Image, threshold: int, margin: int) -> Image.Image:
    bounds = alpha_bounds(image, threshold)
    if bounds is None:
      return image

    left, top, right, bottom = bounds
    left = max(0, left - margin)
    top = max(0, top - margin)
    right = min(image.width, right + margin)
    bottom = min(image.height, bottom + margin)
    return image.crop((left, top, right, bottom))


def bleed_rgb(image: Image.Image, alpha_threshold: int, iterations: int) -> Image.Image:
    image = image.convert("RGBA")
    arr = np.array(image, dtype=np.uint8)
    rgb = arr[:, :, :3].astype(np.uint16)
    alpha = arr[:, :, 3]
    filled = alpha > alpha_threshold

    for _ in range(iterations):
        next_rgb = rgb.copy()
        next_filled = filled.copy()
        sum_rgb = np.zeros_like(rgb, dtype=np.uint16)
        count = np.zeros(alpha.shape, dtype=np.uint16)

        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                if dx == 0 and dy == 0:
                    continue
                src_y0 = max(0, -dy)
                src_y1 = alpha.shape[0] - max(0, dy)
                src_x0 = max(0, -dx)
                src_x1 = alpha.shape[1] - max(0, dx)
                dst_y0 = max(0, dy)
                dst_y1 = alpha.shape[0] - max(0, -dy)
                dst_x0 = max(0, dx)
                dst_x1 = alpha.shape[1] - max(0, -dx)

                mask = filled[src_y0:src_y1, src_x0:src_x1]
                sum_rgb[dst_y0:dst_y1, dst_x0:dst_x1] += rgb[src_y0:src_y1, src_x0:src_x1] * mask[:, :, None]
                count[dst_y0:dst_y1, dst_x0:dst_x1] += mask

        fillable = (~filled) & (count > 0)
        if not np.any(fillable):
            break
        next_rgb[fillable] = sum_rgb[fillable] // count[fillable, None]
        next_filled[fillable] = True
        rgb = next_rgb
        filled = next_filled

    arr[:, :, :3] = rgb.astype(np.uint8)
    return Image.fromarray(arr, "RGBA")


def process_file(path: Path, backup_dir: Path, threshold: int, margin: int, bleed: int) -> None:
    backup_dir.mkdir(parents=True, exist_ok=True)
    backup = backup_dir / path.name
    if not backup.exists():
        shutil.copy2(path, backup)

    before_size = path.stat().st_size
    image = Image.open(path).convert("RGBA")
    before_dims = image.size
    image = trim_image(image, threshold, margin)
    image = bleed_rgb(image, threshold, bleed)
    image.save(path, optimize=True)
    after_size = path.stat().st_size
    print(f"{path.name}: {before_dims[0]}x{before_dims[1]} -> {image.width}x{image.height}, {before_size} -> {after_size} bytes")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("textures", nargs="?", default="textures", type=Path)
    parser.add_argument("--backup-dir", default="textures/_originals", type=Path)
    parser.add_argument("--threshold", default=8, type=int)
    parser.add_argument("--margin", default=3, type=int)
    parser.add_argument("--bleed", default=10, type=int)
    args = parser.parse_args()

    for path in sorted(args.textures.glob("*.png")):
        process_file(path, args.backup_dir, args.threshold, args.margin, args.bleed)


if __name__ == "__main__":
    main()
