"""Generate original static font fixtures with FontTools (test tooling only)."""
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib.tables.TupleVariation import TupleVariation

out = Path(__file__).parent
glyph_order = [".notdef", "space", "A", "B", "zero"]

def shapes(paths):
    pen = TTGlyphPen(None)
    for path in paths:
        pen.moveTo(path[0])
        for point in path[1:]:
            pen.lineTo(point)
        pen.closePath()
    return pen.glyph()

font = FontBuilder(1000, isTTF=True)
font.setupGlyphOrder(glyph_order)
font.setupCharacterMap({32: "space", 65: "A", 66: "B", 48: "zero"})
font.setupGlyf({
    ".notdef": shapes([]),
    "space": shapes([]),
    "A": shapes([[(60, 0), (220, 720), (380, 720), (540, 0), (420, 0), (300, 570), (180, 0)]]),
    "B": shapes([[(75, 0), (75, 700), (490, 700), (490, 570), (205, 570), (205, 380), (470, 380), (470, 250), (205, 250), (205, 0)]]),
    "zero": shapes([[(90, 0), (90, 700), (510, 700), (510, 0)], [(220, 130), (380, 130), (380, 570), (220, 570)]]),
})
font.setupHorizontalMetrics({name: (600, 0) for name in glyph_order})
font.setupHorizontalHeader(ascent=800, descent=-200)
font.setupNameTable({
    "familyName": "FrilLens Fixture",
    "styleName": "Regular",
    "uniqueFontIdentifier": "FrilLensFixture-Regular",
    "fullName": "FrilLens Fixture Regular",
    "psName": "FrilLensFixture-Regular",
    "licenseDescription": "Original test fixture in the public domain.",
})
font.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
font.setupPost()
font.setupHead(created=3406620153, modified=3406620153)
font.font.recalcTimestamp = False
font.save(out / "fixture.ttf")
font.font.flavor = "woff"
font.save(out / "fixture.woff")
font.setupFvar([("wght", 100, 400, 900, "Weight")], [
    {"location": {"wght": 400}, "stylename": "Regular"},
    {"location": {"wght": 900}, "stylename": "Heavy"},
])
font.setupGvar({
    "A": [TupleVariation({"wght": (0, 1, 1)}, [(0, 0), (0, 0), (20, 0), (45, 0), (20, 0), (0, 0), (0, 0)] + [(0, 0)] * 4)]
})
font.font.flavor = "woff2"
font.save(out / "fixture.woff2")
