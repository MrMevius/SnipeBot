"""Key facts of one car and its price position within a search.

Platforms state the same facts under different names and in different
places: the search results (``attributes``), the saved page's attribute
groups (keyed on AutoScout24, Marktplaats and 2dehands, label-only on
ViaBOVAG and Kleinanzeigen) or only in the free text. A fact is shown when
one of them states it; nothing is guessed.
"""

from __future__ import annotations

import re
import statistics
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any

from snipebot.domain.listing_highlights import AWD, RWD, TOW_HITCH

_KW_TO_HP = 1.35962
_HP = re.compile(r"(\d{2,4})\s*(?:pk|ps|hp|cv)\b", re.IGNORECASE)
_KW = re.compile(r"(\d{2,4})\s*kw\b", re.IGNORECASE)
_KM = re.compile(r"\b(\d{1,3}[.,]\d{3}|\d{2,4})\s*km\b", re.IGNORECASE)
_INT = re.compile(r"\d+")
# "SoH 94%", "SOH: 98,3 %", "94% SoH", "batterijconditie 96%", "battery health 95 %".
_SOH_LABEL = r"(?:soh|state\s+of\s+health|batterij\s*(?:conditie|gezondheid|status)|accu\s*conditie|battery\s+health|batteriezustand|akkuzustand)"
_SOH_AFTER = re.compile(_SOH_LABEL + r"[^\d%\n]{0,12}(\d{2,3}(?:[.,]\d)?)\s*%", re.IGNORECASE)
_SOH_BEFORE = re.compile(r"(\d{2,3}(?:[.,]\d)?)\s*%\s*" + _SOH_LABEL, re.IGNORECASE)

_POWER_FIELDS = ("powerinhp", "powerinhorsepower", "enginehorsepower", "powerinkw", "enginepowerkw")
_POWER_LABELS = ("vermogen", "power", "leistung", "puissance")
_RANGE_FIELDS = ("range", "electricrangewithfallback")
_RANGE_LABELS = ("actieradius", "range", "reichweite", "autonomie")
_OWNER_FIELDS = ("totalnumberofowners", "previousowners", "numberofpreviousowners")
_OWNER_LABELS = ("vorige eigenaren", "eigenaren", "fahrzeughalter", "anzahl der fahrzeughalter", "previous owners")


@dataclass
class KeyFacts:
    year: int | None = None
    mileage_km: int | None = None
    drive: str | None = None
    tow_hitch: bool = False
    power_hp: int | None = None
    range_km: int | None = None
    owners: int | None = None
    battery_soh: float | None = None
    color: str | None = None
    country: str | None = None
    distance_km: int | None = None


def _number(value: Any) -> int | None:
    if value is None:
        return None
    match = _INT.search(str(value).replace(".", "").replace(" ", ""))
    return int(match.group()) if match else None


def _fields(attribute_groups: Iterable[Mapping[str, Any]]) -> list[tuple[str, str, str]]:
    """(key, label, value) of every saved-page attribute, key and label lower-case."""
    fields = []
    for group in attribute_groups:
        for item in group.get("items") or []:
            value = item.get("value")
            if value is None or str(value).strip() == "":
                continue
            fields.append(
                (
                    str(item.get("key") or "").strip().lower(),
                    str(item.get("label") or "").strip().lower(),
                    str(value),
                )
            )
    return fields


def _values(
    attributes: Mapping[str, str],
    fields: Sequence[tuple[str, str, str]],
    keys: Sequence[str],
    labels: Sequence[str],
) -> list[str]:
    """Values of the given attribute keys, then of saved-page fields by key or label."""
    found = [str(value) for key, value in attributes.items() if key.lower() in keys and value]
    found += [
        value for key, label, value in fields if key in keys or any(name in label for name in labels)
    ]
    return found


def power_hp(attributes: Mapping[str, str], fields: Sequence[tuple[str, str, str]]) -> int | None:
    for value in _values(attributes, fields, _POWER_FIELDS, _POWER_LABELS):
        if match := _HP.search(value):
            return int(match.group(1))
    for value in _values(attributes, fields, _POWER_FIELDS, _POWER_LABELS):
        if match := _KW.search(value):
            return round(int(match.group(1)) * _KW_TO_HP)
    return None


def range_km(attributes: Mapping[str, str], fields: Sequence[tuple[str, str, str]]) -> int | None:
    for value in _values(attributes, fields, _RANGE_FIELDS, _RANGE_LABELS):
        if match := _KM.search(value):
            km = _number(match.group(1))
            if km is not None and 100 <= km <= 1500:
                return km
    return None


def owners(fields: Sequence[tuple[str, str, str]]) -> int | None:
    for value in _values({}, fields, _OWNER_FIELDS, _OWNER_LABELS):
        count = _number(value)
        if count is not None and count < 20:
            return count
    return None


def battery_soh(texts: Iterable[str | None]) -> float | None:
    """Battery state of health in percent, when a title or description states it."""
    for text in texts:
        for pattern in (_SOH_AFTER, _SOH_BEFORE):
            for match in pattern.finditer(text or ""):
                value = float(match.group(1).replace(",", "."))
                if 50 <= value <= 100:
                    return value
    return None


def key_facts(
    *,
    title: str,
    attributes: Mapping[str, str],
    attribute_groups: Iterable[Mapping[str, Any]],
    description: str | None,
    highlights: Sequence[str],
    color: str | None,
    distance_km: int | None,
) -> KeyFacts:
    fields = _fields(attribute_groups)
    drives = [value for value in highlights if value in (AWD, RWD)]
    return KeyFacts(
        year=_number(attributes.get("constructionYear")),
        mileage_km=_number(attributes.get("mileage")),
        drive=drives[0] if drives else None,
        tow_hitch=TOW_HITCH in highlights,
        power_hp=power_hp(attributes, fields),
        range_km=range_km(attributes, fields),
        owners=owners(fields),
        battery_soh=battery_soh([title, description]),
        color=color,
        country=attributes.get("country") or None,
        distance_km=distance_km,
    )


# --- Price position within a search ------------------------------------------

# Comparable cars: same drive (when known), same year and this much mileage apart.
COMPARABLE_MILEAGE_KM = 25_000
CHEAPER_SHOWN = 3


@dataclass
class MarketCar:
    """One online car of a search, as needed to place a car's price."""

    key: Any
    price: Decimal | None
    year: int | None
    mileage_km: int | None
    drive: str | None


@dataclass
class MarketPosition:
    online_count: int
    rank: int | None
    cheapest: Any | None
    cheapest_price: Decimal | None
    median_price: Decimal | None
    comparable_count: int = 0
    comparable_median: Decimal | None = None
    cheaper_comparable: list[Any] = field(default_factory=list)
    mileage_min: int | None = None
    mileage_max: int | None = None


def _median(prices: list[Decimal]) -> Decimal | None:
    return Decimal(statistics.median(prices)).quantize(Decimal("1")) if prices else None


def is_comparable(car: MarketCar, other: MarketCar) -> bool:
    if car.drive is not None and other.drive != car.drive:
        return False
    if car.year is not None and other.year != car.year:
        return False
    if car.mileage_km is not None:
        if other.mileage_km is None:
            return False
        return abs(other.mileage_km - car.mileage_km) <= COMPARABLE_MILEAGE_KM
    return True


def market_position(car: MarketCar, online: Sequence[MarketCar]) -> MarketPosition:
    """Where ``car``'s price stands among the online cars of its search.

    ``online`` may include ``car`` itself; it never counts as its own
    comparison. Cars without a price only count towards ``online_count``.
    """
    priced = sorted((other for other in online if other.price is not None), key=lambda other: other.price)
    others = [other for other in priced if other.key != car.key]
    rank = None
    if car.price is not None:
        rank = 1 + sum(other.price < car.price for other in others)
    cheapest = priced[0] if priced else None
    position = MarketPosition(
        online_count=len(online),
        rank=rank,
        cheapest=cheapest.key if cheapest is not None else None,
        cheapest_price=cheapest.price if cheapest is not None else None,
        median_price=_median([other.price for other in priced]),
    )
    comparable = [other for other in others if is_comparable(car, other)]
    position.comparable_count = len(comparable)
    position.comparable_median = _median([other.price for other in comparable])
    if car.price is not None:
        position.cheaper_comparable = [other.key for other in comparable if other.price < car.price][:CHEAPER_SHOWN]
    if car.mileage_km is not None:
        position.mileage_min = max(0, car.mileage_km - COMPARABLE_MILEAGE_KM)
        position.mileage_max = car.mileage_km + COMPARABLE_MILEAGE_KM
    return position
