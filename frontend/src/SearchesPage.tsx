import { FormEvent, MouseEvent, ReactNode, useCallback, useEffect, useRef, useState } from "react";

import {
  ListingFacets,
  ListingFilters,
  ListingSortColumn,
  MarketplaceListing,
  MarketplaceSearch,
  MarketplaceSearchPreview,
  PlatformInfo,
  SearchFilters,
  SearchSource,
  SellerType,
  TaxonomyOption,
  UnknownPolicy,
  archiveMarketplaceListing,
  createMarketplaceSearch,
  deleteMarketplaceSearch,
  fetchMarketplaceListings,
  fetchMarketplaceSearch,
  fetchMarketplaceSearches,
  fetchSearchMakes,
  fetchSearchModels,
  fetchSearchPlatforms,
  patchMarketplaceSearch,
  previewMarketplaceSearch,
  triggerMarketplaceSearchCheckNow,
} from "./api/client";

const SELLER_LABELS: Record<SellerType, string> = {
  all: "All sellers",
  private: "Private only",
  business: "Business only",
};

const euroFormatter = new Intl.NumberFormat("nl-NL", {
  style: "currency",
  currency: "EUR",
  maximumFractionDigits: 0,
});

function formatEuro(value: number | null): string {
  return value === null ? "–" : euroFormatter.format(value);
}

function formatDate(value: string | null): string {
  if (!value) {
    return "never";
  }
  const date = new Date(value.endsWith("Z") || value.includes("+") ? value : `${value}Z`);
  return date.toLocaleString("nl-NL", { dateStyle: "short", timeStyle: "short" });
}

function parseKeywords(value: string): string[] {
  return value
    .split(",")
    .map((keyword) => keyword.trim())
    .filter((keyword) => keyword.length > 0);
}

// Accepts Dutch notation: "45.000", "€ 45.000" or "45000,50".
export function parseEuroAmount(value: string): number | null {
  const cleaned = value.replace(/[€\s.]/g, "").replace(",", ".");
  if (!cleaned) return null;
  const amount = Number(cleaned);
  return Number.isFinite(amount) && amount > 0 ? amount : Number.NaN;
}

function ceilingLabel(value: number | null): string {
  return value === null ? "Alerts off (no price ceiling)" : `Alerts ≤ ${formatEuro(value)}`;
}

const UNKNOWN_POLICY_LABELS: Record<UnknownPolicy, string> = {
  include: "Keep and alert",
  quiet: "Keep, no alerts",
  exclude: "Leave out",
};

// Applies to filters a platform cannot apply itself (e.g. battery capacity on AutoScout24).
function UnknownPolicySelect({
  value,
  onChange,
}: {
  value: UnknownPolicy;
  onChange: (value: UnknownPolicy) => void;
}) {
  return (
    <label title="For filters SnipeBot checks itself, e.g. battery capacity or range on AutoScout24">
      Value not stated
      <select value={value} onChange={(event) => onChange(event.target.value as UnknownPolicy)}>
        {(Object.keys(UNKNOWN_POLICY_LABELS) as UnknownPolicy[]).map((key) => (
          <option key={key} value={key}>
            {UNKNOWN_POLICY_LABELS[key]}
          </option>
        ))}
      </select>
    </label>
  );
}

function CeilingInput({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <label>
      Alert price ceiling (€)
      <input
        type="text"
        inputMode="decimal"
        placeholder="45.000"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

const PLATFORM_COUNTRY: Record<string, string> = {
  marktplaats: "NL",
  "2dehands": "BE",
  viabovag: "NL",
  kleinanzeigen: "DE",
  autotrack: "NL",
};

export function listingCountry(
  listing: Pick<MarketplaceListing, "attributes" | "city" | "marketplace">,
): string | null {
  const stated = listing.attributes.country;
  // Older rows of Scout24 sites carried the country in the city: "Gent (BE)".
  const fromCity = listing.city?.match(/\(([A-Z]{2})\)$/)?.[1];
  return stated ?? fromCity ?? PLATFORM_COUNTRY[listing.marketplace] ?? null;
}

const FLAG_NAMES: Record<string, string> = {
  NL: "Nederland",
  BE: "België",
  DE: "Duitsland",
  FR: "Frankrijk",
  LU: "Luxemburg",
  AT: "Oostenrijk",
  IT: "Italië",
  PL: "Polen",
};

// CSS flags: Windows browsers show emoji flags as two letters.
export function CountryFlag({ code }: { code: string | null }) {
  if (!code) return null;
  const known = code in FLAG_NAMES;
  return (
    <span
      className={known ? `flag flag-${code.toLowerCase()}` : "flag flag-unknown"}
      title={FLAG_NAMES[code] ?? code}
      aria-label={FLAG_NAMES[code] ?? code}
      role="img"
    >
      {known ? null : code}
    </span>
  );
}

// "24-11 13:56"; the year is added for other years.
export function formatShortDate(value: string): string {
  const date = new Date(value.endsWith("Z") || value.includes("+") ? value : `${value}Z`);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  const day = date.toLocaleDateString("nl-NL", {
    day: "2-digit",
    month: "2-digit",
    ...(sameYear ? {} : { year: "numeric" }),
  });
  const time = date.toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
  return `${day} ${time}`;
}

function sourceStatus(source: SearchSource): string {
  if (source.last_status === "pending") return "Waiting";
  if (source.last_status === "ok") return source.baseline_done ? "OK" : "Recording";
  return source.last_status;
}

function sourceTone(source: SearchSource): string {
  return statusTone(source.last_status);
}

function statusTone(status: string): string {
  if (status === "ok") return "ok";
  if (status === "pending") return "pending";
  return "error";
}

function statusLabel(search: MarketplaceSearch): string {
  if (!search.active) return "Paused";
  if (search.last_status === "pending") return "Waiting for first check";
  if (search.last_status === "ok") return search.baseline_done ? "OK" : "Recording listings";
  return `Error: ${search.last_status}`;
}

function numericAttribute(listing: MarketplaceListing, key: string): number | null {
  const value = Number(listing.attributes[key]);
  return listing.attributes[key] && Number.isFinite(value) ? value : null;
}

export type SortState<C extends string> = { column: C; direction: "asc" | "desc" };

export const PAGE_SIZES = [25, 50, 100] as const;
const PAGE_SIZE_KEY = "snipebot.listingsPageSize";
const SORT_KEY = "snipebot.listingsSort";

const LISTING_SORT_LABELS: Record<ListingSortColumn, string> = {
  first_seen: "First seen",
  price: "Price",
  year: "Year",
  mileage: "Mileage",
  distance: "Distance",
  title: "Title",
};

// Sort order, remembered per list across visits.
export function storedSort<C extends string>(key: string, columns: readonly C[], fallback: SortState<C>): SortState<C> {
  try {
    const stored = JSON.parse(window.localStorage.getItem(key) ?? "null");
    if (columns.includes(stored?.column) && (stored.direction === "asc" || stored.direction === "desc")) {
      return { column: stored.column, direction: stored.direction };
    }
  } catch {
    // Ignore a damaged value; the default applies.
  }
  return fallback;
}

export function saveSort<C extends string>(key: string, sort: SortState<C>) {
  window.localStorage.setItem(key, JSON.stringify(sort));
}

const FILTERS_KEY = "snipebot.listingFilters";
const NUMBER_FILTERS = [
  ["yearMin", "Built from", "Built from"],
  ["yearMax", "Built up to", "Built up to"],
  ["mileageMax", "Max mileage (km)", "Max mileage km"],
  ["maxDistanceKm", "Max distance (km)", "Max distance km"],
] as const;
type NumberFilter = (typeof NUMBER_FILTERS)[number][0];

// List filters, remembered per search.
function storedFilters(searchId: number): ListingFilters {
  try {
    const stored = JSON.parse(window.localStorage.getItem(`${FILTERS_KEY}.${searchId}`) ?? "{}");
    return stored && typeof stored === "object" ? (stored as ListingFilters) : {};
  } catch {
    return {};
  }
}

function hasFilters(filters: ListingFilters): boolean {
  return Object.values(filters).some((value) => value !== undefined && value !== false && value !== "");
}

// Filters the cars of a search on what their listings state. Choices apply at once;
// typed numbers after a short pause.
function ListingFilterBar({
  value,
  facets,
  onChange,
}: {
  value: ListingFilters;
  facets: ListingFacets | null;
  onChange: (filters: ListingFilters) => void;
}) {
  const [draft, setDraft] = useState<Record<NumberFilter, string>>(() => numberDraft(value));
  const latest = useRef(value);
  latest.current = value;

  useEffect(() => {
    setDraft(numberDraft(value));
  }, [value]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next: ListingFilters = { ...latest.current };
      for (const [key] of NUMBER_FILTERS) {
        const number = Number(draft[key].replace(/\./g, ""));
        next[key] = draft[key].trim() && Number.isInteger(number) && number >= 0 ? number : undefined;
      }
      if (NUMBER_FILTERS.some(([key]) => next[key] !== latest.current[key])) {
        onChange(next);
      }
    }, 500);
    return () => window.clearTimeout(timer);
  }, [draft, onChange]);

  const colors = facets?.colors ?? [];
  return (
    <div className="listing-filters" role="group" aria-label="Filter listings">
      <select
        aria-label="Colour"
        value={value.color ?? ""}
        onChange={(event) => onChange({ ...value, color: event.target.value || undefined })}
      >
        <option value="">Any colour</option>
        {[...colors, ...(value.color && !colors.includes(value.color) ? [value.color] : [])].map((color) => (
          <option key={color} value={color}>
            {color}
          </option>
        ))}
      </select>
      <select
        aria-label="Drive"
        value={value.drive ?? ""}
        onChange={(event) =>
          onChange({ ...value, drive: (event.target.value || undefined) as ListingFilters["drive"] })
        }
      >
        <option value="">AWD or RWD</option>
        <option value="AWD">AWD</option>
        <option value="RWD">RWD</option>
      </select>
      {NUMBER_FILTERS.map(([key, label, placeholder]) => (
        <input
          key={key}
          type="text"
          inputMode="numeric"
          aria-label={label}
          placeholder={placeholder}
          value={draft[key]}
          onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
        />
      ))}
      <label className="listing-filter-check">
        <input
          type="checkbox"
          checked={value.towHitch ?? false}
          onChange={(event) => onChange({ ...value, towHitch: event.target.checked || undefined })}
        />
        Tow hitch{facets ? ` (${facets.tow_hitch})` : ""}
      </label>
      {hasFilters(value) && (
        <button type="button" className="secondary" onClick={() => onChange({})}>
          Clear filters
        </button>
      )}
    </div>
  );
}

function numberDraft(filters: ListingFilters): Record<NumberFilter, string> {
  return Object.fromEntries(
    NUMBER_FILTERS.map(([key]) => [key, filters[key] === undefined ? "" : String(filters[key])]),
  ) as Record<NumberFilter, string>;
}

// Column headers are hidden on a phone; this select sorts the list there.
export function SortSelect<C extends string>({
  value,
  labels,
  onChange,
}: {
  value: SortState<C>;
  labels: Record<C, string>;
  onChange: (sort: SortState<C>) => void;
}) {
  return (
    <label className="listings-sort-select">
      Sort
      <select
        value={`${value.column}:${value.direction}`}
        onChange={(event) => {
          const [column, direction] = event.target.value.split(":");
          onChange({ column: column as C, direction: direction as "asc" | "desc" });
        }}
      >
        {(Object.keys(labels) as C[]).flatMap((column) =>
          (["desc", "asc"] as const).map((direction) => (
            <option key={`${column}:${direction}`} value={`${column}:${direction}`}>
              {labels[column]} {direction === "asc" ? "↑" : "↓"}
            </option>
          )),
        )}
      </select>
    </label>
  );
}

// Cars per page, remembered per list; null shows all at once.
export function storedPageSize(key: string): number | null {
  const stored = window.localStorage.getItem(key);
  if (stored === "all") return null;
  const value = Number(stored);
  return PAGE_SIZES.includes(value as (typeof PAGE_SIZES)[number]) ? value : PAGE_SIZES[0];
}

function SellerSelect({
  value,
  onChange,
}: {
  value: SellerType;
  onChange: (value: SellerType) => void;
}) {
  return (
    <label>
      Seller
      <select value={value} onChange={(event) => onChange(event.target.value as SellerType)}>
        {(Object.keys(SELLER_LABELS) as SellerType[]).map((key) => (
          <option key={key} value={key}>
            {SELLER_LABELS[key]}
          </option>
        ))}
      </select>
    </label>
  );
}

const FILTER_LABELS: Record<string, string> = {
  year: "year",
  price: "price",
  mileage: "mileage",
  range: "range",
  battery: "battery capacity",
  variant: "variant",
};

// Mirrors snipebot.domain.car_variants: only the Tesla Model 3 from 2024 on.
const VARIANT_OPTIONS: { key: string; label: string }[] = [
  { key: "sr", label: "Standard Range" },
  { key: "lr_rwd", label: "Long Range RWD" },
  { key: "lr_awd", label: "Long Range AWD" },
  { key: "performance", label: "Performance" },
];

function supportsVariants(make: string, model: string): boolean {
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  return normalize(make) === "tesla" && ["model3", "3"].includes(normalize(model));
}

type RangeKey =
  | "year_min"
  | "year_max"
  | "price_min"
  | "price_max"
  | "mileage_min"
  | "mileage_max"
  | "range_min"
  | "battery_min"
  | "battery_max";

const RANGE_FIELDS: { label: string; min: RangeKey; max?: RangeKey; placeholder: [string, string] }[] = [
  { label: "Year", min: "year_min", max: "year_max", placeholder: ["2018", "2024"] },
  { label: "Price (€)", min: "price_min", max: "price_max", placeholder: ["10.000", "40.000"] },
  { label: "Mileage (km)", min: "mileage_min", max: "mileage_max", placeholder: ["0", "100.000"] },
  { label: "Range from (km)", min: "range_min", placeholder: ["600", ""] },
  { label: "Battery (kWh)", min: "battery_min", max: "battery_max", placeholder: ["50", "60"] },
];

type FilterForm = {
  make: string;
  model: string;
  platforms: string[];
  ranges: Record<RangeKey, string>;
  variants: string[];
};

const EMPTY_RANGES: Record<RangeKey, string> = {
  year_min: "",
  year_max: "",
  price_min: "",
  price_max: "",
  mileage_min: "",
  mileage_max: "",
  range_min: "",
  battery_min: "",
  battery_max: "",
};

function emptyFilterForm(): FilterForm {
  return { make: "", model: "", platforms: [], ranges: { ...EMPTY_RANGES }, variants: [] };
}

function filterFormFrom(search: MarketplaceSearch): FilterForm {
  const ranges = { ...EMPTY_RANGES };
  if (search.filters) {
    for (const key of Object.keys(EMPTY_RANGES) as RangeKey[]) {
      const value = search.filters[key];
      ranges[key] = value === null ? "" : String(value);
    }
  }
  return {
    make: search.filters?.make ?? "",
    model: search.filters?.model ?? "",
    platforms: search.platforms.map((platform) => platform.marketplace),
    ranges,
    variants: search.filters?.variants ?? [],
  };
}

// Whole numbers in Dutch notation ("40.000"); empty means no limit.
function parseWholeNumber(value: string): number | null {
  const cleaned = value.replace(/[€\s.]/g, "");
  if (!cleaned) return null;
  return /^\d+$/.test(cleaned) ? Number(cleaned) : Number.NaN;
}

function filtersFromForm(form: FilterForm): SearchFilters | string {
  if (!form.make || !form.model) return "Choose a make and a model.";
  const filters: SearchFilters = { make: form.make, model: form.model, ...NULL_RANGES };
  for (const key of Object.keys(EMPTY_RANGES) as RangeKey[]) {
    const value = parseWholeNumber(form.ranges[key]);
    if (Number.isNaN(value)) return "Enter whole numbers in the filter fields, e.g. 40.000.";
    filters[key] = value;
  }
  filters.variants =
    supportsVariants(form.make, form.model) && form.variants.length > 0 ? [...form.variants] : null;
  return filters;
}

const NULL_RANGES: Record<RangeKey, null> = {
  year_min: null,
  year_max: null,
  price_min: null,
  price_max: null,
  mileage_min: null,
  mileage_max: null,
  range_min: null,
  battery_min: null,
  battery_max: null,
};

function useTaxonomy(make: string) {
  const [platforms, setPlatforms] = useState<PlatformInfo[]>([]);
  const [makes, setMakes] = useState<TaxonomyOption[]>([]);
  const [models, setModels] = useState<TaxonomyOption[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([fetchSearchPlatforms(), fetchSearchMakes()])
      .then(([platformList, makeOptions]) => {
        if (cancelled) return;
        setPlatforms(platformList);
        setMakes(makeOptions.items);
        setWarnings(makeOptions.warnings);
      })
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setModels([]);
    if (!make) return undefined;
    fetchSearchModels(make)
      .then((options) => !cancelled && setModels(options.items))
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [make]);

  return { platforms, makes, models, warnings, error };
}

function SearchFilterFields({ value, onChange }: { value: FilterForm; onChange: (value: FilterForm) => void }) {
  const { platforms, makes, models, warnings, error } = useTaxonomy(value.make);
  const makeOption = makes.find((option) => option.label === value.make);
  const modelOption = models.find((option) => option.label === value.model);
  const available = modelOption?.platforms ?? makeOption?.platforms ?? [];
  // Keep a stored make/model visible while the lists load or when a platform lacks it.
  const makeLabels = makes.map((option) => option.label);
  const modelLabels = models.map((option) => option.label);
  if (value.make && !makeLabels.includes(value.make)) makeLabels.unshift(value.make);
  if (value.model && !modelLabels.includes(value.model)) modelLabels.unshift(value.model);

  // A newly chosen model starts with every platform that has it.
  function setModel(model: string) {
    const option = models.find((item) => item.label === model);
    onChange({ ...value, model, platforms: option ? [...option.platforms] : [], variants: [] });
  }

  return (
    <>
      <div className="compact-grid search-form-grid">
        <label>
          Make
          <select
            value={value.make}
            required
            onChange={(event) =>
              onChange({ ...value, make: event.target.value, model: "", platforms: [], variants: [] })
            }
          >
            <option value="">Choose a make…</option>
            {makeLabels.map((label) => (
              <option key={label} value={label}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Model
          <select value={value.model} required disabled={!value.make} onChange={(event) => setModel(event.target.value)}>
            <option value="">Choose a model…</option>
            {modelLabels.map((label) => (
              <option key={label} value={label}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="platform-choices">
          <legend>Platforms</legend>
          {platforms.map((platform) => {
            const enabled = available.includes(platform.key);
            return (
              <label key={platform.key} className="toggle-row" title={enabled ? undefined : `Not on ${platform.label}`}>
                <input
                  type="checkbox"
                  checked={value.platforms.includes(platform.key)}
                  disabled={!enabled && !value.platforms.includes(platform.key)}
                  onChange={(event) =>
                    onChange({
                      ...value,
                      platforms: event.target.checked
                        ? [...value.platforms, platform.key]
                        : value.platforms.filter((key) => key !== platform.key),
                    })
                  }
                />
                {platform.label}
                {value.model && !enabled && <span className="muted"> (not available)</span>}
              </label>
            );
          })}
        </fieldset>
      </div>
      <div className="compact-grid search-range-grid">
        {RANGE_FIELDS.map((field) => (
          <fieldset key={field.min} className="range-field">
            <legend>{field.label}</legend>
            <input
              type="text"
              inputMode="numeric"
              aria-label={`${field.label} ${field.max ? "from" : ""}`.trim()}
              placeholder={field.placeholder[0]}
              value={value.ranges[field.min]}
              onChange={(event) =>
                onChange({ ...value, ranges: { ...value.ranges, [field.min]: event.target.value } })
              }
            />
            {field.max && (
              <>
                <span className="muted">–</span>
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label={`${field.label} to`}
                  placeholder={field.placeholder[1]}
                  value={value.ranges[field.max]}
                  onChange={(event) =>
                    onChange({ ...value, ranges: { ...value.ranges, [field.max as RangeKey]: event.target.value } })
                  }
                />
              </>
            )}
          </fieldset>
        ))}
      </div>
      {supportsVariants(value.make, value.model) && (
        <fieldset className="platform-choices" data-testid="variant-choices">
          <legend>Variant (2024 and later; leave empty for all)</legend>
          {VARIANT_OPTIONS.map((option) => (
            <label key={option.key} className="toggle-row">
              <input
                type="checkbox"
                checked={value.variants.includes(option.key)}
                onChange={(event) =>
                  onChange({
                    ...value,
                    variants: event.target.checked
                      ? [...value.variants, option.key]
                      : value.variants.filter((key) => key !== option.key),
                  })
                }
              />
              {option.label}
            </label>
          ))}
        </fieldset>
      )}
      {warnings.map((warning) => (
        <p key={warning} className="error">
          {warning}
        </p>
      ))}
      {error && <p className="error">{error}</p>}
    </>
  );
}

function postFilterNote(postFilters: string[]): string | null {
  if (postFilters.length === 0) return null;
  return `SnipeBot checks ${postFilters.map((key) => FILTER_LABELS[key] ?? key).join(", ")} itself`;
}

function SearchPreviewCard({ preview }: { preview: MarketplaceSearchPreview }) {
  return (
    <div className="preview-card" data-testid="search-preview">
      <ul className="search-description">
        {preview.description.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {preview.platforms.map((platform) => (
        <div key={platform.marketplace} className="preview-platform" data-testid={`preview-${platform.marketplace}`}>
          <strong>
            {platform.label}:{" "}
            {platform.error
              ? "not available"
              : `${(platform.total_count ?? 0).toLocaleString("nl-NL")} listings match`}
          </strong>
          {platform.error && <p className="error">{platform.error}</p>}
          {postFilterNote(platform.post_filters) && (
            <p className="muted">{postFilterNote(platform.post_filters)}; the count is before that check.</p>
          )}
          <div className="search-sample">
            {platform.sample.map((listing) => (
              <a key={listing.item_id} href={listing.url} target="_blank" rel="noreferrer">
                {listing.image_url ? <img src={listing.image_url} alt="" loading="lazy" /> : null}
                <span>{listing.title}</span>
                <span className="muted">{formatEuro(listing.price)}</span>
              </a>
            ))}
          </div>
        </div>
      ))}
      <p className="muted">
        Compare the counts with the platforms before saving. Current listings are recorded silently;
        only listings that appear later trigger a Telegram alert.
      </p>
    </div>
  );
}

function splitDescription(line: string): [string, string] {
  const index = line.indexOf(": ");
  return index === -1 ? ["Filter", line] : [line.slice(0, index), line.slice(index + 2)];
}

function platformNames(search: MarketplaceSearch): string {
  return search.platforms.map((platform) => platform.label).join(" + ");
}

function SearchOverview({ onNavigate }: { onNavigate: (href: string) => void }) {
  const [searches, setSearches] = useState<MarketplaceSearch[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [filterForm, setFilterForm] = useState<FilterForm>(emptyFilterForm);
  const [keywords, setKeywords] = useState("");
  const [sellerType, setSellerType] = useState<SellerType>("all");
  const [ceiling, setCeiling] = useState("");
  const [unknownPolicy, setUnknownPolicy] = useState<UnknownPolicy>("include");
  const [preview, setPreview] = useState<MarketplaceSearchPreview | null>(null);
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const newSearchRef = useRef<HTMLElement>(null);

  const load = useCallback(async () => {
    try {
      const items = await fetchMarketplaceSearches();
      setSearches(items);
      if (items.length === 0) setNewOpen(true);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filters = filtersFromForm(filterForm);
  const currentKey = JSON.stringify([filters, filterForm.platforms, sellerType, keywords]);
  const previewIsCurrent = preview !== null && previewKey === currentKey;
  const canPreview = typeof filters !== "string" && filterForm.platforms.length > 0;

  async function handlePreview() {
    if (typeof filters === "string") {
      setError(filters);
      return;
    }
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      setPreview(
        await previewMarketplaceSearch({
          filters,
          platforms: filterForm.platforms,
          seller_type: sellerType,
          exclude_keywords: parseKeywords(keywords),
        }),
      );
      setPreviewKey(currentKey);
    } catch (err) {
      setPreview(null);
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    if (!previewIsCurrent || typeof filters === "string") {
      await handlePreview();
      return;
    }
    const alertMaxPrice = parseEuroAmount(ceiling);
    if (Number.isNaN(alertMaxPrice)) {
      setError("Enter the price ceiling as an amount in euros, e.g. 45.000.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await createMarketplaceSearch({
        name: name.trim(),
        filters,
        platforms: filterForm.platforms,
        exclude_keywords: parseKeywords(keywords),
        seller_type: sellerType,
        alert_max_price: alertMaxPrice,
        unknown_policy: unknownPolicy,
      });
      setFeedback(`Saved search “${created.name}”.`);
      setNewOpen(false);
      setName("");
      setFilterForm(emptyFilterForm());
      setKeywords("");
      setSellerType("all");
      setCeiling("");
      setUnknownPolicy("include");
      setPreview(null);
      setPreviewKey(null);
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function runAction(action: () => Promise<unknown>, message: string) {
    setError(null);
    try {
      await action();
      setFeedback(message);
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const newCount = searches.reduce((total, search) => total + search.new_listing_count, 0);
  const activeCount = searches.filter((search) => search.active).length;

  function openNewSearch() {
    setNewOpen(true);
    newSearchRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }

  return (
    <>
      <section className="panel searches-panel">
        <div className="searches-head">
          <div className="searches-intro">
            <h1>Car searches</h1>
            <p className="muted">
              Choose a car and filters once; SnipeBot searches every selected platform and alerts on new
              listings and price drops.
            </p>
          </div>
          <div className="searches-head-side">
            {searches.length > 0 && (
              <dl className="searches-kpis">
                <div className="searches-kpi">
                  <dt>Searches</dt>
                  <dd>{searches.length}</dd>
                </div>
                <div className="searches-kpi">
                  <dt>Active</dt>
                  <dd>{activeCount}</dd>
                </div>
                <div className={`searches-kpi${newCount > 0 ? " searches-kpi-new" : ""}`}>
                  <dt>New listings</dt>
                  <dd>{newCount}</dd>
                </div>
              </dl>
            )}
            <button type="button" className="searches-new-button" onClick={openNewSearch}>
              + New search
            </button>
          </div>
        </div>
        {error && !newOpen && <p className="error">{error}</p>}
        {feedback && <p className="success">{feedback}</p>}
        {loading ? (
          <p className="muted">Loading…</p>
        ) : searches.length === 0 ? (
          <p className="muted">No searches yet.</p>
        ) : (
          <div className="search-card-grid">
            {searches.map((search) => {
              const href = `/searches/${search.id}`;
              const openSearch = (event: MouseEvent) => {
                event.preventDefault();
                onNavigate(href);
              };
              const tone = search.active ? statusTone(search.last_status) : "paused";
              return (
                <article
                  key={search.id}
                  className={`search-card${search.active ? "" : " search-card-paused"}`}
                  data-testid={`search-row-${search.id}`}
                >
                  <header className="search-card-head">
                    <div className="search-card-name">
                      <a href={href} className="search-card-title" onClick={openSearch}>
                        {search.name}
                      </a>
                      <div className="search-card-platforms" aria-label={platformNames(search)}>
                        {search.platforms.map((platform) => (
                          <span key={platform.marketplace} className="search-platform-tag">
                            {platform.label}
                          </span>
                        ))}
                      </div>
                    </div>
                    <span
                      className={`search-status search-status-${tone}`}
                      title={search.last_error_message ?? undefined}
                    >
                      <span className="search-status-dot" aria-hidden="true" />
                      {statusLabel(search)}
                    </span>
                  </header>
                  <dl className="search-specs">
                    {search.description
                      .filter((line) => !line.startsWith("Auto: "))
                      .map((line) => {
                        const [label, value] = splitDescription(line);
                        return (
                          <div key={line} className="search-spec">
                            <dt>{label}</dt>
                            <dd>{value}</dd>
                          </div>
                        );
                      })}
                    <div className="search-spec search-spec-accent">
                      <dt>Alerts</dt>
                      <dd>{search.alert_max_price === null ? "Off" : `≤ ${formatEuro(search.alert_max_price)}`}</dd>
                    </div>
                    <div className="search-spec">
                      <dt>Not stated</dt>
                      <dd>{UNKNOWN_POLICY_LABELS[search.unknown_policy]}</dd>
                    </div>
                  </dl>
                  <div className="search-card-stats">
                    <div className="search-stat">
                      <span className="search-stat-label">Listings</span>
                      <span className="search-stat-value">{search.listing_count}</span>
                      {search.new_listing_count > 0 ? (
                        <span className="search-stat-sub search-stat-new">{search.new_listing_count} new</span>
                      ) : (
                        <span className="search-stat-sub">none new</span>
                      )}
                    </div>
                    <div className="search-stat search-stat-wide" data-testid={`search-cheapest-${search.id}`}>
                      <span className="search-stat-label">Cheapest</span>
                      {search.cheapest ? (
                        <>
                          <span className="search-stat-value">
                            {formatEuro(search.cheapest.price)}
                            <span className="search-stat-platform">
                              {" "}
                              · {platformLabel(search, search.cheapest.marketplace)}
                            </span>
                          </span>
                          {search.cheapest.archive_id ? (
                            <a
                              href={`/searches/${search.id}/listings/${search.cheapest.archive_id}`}
                              className="search-stat-sub search-cheapest-title"
                              title={search.cheapest.title}
                              onClick={(event) => {
                                event.preventDefault();
                                onNavigate(`/searches/${search.id}/listings/${search.cheapest?.archive_id}`);
                              }}
                            >
                              {search.cheapest.title}
                            </a>
                          ) : (
                            <a
                              href={search.cheapest.url}
                              target="_blank"
                              rel="noreferrer"
                              className="search-stat-sub search-cheapest-title"
                              title={search.cheapest.title}
                            >
                              {search.cheapest.title}
                            </a>
                          )}
                        </>
                      ) : (
                        <span className="search-stat-value muted">–</span>
                      )}
                    </div>
                    <div className="search-stat search-stat-end">
                      <span className="search-stat-label">Last check</span>
                      <span className="search-stat-value search-stat-small">
                        {search.last_checked_at ? formatShortDate(search.last_checked_at) : "never"}
                      </span>
                    </div>
                  </div>
                  <footer className="search-card-actions">
                    <a href={href} className="button-link" onClick={openSearch}>
                      Open
                    </a>
                    <button
                      type="button"
                      className="secondary compact-button"
                      onClick={() =>
                        void runAction(
                          () => patchMarketplaceSearch(search.id, { active: !search.active }),
                          search.active ? `Paused “${search.name}”.` : `Resumed “${search.name}”.`,
                        )
                      }
                    >
                      {search.active ? "Pause" : "Resume"}
                    </button>
                    <button
                      type="button"
                      className="secondary compact-button"
                      disabled={!search.active}
                      onClick={() =>
                        void runAction(
                          () => triggerMarketplaceSearchCheckNow(search.id),
                          `“${search.name}” will be checked within a minute.`,
                        )
                      }
                    >
                      Check now
                    </button>
                    <button
                      type="button"
                      className="secondary compact-button danger-text"
                      onClick={() => {
                        if (window.confirm(`Delete search “${search.name}” and its listings?`)) {
                          void runAction(
                            () => deleteMarketplaceSearch(search.id),
                            `Deleted “${search.name}”.`,
                          );
                        }
                      }}
                    >
                      Delete
                    </button>
                  </footer>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="panel compact-form" ref={newSearchRef}>
        <details
          className="search-new"
          open={newOpen}
          onToggle={(event) => setNewOpen((event.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>+ New search</summary>
          <form onSubmit={handleSave}>
            <div className="compact-grid search-form-grid">
              <label>
                Name
                <input
                  type="text"
                  placeholder="Model 3 SR"
                  value={name}
                  required
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
            </div>
            <SearchFilterFields value={filterForm} onChange={setFilterForm} />
            <div className="compact-grid search-form-grid">
              <label>
                Exclude words (comma separated)
                <input
                  type="text"
                  placeholder="schade, export, opkoper"
                  value={keywords}
                  onChange={(event) => setKeywords(event.target.value)}
                />
              </label>
              <SellerSelect value={sellerType} onChange={setSellerType} />
              <CeilingInput value={ceiling} onChange={setCeiling} />
              <UnknownPolicySelect value={unknownPolicy} onChange={setUnknownPolicy} />
              <div className="actions-row">
                <button
                  type="button"
                  className="secondary"
                  disabled={busy || !canPreview}
                  onClick={() => void handlePreview()}
                >
                  Preview
                </button>
                <button type="submit" disabled={busy || !previewIsCurrent || !name.trim()}>
                  Save search
                </button>
              </div>
            </div>
          </form>
          <p className="muted">
            Telegram only alerts for new listings and price drops at or below the price ceiling;
            without a ceiling the search records listings but sends no alerts.
          </p>
          {busy && <p className="muted">Asking the platforms…</p>}
          {preview && previewIsCurrent && <SearchPreviewCard preview={preview} />}
          {error && <p className="error">{error}</p>}
        </details>
      </section>
    </>
  );
}

function platformLabel(search: MarketplaceSearch, key: string): string {
  return search.platforms.find((platform) => platform.marketplace === key)?.label ?? key;
}

function ListingPrice({ listing }: { listing: MarketplaceListing }) {
  const history = listing.price_history.map((point) => point.price);
  const changed =
    listing.first_price !== null &&
    listing.current_price !== null &&
    listing.first_price !== listing.current_price;
  return (
    <div>
      <strong>{formatEuro(listing.current_price)}</strong>
      {changed && (
        <div
          className={`compact-cell-sub ${
            (listing.current_price ?? 0) < (listing.first_price ?? 0) ? "success" : "muted"
          }`}
          title={history.map((price) => formatEuro(price)).join(" → ")}
        >
          was {formatEuro(listing.first_price)}
        </div>
      )}
    </div>
  );
}

function SearchDetail({
  searchId,
  onNavigate,
}: {
  searchId: number;
  onNavigate: (href: string) => void;
}) {
  const [search, setSearch] = useState<MarketplaceSearch | null>(null);
  const [listings, setListings] = useState<MarketplaceListing[]>([]);
  const [total, setTotal] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [filterForm, setFilterForm] = useState<FilterForm>(emptyFilterForm);
  const [keywords, setKeywords] = useState("");
  const [sellerType, setSellerType] = useState<SellerType>("all");
  const [ceiling, setCeiling] = useState("");
  const [unknownPolicy, setUnknownPolicy] = useState<UnknownPolicy>("include");
  const [distanceFrom, setDistanceFrom] = useState<string | null>(null);
  const [listingSort, setListingSort] = useState<SortState<ListingSortColumn>>(() =>
    storedSort(SORT_KEY, Object.keys(LISTING_SORT_LABELS) as ListingSortColumn[], {
      column: "first_seen",
      direction: "desc",
    }),
  );
  const [pageSize, setPageSize] = useState<number | null>(() => storedPageSize(PAGE_SIZE_KEY));
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState<ListingFilters>(() => storedFilters(searchId));
  const [facets, setFacets] = useState<ListingFacets | null>(null);
  const [archiving, setArchiving] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const loadSearch = useCallback(async () => {
    try {
      const searchPayload = await fetchMarketplaceSearch(searchId);
      setSearch(searchPayload);
      setName(searchPayload.name);
      setFilterForm(filterFormFrom(searchPayload));
      setKeywords(searchPayload.exclude_keywords.join(", "));
      setSellerType(searchPayload.seller_type);
      setUnknownPolicy(searchPayload.unknown_policy);
      setCeiling(
        searchPayload.alert_max_price === null
          ? ""
          : searchPayload.alert_max_price.toLocaleString("nl-NL"),
      );
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [searchId]);

  const loadListings = useCallback(async () => {
    try {
      const listingPayload = await fetchMarketplaceListings(searchId, {
        includeGone: false,
        sort: listingSort.column,
        direction: listingSort.direction,
        page,
        pageSize,
        filters,
      });
      setListings(listingPayload.items);
      setTotal(listingPayload.total ?? listingPayload.items.length);
      setFacets(listingPayload.facets ?? null);
      setDistanceFrom(listingPayload.distance_from ?? null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoaded(true);
    }
  }, [searchId, listingSort, page, pageSize, filters]);

  useEffect(() => {
    void loadSearch();
  }, [loadSearch]);

  useEffect(() => {
    void loadListings();
  }, [loadListings]);

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    const alertMaxPrice = parseEuroAmount(ceiling);
    if (Number.isNaN(alertMaxPrice)) {
      setError("Enter the price ceiling as an amount in euros, e.g. 45.000.");
      return;
    }
    // A search from a pasted URL keeps its query until a make and model are chosen.
    const legacy = search?.filters === null && !filterForm.make;
    const filters = legacy ? null : filtersFromForm(filterForm);
    if (typeof filters === "string") {
      setError(filters);
      return;
    }
    if (filters && filterForm.platforms.length === 0) {
      setError("Choose at least one platform.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await patchMarketplaceSearch(searchId, {
        name: name.trim(),
        exclude_keywords: parseKeywords(keywords),
        seller_type: sellerType,
        alert_max_price: alertMaxPrice,
        unknown_policy: unknownPolicy,
        ...(filters ? { filters, platforms: filterForm.platforms } : {}),
      });
      setFeedback("Saved.");
      await Promise.all([loadSearch(), loadListings()]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const changeFilters = useCallback(
    (next: ListingFilters) => {
      window.localStorage.setItem(`${FILTERS_KEY}.${searchId}`, JSON.stringify(next));
      setFilters(next);
      setPage(1);
    },
    [searchId],
  );

  async function handleArchive(listing: MarketplaceListing) {
    setArchiving(listing.id);
    setError(null);
    setFeedback(null);
    try {
      await archiveMarketplaceListing(searchId, listing.id);
      setFeedback("Listing moved to the archive.");
      const refreshSearch = fetchMarketplaceSearch(searchId).then(setSearch);
      if (page > 1 && listings.length === 1) {
        setPage(page - 1);
        await refreshSearch;
      } else {
        await Promise.all([loadListings(), refreshSearch]);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setArchiving(null);
    }
  }

  function changeSort(sort: SortState<ListingSortColumn>) {
    saveSort(SORT_KEY, sort);
    setListingSort(sort);
    setPage(1);
  }

  function changePageSize(value: string) {
    const next = value === "all" ? null : Number(value);
    window.localStorage.setItem(PAGE_SIZE_KEY, value);
    setPageSize(next);
    setPage(1);
  }

  const hasYear = listings.some((listing) => numericAttribute(listing, "constructionYear") !== null);
  const hasMileage = listings.some((listing) => numericAttribute(listing, "mileage") !== null);
  const hasDetails = listings.some((listing) => (listing.highlights ?? []).length > 0);
  const multiPlatform = (search?.platforms.length ?? 0) > 1;
  const pageCount = pageSize ? Math.max(1, Math.ceil(total / pageSize)) : 1;

  function sortHeader(column: ListingSortColumn, label: string, className?: string) {
    const active = listingSort.column === column;
    return (
      <th
        className={className}
        aria-sort={active ? (listingSort.direction === "asc" ? "ascending" : "descending") : undefined}
      >
        <button
          type="button"
          className="sort-button"
          onClick={() =>
            changeSort({ column, direction: active && listingSort.direction === "asc" ? "desc" : "asc" })
          }
        >
          {label}{" "}
          <span className="sort-indicator">{active ? (listingSort.direction === "asc" ? "↑" : "↓") : "↕"}</span>
        </button>
      </th>
    );
  }

  return (
    <>
      <section className="panel compact-form searches-panel search-detail-panel">
        {search && (
          <>
            <div className="search-detail-bar">
              <div className="search-detail-main">
                <div className="search-detail-title">
                  <a
                    href="/searches"
                    className="search-back-link"
                    title="All car searches"
                    onClick={(event) => {
                      event.preventDefault();
                      onNavigate("/searches");
                    }}
                  >
                    ←
                  </a>
                  <h1>{search.name}</h1>
                  <span
                    className={`search-status search-status-${search.active ? statusTone(search.last_status) : "paused"}`}
                    title={search.last_error_message ?? undefined}
                  >
                    <span className="search-status-dot" aria-hidden="true" />
                    {statusLabel(search)}
                  </span>
                  <span className="muted search-detail-checked">checked {formatDate(search.last_checked_at)}</span>
                </div>
                <p className="search-detail-summary">
                  {search.description.map((line) => {
                    const [label, value] = splitDescription(line);
                    return (
                      <span key={line} title={label}>
                        {value}
                      </span>
                    );
                  })}
                  <span title="Alerts" className="search-detail-alert">
                    {search.alert_max_price === null ? "Alerts off" : `Alerts ≤ ${formatEuro(search.alert_max_price)}`}
                  </span>
                  <span title="Value not stated">Not stated: {UNKNOWN_POLICY_LABELS[search.unknown_policy]}</span>
                </p>
              </div>
              <dl className="search-detail-stats">
                <div>
                  <dt>Listings</dt>
                  <dd>{search.listing_count}</dd>
                </div>
                <div className={(search.new_last_day_count ?? 0) > 0 ? "search-detail-stat-new" : undefined}>
                  <dt>New 24h</dt>
                  <dd>{search.new_last_day_count ?? "–"}</dd>
                </div>
                <div className={(search.gone_last_day_count ?? 0) > 0 ? "search-detail-stat-gone" : undefined}>
                  <dt>Gone 24h</dt>
                  <dd>{search.gone_last_day_count ?? "–"}</dd>
                </div>
                <div>
                  <dt>Cheapest</dt>
                  <dd>{search.cheapest ? formatEuro(search.cheapest.price) : "–"}</dd>
                </div>
              </dl>
            </div>
            <div className="search-detail-sources">
              {search.platforms.map((platform) => (
                <span
                  key={platform.marketplace}
                  className={`search-source-chip search-status-${sourceTone(platform)}`}
                  data-testid={`source-${platform.marketplace}`}
                  title={[
                    `${platform.label}: ${sourceStatus(platform)}`,
                    `Last check ${formatDate(platform.last_checked_at)}`,
                    postFilterNote(platform.post_filters),
                    platform.last_error_message,
                  ]
                    .filter(Boolean)
                    .join("\n")}
                >
                  <span className="search-status-dot" aria-hidden="true" />
                  {platform.label}
                  <strong>{platform.last_total_count ?? "–"}</strong>
                </span>
              ))}
              <details className="search-edit">
                <summary>Edit search</summary>
                <form onSubmit={handleSave}>
                  <div className="compact-grid search-form-grid">
                    <label>
                      Name
                      <input
                        type="text"
                        value={name}
                        required
                        onChange={(event) => setName(event.target.value)}
                      />
                    </label>
                  </div>
                  <SearchFilterFields value={filterForm} onChange={setFilterForm} />
                  <div className="compact-grid search-form-grid">
                    <label>
                      Exclude words (comma separated)
                      <input
                        type="text"
                        value={keywords}
                        onChange={(event) => setKeywords(event.target.value)}
                      />
                    </label>
                    <SellerSelect value={sellerType} onChange={setSellerType} />
                    <CeilingInput value={ceiling} onChange={setCeiling} />
                    <UnknownPolicySelect value={unknownPolicy} onChange={setUnknownPolicy} />
                    <button type="submit" disabled={busy}>
                      Save changes
                    </button>
                  </div>
                </form>
                <p className="muted">
                  Changing filters, exclude words or seller records the current listings silently again;
                  a newly added platform starts the same way.
                  Telegram alerts only for listings at or below the price ceiling; empty = no alerts.
                </p>
              </details>
            </div>
            {search.platforms
              .filter((platform) => platform.last_error_message)
              .map((platform) => (
                <p key={platform.marketplace} className="error search-detail-note">
                  {platform.label}: {platform.last_error_message}
                </p>
              ))}
            {search.filters === null && (
              <p className="muted search-detail-note">
                This search was created from a Marktplaats URL. Choose a make and model to switch it to
                filters and add platforms.
              </p>
            )}
          </>
        )}
        {error && <p className="error">{error}</p>}
        {feedback && <p className="success">{feedback}</p>}
      </section>

      <section className="panel searches-panel">
        <div className="listings-toolbar">
          <h2>
            Listings{" "}
            <span className="listings-count">
              {hasFilters(filters) && search ? `${total} of ${search.listing_count}` : total}
            </span>
          </h2>
          <SortSelect value={listingSort} labels={LISTING_SORT_LABELS} onChange={changeSort} />
          <label className="listings-page-size">
            Per page
            <select
              value={pageSize === null ? "all" : String(pageSize)}
              onChange={(event) => changePageSize(event.target.value)}
            >
              {PAGE_SIZES.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
              <option value="all">All</option>
            </select>
          </label>
        </div>
        <ListingFilterBar value={filters} facets={facets} onChange={changeFilters} />
        {listings.length === 0 ? (
          <p className="muted">
            {!loaded ? "Loading…" : hasFilters(filters) ? "No cars match these filters." : "No listings recorded yet."}
          </p>
        ) : (
          <div className="watchlist-table-scroll">
            <table className="compact-table listings-table">
              <thead>
                <tr>
                  {sortHeader("title", "Listing")}
                  {sortHeader("price", "Price", "num")}
                  {hasYear && sortHeader("year", "Year", "num")}
                  {hasMileage && sortHeader("mileage", "Mileage", "num")}
                  {hasDetails && <th>Details</th>}
                  {multiPlatform && <th>Platform</th>}
                  {sortHeader("distance", distanceFrom ? `Location · km from ${distanceFrom}` : "Location")}
                  {sortHeader("first_seen", "First seen", "num")}
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {listings.map((listing) => (
                  <tr key={listing.id} data-testid={`listing-row-${listing.item_id}`}>
                    <td>
                      <div className="listing-cell">
                        {listing.image_url ? (
                          <img className="listing-thumb" src={listing.image_url} alt="" loading="lazy" />
                        ) : (
                          <div className="listing-thumb" />
                        )}
                        <div className="listing-main">
                          {listing.archive_id ? (
                            <a
                              href={`/searches/${searchId}/listings/${listing.archive_id}`}
                              className="product-link listing-title"
                              title={listing.title}
                              onClick={(event) => {
                                if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) {
                                  return;
                                }
                                event.preventDefault();
                                onNavigate(`/searches/${searchId}/listings/${listing.archive_id}`);
                              }}
                            >
                              {listing.title}
                            </a>
                          ) : (
                            <a
                              href={listing.url}
                              target="_blank"
                              rel="noreferrer"
                              className="product-link listing-title"
                              title={listing.title}
                            >
                              {listing.title}
                            </a>
                          )}
                          {(listing.is_new || listing.unverified_filters.length > 0) && (
                            <div className="listing-badges">
                              {listing.is_new && <span className="badge badge-new">new</span>}
                              {listing.unverified_filters.length > 0 && (
                                <span
                                  className="badge badge-warn"
                                  title="The listing does not state this value."
                                >
                                  {listing.unverified_filters.map((key) => FILTER_LABELS[key] ?? key).join(", ")} unknown
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="num">
                      <ListingPrice listing={listing} />
                    </td>
                    {hasYear && <td className="num">{numericAttribute(listing, "constructionYear") ?? "–"}</td>}
                    {hasMileage && (
                      <td className="num">
                        {numericAttribute(listing, "mileage")?.toLocaleString("nl-NL") ?? "–"}
                        {numericAttribute(listing, "mileage") !== null ? " km" : ""}
                      </td>
                    )}
                    {hasDetails && (
                      <td>
                        <div className="listing-highlights">
                          {(listing.highlights ?? []).map((highlight) => (
                            <span key={highlight} className="badge">
                              {highlight}
                            </span>
                          ))}
                        </div>
                      </td>
                    )}
                    {multiPlatform && (
                      <td>
                        <div className="listing-platforms" data-testid={`listing-platforms-${listing.item_id}`}>
                          <a
                            href={listing.url}
                            target="_blank"
                            rel="noreferrer"
                            className={`platform-badge platform-${listing.marketplace}`}
                          >
                            {search ? platformLabel(search, listing.marketplace) : listing.marketplace}
                          </a>
                          {(listing.also_listed ?? []).map((other) => (
                            <a
                              key={other.id}
                              href={other.url}
                              target="_blank"
                              rel="noreferrer"
                              className={`platform-badge platform-${other.marketplace}${other.gone_at ? " platform-badge-gone" : ""}`}
                              title={`Same car${other.city ? ` in ${other.city}` : ""}${other.gone_at ? " (gone)" : ""}`}
                            >
                              {search ? platformLabel(search, other.marketplace) : other.marketplace}
                              {other.current_price !== null && other.current_price !== listing.current_price && (
                                <span className="platform-badge-price"> {formatEuro(other.current_price)}</span>
                              )}
                            </a>
                          ))}
                        </div>
                      </td>
                    )}
                    <td>
                      <div className="listing-location">
                        <CountryFlag code={listingCountry(listing)} />
                        <span>{listing.city ?? "–"}</span>
                        {listing.distance_km !== null && (
                          <span className="listing-distance">{listing.distance_km.toLocaleString("nl-NL")} km</span>
                        )}
                      </div>
                      {listing.seller_type && listing.seller_type !== "all" && (
                        <div className="compact-cell-sub muted">
                          {listing.seller_type === "private" ? "Private" : "Business"}
                        </div>
                      )}
                    </td>
                    <td className="num muted" data-label="First seen">
                      {formatShortDate(listing.first_seen_at)}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="secondary"
                        aria-label={`Archive ${listing.title}`}
                        disabled={archiving !== null}
                        onClick={() => void handleArchive(listing)}
                      >
                        {archiving === listing.id ? "Archiving…" : "Archive"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pageCount > 1 && (
          <nav className="listings-pager" aria-label="Pages">
            <button type="button" className="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>
              ← Previous
            </button>
            <span className="muted">
              Page {page} of {pageCount}
            </span>
            <button
              type="button"
              className="secondary"
              disabled={page >= pageCount}
              onClick={() => setPage(page + 1)}
            >
              Next →
            </button>
          </nav>
        )}
      </section>
    </>
  );
}

export function SearchesPage({
  searchId,
  onNavigate,
  menubar,
}: {
  searchId: number | null;
  onNavigate: (href: string) => void;
  menubar: ReactNode;
}) {
  return (
    <main className="container">
      {menubar}
      {searchId === null ? (
        <SearchOverview onNavigate={onNavigate} />
      ) : (
        <SearchDetail key={searchId} searchId={searchId} onNavigate={onNavigate} />
      )}
    </main>
  );
}
