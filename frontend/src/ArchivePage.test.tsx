import { fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vitest";

import { App } from "./App";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

function jsonResponse(payload: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => payload };
}

// App loads the watchlist and settings in the background on every route.
function backgroundResponse(url: string) {
  if (url.endsWith("/settings")) {
    return jsonResponse({
      notifications_enabled: false,
      telegram_enabled: false,
      check_interval_seconds: 1800,
      playwright_fallback_enabled: false,
      playwright_fallback_adapters: [],
      log_level: "INFO",
    });
  }
  if (url.endsWith("/watchlist/health")) {
    return jsonResponse({ owner_id: "local", total: 0, active: 0, archived: 0, stale: 0, error: 0, dead_lettered: 0 });
  }
  if (url.includes("/watchlist/tags")) {
    return jsonResponse({ items: [] });
  }
  if (/\/watchlist(\?|$)/.test(url)) {
    return jsonResponse({ items: [], total: 0, limit: 25, offset: 0 });
  }
  return jsonResponse({});
}

const summary = {
  id: 3,
  marketplace: "marktplaats",
  item_id: "m300",
  title: "Volkswagen Golf 300",
  url: "https://www.marktplaats.nl/v/auto-s/volkswagen/m300-golf",
  price: 21000,
  price_type: "FIXED",
  status: "archived",
  city: "Almelo",
  cover_image_id: 11,
  thumbnail_url: null,
  attributes: { constructionYear: "2021", mileage: "64500" },
  first_seen_at: "2026-11-23T10:00:00Z",
  last_seen_at: "2026-11-24T10:00:00Z",
  gone_at: null,
  archived_at: "2026-11-24T10:00:00Z",
  searches: [{ id: 7, name: "Golf GTI" }],
};

const detail = {
  ...summary,
  postcode: "7600AA",
  license_plate: "S123AB",
  duplicates: [
    { id: 9, marketplace: "autotrack", title: "Volkswagen Golf GTI", price: 20950, status: "archived", gone_at: null },
  ],
  category: ["Auto's", "Volkswagen"],
  description_html: "<strong>Nette auto</strong><br>Nieuwe APK.",
  attribute_groups: [
    { label: "Basis", items: [{ key: "constructionYear", label: "Bouwjaar", value: "2021" }] },
  ],
  seller: { name: "Testverkoper", sellerType: "CONSUMER", activeSinceDiff: "2 jaar" },
  stats: { viewCount: 12, favoritedCount: 1, since: "2026-11-20T10:00:00Z" },
  highlights: ["Eerste eigenaar"],
  is_reserved: false,
  images: [
    { id: 11, position: 0, first_seen_at: "2026-11-23T10:00:00Z", removed_at: null },
    { id: 12, position: 1, first_seen_at: "2026-11-23T10:00:00Z", removed_at: null },
    { id: 10, position: 0, first_seen_at: "2026-11-23T10:00:00Z", removed_at: "2026-11-24T10:00:00Z" },
  ],
  price_history: [
    { price: 22500, observed_at: "2026-11-23T10:00:00Z" },
    { price: 21000, observed_at: "2026-11-24T10:00:00Z" },
  ],
  versions: [
    {
      id: 2,
      fetched_at: "2026-11-24T10:00:00Z",
      fields: [{ label: "Price", before: "€ 22.500", after: "€ 21.000" }],
      description_diff: ["-Eerste eigenaar.", "+Nieuwe APK."],
      images_added: 1,
      images_removed: 1,
    },
    {
      id: 1,
      fetched_at: "2026-11-23T10:00:00Z",
      fields: [],
      description_diff: [],
      images_added: 0,
      images_removed: 0,
    },
  ],
  next_fetch_at: "2026-12-01T10:00:00Z",
  fetch_failure_count: 0,
  last_error_message: null,
};

describe("Archive", () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it("lists gone cars with filters, sorting and pages", async () => {
    const requests: string[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/archive?") || url.endsWith("/archive")) {
        requests.push(url);
        return jsonResponse({
          items: [
            {
              ...summary,
              gone_at: "2026-11-25T10:00:00Z",
              highlights: ["AWD", "Tow hitch"],
              also_listed: [
                { id: 9, marketplace: "autotrack", url: "https://autotrack.nl/x", price: 20950, gone_at: "2026-11-25T09:00:00Z" },
              ],
            },
          ],
          total: 30,
          page: 1,
          page_size: 25,
          gone_last_day: 2,
          usage: { items: 1, images: 2, bytes: 3 * 1024 * 1024 },
        });
      }
      if (url.endsWith("/searches")) {
        return jsonResponse({ items: [{ id: 7, name: "Golf GTI" }] });
      }
      return backgroundResponse(url);
    });

    window.history.pushState({}, "", "/archive");
    render(<App />);

    const row = await screen.findByTestId("archive-row-m300");
    expect(row.textContent).toContain("Volkswagen Golf 300");
    expect(row.textContent).toContain("2021");
    expect(row.textContent?.replace(/\s/g, " ")).toContain("64.500 km");
    expect(row.textContent).toContain("Golf GTI");
    expect(row.textContent).toContain("Tow hitch");
    expect(row.textContent).toContain("25-11");
    expect(row.querySelector("img")?.getAttribute("src")).toContain("/archive/images/11");
    const platforms = screen.getByTestId("archive-platforms-m300");
    expect([...platforms.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([
      "/archive/3",
      "/archive/9",
    ]);
    expect(screen.getByTestId("archive-usage").textContent).toBe("2 photos · 3.0 MB");
    expect(document.querySelector(".search-detail-stats")?.textContent).toContain("Gone 24h2");
    expect(screen.queryByLabelText("Status")).toBeNull();
    expect(requests[0]).toContain("sort=gone&direction=desc&page=1&page_size=25");

    fireEvent.click(screen.getByRole("button", { name: /^Last price/ }));
    await screen.findByTestId("archive-row-m300");
    expect(requests[requests.length - 1]).toContain("sort=price&direction=asc");

    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    await screen.findByTestId("archive-row-m300");
    expect(requests[requests.length - 1]).toContain("page=2");

    fireEvent.change(screen.getByLabelText("Search text"), { target: { value: "golf" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await screen.findByTestId("archive-row-m300");
    expect(requests[requests.length - 1]).toContain("q=golf");
    expect(window.localStorage.getItem("snipebot.archiveSort")).toBe('{"column":"price","direction":"asc"}');
    window.localStorage.removeItem("snipebot.archiveSort");
  });

  it("translates a foreign listing on demand and can restore its original description", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/archive/3")) {
        return jsonResponse({
          ...detail,
          marketplace: "kleinanzeigen",
          description_html: "<strong>Gepflegtes Auto</strong>",
          translation_available: true,
        });
      }
      if (url.endsWith("/archive/3/translate/en")) {
        return jsonResponse({ text: "Well-maintained car" });
      }
      if (url.endsWith("/archive/3/translate/nl")) {
        return jsonResponse({ text: "Goed onderhouden auto" });
      }
      return backgroundResponse(url);
    });

    window.history.pushState({}, "", "/searches/7/listings/3");
    render(<App />);

    expect((await screen.findByText("Gepflegtes Auto")).tagName).toBe("STRONG");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/translate/"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "English" }));
    expect((await screen.findByText("Well-maintained car")).getAttribute("lang")).toBe("en");
    fireEvent.click(screen.getByRole("button", { name: "Nederlands" }));
    expect((await screen.findByText("Goed onderhouden auto")).getAttribute("lang")).toBe("nl");
    fireEvent.click(screen.getByRole("button", { name: "Original" }));
    expect(screen.getByText("Gepflegtes Auto").tagName).toBe("STRONG");
  });

  it("shows the key facts of a listing", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/archive/3")) {
        return jsonResponse({
          ...detail,
          key_facts: {
            year: 2024,
            mileage_km: 37634,
            drive: "AWD",
            tow_hitch: true,
            power_hp: 498,
            range_km: 629,
            owners: 1,
            battery_soh: 94.5,
            color: "Grey/silver",
            country: "BE",
            distance_km: 291,
            seller_type: "CONSUMER",
          },
        });
      }
      return backgroundResponse(url);
    });

    window.history.pushState({}, "", "/searches/7/listings/3");
    render(<App />);

    const facts = await screen.findByTestId("key-facts");
    for (const text of ["2024", "37.634 km", "AWD", "498 hp", "629 km range", "SoH 94,5%", "1 owner", "Tow hitch", "291 km"]) {
      expect(facts.textContent).toContain(text);
    }
    expect(screen.queryByTestId("market-position")).toBeNull();
  });

  it("draws the price history in whole euros around the prices, with each change", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/archive/3")) {
        return jsonResponse({
          ...detail,
          price_history: [
            { price: 36000, observed_at: "2026-11-24T14:25:00Z" },
            { price: 35000, observed_at: "2026-12-16T12:24:00Z" },
          ],
        });
      }
      return backgroundResponse(url);
    });

    window.history.pushState({}, "", "/archive/3");
    render(<App />);

    const chart = await screen.findByRole("img", { name: "Price trend chart" });
    const labels = Array.from(chart.querySelectorAll(".chart-axis-label:not(.chart-axis-label-x)")).map((label) =>
      label.textContent?.replace(/\s/g, " "),
    );
    // Whole euros, scaled to the prices rather than starting at zero.
    expect(labels.every((label) => /^€ \d{1,3}(\.\d{3})*$/.test(label ?? ""))).toBe(true);
    expect(labels).not.toContain("€ 0");
    expect(chart.querySelector(".chart-change-down")?.textContent?.replace(/\s/g, " ")).toBe("−€ 1.000");
    expect(chart.querySelector(".chart-axis-label-x")?.textContent).toBe("24 nov");
    expect(screen.queryByText("Date/time")).toBeNull();
    // Steps: the old price holds until the change, then the line runs on to now.
    const vertices = chart.querySelector(".chart-line")?.getAttribute("points")?.split(" ") ?? [];
    expect(vertices).toHaveLength(4);
    expect(screen.getByTestId("detail-chart-tooltip").textContent?.replace(/\s/g, " ")).toContain("€ 35.000");
  });

  it("shows an archived listing with photos, description and versions", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/archive/3")) {
        return jsonResponse(detail);
      }
      return backgroundResponse(url);
    });

    window.history.pushState({}, "", "/archive/3");
    render(<App />);

    expect(await screen.findByRole("heading", { name: "Volkswagen Golf 300" })).toBeTruthy();
    expect(screen.getByText("Nette auto").tagName).toBe("STRONG");
    expect(screen.getByText("Testverkoper")).toBeTruthy();
    const duplicates = screen.getByTestId("archive-duplicates");
    expect(duplicates.textContent).toContain("AutoTrack: Volkswagen Golf GTI");
    expect(duplicates.querySelector("a")?.getAttribute("href")).toBe("/archive/9");
    expect(screen.getByText("Private")).toBeTruthy();
    expect(screen.getByText("Bouwjaar")).toBeTruthy();
    expect(screen.getByText("1 photo(s) removed from the listing")).toBeTruthy();
    expect(screen.getByAltText("Photo 1 of 2").getAttribute("src")).toContain("/archive/images/11");

    fireEvent.click(screen.getByRole("button", { name: "Next photo" }));
    expect(screen.getByAltText("Photo 2 of 2").getAttribute("src")).toContain("/archive/images/12");

    const version = screen.getByTestId("archive-version-2").textContent ?? "";
    expect(version).toContain("Price: € 22.500 → € 21.000");
    expect(version).toContain("Photos: +1 / −1");
    expect(version).toContain("+Nieuwe APK.");
    expect(screen.getByTestId("archive-version-1").textContent).toContain("first archived version");
    expect(
      (screen.getByRole("link", { name: "Open on Marktplaats" }) as HTMLAnchorElement).href,
    ).toBe(summary.url);
  });

  it("keeps a listing opened from a car search inside that search", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/archive/3")) {
        return jsonResponse(detail);
      }
      return backgroundResponse(url);
    });

    window.history.pushState({}, "", "/searches/7/listings/3");
    render(<App />);

    expect(await screen.findByRole("heading", { name: "Volkswagen Golf 300" })).toBeTruthy();
    const back = screen.getByRole("link", { name: /^← / });
    expect(back.getAttribute("href")).toBe("/searches/7");
    expect(back.textContent).toBe("← Golf GTI");
    expect(screen.queryByRole("button", { name: "Delete from archive" })).toBeNull();
    expect(screen.getByTestId("archive-duplicates").querySelector("a")?.getAttribute("href")).toBe(
      "/searches/7/listings/9",
    );
    expect(screen.getByRole("link", { name: "Car searches" }).getAttribute("aria-current")).toBe("page");
  });
});
