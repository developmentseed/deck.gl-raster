import type { ShaderModule } from "@luma.gl/shadertools";

const shader = /* glsl */ `
  const vec3 D65 = vec3(
      0.95047, // Xn
      1.00000, // Yn
      1.08883 // Zn
  );

  vec3 cielabToRgb(vec3 labTex) {
    // labTex in [0,1] from an RGB8 texture. TIFF stores L* from 0 to 100 as
    // 0 to 255, and a* and b* as signed 8-bit integers, which an unsigned
    // texture reads as 0 to 255.
    float L = labTex.r * 100.0;
    float a = labTex.g * 255.0;
    a -= step(127.5, a) * 256.0;
    float b = labTex.b * 255.0;
    b -= step(127.5, b) * 256.0;

    float y = (L + 16.0) / 116.0;
    float x = (a / 500.0) + y;
    float z = y - (b / 200.0);

    vec3 xyz;
    vec3 v = vec3(x, y, z);
    vec3 v3 = v * v * v;

    xyz = D65 * mix(
      (v - 16.0 / 116.0) / 7.787,
      v3,
      step(0.008856, v3)
    );

    // GLSL fills a mat3 column by column, so these rows of the XYZ to linear
    // sRGB matrix become its columns, and xyz goes on the left
    vec3 rgb = xyz * mat3(
      3.2406, -1.5372, -0.4986,
      -0.9689, 1.8758, 0.0415,
      0.0557, -0.2040, 1.0570
    );

    // sRGB gamma
    rgb = mix(
      12.92 * rgb,
      1.055 * pow(rgb, vec3(1.0 / 2.4)) - 0.055,
      step(0.0031308, rgb)
    );

    return clamp(rgb, 0.0, 1.0);
  }
`;

/**
 * A shader module that converts CIE L\*a\*b\* input (RGB channels read as L,
 * a, b on a D65 white point) to sRGB. For TIFFs with
 * `PhotometricInterpretation = 8` (CIELab) and 8 bits per sample.
 */
export const cieLabToRGB = {
  name: "cielab-to-rgb",
  inject: {
    "fs:#decl": shader,
    "fs:DECKGL_FILTER_COLOR": /* glsl */ `
      color.rgb = cielabToRgb(color.rgb);
    `,
  },
} as const satisfies ShaderModule;
