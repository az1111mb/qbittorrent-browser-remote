#!/usr/bin/env python3
# Генерирует простые PNG-иконки (синий фон + белая буква "q") без внешних зависимостей.
import zlib, struct, os

def png(width, height, rgba_rows, path):
    def chunk(typ, data):
        c = typ + data
        return struct.pack(">I", len(data)) + c + struct.pack(">I", zlib.crc32(c) & 0xffffffff)
    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)  # 8-bit RGBA
    raw = b""
    for row in rgba_rows:
        raw += b"\x00" + row
    idat = zlib.compress(raw, 9)
    with open(path, "wb") as f:
        f.write(sig + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b""))

def make_icon(size, path):
    # цвета
    bg = (47, 111, 237, 255)   # синий
    fg = (255, 255, 255, 255)  # белый
    rows = []
    # простая "магнитная" метка: белая горизонтальная полоса-подкова по центру
    for y in range(size):
        row = bytearray()
        for x in range(size):
            # нормализованные координаты
            cx, cy = size/2, size/2
            # рисуем толстое кольцо (подкова-магнит) + разрыв снизу
            dx, dy = x - cx, y - cy
            dist = (dx*dx + dy*dy) ** 0.5
            outer = size*0.38
            inner = size*0.20
            on_ring = inner <= dist <= outer
            gap = (y > cy) and (abs(dx) < size*0.14)  # разрыв снизу -> форма магнита
            if on_ring and not gap:
                row += bytes(fg)
            else:
                row += bytes(bg)
        rows.append(bytes(row))
    png(size, size, rows, path)

here = os.path.dirname(os.path.abspath(__file__))
icons = here
os.makedirs(icons, exist_ok=True)
for s in (16, 48, 128):
    make_icon(s, os.path.join(icons, f"icon{s}.png"))
    print("wrote", f"icon{s}.png")
