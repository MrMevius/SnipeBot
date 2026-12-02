"""The few car details worth showing in a listings table: drive and tow hitch,
plus the body colour a list can be filtered on.

Fuel and transmission say nothing for most searches (every Tesla is electric
and automatic), so the table shows only what tells cars apart. A detail is
shown only when a listing states it: in its title, its drive field, the
variant SnipeBot derived for it, its options or its archived description.

Descriptions also mention a tow hitch the car does not have, so a mention
there counts only when its line does not deny it ("geen trekhaak",
"Anhängerkupplung: --") or make it conditional ("bij montage van een
trekhaak", "trekhaak optioneel").
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping

from snipebot.domain.car_variants import _AWD_TEXT, _RWD_TEXT

AWD = "AWD"
RWD = "RWD"
TOW_HITCH = "Tow hitch"

_VARIANT_DRIVE = {"sr": RWD, "lr_rwd": RWD, "lr_awd": AWD, "performance": AWD}
_TOW_HITCH = re.compile(
    r"trekhaak|tow\s*(?:bar|hitch)|trailer\s*hitch|anh(?:ä|ae|a)ngerkupplung|\bahk\b|attelage|attache[\s-]*remorque",
    re.IGNORECASE,
)
# "geen trekhaak", "ohne AHK", "no tow bar", "sans attelage", "zonder (afneembare) trekhaak".
_DENIED_BEFORE = re.compile(
    r"\b(?:geen|zonder|niet|kein\w*|ohne|no|without|sans|pas d[e'’]?)\s+(?:[\w-]+\s+){0,2}$",
    re.IGNORECASE,
)
# A field without a value: "Anhängerkupplung: --", "Trekhaak: nee".
_EMPTY_VALUE = re.compile(
    r"^\s*[:=]\s*(?:$|-+\s*$|(?:nee|neen|nein|no|non|none|geen|keine?|n\.?v\.?t\.?|nicht vorhanden)\b)",
    re.IGNORECASE,
)
# Fitting it is possible, optional or costs extra; the car does not have it yet.
_CONDITIONAL = re.compile(
    r"\bmontage\b|mogelijk|möglich|optioneel|optional|nachrüst\w*|leverbaar|meerprijs|aufpreis"
    r"|kan\s+(?:\w+\s+){0,3}(?:worden|gemonteerd|geplaatst)|can\s+be\s+fitted",
    re.IGNORECASE,
)

# Body colour buckets; platforms name colours in Dutch, German, English or French.
# Marktplaats and 2dehands only offer "Zilver of Grijs", so grey and silver share one.
_COLORS = (
    ("White", re.compile(r"\b(?:wit|wei(?:ß|ss)|white|blanc)", re.IGNORECASE)),
    ("Black", re.compile(r"\b(?:zwart|schwarz|black|noir)", re.IGNORECASE)),
    ("Grey/silver", re.compile(r"\b(?:grijs|grau|gr[ae]y|gris|zilver|silber|silver|argent)", re.IGNORECASE)),
    ("Red", re.compile(r"\b(?:rood|rot|red|rouge)\b", re.IGNORECASE)),
    ("Blue", re.compile(r"\b(?:blauw|blau|blue|bleu)", re.IGNORECASE)),
    ("Green", re.compile(r"\b(?:groen|grün|gruen|green|vert)", re.IGNORECASE)),
    ("Brown/beige", re.compile(r"\b(?:bruin|braun|brown|beige|brun)", re.IGNORECASE)),
)
OTHER_COLOR = "Other"
# Attribute labels or keys of the body colour on saved pages; the factory name
# ("Fabriekskleur") only when a page has no plain colour.
_COLOR_FIELDS = ("color", "bodycolor", "kleur", "außenfarbe", "aussenfarbe", "farbe", "couleur", "colour")
_FACTORY_COLOR_FIELDS = ("fabriekskleur", "herstellerfarbe")


def color_bucket(value: str | None) -> str | None:
    """The colour group of a platform's colour value; unknown names are "Other"."""
    value = (value or "").strip()
    if not value:
        return None
    for name, pattern in _COLORS:
        if pattern.search(value):
            return name
    return OTHER_COLOR


def body_color(attributes: Mapping[str, str], attribute_groups: Iterable[Mapping] = ()) -> str | None:
    """Body colour from a saved page's attributes, else the listing's own colour field."""
    plain = factory = None
    for group in attribute_groups:
        for attribute in group.get("items", []):
            fields = {str(attribute.get("label", "")).strip().lower(), str(attribute.get("key", "")).strip().lower()}
            value = attribute.get("value")
            if plain is None and fields & set(_COLOR_FIELDS):
                plain = value
            elif factory is None and fields & set(_FACTORY_COLOR_FIELDS):
                factory = value
    return color_bucket(plain) or color_bucket(factory) or color_bucket(attributes.get("color"))


def drive(title: str, attributes: Mapping[str, str]) -> str | None:
    """AWD or RWD when the listing says so; the title wins over the fields."""
    for text in (title, attributes.get("driveTrain", "")):
        if _AWD_TEXT.search(text):
            return AWD
        if _RWD_TEXT.search(text):
            return RWD
    drives = {_VARIANT_DRIVE.get(key) for key in attributes.get("variant", "").split(",") if key}
    return drives.pop() if len(drives) == 1 else None


def description_has_tow_hitch(description: str | None) -> bool:
    """A description line states the car has a tow hitch."""
    for line in (description or "").splitlines():
        if _CONDITIONAL.search(line):
            continue
        for match in _TOW_HITCH.finditer(line):
            if _DENIED_BEFORE.search(line[: match.start()]) or _EMPTY_VALUE.match(line[match.end() :]):
                continue
            return True
    return False


def has_tow_hitch(title: str, attributes: Mapping[str, str], description: str | None = None) -> bool:
    return bool(
        _TOW_HITCH.search(title)
        or _TOW_HITCH.search(attributes.get("options", ""))
        or description_has_tow_hitch(description)
    )


def car_highlights(listings: Iterable[tuple[str, Mapping[str, str], str | None]]) -> list[str]:
    """Highlights of one car from all its listings (title, attributes, description)."""
    listings = list(listings)
    highlights = []
    drives = {drive(title, attributes) for title, attributes, _ in listings} - {None}
    if len(drives) == 1:
        highlights.append(drives.pop())
    if any(has_tow_hitch(*listing) for listing in listings):
        highlights.append(TOW_HITCH)
    return highlights
