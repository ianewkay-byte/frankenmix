#!/usr/bin/env python3
# 缝合怪 FrankenMix 图标生成（纯 Python 标准库，无第三方依赖）
import os, math, struct, zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

def clamp(v, a=0.0, b=1.0):
    return a if v < a else b if v > b else v

def lerp(a, b, t):
    return a + (b - a) * t

class Canvas:
    def __init__(self, w, h):
        self.w = w; self.h = h
        self.buf = bytearray(w * h * 3)

    def blend(self, x, y, r, g, b, a):
        if x < 0 or y < 0 or x >= self.w or y >= self.h or a <= 0.003:
            return
        i = (y * self.w + x) * 3
        if a >= 0.997:
            self.buf[i] = int(r); self.buf[i+1] = int(g); self.buf[i+2] = int(b)
        else:
            ia = 1.0 - a
            self.buf[i]   = int(self.buf[i]   * ia + r * a)
            self.buf[i+1] = int(self.buf[i+1] * ia + g * a)
            self.buf[i+2] = int(self.buf[i+2] * ia + b * a)

    def png(self, path):
        w, h = self.w, self.h
        raw = bytearray()
        stride = w * 3
        for y in range(h):
            raw.append(0)
            raw += self.buf[y*stride:(y+1)*stride]
        def chunk(t, d):
            return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
        png = b'\x89PNG\r\n\x1a\n'
        png += chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
        png += chunk(b'IDAT', zlib.compress(bytes(raw), 9))
        png += chunk(b'IEND', b'')
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as f:
            f.write(png)

def sd_round_rect(px, py, cx, cy, hw, hh, r):
    qx = abs(px - cx) - hw + r
    qy = abs(py - cy) - hh + r
    ax = qx if qx > 0 else 0.0
    ay = qy if qy > 0 else 0.0
    return math.hypot(ax, ay) + min(max(qx, qy), 0.0) - r

def sd_seg(px, py, ax, ay, bx, by):
    pax = px - ax; pay = py - ay
    bax = bx - ax; bay = by - ay
    d2 = bax * bax + bay * bay
    h = 0.0 if d2 <= 1e-9 else clamp((pax * bax + pay * bay) / d2)
    dx = pax - bax * h; dy = pay - bay * h
    return math.hypot(dx, dy)

def round_rect(cv, cx, cy, hw, hh, rad, col, alpha=1.0, feather=1.0):
    x0 = max(0, int(cx - hw - 2)); x1 = min(cv.w - 1, int(cx + hw + 2))
    y0 = max(0, int(cy - hh - 2)); y1 = min(cv.h - 1, int(cy + hh + 2))
    r, g, b = col
    for y in range(y0, y1 + 1):
        for x in range(x0, x1 + 1):
            sd = sd_round_rect(x + 0.5, y + 0.5, cx, cy, hw, hh, rad)
            cov = clamp(0.5 - sd / feather)
            if cov > 0:
                cv.blend(x, y, r, g, b, cov * alpha)

def segment(cv, ax, ay, bx, by, halfw, col, alpha=1.0, feather=1.0):
    x0 = max(0, int(min(ax, bx) - halfw - 2)); x1 = min(cv.w - 1, int(max(ax, bx) + halfw + 2))
    y0 = max(0, int(min(ay, by) - halfw - 2)); y1 = min(cv.h - 1, int(max(ay, by) + halfw + 2))
    r, g, b = col
    for y in range(y0, y1 + 1):
        for x in range(x0, x1 + 1):
            d = sd_seg(x + 0.5, y + 0.5, ax, ay, bx, by)
            cov = clamp(0.5 + halfw - d)
            if cov > 0:
                cv.blend(x, y, r, g, b, cov * alpha)

CYAN = (34, 224, 255)
MAGENTA = (255, 62, 165)
WHITE = (240, 248, 255)

BAR_H = [0.30, 0.44, 0.58, 0.78, 0.56, 0.40, 0.70, 0.92, 0.66,
         0.98, 0.66, 0.92, 0.70, 0.40, 0.56, 0.78, 0.58, 0.44, 0.30]

def render_icon(S):
    k = S / 1024.0
    cv = Canvas(S, S)
    for y in range(S):
        v = y / S
        for x in range(S):
            u = x / S
            t = clamp(u * 0.35 + v * 0.65)
            r = lerp(17.0, 7.0, t); g = lerp(23.0, 9.0, t); b = lerp(42.0, 16.0, t)
            dx = u - 0.5; dy = v - 0.45
            glow = math.exp(-(dx * dx + dy * dy) * 5.2)
            r += glow * lerp(16.0, 54.0, u)
            g += glow * lerp(46.0, 14.0, u)
            b += glow * lerp(60.0, 46.0, u)
            i = (y * S + x) * 3
            cv.buf[i] = int(clamp(r, 0, 255)); cv.buf[i+1] = int(clamp(g, 0, 255)); cv.buf[i+2] = int(clamp(b, 0, 255))

    n = len(BAR_H)
    xa, xb = 150 * k, 874 * k
    bw = 38 * k
    gap = (xb - xa - n * bw) / (n - 1)
    cy = 512 * k
    maxh = 470 * k
    for i, h in enumerate(BAR_H):
        cx = xa + i * (bw + gap) + bw / 2
        hh = max(bw / 2, h * maxh / 2)
        tt = i / (n - 1)
        col = (lerp(CYAN[0], MAGENTA[0], tt), lerp(CYAN[1], MAGENTA[1], tt), lerp(CYAN[2], MAGENTA[2], tt))
        for gstep in (18, 12, 6):
            round_rect(cv, cx, cy, bw / 2 + gstep * k * 0.5, hh + gstep * k * 0.5, bw / 2 + gstep * k * 0.5, col, alpha=0.05)
        round_rect(cv, cx, cy, bw / 2, hh, bw / 2, col, alpha=1.0)

    y0 = 512 * k
    amp = 34 * k
    xs = 168 * k
    xe = 856 * k
    stepx = 92 * k
    m = 0
    x = xs
    while x + stepx * 0.62 < xe:
        ax = x; ay = y0 + (-amp if m % 2 == 0 else amp) * 0.35
        bx = x + stepx * 0.62; by = y0 + (amp if m % 2 == 0 else -amp) * 0.35
        segment(cv, ax, ay, bx, by, 15 * k, (255, 255, 255), alpha=0.16)
        segment(cv, ax, ay, bx, by, 8 * k, WHITE, alpha=0.97)
        x += stepx
        m += 1
    return cv

def main():
    targets = [
        ('ios/FrankenMix/Assets.xcassets/AppIcon.appiconset/icon-1024.png', 1024),
        ('android/app/src/main/res/mipmap-mdpi/ic_launcher.png', 48),
        ('android/app/src/main/res/mipmap-hdpi/ic_launcher.png', 72),
        ('android/app/src/main/res/mipmap-xhdpi/ic_launcher.png', 96),
        ('android/app/src/main/res/mipmap-xxhdpi/ic_launcher.png', 144),
        ('android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png', 192),
        ('web/icon-512.png', 512),
        ('web/icon-192.png', 192),
        ('web/apple-touch-icon.png', 180),
    ]
    out = os.environ.get('ICON_OUT')
    base = out if out else ROOT
    for rel, s in targets:
        path = os.path.join(base, rel)
        cv = render_icon(s)
        cv.png(path)
        print('wrote', path, os.path.getsize(path))

if __name__ == '__main__':
    main()
