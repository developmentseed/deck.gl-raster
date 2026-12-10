import { Photometric, SampleFormat } from "@cogeotiff/core";
import type { RenderTileResult } from "@developmentseed/deck.gl-raster";
import type { RasterModule } from "@developmentseed/deck.gl-raster/gpu-modules";
import {
  BlackIsZero,
  CMYKToRGB,
  Colormap,
  CreateTexture,
  cieLabToRGB,
  FilterNoDataVal,
  GrayAlpha,
  MaskTexture,
  Opaque,
  WhiteIsZero,
} from "@developmentseed/deck.gl-raster/gpu-modules";
import type { GeoTIFF, Overview } from "@developmentseed/geotiff";
import {
  ColorInterp,
  parseColormap,
  toPixelInterleaved,
} from "@developmentseed/geotiff";
import type { Device, SamplerProps } from "@luma.gl/core";
import { Texture } from "@luma.gl/core";
import type { GetTileDataOptions } from "../cog-layer.js";
import { addAlphaChannel } from "./geotiff.js";
import {
  inferTextureFormat,
  isFilterable,
  resolveTextureFormat,
} from "./texture.js";

/**
 * The tile data returned by the default `getTileData` of {@link COGLayer}, and
 * the layer's default `DataT`.
 */
export type TextureDataT = {
  /** Tile height in pixels. */
  height: number;
  /** Tile width in pixels. */
  width: number;
  /** Byte length of the tile's pixel data plus its mask, if any. */
  byteLength: number;
  /** The tile's pixel data, uploaded as a GPU texture. */
  texture: Texture;
  /** The tile's mask as a single-channel texture, when the tile has a mask. */
  mask?: Texture;
};

/**
 * A raster module that can be "unresolved", meaning that its props may come
 * from the result of `getTileData`.
 *
 * In this case, one or more of the props may be a function that takes the
 * `getTileData` result and returns the actual prop value.
 */
// TODO: it would be nice to improve the generics here, to connect the type of
// the props allowed by the module to the return type of this function
type UnresolvedRasterModule<DataT> =
  | RasterModule
  | {
      module: RasterModule["module"];
      props?: Record<
        string,
        number | Texture | ((data: DataT) => number | Texture)
      >;
    };

export function inferRenderPipeline(
  geotiff: GeoTIFF,
  device: Device,
): {
  getTileData: (
    image: GeoTIFF | Overview,
    options: GetTileDataOptions,
  ) => Promise<TextureDataT>;
  renderTile: (data: TextureDataT) => RenderTileResult;
  /** Destroy the textures the pipeline shares across tiles. */
  destroy: () => void;
} {
  const { sampleFormat } = geotiff.cachedPrimaryImageTags;
  if (sampleFormat === null) {
    throw new Error("SampleFormat tag is required to infer render pipeline");
  }

  switch (sampleFormat[0]) {
    // Unsigned integers
    case SampleFormat.Uint:
      return createUnormPipeline(geotiff, device);
  }

  throw new Error(
    `Inferring render pipeline for non-unsigned integers not yet supported. Found SampleFormat: ${sampleFormat}`,
  );
}

/**
 * Create pipeline for visualizing unsigned-integer data.
 */
function createUnormPipeline(
  geotiff: GeoTIFF,
  device: Device,
): {
  getTileData: (
    image: GeoTIFF | Overview,
    options: GetTileDataOptions,
  ) => Promise<TextureDataT>;
  renderTile: (data: TextureDataT) => RenderTileResult;
  destroy: () => void;
} {
  const {
    bitsPerSample,
    colorMap,
    photometric,
    sampleFormat,
    samplesPerPixel,
    nodata,
  } = geotiff.cachedPrimaryImageTags;

  const renderPipeline: UnresolvedRasterModule<TextureDataT>[] = [
    {
      module: CreateTexture,
      props: {
        textureName: (data: TextureDataT) => data.texture,
      },
    },
  ];

  const alpha = alphaModule(geotiff);
  if (alpha) {
    renderPipeline.push(alpha);
  }

  if (nodata !== null) {
    // Since values are 0-1 for unorm textures, scale nodata to [0, 1]
    const maxVal = 2 ** bitsPerSample[0]! - 1;
    const noDataScaled = nodata / maxVal;

    renderPipeline.push({
      module: FilterNoDataVal,
      props: { value: noDataScaled },
    });
  }

  if (geotiff.maskImage !== null) {
    renderPipeline.push({
      module: MaskTexture,
      props: {
        // TODO: how to handle if mask failed to load and is undefined here
        maskTexture: (data: TextureDataT) => data.mask as Texture,
      },
    });
  }

  const toRGBModule = photometricInterpretationToRGB({
    count: samplesPerPixel,
    photometric,
    device,
    colorMap,
  });
  if (toRGBModule) {
    renderPipeline.push(toRGBModule);
  }

  // For palette images, use nearest-neighbor sampling, because indices into a
  // colormap can't be interpolated
  const samplerOptions: SamplerProps =
    photometric === Photometric.Palette
      ? {
          magFilter: "nearest",
          minFilter: "nearest",
        }
      : {
          magFilter: "linear",
          minFilter: "linear",
        };

  const getTileData = async (
    image: GeoTIFF | Overview,
    options: GetTileDataOptions,
  ) => {
    const { device, x, y, signal, pool } = options;
    const tile = await image.fetchTile(x, y, {
      boundless: false,
      pool,
      signal,
    });
    let { array } = tile;
    const { width, height, mask } = array;

    let numSamples = samplesPerPixel;

    // TODO: in the future, upload per-band textures directly to the GPU. See #772.
    if (array.layout === "band-separate") {
      array = toPixelInterleaved(array);
    }

    if (samplesPerPixel === 3) {
      // WebGL2 doesn't have an RGB-only texture format; it requires RGBA.
      array = addAlphaChannel(array);
      numSamples = 4;
    }

    const textureFormat = inferTextureFormat(
      // Add one sample for added alpha channel
      numSamples,
      bitsPerSample,
      sampleFormat,
    );
    const upload = resolveTextureFormat(device, textureFormat, array.data);
    let byteLength = upload.data.byteLength;
    const texture = device.createTexture({
      data: upload.data,
      format: upload.format,
      width,
      height,
      sampler: isFilterable(device, upload.format)
        ? samplerOptions
        : { magFilter: "nearest", minFilter: "nearest" },
    });

    let maskTexture: Texture | undefined;
    if (mask !== null) {
      maskTexture = device.createTexture({
        data: mask,
        // Single-channel 8-bit texture for the mask
        format: "r8unorm",
        width,
        height,
        // Use nearest filtering for the mask to avoid interpolated edges/halos
        sampler: {
          minFilter: "nearest",
          magFilter: "nearest",
        },
      });
      byteLength += mask.byteLength;
    }

    return {
      texture,
      mask: maskTexture,
      byteLength,
      height: array.height,
      width: array.width,
    };
  };
  const renderTile = (tileData: TextureDataT): RenderTileResult => {
    return {
      renderPipeline: renderPipeline.map((m, _i) => resolveModule(m, tileData)),
    };
  };

  // A palette image's colormap texture is shared by every tile
  const colormapTexture = toRGBModule?.props?.colormapTexture;
  const destroy = () => {
    if (colormapTexture instanceof Texture) {
      colormapTexture.destroy();
    }
  };

  return { getTileData, renderTile, destroy };
}

/**
 * The module that sets alpha from the image's bands, or `null` when the
 * texture's alpha channel is already right.
 *
 * A four-band RGB texture draws its fourth band as alpha, which is wrong when
 * that band isn't alpha. A two-band gray texture samples its alpha band into
 * `color.g`, which the gray-to-RGB module overwrites.
 */
function alphaModule(geotiff: GeoTIFF): RasterModule | null {
  const { photometric, samplesPerPixel } = geotiff.cachedPrimaryImageTags;
  switch (photometric) {
    case Photometric.Rgb:
      if (
        samplesPerPixel === 4 &&
        geotiff.colorInterp[3] !== ColorInterp.ALPHA
      ) {
        return { module: Opaque };
      }
      return null;
    case Photometric.MinIsBlack:
    case Photometric.MinIsWhite:
      if (
        samplesPerPixel === 2 &&
        geotiff.colorInterp[1] === ColorInterp.ALPHA
      ) {
        return { module: GrayAlpha };
      }
      return null;
    default:
      return null;
  }
}

function photometricInterpretationToRGB({
  count,
  colorMap,
  device,
  photometric,
}: {
  count: number;
  colorMap?: Uint16Array;
  device: Device;
  photometric: Photometric;
}): RasterModule | null {
  // These conversions read every band, so they apply whatever the band count
  switch (photometric) {
    // Not sure why cogeotiff calls this "Separated", but it means CMYK
    case Photometric.Separated:
      return {
        module: CMYKToRGB,
      };
    case Photometric.Cielab:
      return {
        module: cieLabToRGB,
      };
  }

  if (count === 3 || count === 4) {
    // Interpret any other 3-band or 4-band image as RGB/RGBA
    return null;
  }

  switch (photometric) {
    case Photometric.MinIsWhite: {
      return {
        module: WhiteIsZero,
      };
    }
    case Photometric.MinIsBlack: {
      return {
        module: BlackIsZero,
      };
    }
    case Photometric.Rgb:
      return null;
    case Photometric.Palette: {
      if (!colorMap) {
        throw new Error(
          "ColorMap is required for PhotometricInterpretation Palette",
        );
      }
      const { data, width, height } = parseColormap(colorMap);
      const cmapTexture = device.createTexture({
        dimension: "2d-array",
        data,
        format: "rgba8unorm",
        width,
        height,
        depth: 1,
        mipLevels: 1,
        sampler: {
          minFilter: "nearest",
          magFilter: "nearest",
          addressModeU: "clamp-to-edge",
          addressModeV: "clamp-to-edge",
          addressModeW: "clamp-to-edge",
        },
      });
      return {
        module: Colormap,
        props: {
          colormapTexture: cmapTexture,
        },
      };
    }

    case Photometric.Ycbcr:
      // @developmentseed/geotiff currently uses canvas to parse JPEG-compressed
      // YCbCr images, which means the YCbCr->RGB conversion is already done by
      // the browser's image decoder
      return null;

    default:
      throw new Error(`Unsupported PhotometricInterpretation ${photometric}`);
  }
}

/**
 * If any prop of any module is a function, replace that prop value with the
 * result of that function
 */
function resolveModule<T>(m: UnresolvedRasterModule<T>, data: T): RasterModule {
  const { module, props } = m;

  if (!props) {
    return { module };
  }

  const resolvedProps: Record<string, number | Texture> = {};
  for (const [key, value] of Object.entries(props)) {
    const newValue = typeof value === "function" ? value(data) : value;
    if (newValue !== undefined) {
      resolvedProps[key] = newValue;
    }
  }

  return { module, props: resolvedProps };
}
