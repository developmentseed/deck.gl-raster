import { TiffTagGeo } from "@cogeotiff/core";
import { parseWkt } from "@developmentseed/proj";
import { describe, expect, it } from "vitest";
import { crsFromGeoKeys } from "../src/crs.js";
import { extractGeoKeyDirectory } from "../src/ifd.js";
import { loadGeoTIFF } from "./helpers.js";

describe("test CRS", () => {
  it("returns EPSG code", async () => {
    const geotiff = await loadGeoTIFF(
      "uint8_rgb_deflate_block64_cog",
      "rasterio",
    );
    const crs = geotiff.crs;
    expect(crs).toEqual(4326);
  });
});

/**
 * Expected PROJJSON for nlcd_landcover.tif — a user-defined Albers Equal Area
 * projected CRS over WGS84, built from raw geo keys (no EPSG fetch).
 *
 * Note: differs from `gdalinfo` output in that we don't emit EPSG `id` fields
 * on the method/parameters (we don't have an EPSG registry) and we use
 * geodeticCitation ("WGS 84") as the datum/ellipsoid name rather than the
 * canonical "World Geodetic System 1984".
 */
const NLCD_EXPECTED = {
  $schema: "https://proj.org/schemas/v0.7/projjson.schema.json",
  type: "ProjectedCRS",
  name: "AEA        WGS84",
  base_crs: {
    type: "GeographicCRS",
    name: "WGS 84",
    datum: {
      type: "GeodeticReferenceFrame",
      name: "WGS 84",
      ellipsoid: {
        name: "WGS 84",
        semi_major_axis: 6378137,
        inverse_flattening: 298.257223563,
      },
      prime_meridian: { name: "Greenwich", longitude: 0 },
    },
    coordinate_system: {
      subtype: "ellipsoidal",
      axis: [
        {
          name: "Geodetic latitude",
          abbreviation: "Lat",
          direction: "north",
          unit: "degree",
        },
        {
          name: "Geodetic longitude",
          abbreviation: "Lon",
          direction: "east",
          unit: "degree",
        },
      ],
    },
  },
  conversion: {
    name: "Albers Equal Area",
    method: { name: "Albers Equal Area" },
    parameters: [
      { name: "Latitude of false origin", value: 23, unit: "degree" },
      { name: "Longitude of false origin", value: -96, unit: "degree" },
      {
        name: "Latitude of 1st standard parallel",
        value: 29.5,
        unit: "degree",
      },
      {
        name: "Latitude of 2nd standard parallel",
        value: 45.5,
        unit: "degree",
      },
      { name: "Easting at false origin", value: 0, unit: "metre" },
      { name: "Northing at false origin", value: 0, unit: "metre" },
    ],
  },
  coordinate_system: {
    subtype: "Cartesian",
    axis: [
      { name: "Easting", abbreviation: "E", direction: "east", unit: "metre" },
      {
        name: "Northing",
        abbreviation: "N",
        direction: "north",
        unit: "metre",
      },
    ],
  },
};

describe("test GeoKey CRS parsing", () => {
  it("can parse user-defined projected CRS from GeoKeys", async () => {
    const geotiff = await loadGeoTIFF("nlcd_landcover", "nlcd");
    const crs = geotiff.crs;

    expect(crs).toEqual(NLCD_EXPECTED);

    // Verify wkt-parser can consume our PROJJSON and extract the fields
    // needed for TileMatrixSet construction (semi-major axis, units).
    if (typeof crs === "number") {
      throw new Error("expected PROJJSON, got EPSG code");
    }
    const proj = parseWkt(crs);
    expect(proj.a).toBe(6378137);
    expect(proj.units).toBe("meter");
    expect(proj.projName).toBe("Albers Equal Area");
  });

  it("can parse an ESRI PE String citation under a user-defined model type", async () => {
    // hfp_2017_100m_v1-2_cog: GTModelTypeGeoKey = 32767 (ModelTypeUserDefined),
    // CRS only reconstructable from the `ESRI PE String = ...` citation.
    const geotiff = await loadGeoTIFF(
      "hfp_2017_100m_v1-2_cog",
      "source-coop-vizzuality",
    );
    const crs = geotiff.crs;

    if (typeof crs !== "string") {
      throw new Error("expected raw WKT string for ESRI PE String CRS");
    }
    expect(crs.startsWith("PROJCS[")).toBe(true);
    expect(crs).toContain("Mollweide");

    // wkt-parser must be able to consume the WKT for downstream TMS use.
    const proj = parseWkt(crs);
    expect(proj.projName).toBe("Mollweide");
    expect(proj.units).toBe("meter");
    expect(proj.a ?? proj.datum?.a).toBe(6378137);
  });
});

/**
 * Parameters of New Brunswick Stereographic (equivalent to EPSG:2953), in the
 * order the Oblique Stereographic and Stereographic conversions emit them.
 */
const NEW_BRUNSWICK_STEREOGRAPHIC_PARAMETERS = [
  { name: "Latitude of natural origin", value: 46.5, unit: "degree" },
  { name: "Longitude of natural origin", value: -66.5, unit: "degree" },
  { name: "Scale factor at natural origin", value: 0.999912, unit: "unity" },
  { name: "False easting", value: 2500000, unit: "metre" },
  { name: "False northing", value: 7500000, unit: "metre" },
];

describe("user-defined projection parameters", () => {
  it("reads the Oblique Stereographic origin from ProjNatOrigin* keys", async () => {
    // https://github.com/source-cooperative/cog-viewer/issues/40
    const geotiff = await loadGeoTIFF(
      "O2308000_7586000_cog",
      "source-coop-dataforcanada",
    );

    expect(geotiff.crs).toMatchObject({
      conversion: {
        method: { name: "Oblique Stereographic" },
        parameters: NEW_BRUNSWICK_STEREOGRAPHIC_PARAMETERS,
      },
    });
  });

  it("reads the Stereographic scale factor from ProjScaleAtNatOriginGeoKey", async () => {
    // GDAL writes CT_Stereographic with the origin in ProjCenter{Lat,Long} but
    // the scale factor in ProjScaleAtNatOrigin.
    const { gkd } = await loadGeoTIFF(
      "O2308000_7586000_cog",
      "source-coop-dataforcanada",
    );
    const crs = crsFromGeoKeys({
      ...gkd,
      projMethod: 14,
      projCenterLat: gkd.projNatOriginLat,
      projCenterLong: gkd.projNatOriginLong,
      projNatOriginLat: null,
      projNatOriginLong: null,
    });

    expect(crs).toMatchObject({
      conversion: {
        method: { name: "Stereographic" },
        parameters: NEW_BRUNSWICK_STEREOGRAPHIC_PARAMETERS,
      },
    });
  });
});

describe("user-defined projected CRS in feet", () => {
  // NAD83 / Kentucky Single Zone (ftUS), equivalent to EPSG:3089.
  // https://github.com/developmentseed/deck.gl-raster/issues/896
  const keys = new Map<TiffTagGeo, unknown>([
    [TiffTagGeo.GTModelTypeGeoKey, 1],
    [TiffTagGeo.GeodeticCitationGeoKey, "NAD83"],
    [TiffTagGeo.EllipsoidSemiMajorAxisGeoKey, 6378137],
    [TiffTagGeo.EllipsoidInvFlatteningGeoKey, 298.257222101],
    [TiffTagGeo.ProjectedCRSGeoKey, 32767],
    [TiffTagGeo.ProjMethodGeoKey, 8],
    [TiffTagGeo.ProjStdParallel1GeoKey, 37.0833333333333],
    [TiffTagGeo.ProjStdParallel2GeoKey, 38.6666666666667],
    [TiffTagGeo.ProjFalseOriginLongGeoKey, -85.75],
    [TiffTagGeo.ProjFalseOriginLatGeoKey, 36.3333333333333],
    [TiffTagGeo.ProjFalseOriginEastingGeoKey, 4921250],
    [TiffTagGeo.ProjFalseOriginNorthingGeoKey, 3280833.333],
  ]);
  const gkd = extractGeoKeyDirectory({
    valueGeo: (key: TiffTagGeo) => keys.get(key),
  } as any);

  it.each([
    { name: "US survey foot", projLinearUnits: 9003, metres: 1200 / 3937 },
    { name: "foot", projLinearUnits: 9002, metres: 0.3048 },
  ])(
    "converts the false origin and the axes from $name",
    ({ name, projLinearUnits, metres }) => {
      const crs = crsFromGeoKeys({ ...gkd, projLinearUnits });
      if (typeof crs !== "object") {
        throw new Error("expected PROJJSON");
      }
      const proj = parseWkt(crs);
      expect(proj.x0).toBeCloseTo(4921250 * metres, 3);
      expect(proj.y0).toBeCloseTo(3280833.333 * metres, 3);
      expect(proj.to_meter).toBeCloseTo(metres, 12);
      expect(proj.units).toBe(name.toLowerCase());
    },
  );
});

/**
 * GeoKeys of the World Cylindrical Equal Area (ESRI:54034) COG from
 * https://github.com/developmentseed/deck.gl-raster/issues/649. GDAL writes
 * the same keys for any Cylindrical Equal Area CRS without an EPSG code;
 * ProjMethodGeoKey 28 is libgeotiff's CT_CylindricalEqualArea.
 */
const WORLD_CYLINDRICAL_EQUAL_AREA_GEO_KEYS = new Map<TiffTagGeo, unknown>([
  [TiffTagGeo.GTModelTypeGeoKey, 1],
  [TiffTagGeo.GTRasterTypeGeoKey, 1],
  [TiffTagGeo.GTCitationGeoKey, "World_Cylindrical_Equal_Area"],
  [TiffTagGeo.GeodeticCRSGeoKey, 32767],
  [TiffTagGeo.GeodeticCitationGeoKey, "GCS Name = WGS 84|Primem = Greenwich|"],
  [TiffTagGeo.GeodeticDatumGeoKey, 6326],
  [TiffTagGeo.GeogAngularUnitsGeoKey, 9102],
  [TiffTagGeo.EllipsoidSemiMajorAxisGeoKey, 6378137],
  [TiffTagGeo.EllipsoidInvFlatteningGeoKey, 298.257223563],
  [TiffTagGeo.PrimeMeridianLongitudeGeoKey, 0],
  [TiffTagGeo.ProjectedCRSGeoKey, 32767],
  [TiffTagGeo.ProjectionGeoKey, 32767],
  [TiffTagGeo.ProjMethodGeoKey, 28],
  [TiffTagGeo.ProjLinearUnitsGeoKey, 9001],
  [TiffTagGeo.ProjStdParallel1GeoKey, 0],
  [TiffTagGeo.ProjNatOriginLongGeoKey, 0],
  [TiffTagGeo.ProjFalseEastingGeoKey, 0],
  [TiffTagGeo.ProjFalseNorthingGeoKey, 0],
]);

describe("Cylindrical Equal Area", () => {
  // A stand-in TIFF image that only answers GeoKey lookups.
  const gkd = extractGeoKeyDirectory({
    valueGeo: (key: TiffTagGeo) =>
      WORLD_CYLINDRICAL_EQUAL_AREA_GEO_KEYS.get(key),
  } as any);

  it.each([
    { name: "World Cylindrical Equal Area", projStdParallel1: 0 },
    // ESRI:54017, which GDAL writes with the same keys apart from this one.
    { name: "World Behrmann", projStdParallel1: 30 },
  ])(
    "builds a Lambert Cylindrical Equal Area conversion for $name",
    ({ projStdParallel1 }) => {
      expect(crsFromGeoKeys({ ...gkd, projStdParallel1 })).toMatchObject({
        conversion: {
          method: { name: "Lambert Cylindrical Equal Area" },
          parameters: [
            {
              name: "Latitude of 1st standard parallel",
              value: projStdParallel1,
              unit: "degree",
            },
            { name: "Longitude of natural origin", value: 0, unit: "degree" },
            { name: "False easting", value: 0, unit: "metre" },
            { name: "False northing", value: 0, unit: "metre" },
          ],
        },
      });
    },
  );

  it("still rejects a coordinate transformation type it can't map", () => {
    // 19 is CT_Gnomonic.
    expect(() => crsFromGeoKeys({ ...gkd, projMethod: 19 })).toThrow(
      "Unsupported coordinate transformation type: 19",
    );
  });
});
