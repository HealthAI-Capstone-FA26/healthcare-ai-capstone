#!/usr/bin/env python3
"""
Dựng bộ ảnh kiểm thử X-quang ngực (>= 20 ca) từ các nguồn CÔNG KHAI, KHÔNG đóng gói ảnh vào repo (giấy phép dữ liệu khác nhau):
  - X-quang ngực thật : NIH ChestX-ray14 (torchxrayvision/tests) + ieee8023/covid-chestxray-dataset (images/, metadata.csv)
  - Không phải ngực    : X-quang tay/cổ tay/cẳng tay (manhph2211/Bone-Fracture-Detection, ảnh MURA) + phim NGHIÊNG + CT lát cắt ngực
  - Không phải X-quang : trang phiếu xét nghiệm, ảnh màu, ảnh xám tự nhiên, nhiễu
Biến thể sinh từ ảnh ngực: xoay 90/180/270/±7/±15/30°, ảnh màu/nhuộm màu, JPEG chất lượng thấp, thu nhỏ, cắt lệch, chữ cháy (PA, tên, ngày).
Cách dùng:  python3 build-xray-corpus.py OUT_DIR      (cần: pillow numpy scikit-image, mạng tới raw.githubusercontent.com)
Kết quả: OUT_DIR/*.png|jpg + OUT_DIR/manifest.json  [{file,label:'chest'|'not_chest',group,note}]
Chạy test:  XRAY_CORPUS_DIR=OUT_DIR npx jest test/wf03-lab-testing/opt-in/xray-corpus.real.spec.ts
"""
import csv, json, os, random, subprocess, sys, io
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageEnhance

OUT = sys.argv[1] if len(sys.argv) > 1 else 'xray-corpus-out'
os.makedirs(OUT, exist_ok=True)
random.seed(11); np.random.seed(11)
GH = 'https://raw.githubusercontent.com'
FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
manifest = []

def fetch(url, dest):
    return subprocess.run(['curl', '-sfL', '-o', dest, url]).returncode == 0

def save(img, name, label, group, note='', quality=None):
    path = os.path.join(OUT, name)
    if name.lower().endswith(('.jpg', '.jpeg')):
        img.convert('RGB').save(path, quality=quality or 92)
    else:
        img.save(path)
    manifest.append({'file': name, 'label': label, 'group': group, 'note': note})

def burn(img, lines, corner='tl'):
    im = img.convert('RGB').copy(); d = ImageDraw.Draw(im)
    f = ImageFont.truetype(FONT, max(18, im.size[0] // 38))
    y = 12 if corner == 'tl' else im.size[1] - 12 - len(lines) * (f.size + 6)
    for t in lines:
        d.text((14, y), t, font=f, fill=(235, 235, 235)); y += f.size + 6
    return im

def tint(img, rgb):
    g = np.array(img.convert('L')).astype(float) / 255
    out = np.stack([g * rgb[0], g * rgb[1], g * rgb[2]], -1) * 255
    return Image.fromarray(np.clip(out, 0, 255).astype('uint8'))

# ── 1) ảnh gốc ──
tmp = os.path.join(OUT, '_src'); os.makedirs(tmp, exist_ok=True)
chest_src = {}
for f in ['00000001_000.png', '00027426_000.png']:
    if fetch(f'{GH}/mlmed/torchxrayvision/master/tests/{f}', f'{tmp}/{f}'): chest_src['NIH_' + f] = f'{tmp}/{f}'
meta = f'{tmp}/metadata.csv'
fetch(f'{GH}/ieee8023/covid-chestxray-dataset/master/metadata.csv', meta)
rows = [r for r in csv.DictReader(open(meta, encoding='utf-8')) if r['folder'] == 'images' and not r['filename'].endswith('.gz')]
def pick(view, mod, n):
    c = [r for r in rows if r['view'] == view and r['modality'] == mod]; random.shuffle(c); return c[:n]
groups = {'PA': pick('PA', 'X-ray', 8), 'AP': pick('AP', 'X-ray', 5), 'APS': pick('AP Supine', 'X-ray', 3), 'LAT': pick('L', 'X-ray', 5), 'CT': pick('Axial', 'CT', 5)}
for g, lst in groups.items():
    for r in lst:
        dest = f"{tmp}/{g}__{r['filename']}"
        if fetch(f"{GH}/ieee8023/covid-chestxray-dataset/master/images/{r['filename']}", dest):
            if g in ('PA', 'AP', 'APS'): chest_src[f'{g}_{r["filename"]}'] = dest
            else:
                im = Image.open(dest)
                if min(im.size) >= 400:
                    save(im.convert('RGB') if im.mode not in ('L', 'RGB') else im, f'{g.lower()}_{r["filename"]}'.replace('.jpeg', '.jpg'), 'not_chest',
                         'lateral_chest' if g == 'LAT' else 'ct_chest', 'phim ngực NGHIÊNG' if g == 'LAT' else 'CT lát cắt ngực (giống phim thẳng nếu không có chữ)')

# X-quang bộ phận khác (tay/cổ tay/cẳng tay — MURA)
for i, f in enumerate(['imgrm/hand_patient10101_image3.png', 'imgrm/after_clahe.png', 'imgrm/bg_subtracted_img.png',
                       'src/mura/segmentator/SOLO_segmentator/images/demo_orig1.jpeg', 'src/mura/segmentator/SOLO_segmentator/images/demo_orig2.jpeg',
                       'src/mura/segmentator/SOLO_segmentator/images/demo_orig3.jpeg', 'src/mura/segmentator/SOLO_segmentator/images/demo_org3.jpeg']):
    dest = f'{tmp}/nc{i}'
    if fetch(f'{GH}/manhph2211/Bone-Fracture-Detection/master/{f}', dest):
        im = Image.open(dest).convert('RGB'); im = im.resize((im.size[0] * 2, im.size[1] * 2))  # nâng lên >= 400px
        save(im, f'hand_{i}.png', 'not_chest', 'other_xray', 'X-quang bàn tay/cổ tay/cẳng tay')
        if i in (0, 3): save(im.rotate(-90, expand=True), f'hand_{i}_rot90.png', 'not_chest', 'other_xray', 'X-quang tay xoay 90°')
        if i == 1: save(burn(im, ['KNEE', 'AP', 'R'], 'tl'), f'hand_{i}_knee_text.png', 'not_chest', 'other_xray_text', 'phim tay có chữ KNEE')

# ── 2) biến thể từ ảnh ngực thật ──
for key, path in chest_src.items():
    im = Image.open(path)
    if min(im.size) < 400: continue
    base = im.convert('L')
    short = key.replace('.', '_')
    save(base, f'chest_{short}__orig.png', 'chest', 'chest_original', 'ảnh gốc')
variants = list(chest_src.items())[:9]
ops = [
    ('rot90', lambda im: im.rotate(-90, expand=True)), ('rot180', lambda im: im.rotate(180)), ('rot270', lambda im: im.rotate(90, expand=True)),
    ('tilt7', lambda im: im.rotate(7, expand=True, fillcolor=0)), ('tilt-15', lambda im: im.rotate(-15, expand=True, fillcolor=0)),
    ('tilt30', lambda im: im.rotate(30, expand=True, fillcolor=0)), ('sepia', lambda im: tint(im, (1, 0.82, 0.6))),
    ('blue', lambda im: tint(im, (0.6, 0.75, 1))), ('lowjpeg', lambda im: im), ('half', lambda im: im.resize((im.size[0] // 2, im.size[1] // 2))),
    ('cropoff', lambda im: im.crop((int(im.size[0] * .08), int(im.size[1] * .05), im.size[0], im.size[1]))),
    ('burn_pa', lambda im: burn(im, ['PA ERECT', 'NGUYEN VAN AN', '15/03/1968'])), ('burn_chest', lambda im: burn(im, ['CHEST', 'AP PORTABLE'], 'bl')),
    ('contrast_low', lambda im: ImageEnhance.Contrast(im.convert('L')).enhance(0.45).convert('RGB')),
    ('rot90_color', lambda im: tint(im, (0.9, 1, 0.85)).rotate(-90, expand=True)), ('rot180_burn', lambda im: burn(im, ['PA', 'CHEST']).rotate(180)),
]
for idx, (key, path) in enumerate(variants):
    im = Image.open(path).convert('L')
    if min(im.size) < 400: continue
    for oi in range(len(ops)):
        if (oi + idx) % 3 != 0 and idx > 1: continue  # các ảnh đầu: đủ mọi biến thể; còn lại: một phần để cân bằng thời gian chạy
        name, fn = ops[oi]
        if name == 'half' and min(im.size) < 1000: continue  # thu nhỏ 50% chỉ có nghĩa với ảnh gốc lớn (ảnh < 400px bị từ chối có chủ đích)
        out = fn(im)
        if name == 'lowjpeg':
            save(out, f'chest_{idx}_{name}.jpg', 'chest', 'chest_variant', name, quality=35)
        else:
            save(out, f'chest_{idx}_{name}.png' if not name.startswith(('sepia', 'blue', 'burn', 'contrast', 'rot90_color', 'rot180_burn')) else f'chest_{idx}_{name}.jpg',
                 'chest', 'chest_variant', name)

# ── 3) không phải X-quang ──
try:
    from skimage import data
    save(Image.fromarray(data.astronaut()).resize((1024, 1024)), 'color_photo.jpg', 'not_chest', 'not_xray', 'ảnh màu tự nhiên')
    save(Image.fromarray(data.camera()).resize((1024, 1024)), 'grey_photo.png', 'not_chest', 'not_xray', 'ảnh xám tự nhiên')
except Exception as e:
    print('skip skimage', e)
noise = (np.random.rand(1000, 1000) * 255).astype('uint8'); save(Image.fromarray(noise), 'noise.png', 'not_chest', 'not_xray', 'nhiễu')
if os.path.exists('../vn-sheet-layout-a-clean.png'):
    save(Image.open('../vn-sheet-layout-a-clean.png').convert('RGB'), 'doc_sheet.png', 'not_chest', 'not_xray', 'trang phiếu xét nghiệm')

json.dump(manifest, open(os.path.join(OUT, 'manifest.json'), 'w'), ensure_ascii=False, indent=1)
import collections
print(len(manifest), dict(collections.Counter((m['label'], m['group']) for m in manifest)))
