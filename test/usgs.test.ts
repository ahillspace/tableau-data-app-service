import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { usgsProvider } from "../src/extensions/usgs/operations.ts";

const extensions = new Extensions({ providerPackages: [usgsProvider] });
const id = "test123";
const feature = {
  type: "Feature",
  id,
  geometry: { type: "Point", coordinates: [-123, 44, 7.5] },
  properties: { time: 1712345600000, updated: 1712345605000, mag: null, place: null, tsunami: 0 },
};
const empty = {
  type: "FeatureCollection",
  metadata: { generated: 1712345605000, title: "USGS", api: "2.8", status: 200 },
  features: [],
};
const dates = { startTime: "2024-01-01", endTime: "2024-01-02" };
const op = (name: string) => usgsProvider.operations.find((o) => o.name === "usgs." + name)!;
let last: ProviderRequest;
async function call(name: string, input: unknown, response: unknown, status = 200) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        last = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(response)]) };
      },
    },
  });
}
test("USGS count and catalog pages preserve exact time, antimeridian selection and one-based offset", async () => {
  assert.equal(extensions.packageContract("usgs")?.operations.length, 5);
  const selection = {
    ...dates,
    region: { kind: "box", minLatitude: -20, maxLatitude: 5, minLongitude: 170, maxLongitude: 190 },
    minMagnitude: 0,
    updatedAfter: "2024-01-01T12:00:00Z",
  };
  const result = { count: 2, maxAllowed: 20000 };
  assert.deepEqual(await call("earthquakes.count", selection, result), result);
  const url = new URL(last.path, last.host);
  assert.equal(url.origin, "https://earthquake.usgs.gov");
  assert.equal(url.pathname, "/fdsnws/event/1/count");
  assert.equal(url.searchParams.get("minmagnitude"), "0");
  assert.equal(url.searchParams.get("maxlongitude"), "190");
  assert.equal(url.searchParams.get("updatedafter"), selection.updatedAfter);
  assert.equal(url.searchParams.has("offset"), false);
  assert.deepEqual(
    await call(
      "earthquakes.query",
      { ...selection, offset: 11, limit: 5, orderBy: "time-asc" },
      empty,
    ),
    empty,
  );
  const paged = new URL(last.path, last.host);
  assert.equal(paged.searchParams.get("offset"), "11");
  assert.equal(paged.searchParams.get("limit"), "5");
  assert.equal(paged.searchParams.get("orderby"), "time-asc");
  assert.ok(!op("earthquakes.query").input.safeParse({ ...selection, offset: 0 }).success);
  assert.ok(
    !op("earthquakes.count").input.safeParse({ ...selection, endTime: "2023-12-10" }).success,
  );
  assert.ok(
    !op("earthquakes.query").input.safeParse({
      ...selection,
      region: { ...selection.region, maxLongitude: 0 },
    }).success,
  );
});
test("USGS projects detail records, keeps unknown magnitudes and uses fixed feeds", async () => {
  assert.deepEqual(
    await call(
      "earthquakes.get",
      { eventId: id },
      {
        ...feature,
        properties: { ...feature.properties, products: { shakemap: [{ contents: {} }] } },
      },
    ),
    feature,
  );
  assert.equal(last.path, "/fdsnws/event/1/query?format=geojson&eventid=test123");
  const result = { ...empty, features: [feature], bbox: [-123, 44, 7.5, -123, 44, 7.5] };
  assert.deepEqual(await call("feeds.recent", { threshold: "4.5", period: "day" }, result), result);
  assert.equal(last.path, "/earthquakes/feed/v1.0/summary/4.5_day.geojson");
  assert.ok(!op("feeds.recent").input.safeParse({ threshold: "../detail", period: "day" }).success);
  await assert.rejects(call("earthquakes.get", { eventId: id }, empty), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call("earthquakes.get", { eventId: id }, "private diagnostic", 404), {
    code: "provider-http-error",
    upstreamStatus: 404,
  });
});
