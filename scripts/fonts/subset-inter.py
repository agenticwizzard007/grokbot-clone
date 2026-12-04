"""Builds the self-hosted Inter WOFF2 subsets in web/src/assets/fonts.

Source: Inter 4.001 static TTFs (https://github.com/rsms/inter, SIL OFL 1.1,
license in web/public/assets/fonts/inter-LICENSE.txt). Each weight is split
into a Latin file (preloaded, used by almost every screen) and an "ext" file
with every other code point Inter covers (Latin Extended, Cyrillic, Greek,
Vietnamese, symbols). The ext file only downloads when a page shows one of
those characters, so no glyph coverage is lost. All OpenType layout features
are kept, so tabular figures, kerning and contextual alternates still apply.

  python3 -m pip install fonttools brotli
  python3 scripts/fonts/subset-inter.py <dir with inter-400.ttf, inter-500.ttf, inter-600.ttf>

Prints the unicode-range of each ext file for web/src/styles/base.css.
"""
import os
import sys
from fontTools import subset
from fontTools.ttLib import TTFont

# Google Fonts' "latin" range, so the subset matches what browsers expect.
LATIN = "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD"
OUT = os.path.join(os.path.dirname(__file__), '..', '..', 'web', 'src', 'assets', 'fonts')


def parse(text):
    points = set()
    for part in text.split(','):
        value = part[2:]
        if '-' in value:
            low, high = value.split('-')
            points |= set(range(int(low, 16), int(high, 16) + 1))
        else:
            points.add(int(value, 16))
    return points


def ranges(points, exclude, gap=32):
    """Compact unicode-range that never overlaps the Latin file. Small gaps are
    merged when every code point in them is missing from Inter."""
    points = sorted(points)
    merged = [[points[0], points[0]]]
    for point in points[1:]:
        if point - merged[-1][1] <= gap and not any(c in exclude for c in range(merged[-1][1] + 1, point)):
            merged[-1][1] = point
        else:
            merged.append([point, point])
    return ','.join(f'U+{a:04X}' if a == b else f'U+{a:04X}-{b:04X}' for a, b in merged)


def main(source):
    os.makedirs(OUT, exist_ok=True)
    latin_range = parse(LATIN)
    for weight in (400, 500, 600):
        path = os.path.join(source, f'inter-{weight}.ttf')
        cmap = set(TTFont(path).getBestCmap())
        for label, points in (('latin', cmap & latin_range), ('ext', cmap - latin_range)):
            options = subset.Options()
            options.flavor = 'woff2'
            options.layout_features = ['*']
            options.name_IDs = ['*']
            options.name_languages = ['*']
            options.notdef_outline = True
            options.legacy_kern = True
            font = subset.load_font(path, options)
            subsetter = subset.Subsetter(options)
            subsetter.populate(unicodes=points)
            subsetter.subset(font)
            target = os.path.join(OUT, f'inter-{weight}-{label}.woff2')
            subset.save_font(font, target, options)
            print(f'{os.path.relpath(target)}: {os.path.getsize(target)} bytes, {len(points)} code points')
            if label == 'ext':
                print(f'  unicode-range: {ranges(points, latin_range)}')


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'web/public/assets/fonts')
