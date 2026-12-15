// The wire header is itself a K value of type pattern[] from core.k.
// Its edge labels use the same string[] pattern as textual literals.
import { cloneSubpattern } from "../../Value.mjs";

export const CORE_PATTERN_PROPERTY_LIST = [
  ["closed-union", [["cons", 1], ["nil", 3]]],
  ["closed-product", [["car", 2], ["cdr", 0]]],
  ["closed-union", [["any", 3], ["closed-product", 4], ["closed-union", 4], ["open-product", 4], ["open-union", 4]]],
  ["closed-product", []],
  ["closed-union", [["cons", 5], ["nil", 3]]],
  ["closed-product", [["car", 6], ["cdr", 4]]],
  ["closed-product", [["label", 7], ["target", 25]]],
  ["closed-union", [["cons", 8], ["nil", 3]]],
  ["closed-product", [["car", 9], ["cdr", 7]]],
  ["closed-union", [["ascii", 10], ["bmp_common", 12], ["bmp_private_use", 17], ["plane0", 20], ["supplementary_plane1", 21], ["supplementary_planes2_16", 22]]],
  ["closed-product", [["0", 11], ["1", 11], ["2", 11], ["3", 11], ["4", 11], ["5", 11], ["6", 11]]],
  ["closed-union", [["0", 3], ["1", 3]]],
  ["closed-product", [["hi", 13], ["lo", 16]]],
  ["closed-union", [["h08_0F", 14], ["h10_7F", 10], ["h80_CF", 10], ["hD0_D7", 14], ["hF9", 3], ["hFA_FB", 15], ["hFC_FD", 15], ["hFE_FF", 15]]],
  ["closed-product", [["0", 11], ["1", 11], ["2", 11]]],
  ["closed-product", [["0", 11]]],
  ["closed-product", [["0", 11], ["1", 11], ["2", 11], ["3", 11], ["4", 11], ["5", 11], ["6", 11], ["7", 11]]],
  ["closed-product", [["hi", 18], ["lo", 16]]],
  ["closed-union", [["hE0_EF", 19], ["hF0_F7", 14], ["hF8", 3]]],
  ["closed-product", [["0", 11], ["1", 11], ["2", 11], ["3", 11]]],
  ["closed-product", [["0", 11], ["1", 11], ["10", 11], ["2", 11], ["3", 11], ["4", 11], ["5", 11], ["6", 11], ["7", 11], ["8", 11], ["9", 11]]],
  ["closed-product", [["lo", 16], ["mid", 16]]],
  ["closed-product", [["lo", 16], ["mid", 16], ["plane", 23]]],
  ["closed-union", [["p02_03", 15], ["p04_07", 24], ["p08_0F", 14], ["p10", 3]]],
  ["closed-product", [["0", 11], ["1", 11]]],
  ["closed-union", [["0", 25], ["1", 25], ["_", 3]]]
];

// Node 7 is the label field of edge[].
export const STRING_PATTERN_PROPERTY_LIST = cloneSubpattern(CORE_PATTERN_PROPERTY_LIST, 7);
