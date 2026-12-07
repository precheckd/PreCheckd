# One-off: draws public/img/share/job.png, the 1200x630 preview card LinkedIn,
# Facebook and others show when a posting's link is shared. Same look as the
# other cards in public/img/share. Re-run only if the design changes:
#   python3 scripts/make-job-share-image.py
from PIL import Image, ImageDraw, ImageFont
W, H = 1200, 630
GREEN = (74, 222, 128)
img = Image.new('RGB', (W, H))
px = img.load()
for y in range(H):
    for x in range(W):
        t = (x / W + y / H) / 2
        px[x, y] = (int(19 - 5 * t), int(46 - 13 * t), int(30 - 6 * t))
d = ImageDraw.Draw(img)
d.rectangle([0, 0, W - 1, H - 1], outline=GREEN, width=10)
F = '/usr/share/fonts/truetype/liberation/LiberationSans-%s.ttf'
def centered(text, y, font, fill, spacing=0):
    if spacing:
        w = sum(d.textlength(c, font=font) for c in text) + spacing * (len(text) - 1)
        x = (W - w) / 2
        for c in text:
            d.text((x, y), c, font=font, fill=fill); x += d.textlength(c, font=font) + spacing
    else:
        d.text(((W - d.textlength(text, font=font)) / 2, y), text, font=font, fill=fill)
centered('PRECHECKD', 120, ImageFont.truetype(F % 'Regular', 38), GREEN, spacing=10)
centered('Verified recruiter.', 195, ImageFont.truetype(F % 'Bold', 84), GREEN)
centered('Clear requirements.', 295, ImageFont.truetype(F % 'Bold', 84), GREEN)
centered('Apply with skills you have already proven', 432, ImageFont.truetype(F % 'Regular', 40), (242, 244, 243))
centered('ID-checked recruiters. Verified candidates. precheckd.com', 500, ImageFont.truetype(F % 'Regular', 30), (170, 190, 185))
img.save('public/img/share/job.png', optimize=True)
print('ok', img.size)
