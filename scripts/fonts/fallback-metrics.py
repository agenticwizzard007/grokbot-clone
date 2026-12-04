"""Computes the metric overrides of the 'Inter Fallback', 'Inter Fallback Roboto' and
'Instrument Sans Fallback' faces in web/src/styles/base.css.

size-adjust scales the local font so a representative run of app copy has the same
advance width as the web font. The ascent, descent and line-gap overrides then
reproduce the web font's line box (they are applied after size-adjust, hence the
division). Arial, Arimo and Liberation Sans share advance widths, so one set of
values covers all three.

  python3 -m pip install fonttools brotli
  python3 scripts/fonts/fallback-metrics.py <inter-400.ttf dir> <LiberationSans dir> <Roboto woff2 dir>
"""
import os
import sys
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

TEXT = ("What can I help with? Give your Bot a task. Plan my day Research a topic Draft a message "
        "Coordinator Primary Building your agent Continue setup Activity Setup Files Tasks Settings "
        "Review the launch summary before it goes to the whole company. Collect press contacts 0 of 3 essentials defined "
        "The quick brown fox jumps over the lazy dog 1234567890")
INSTRUMENT = 'node_modules/@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2'


def load(path, weight=None):
    font = TTFont(path)
    return instancer.instantiateVariableFont(font, {'wght': weight}) if weight and 'fvar' in font else font


def width(font):
    cmap, hmtx = font.getBestCmap(), font['hmtx']
    return sum(hmtx[cmap[ord(c)]][0] for c in TEXT if ord(c) in cmap) / font['head'].unitsPerEm


def overrides(target, fallback):
    upm, os2 = target['head'].unitsPerEm, target['OS/2']
    typo = os2.fsSelection & 128
    ascent, descent, gap = (os2.sTypoAscender, -os2.sTypoDescender, os2.sTypoLineGap) if typo else (target['hhea'].ascent, -target['hhea'].descent, target['hhea'].lineGap)
    scale = width(target) / width(fallback)
    return (f'size-adjust: {scale * 100:.2f}%; ascent-override: {ascent / upm / scale * 100:.2f}%; '
            f'descent-override: {descent / upm / scale * 100:.2f}%; line-gap-override: {gap / upm / scale * 100:.0f}%;')


def main(inter, liberation, roboto):
    arial = {400: load(os.path.join(liberation, 'LiberationSans-Regular.ttf')), 700: load(os.path.join(liberation, 'LiberationSans-Bold.ttf'))}
    robo = {w: load(os.path.join(roboto, f'roboto-latin-{w}-normal.woff2')) for w in (400, 500, 700)}
    for weight, (a, r) in {400: (400, 400), 500: (400, 500), 600: (700, 700)}.items():
        face = load(os.path.join(inter, f'inter-{weight}.ttf'))
        print(f"Inter Fallback {weight}: {overrides(face, arial[a])}")
        print(f"Inter Fallback Roboto {weight}: {overrides(face, robo[r])}")
    print(f"Instrument Sans Fallback 400: {overrides(load(INSTRUMENT, 400), arial[400])}")
    print(f"Instrument Sans Fallback 600: {overrides(load(INSTRUMENT, 600), arial[700])}")


if __name__ == '__main__':
    main(*sys.argv[1:4])
