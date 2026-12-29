from decimal import Decimal

import pytest

from snipebot.domain.car_facts import MarketCar, battery_soh, key_facts, market_position

AUTOSCOUT_GROUPS = [
    {"label": "Basis", "items": [{"key": "mileageInKm", "label": "Kilometerstand", "value": "37.634 km"}]},
    {
        "label": "Techniek",
        "items": [
            {"key": "powerInKw", "label": "Vermogen", "value": "366 kW"},
            {"key": "powerInHp", "label": "Vermogen (pk)", "value": "498 PK"},
            {"key": "electricRangeWithFallback", "label": "Actieradius", "value": "629 km"},
        ],
    },
    {"label": "Historie", "items": [{"key": "previousOwners", "label": "Vorige eigenaren", "value": "1"}]},
]
# ViaBOVAG and Kleinanzeigen pages only label their fields.
VIABOVAG_GROUPS = [
    {"label": "Techniek", "items": [{"key": "", "label": "Vermogen", "value": "208 kW"}]},
    {
        "label": "Verbruik en milieu",
        "items": [{"key": "", "label": "Opgegeven actieradius (gecombineerd)", "value": "1.050 km"}],
    },
]
MARKTPLAATS_GROUPS = [
    {"label": "Historie", "items": [{"key": "totalNumberOfOwners", "label": "Vorige eigenaren", "value": "2"}]},
]


def _facts(attributes=None, groups=(), title="Tesla Model 3", description=None, highlights=()):
    return key_facts(
        title=title,
        attributes=attributes or {},
        attribute_groups=groups,
        description=description,
        highlights=list(highlights),
        color=None,
        distance_km=None,
    )


def test_key_facts_from_autoscout24_page() -> None:
    facts = _facts(
        {"constructionYear": "2024", "mileage": "37634", "country": "BE"},
        AUTOSCOUT_GROUPS,
        highlights=["AWD", "Tow hitch"],
    )
    assert (facts.year, facts.mileage_km, facts.country) == (2024, 37634, "BE")
    assert (facts.drive, facts.tow_hitch) == ("AWD", True)
    assert (facts.power_hp, facts.range_km, facts.owners) == (498, 629, 1)


def test_key_facts_from_labels_and_search_attributes() -> None:
    labelled = _facts({}, VIABOVAG_GROUPS)
    assert labelled.power_hp == 283  # 208 kW
    assert labelled.range_km == 1050
    from_search = _facts({"range": "629 km", "engineHorsepower": "351 pk"}, MARKTPLAATS_GROUPS)
    assert (from_search.range_km, from_search.power_hp, from_search.owners) == (629, 351, 2)
    assert _facts({}, []).power_hp is None


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Tesla Model 3 LR | SOH 94% | BTW", 94.0),
        ("Accu SoH: 98,3 %", 98.3),
        ("Batterie 96% SoH, 1. Hand", 96.0),
        ("Batterijconditie 97 %", 97.0),
        ("Battery health: 95%", 95.0),
        ("Prijs incl. 21% BTW", None),
        ("SoH 12%", None),
    ],
)
def test_battery_soh(text: str, expected: float | None) -> None:
    assert battery_soh([text]) == expected


def _car(key, price, year=2024, mileage=50_000, drive="AWD") -> MarketCar:
    return MarketCar(
        key=key, price=Decimal(price) if price is not None else None, year=year, mileage_km=mileage, drive=drive
    )


def test_market_position_ranks_and_compares() -> None:
    car = _car("me", 35_000, mileage=37_634)
    online = [
        car,
        _car("cheapest", 32_900, mileage=149_000),  # too many kilometres to compare
        _car("cheaper", 34_000, mileage=55_000),
        _car("rwd", 33_000, mileage=40_000, drive="RWD"),
        _car("older", 33_500, year=2023, mileage=40_000),
        _car("dearer", 38_000, mileage=20_000),
        _car("unpriced", None),
    ]

    position = market_position(car, online)

    assert position.online_count == 7
    assert position.rank == 5
    assert (position.cheapest, position.cheapest_price) == ("cheapest", Decimal(32_900))
    assert position.median_price == Decimal(33_750)
    assert position.comparable_count == 2
    assert position.comparable_median == Decimal(36_000)
    assert position.cheaper_comparable == ["cheaper"]
    assert (position.mileage_min, position.mileage_max) == (12_634, 62_634)


def test_market_position_without_known_facts_compares_with_all() -> None:
    car = _car("me", 30_000, year=None, mileage=None, drive=None)
    position = market_position(car, [_car("a", 29_000), _car("b", 31_000, drive="RWD")])
    assert position.rank == 2
    assert position.comparable_count == 2
    assert position.mileage_min is None
