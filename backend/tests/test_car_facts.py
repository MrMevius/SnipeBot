import pytest

from snipebot.domain.car_facts import battery_soh, key_facts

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
