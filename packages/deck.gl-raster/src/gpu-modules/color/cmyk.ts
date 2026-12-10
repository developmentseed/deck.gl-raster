import type { ShaderModule } from "@luma.gl/shadertools";

const shader = /* glsl */ `
  vec3 cmykToRgb(vec4 cmyk) {
    // cmyk in [0.0, 1.0]
    float invK = 1.0 - cmyk.a;

    return vec3(
        (1.0 - cmyk.r) * invK,
        (1.0 - cmyk.g) * invK,
        (1.0 - cmyk.b) * invK
    );
  }
`;

/**
 * A shader module that converts CMYK input (RGBA channels read as C, M, Y,
 * K) to RGB. For TIFFs with `PhotometricInterpretation = 5` (Separated /
 * CMYK).
 *
 * The fourth channel is K, not alpha, so the result is opaque.
 */
export const CMYKToRGB = {
  name: "cmyk-to-rgb",
  inject: {
    "fs:#decl": shader,
    "fs:DECKGL_FILTER_COLOR": /* glsl */ `
      color = vec4(cmykToRgb(color), 1.0);
    `,
  },
} as const satisfies ShaderModule;
