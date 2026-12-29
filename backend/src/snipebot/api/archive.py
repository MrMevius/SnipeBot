import json
import urllib.request
from datetime import datetime
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, ValidationError
from sqlalchemy import select
from sqlalchemy.orm import Session

from snipebot.api.deps import (
    RequestIdentity,
    enforce_write_rate_limit,
    get_request_identity,
)
from snipebot.core.config import get_settings
from snipebot.core.metrics import metrics
from snipebot.domain.car_facts import key_facts
from snipebot.domain.listing_highlights import body_color, car_highlights
from snipebot.domain.marketplace_archive import (
    ArchiveStore,
    archive_cars,
    archive_gone_last_day,
    archive_usage,
    build_store,
    car_first_seen_at,
    car_gone_at,
    cover_images,
    delete_archive_item,
    duplicate_items,
    get_archive_image,
    get_archive_item,
    item_searches,
    list_archive_cars,
    refresh_archive_item,
    version_changes,
)
from snipebot.persistence.db import get_db_session
from snipebot.persistence.models import MarketplaceItem, MarketplaceListing, MarketplaceSearch

router = APIRouter(prefix="/archive", tags=["archive"])


def get_archive_store() -> ArchiveStore:
    return build_store(get_settings())


class ArchiveSearchRef(BaseModel):
    id: int
    name: str


class ArchiveItemSummary(BaseModel):
    id: int
    marketplace: str
    item_id: str
    title: str
    url: str
    price: float | None
    price_type: str | None
    status: str
    city: str | None
    cover_image_id: int | None
    thumbnail_url: str | None
    attributes: dict[str, str]
    first_seen_at: datetime
    last_seen_at: datetime
    gone_at: datetime | None
    archived_at: datetime | None
    searches: list[ArchiveSearchRef]


class ArchiveAlsoListed(BaseModel):
    """The same car on another platform."""

    id: int
    marketplace: str
    url: str
    price: float | None
    gone_at: datetime | None


class ArchiveCarSummary(ArchiveItemSummary):
    """A car in the archive: its main listing, with the car's other platforms.

    ``first_seen_at`` is when the car was first found, ``gone_at`` when its
    last listing went (None while one is still online).
    """

    also_listed: list[ArchiveAlsoListed]
    highlights: list[str]


class ArchiveUsageResponse(BaseModel):
    items: int
    images: int
    bytes: int


class ArchiveListResponse(BaseModel):
    items: list[ArchiveCarSummary]
    # Cars matching the request before paging.
    total: int
    page: int
    page_size: int | None
    # Cars whose last listing went in the last 24 hours.
    gone_last_day: int
    usage: ArchiveUsageResponse


class ArchiveImageResponse(BaseModel):
    id: int
    position: int
    first_seen_at: datetime
    removed_at: datetime | None


class ArchivePricePoint(BaseModel):
    price: float
    observed_at: datetime


class ArchiveFieldChange(BaseModel):
    label: str
    before: str | None
    after: str | None


class ArchiveVersionResponse(BaseModel):
    id: int
    fetched_at: datetime
    fields: list[ArchiveFieldChange]
    description_diff: list[str]
    images_added: int
    images_removed: int


class ArchiveDuplicate(BaseModel):
    id: int
    marketplace: str
    title: str
    price: float | None
    status: str
    gone_at: datetime | None


class KeyFactsResponse(BaseModel):
    """The car's main facts, each only when a listing states it."""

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
    seller_type: str | None = None


class ArchiveItemDetail(ArchiveItemSummary):
    postcode: str | None
    license_plate: str | None
    duplicates: list[ArchiveDuplicate]
    category: list[str]
    description_html: str | None
    translation_available: bool
    attribute_groups: list[dict[str, Any]]
    seller: dict[str, Any]
    stats: dict[str, Any]
    highlights: list[str]
    key_facts: KeyFactsResponse
    is_reserved: bool
    images: list[ArchiveImageResponse]
    price_history: list[ArchivePricePoint]
    versions: list[ArchiveVersionResponse]
    next_fetch_at: datetime | None
    fetch_failure_count: int
    last_error_message: str | None


def _summary_fields(
    item: MarketplaceItem, cover_image_id: int | None, searches: list[tuple[int, str]]
) -> dict[str, Any]:
    return {
        "id": item.id,
        "marketplace": item.marketplace,
        "item_id": item.item_id,
        "title": item.title,
        "url": item.url,
        "price": float(item.price) if item.price is not None else None,
        "price_type": item.price_type,
        "status": item.status,
        "city": item.city,
        "cover_image_id": cover_image_id,
        "thumbnail_url": item.thumbnail_url,
        "attributes": json.loads(item.summary_attributes_json or "{}"),
        "first_seen_at": item.first_seen_at,
        "last_seen_at": item.last_seen_at,
        "gone_at": item.gone_at,
        "archived_at": item.archived_at,
        "searches": [ArchiveSearchRef(id=search_id, name=name) for search_id, name in searches],
    }


def _get_owned_item(
    db_session: Session, identity: RequestIdentity, archive_id: int
) -> MarketplaceItem:
    item = get_archive_item(db_session, owner_id=identity.owner_id, archive_id=archive_id)
    if item is None:
        raise HTTPException(status_code=404, detail="Archived listing not found")
    return item


def _key_facts(db_session: Session, item: MarketplaceItem) -> KeyFactsResponse:
    """Key facts from the saved page and the owner's search listings of this item."""
    rows = db_session.scalars(
        select(MarketplaceListing)
        .join(MarketplaceSearch, MarketplaceSearch.id == MarketplaceListing.search_id)
        .where(
            MarketplaceSearch.owner_id == item.owner_id,
            MarketplaceListing.marketplace == item.marketplace,
            MarketplaceListing.item_id == item.item_id,
        )
    ).all()
    # Search results state some facts (range, drive) that the saved summary lacks.
    attributes: dict[str, str] = {}
    for row in rows:
        attributes.update(json.loads(row.attributes_json or "{}"))
    attributes.update(json.loads(item.summary_attributes_json or "{}"))
    groups = json.loads(item.attribute_groups_json or "[]")
    highlights = car_highlights([(item.title, attributes, item.description_text)])
    distances = [row.distance_meters for row in rows if row.distance_meters is not None]
    seller = json.loads(item.seller_json or "{}")
    seller_type = seller.get("sellerType") or next((row.seller_type for row in rows if row.seller_type), None)
    facts = key_facts(
        title=item.title,
        attributes=attributes,
        attribute_groups=groups,
        description=item.description_text,
        highlights=highlights,
        color=body_color(attributes, groups),
        distance_km=round(min(distances) / 1000) if distances else None,
    )
    return KeyFactsResponse(**vars(facts), seller_type=str(seller_type) if seller_type else None)


def _detail_response(
    db_session: Session, identity: RequestIdentity, item: MarketplaceItem
) -> ArchiveItemDetail:
    searches = item_searches(db_session, owner_id=identity.owner_id, item_ids=[item.item_id])
    current_images = [image for image in item.images if image.removed_at is None]
    versions: list[ArchiveVersionResponse] = []
    previous: dict[str, Any] | None = None
    for version in item.versions:
        snapshot = json.loads(version.snapshot_json)
        changes = version_changes(previous, snapshot)
        versions.append(
            ArchiveVersionResponse(
                id=version.id,
                fetched_at=version.fetched_at,
                fields=[ArchiveFieldChange(**change) for change in changes["fields"]],
                description_diff=changes["description_diff"],
                images_added=changes["images_added"],
                images_removed=changes["images_removed"],
            )
        )
        previous = snapshot
    return ArchiveItemDetail(
        **_summary_fields(
            item,
            current_images[0].id if current_images else None,
            searches.get(item.item_id, []),
        ),
        postcode=item.postcode,
        license_plate=item.license_plate,
        duplicates=[
            ArchiveDuplicate(
                id=other.id,
                marketplace=other.marketplace,
                title=other.title,
                price=float(other.price) if other.price is not None else None,
                status=other.status,
                gone_at=other.gone_at,
            )
            for other in duplicate_items(db_session, item)
        ],
        category=json.loads(item.category_json or "[]"),
        description_html=item.description_html,
        translation_available=bool(get_settings().deepl_api_key and (item.description_text or "").strip()),
        attribute_groups=json.loads(item.attribute_groups_json or "[]"),
        seller=json.loads(item.seller_json or "{}"),
        stats=json.loads(item.stats_json or "{}"),
        highlights=json.loads(item.highlights_json or "[]"),
        key_facts=_key_facts(db_session, item),
        is_reserved=item.is_reserved,
        images=[
            ArchiveImageResponse(
                id=image.id,
                position=image.position,
                first_seen_at=image.first_seen_at,
                removed_at=image.removed_at,
            )
            for image in sorted(
                item.images, key=lambda image: (image.removed_at is not None, image.position)
            )
        ],
        price_history=[
            ArchivePricePoint(price=float(point.price), observed_at=point.observed_at)
            for point in item.prices
        ],
        versions=list(reversed(versions)),
        next_fetch_at=item.next_fetch_at,
        fetch_failure_count=item.fetch_failure_count,
        last_error_message=item.last_error_message,
    )


@router.get("", response_model=ArchiveListResponse)
def get_archive(
    q: str | None = Query(default=None, max_length=200),
    search_id: int | None = None,
    status: Literal["archived", "gone", "online", "all"] = "archived",
    marketplace: str | None = Query(default=None, max_length=32),
    sort: Literal["gone", "first_seen", "price", "title", "year", "mileage"] = "gone",
    direction: Literal["asc", "desc"] = "desc",
    page: int = Query(default=1, ge=1),
    page_size: int | None = Query(default=None, ge=1, le=500),
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
) -> ArchiveListResponse:
    """Cars in the archive, by default gone or manually archived."""
    cars = list_archive_cars(
        db_session,
        owner_id=identity.owner_id,
        q=q,
        search_id=search_id,
        status=status,
        marketplace=marketplace,
        sort=sort,
        direction=direction,
    )
    total = len(cars)
    if page_size is not None:
        cars = cars[(page - 1) * page_size : page * page_size]
    covers = cover_images(db_session, [item.id for car in cars for item in car])
    searches = item_searches(
        db_session, owner_id=identity.owner_id, item_ids=[item.item_id for car in cars for item in car]
    )
    usage = archive_usage(db_session, owner_id=identity.owner_id)
    return ArchiveListResponse(
        items=[_car_summary(car, covers, searches) for car in cars],
        total=total,
        page=page if page_size is not None else 1,
        page_size=page_size,
        gone_last_day=archive_gone_last_day(archive_cars(db_session, owner_id=identity.owner_id)),
        usage=ArchiveUsageResponse(items=usage.items, images=usage.images, bytes=usage.bytes),
    )


def _car_summary(
    car: list[MarketplaceItem],
    covers: dict[int, int],
    searches: dict[str, list[tuple[int, str]]],
) -> ArchiveCarSummary:
    main, others = car[0], car[1:]
    car_searches = sorted(
        {ref for item in car for ref in searches.get(item.item_id, [])}, key=lambda ref: (ref[1], ref[0])
    )
    fields = _summary_fields(
        main,
        covers.get(main.id) or next((covers[item.id] for item in others if item.id in covers), None),
        car_searches,
    )
    fields["first_seen_at"] = car_first_seen_at(car)
    fields["gone_at"] = car_gone_at(car)
    return ArchiveCarSummary(
        **fields,
        also_listed=[
            ArchiveAlsoListed(
                id=item.id,
                marketplace=item.marketplace,
                url=item.url,
                price=float(item.price) if item.price is not None else None,
                gone_at=item.gone_at,
            )
            for item in others
        ],
        highlights=car_highlights(
            (item.title, json.loads(item.summary_attributes_json or "{}"), item.description_text)
            for item in car
        ),
    )


@router.get("/images/{image_id}")
def get_image(
    image_id: int,
    db_session: Session = Depends(get_db_session),
    store: ArchiveStore = Depends(get_archive_store),
) -> FileResponse:
    # Plain <img> requests carry no owner header; photos are content-addressed.
    image = get_archive_image(db_session, image_id)
    if image is None:
        raise HTTPException(status_code=404, detail="Image not found")
    try:
        path = store.path(image.file_path)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Image not found") from exc
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Image file missing")
    return FileResponse(
        path,
        media_type="image/jpeg",
        headers={"Cache-Control": "private, max-age=31536000, immutable"},
    )


@router.get("/{archive_id}", response_model=ArchiveItemDetail)
def get_archive_detail(
    archive_id: int,
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
) -> ArchiveItemDetail:
    return _detail_response(
        db_session, identity, _get_owned_item(db_session, identity, archive_id)
    )


class DescriptionTranslation(BaseModel):
    text: str


class DeepLResponse(BaseModel):
    translations: list[DescriptionTranslation]


@router.post("/{archive_id}/translate/{language}", response_model=DescriptionTranslation)
def translate_description(
    archive_id: int,
    language: Literal["nl", "en"],
    request: Request,
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
) -> DescriptionTranslation:
    enforce_write_rate_limit(request, identity)
    item = _get_owned_item(db_session, identity, archive_id)
    description = (item.description_text or "").strip()
    if not description:
        raise HTTPException(status_code=404, detail="No description archived.")
    api_key = get_settings().deepl_api_key
    if not api_key:
        raise HTTPException(status_code=503, detail="Description translation is unavailable.")

    payload = json.dumps(
        {
            "text": [description],
            "target_lang": "NL" if language == "nl" else "EN-GB",
            "preserve_formatting": True,
        },
        ensure_ascii=False,
    ).encode("utf-8")
    if len(payload) > 128 * 1024:
        raise HTTPException(status_code=413, detail="The description is too long to translate.")

    host = "api-free.deepl.com" if api_key.endswith(":fx") else "api.deepl.com"
    upstream = urllib.request.Request(
        f"https://{host}/v2/translate",
        data=payload,
        headers={
            "Authorization": f"DeepL-Auth-Key {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        # The description is now independent of the database session. Release
        # its connection before waiting for the external service.
        db_session.close()
        with urllib.request.urlopen(upstream, timeout=10) as response:
            translations = DeepLResponse.model_validate_json(response.read()).translations
        if translations and translations[0].text.strip():
            return translations[0]
    except (OSError, ValidationError):
        pass
    raise HTTPException(status_code=502, detail="Translation failed. Please try again.")


@router.post("/{archive_id}/refresh", response_model=ArchiveItemDetail)
def refresh_item(
    archive_id: int,
    request: Request,
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
) -> ArchiveItemDetail:
    enforce_write_rate_limit(request, identity)
    item = refresh_archive_item(db_session, _get_owned_item(db_session, identity, archive_id))
    return _detail_response(db_session, identity, item)


@router.delete("/{archive_id}", status_code=204)
def remove_item(
    archive_id: int,
    request: Request,
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
    store: ArchiveStore = Depends(get_archive_store),
) -> Response:
    enforce_write_rate_limit(request, identity)
    metrics.inc("api.archive.delete")
    delete_archive_item(db_session, _get_owned_item(db_session, identity, archive_id), store)
    return Response(status_code=204)
