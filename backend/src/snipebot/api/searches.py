import json
from collections import Counter
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from snipebot.adapters.marketplaces.base import (
    Listing,
    MarketplaceError,
    PlatformAdapter,
    SearchFilters,
)
from snipebot.adapters.marketplaces.platforms import get_adapters, home_location, platform_label
from snipebot.api.deps import (
    RequestIdentity,
    enforce_write_rate_limit,
    get_request_identity,
)
from snipebot.core.metrics import metrics
from snipebot.domain.car_facts import MarketCar, market_position
from snipebot.domain.listing_highlights import AWD, RWD, TOW_HITCH, body_color, car_highlights
from snipebot.domain.marketplace_archive import (
    archive_ids_for,
    get_archive_item,
    item_colors,
    item_descriptions,
    manually_archive_car,
)
from snipebot.domain.marketplace_searches import (
    MergedOption,
    cheapest_listing,
    create_search,
    delete_search,
    earliest_listing,
    get_exclude_keywords,
    get_post_filters,
    get_search,
    get_search_description,
    get_search_filters,
    is_listing_new,
    list_makes,
    list_models,
    list_search_cars,
    list_searches,
    preview_search,
    search_listing_counts,
    search_status,
    trigger_search_check_now,
    update_search,
)
from snipebot.persistence.db import get_db_session
from snipebot.persistence.models import MarketplaceListing, MarketplaceSearch

router = APIRouter(prefix="/searches", tags=["searches"])

SellerType = Literal["all", "private", "business"]
UnknownPolicy = Literal["include", "quiet", "exclude"]
FilterValue = Annotated[int | None, Field(default=None, ge=0, le=100_000_000)]


def get_platform_adapters() -> dict[str, PlatformAdapter]:
    return get_adapters()


class FiltersModel(BaseModel):
    make: str = Field(min_length=1, max_length=100)
    model: str = Field(min_length=1, max_length=100)
    year_min: FilterValue = None
    year_max: FilterValue = None
    price_min: FilterValue = None
    price_max: FilterValue = None
    mileage_min: FilterValue = None
    mileage_max: FilterValue = None
    range_min: FilterValue = None
    battery_min: FilterValue = None
    battery_max: FilterValue = None
    variants: list[str] | None = Field(default=None, max_length=4)

    def to_filters(self) -> SearchFilters:
        return SearchFilters(**self.model_dump())


class PlatformResponse(BaseModel):
    key: str
    label: str


class PlatformListResponse(BaseModel):
    items: list[PlatformResponse]


class OptionResponse(BaseModel):
    label: str
    platforms: list[str]


class OptionListResponse(BaseModel):
    items: list[OptionResponse]
    warnings: list[str]


class SearchPreviewRequest(BaseModel):
    filters: FiltersModel
    platforms: list[str] = Field(min_length=1, max_length=10)
    seller_type: SellerType = "all"
    exclude_keywords: list[str] = Field(default_factory=list, max_length=50)


class ListingSampleResponse(BaseModel):
    item_id: str
    title: str
    url: str
    image_url: str | None
    price: float | None
    price_type: str | None
    city: str | None


class PlatformPreviewResponse(BaseModel):
    marketplace: str
    label: str
    total_count: int | None
    post_filters: list[str]
    sample: list[ListingSampleResponse]
    error: str | None


class SearchPreviewResponse(BaseModel):
    description: list[str]
    platforms: list[PlatformPreviewResponse]


class SearchCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    filters: FiltersModel
    platforms: list[str] = Field(min_length=1, max_length=10)
    exclude_keywords: list[str] = Field(default_factory=list, max_length=50)
    seller_type: SellerType = "all"
    alert_max_price: Decimal | None = Field(default=None, gt=0, max_digits=12, decimal_places=2)
    unknown_policy: UnknownPolicy = "include"


class SearchUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    exclude_keywords: list[str] | None = Field(default=None, max_length=50)
    seller_type: SellerType | None = None
    active: bool | None = None
    # null clears the ceiling (no alerts); omit the field to keep it.
    alert_max_price: Decimal | None = Field(default=None, gt=0, max_digits=12, decimal_places=2)
    filters: FiltersModel | None = None
    platforms: list[str] | None = Field(default=None, min_length=1, max_length=10)
    unknown_policy: UnknownPolicy | None = None


class CheapestListingResponse(BaseModel):
    item_id: str
    marketplace: str
    title: str
    url: str
    price: float
    archive_id: int | None


class SourceResponse(BaseModel):
    marketplace: str
    label: str
    post_filters: list[str]
    baseline_done: bool
    last_checked_at: datetime | None
    next_check_at: datetime | None
    last_status: str
    last_error_message: str | None
    last_total_count: int | None


class SearchResponse(BaseModel):
    id: int
    name: str
    filters: FiltersModel | None
    platforms: list[SourceResponse]
    description: list[str]
    exclude_keywords: list[str]
    seller_type: str
    alert_max_price: float | None
    unknown_policy: str
    active: bool
    baseline_done: bool
    last_checked_at: datetime | None
    next_check_at: datetime | None
    last_status: str
    last_error_message: str | None
    last_total_count: int | None
    listing_count: int
    new_listing_count: int
    new_last_day_count: int
    gone_last_day_count: int
    cheapest: CheapestListingResponse | None
    created_at: datetime


class SearchListResponse(BaseModel):
    items: list[SearchResponse]


class ListingPricePointResponse(BaseModel):
    price: float
    observed_at: datetime


class AlsoListedResponse(BaseModel):
    """The same car on another platform."""

    id: int
    marketplace: str
    item_id: str
    url: str
    current_price: float | None
    city: str | None
    gone_at: datetime | None


class ListingResponse(BaseModel):
    id: int
    marketplace: str
    item_id: str
    title: str
    url: str
    image_url: str | None
    price_type: str | None
    first_price: float | None
    current_price: float | None
    city: str | None
    distance_km: int | None
    seller_type: str | None
    attributes: dict[str, str]
    unverified_filters: list[str]
    is_new: bool
    first_seen_at: datetime
    last_seen_at: datetime
    gone_at: datetime | None
    price_history: list[ListingPricePointResponse]
    archive_id: int | None = None
    also_listed: list[AlsoListedResponse] = []
    # Details that tell cars apart (drive, tow hitch), from all the car's listings.
    highlights: list[str] = []
    # Body colour group ("White", "Grey/silver", ...), when a listing states it.
    color: str | None = None


class ListingFacetsResponse(BaseModel):
    """What the cars of a search offer to filter on, before filtering."""

    colors: list[str]
    drives: list[str]
    tow_hitch: int


class ListingListResponse(BaseModel):
    search_id: int
    items: list[ListingResponse]
    # Cars matching the request before paging.
    total: int
    page: int
    page_size: int | None
    # Name of the place distances are measured from (straight line), if set.
    distance_from: str | None = None
    facets: ListingFacetsResponse | None = None


def _raise_for_marketplace(exc: MarketplaceError) -> None:
    status = 422 if exc.kind in {"invalid_url", "invalid_filter", "unsupported"} else 502
    raise HTTPException(status_code=status, detail=str(exc)) from exc


def _options_response(result: tuple[list[MergedOption], list[str]]) -> OptionListResponse:
    options, warnings = result
    return OptionListResponse(
        items=[OptionResponse(label=option.label, platforms=option.platforms) for option in options],
        warnings=warnings,
    )


def _cheapest_response(
    db_session: Session, search: MarketplaceSearch
) -> CheapestListingResponse | None:
    row = cheapest_listing(db_session, search)
    if row is None or row.current_price is None:
        return None
    archive_ids = archive_ids_for(db_session, owner_id=search.owner_id, item_ids=[row.item_id])
    return CheapestListingResponse(
        item_id=row.item_id,
        marketplace=row.marketplace,
        title=row.title,
        url=row.url,
        price=float(row.current_price),
        archive_id=archive_ids.get(row.item_id),
    )


def _to_response(db_session: Session, search: MarketplaceSearch) -> SearchResponse:
    counts = search_listing_counts(db_session, search)
    status = search_status(search)
    filters = get_search_filters(search)
    return SearchResponse(
        id=search.id,
        name=search.name,
        filters=FiltersModel(**filters.to_dict()) if filters is not None else None,
        platforms=[
            SourceResponse(
                marketplace=source.marketplace,
                label=platform_label(source.marketplace),
                post_filters=get_post_filters(source),
                baseline_done=source.baseline_done,
                last_checked_at=source.last_checked_at,
                next_check_at=source.next_check_at,
                last_status=source.last_status,
                last_error_message=source.last_error_message,
                last_total_count=source.last_total_count,
            )
            for source in search.sources
        ],
        description=get_search_description(search),
        exclude_keywords=get_exclude_keywords(search),
        seller_type=search.seller_type,
        alert_max_price=float(search.alert_max_price)
        if search.alert_max_price is not None
        else None,
        unknown_policy=search.unknown_policy,
        active=search.active,
        baseline_done=status.baseline_done,
        last_checked_at=status.last_checked_at,
        next_check_at=status.next_check_at,
        last_status=status.last_status,
        last_error_message=status.last_error_message,
        last_total_count=status.last_total_count,
        listing_count=counts.visible,
        new_listing_count=counts.new,
        new_last_day_count=counts.new_last_day,
        gone_last_day_count=counts.gone_last_day,
        cheapest=_cheapest_response(db_session, search),
        created_at=search.created_at,
    )


def _sample_response(listing: Listing) -> ListingSampleResponse:
    return ListingSampleResponse(
        item_id=listing.item_id,
        title=listing.title,
        url=listing.url,
        image_url=listing.image_url,
        price=float(listing.price) if listing.price is not None else None,
        price_type=listing.price_type,
        city=listing.city,
    )


def _listing_response(
    row: MarketplaceListing, now: datetime, archive_id: int | None = None
) -> ListingResponse:
    return ListingResponse(
        id=row.id,
        marketplace=row.marketplace,
        item_id=row.item_id,
        title=row.title,
        url=row.url,
        image_url=row.image_url,
        price_type=row.price_type,
        first_price=float(row.first_price) if row.first_price is not None else None,
        current_price=float(row.current_price) if row.current_price is not None else None,
        city=row.city,
        distance_km=round(row.distance_meters / 1000)
        if row.distance_meters is not None
        else None,
        seller_type=row.seller_type,
        attributes=json.loads(row.attributes_json or "{}"),
        unverified_filters=json.loads(row.unverified_filters_json or "[]"),
        is_new=is_listing_new(row, now),
        first_seen_at=row.first_seen_at,
        last_seen_at=row.last_seen_at,
        gone_at=row.gone_at,
        price_history=[
            ListingPricePointResponse(price=float(point.price), observed_at=point.observed_at)
            for point in row.prices
        ],
        archive_id=archive_id,
    )


def _get_owned_search(
    db_session: Session, identity: RequestIdentity, search_id: int
) -> MarketplaceSearch:
    search = get_search(db_session, owner_id=identity.owner_id, search_id=search_id)
    if search is None:
        raise HTTPException(status_code=404, detail="Search not found")
    return search


@router.get("/platforms", response_model=PlatformListResponse)
def get_platforms(
    adapters: dict[str, PlatformAdapter] = Depends(get_platform_adapters),
) -> PlatformListResponse:
    return PlatformListResponse(
        items=[PlatformResponse(key=key, label=adapter.label) for key, adapter in adapters.items()]
    )


@router.get("/makes", response_model=OptionListResponse)
def get_makes(
    adapters: dict[str, PlatformAdapter] = Depends(get_platform_adapters),
) -> OptionListResponse:
    return _options_response(list_makes(adapters))


@router.get("/models", response_model=OptionListResponse)
def get_models(
    make: str = Query(min_length=1, max_length=100),
    adapters: dict[str, PlatformAdapter] = Depends(get_platform_adapters),
) -> OptionListResponse:
    return _options_response(list_models(adapters, make))


@router.post("/preview", response_model=SearchPreviewResponse)
def preview(
    payload: SearchPreviewRequest,
    request: Request,
    identity: RequestIdentity = Depends(get_request_identity),
    adapters: dict[str, PlatformAdapter] = Depends(get_platform_adapters),
) -> SearchPreviewResponse:
    enforce_write_rate_limit(request, identity)
    metrics.inc("api.searches.preview")
    try:
        result = preview_search(
            adapters,
            filters=payload.filters.to_filters(),
            platforms=payload.platforms,
            seller_type=payload.seller_type,
            exclude_keywords=payload.exclude_keywords,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return SearchPreviewResponse(
        description=result.description,
        platforms=[
            PlatformPreviewResponse(
                marketplace=item.marketplace,
                label=platform_label(item.marketplace),
                total_count=item.total_count,
                post_filters=item.post_filters,
                sample=[_sample_response(listing) for listing in item.sample],
                error=item.error,
            )
            for item in result.platforms
        ],
    )


@router.get("", response_model=SearchListResponse)
def get_searches(
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
) -> SearchListResponse:
    searches = list_searches(db_session, owner_id=identity.owner_id)
    return SearchListResponse(items=[_to_response(db_session, item) for item in searches])


@router.post("", response_model=SearchResponse, status_code=201)
def post_search(
    payload: SearchCreateRequest,
    request: Request,
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
    adapters: dict[str, PlatformAdapter] = Depends(get_platform_adapters),
) -> SearchResponse:
    enforce_write_rate_limit(request, identity)
    metrics.inc("api.searches.create")
    try:
        search = create_search(
            db_session,
            adapters,
            owner_id=identity.owner_id,
            name=payload.name,
            filters=payload.filters.to_filters(),
            platforms=payload.platforms,
            exclude_keywords=payload.exclude_keywords,
            seller_type=payload.seller_type,
            alert_max_price=payload.alert_max_price,
            unknown_policy=payload.unknown_policy,
        )
    except MarketplaceError as exc:
        _raise_for_marketplace(exc)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _to_response(db_session, search)


@router.get("/{search_id}", response_model=SearchResponse)
def get_search_detail(
    search_id: int,
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
) -> SearchResponse:
    return _to_response(db_session, _get_owned_search(db_session, identity, search_id))


@router.patch("/{search_id}", response_model=SearchResponse)
def patch_search(
    search_id: int,
    payload: SearchUpdateRequest,
    request: Request,
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
    adapters: dict[str, PlatformAdapter] = Depends(get_platform_adapters),
) -> SearchResponse:
    enforce_write_rate_limit(request, identity)
    search = _get_owned_search(db_session, identity, search_id)
    try:
        search = update_search(
            db_session,
            adapters,
            search,
            name=payload.name,
            exclude_keywords=payload.exclude_keywords,
            seller_type=payload.seller_type,
            active=payload.active,
            filters=payload.filters.to_filters() if payload.filters is not None else None,
            platforms=payload.platforms,
            unknown_policy=payload.unknown_policy,
            **(
                {"alert_max_price": payload.alert_max_price}
                if "alert_max_price" in payload.model_fields_set
                else {}
            ),
        )
    except MarketplaceError as exc:
        db_session.rollback()
        _raise_for_marketplace(exc)
    except ValueError as exc:
        db_session.rollback()
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _to_response(db_session, search)


@router.delete("/{search_id}", status_code=204)
def remove_search(
    search_id: int,
    request: Request,
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
) -> Response:
    enforce_write_rate_limit(request, identity)
    delete_search(db_session, _get_owned_search(db_session, identity, search_id))
    return Response(status_code=204)


@router.post("/{search_id}/check-now", response_model=SearchResponse)
def check_now(
    search_id: int,
    request: Request,
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
) -> SearchResponse:
    enforce_write_rate_limit(request, identity)
    search = trigger_search_check_now(
        db_session, _get_owned_search(db_session, identity, search_id)
    )
    return _to_response(db_session, search)


ListingSort = Literal["title", "price", "year", "mileage", "distance", "first_seen"]


def _number(value: str | None) -> float | None:
    try:
        return float(value) if value else None
    except ValueError:
        return None


def _car_sort_value(car: list[MarketplaceListing], column: ListingSort) -> str | float | None:
    main = car[0]
    if column == "title":
        return main.title.lower()
    if column == "price":
        return float(main.current_price) if main.current_price is not None else None
    if column == "distance":
        return main.distance_meters
    if column == "first_seen":
        first_seen = earliest_listing(car).first_seen_at
        return (first_seen if first_seen.tzinfo else first_seen.replace(tzinfo=UTC)).timestamp()
    key = "constructionYear" if column == "year" else "mileage"
    return _number(json.loads(main.attributes_json or "{}").get(key))


def _sort_cars(
    cars: list[list[MarketplaceListing]], column: ListingSort, direction: str
) -> list[list[MarketplaceListing]]:
    """Sort cars on a column; cars without a value stay at the bottom in both directions."""
    keyed = [(_car_sort_value(car, column), car) for car in cars]
    present = [item for item in keyed if item[0] is not None]
    present.sort(key=lambda item: item[0], reverse=direction == "desc")
    return [car for _, car in present] + [car for value, car in keyed if value is None]


@dataclass
class _CarFacts:
    highlights: list[str]
    color: str | None


def _car_facts(
    car: list[MarketplaceListing], descriptions: dict[str, str], colors: dict[str, str]
) -> _CarFacts:
    attributes = [json.loads(row.attributes_json or "{}") for row in car]
    highlights = car_highlights(
        (row.title, row_attributes, descriptions.get(row.item_id)) for row, row_attributes in zip(car, attributes)
    )
    # The saved page states the colour more often than a platform's search results.
    found = (colors.get(row.item_id) or body_color(row_attributes) for row, row_attributes in zip(car, attributes))
    return _CarFacts(highlights=highlights, color=next((color for color in found if color), None))


def _facets(cars: list[list[MarketplaceListing]], facts: dict[int, _CarFacts]) -> ListingFacetsResponse:
    colors = Counter(facts[car[0].id].color for car in cars if facts[car[0].id].color)
    drives = {drive for car in cars for drive in facts[car[0].id].highlights if drive in (AWD, RWD)}
    return ListingFacetsResponse(
        colors=[color for color, _ in sorted(colors.items(), key=lambda item: (-item[1], item[0]))],
        drives=sorted(drives),
        tow_hitch=sum(TOW_HITCH in facts[car[0].id].highlights for car in cars),
    )


def _in_range(value: float | None, low: int | None, high: int | None) -> bool:
    """A bound excludes cars that do not state the value."""
    if low is None and high is None:
        return True
    return value is not None and (low is None or value >= low) and (high is None or value <= high)


@router.get("/{search_id}/listings", response_model=ListingListResponse)
def get_listings(
    search_id: int,
    include_gone: bool = True,
    sort: ListingSort | None = None,
    direction: Literal["asc", "desc"] = "asc",
    page: int = Query(default=1, ge=1),
    page_size: int | None = Query(default=None, ge=1, le=500),
    color: str | None = None,
    drive: Literal["AWD", "RWD"] | None = None,
    tow_hitch: bool = False,
    year_min: int | None = None,
    year_max: int | None = None,
    mileage_max: int | None = Query(default=None, ge=0),
    max_distance_km: int | None = Query(default=None, ge=0),
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
) -> ListingListResponse:
    """Cars of a search, filtered on what the listings state, all at once or one page at a time."""
    search = _get_owned_search(db_session, identity, search_id)
    now = datetime.now(UTC)
    cars = list_search_cars(db_session, search)
    if not include_gone:
        cars = [car for car in cars if car[0].gone_at is None]
    item_ids = [row.item_id for car in cars for row in car]
    descriptions = item_descriptions(db_session, owner_id=identity.owner_id, item_ids=item_ids)
    colors = item_colors(db_session, owner_id=identity.owner_id, item_ids=item_ids)
    facts = {car[0].id: _car_facts(car, descriptions, colors) for car in cars}
    facets = _facets(cars, facts)
    cars = [
        car
        for car in cars
        if (color is None or facts[car[0].id].color == color)
        and (drive is None or drive in facts[car[0].id].highlights)
        and (not tow_hitch or TOW_HITCH in facts[car[0].id].highlights)
        and _in_range(_car_sort_value(car, "year"), year_min, year_max)
        and _in_range(_car_sort_value(car, "mileage"), None, mileage_max)
        and _in_range(
            car[0].distance_meters / 1000 if car[0].distance_meters is not None else None, None, max_distance_km
        )
    ]
    if sort is not None:
        cars = _sort_cars(cars, sort, direction)
    total = len(cars)
    if page_size is not None:
        cars = cars[(page - 1) * page_size : page * page_size]
    archive_ids = archive_ids_for(
        db_session, owner_id=identity.owner_id, item_ids=[row.item_id for car in cars for row in car]
    )
    home = home_location()
    return ListingListResponse(
        search_id=search.id,
        distance_from=home.name if home is not None else None,
        items=[_car_response(car, now, archive_ids, facts[car[0].id]) for car in cars],
        total=total,
        page=page if page_size is not None else 1,
        page_size=page_size,
        facets=facets,
    )


@router.post("/{search_id}/listings/{listing_id}/archive", status_code=204)
def archive_listing(
    search_id: int,
    listing_id: int,
    request: Request,
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
) -> Response:
    enforce_write_rate_limit(request, identity)
    search = _get_owned_search(db_session, identity, search_id)
    for car in list_search_cars(db_session, search, include_archived=True):
        if any(row.id == listing_id for row in car):
            if manually_archive_car(db_session, owner_id=identity.owner_id, car=car):
                return Response(status_code=204)
            raise HTTPException(status_code=409, detail="This car could not be archived.")
    raise HTTPException(status_code=404, detail="Listing not found.")


class MarketCarResponse(BaseModel):
    listing_id: int
    archive_id: int | None
    marketplace: str
    title: str
    url: str
    price: float | None
    year: int | None
    mileage_km: int | None
    distance_km: int | None


class ComparableResponse(BaseModel):
    """Online cars like this one: same drive and year, mileage within the bounds."""

    drive: str | None
    year: int | None
    mileage_min: int | None
    mileage_max: int | None
    count: int
    median_price: float | None
    cheaper: list[MarketCarResponse]


class MarketPositionResponse(BaseModel):
    search_id: int
    # Whether the car itself is still online in this search.
    online: bool
    price: float | None
    online_count: int
    # Position by price among the online cars (1 = cheapest), when it has a price.
    rank: int | None
    median_price: float | None
    cheapest: MarketCarResponse | None
    comparable: ComparableResponse


def _float(value: Decimal | None) -> float | None:
    return float(value) if value is not None else None


@router.get("/{search_id}/market/{archive_id}", response_model=MarketPositionResponse)
def get_market_position(
    search_id: int,
    archive_id: int,
    identity: RequestIdentity = Depends(get_request_identity),
    db_session: Session = Depends(get_db_session),
) -> MarketPositionResponse:
    """How an archived car's price compares with the online cars of a search."""
    search = _get_owned_search(db_session, identity, search_id)
    item = get_archive_item(db_session, owner_id=identity.owner_id, archive_id=archive_id)
    if item is None:
        raise HTTPException(status_code=404, detail="Archived listing not found")
    every_car = list_search_cars(db_session, search, include_archived=True)
    car = next(
        (
            car
            for car in every_car
            if any(row.marketplace == item.marketplace and row.item_id == item.item_id for row in car)
        ),
        None,
    )
    if car is None:
        raise HTTPException(status_code=404, detail="This car is not part of the search")
    online = [other for other in list_search_cars(db_session, search) if other[0].gone_at is None]
    cars = {other[0].id: other for other in [*online, car]}
    item_ids = [row.item_id for other in cars.values() for row in other]
    descriptions = item_descriptions(db_session, owner_id=identity.owner_id, item_ids=item_ids)
    colors = item_colors(db_session, owner_id=identity.owner_id, item_ids=item_ids)
    archive_ids = archive_ids_for(db_session, owner_id=identity.owner_id, item_ids=item_ids)

    def market_car(group: list[MarketplaceListing]) -> MarketCar:
        drives = [value for value in _car_facts(group, descriptions, colors).highlights if value in (AWD, RWD)]
        year, mileage = _car_sort_value(group, "year"), _car_sort_value(group, "mileage")
        return MarketCar(
            key=group[0].id,
            price=group[0].current_price if group[0].gone_at is None else None,
            year=int(year) if year is not None else None,
            mileage_km=int(mileage) if mileage is not None else None,
            drive=drives[0] if drives else None,
        )

    def response(key: int) -> MarketCarResponse:
        group = cars[key]
        main = group[0]
        facts = market_car(group)
        return MarketCarResponse(
            listing_id=main.id,
            archive_id=next((archive_ids[row.item_id] for row in group if row.item_id in archive_ids), None),
            marketplace=main.marketplace,
            title=main.title,
            url=main.url,
            price=_float(main.current_price),
            year=facts.year,
            mileage_km=facts.mileage_km,
            distance_km=round(main.distance_meters / 1000) if main.distance_meters is not None else None,
        )

    this = market_car(car)
    is_online = car[0].gone_at is None
    if not is_online:
        this.price = item.price
    position = market_position(this, [market_car(other) for other in online])
    return MarketPositionResponse(
        search_id=search.id,
        online=is_online,
        price=_float(this.price),
        online_count=position.online_count,
        rank=position.rank,
        median_price=_float(position.median_price),
        cheapest=response(position.cheapest) if position.cheapest is not None else None,
        comparable=ComparableResponse(
            drive=this.drive,
            year=this.year,
            mileage_min=position.mileage_min,
            mileage_max=position.mileage_max,
            count=position.comparable_count,
            median_price=_float(position.comparable_median),
            cheaper=[response(key) for key in position.cheaper_comparable],
        ),
    )


def _car_response(
    car: list[MarketplaceListing],
    now: datetime,
    archive_ids: dict[str, int],
    facts: _CarFacts,
) -> ListingResponse:
    """The main listing of a car, with the car's other platforms."""
    main, others = car[0], car[1:]
    first = earliest_listing(car)
    response = _listing_response(main, now, archive_ids.get(main.item_id))
    if archive_ids.get(main.item_id) is None:
        response.archive_id = next((archive_ids[row.item_id] for row in others if row.item_id in archive_ids), None)
    response.first_seen_at = first.first_seen_at
    response.is_new = is_listing_new(first, now)
    response.highlights = facts.highlights
    response.color = facts.color
    response.also_listed = [
        AlsoListedResponse(
            id=row.id,
            marketplace=row.marketplace,
            item_id=row.item_id,
            url=row.url,
            current_price=float(row.current_price) if row.current_price is not None else None,
            city=row.city,
            gone_at=row.gone_at,
        )
        for row in others
    ]
    return response
