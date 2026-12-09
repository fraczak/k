# --lib lib/ieee.k --use bit[] sign[] exp11[] frac52[] float64[] all_ones_exponent? exp0 finite_float64? frac0 inf_float64? nan_float64? neg_inf neg_zero negate_float64 pos_inf pos_zero qnan zero_exponent? zero_float64?
-- IEEE binary64 arithmetic.

0   = {} |0 ?bit[];
1   = {} |1 ?bit[];
0?  = ?X /0 |0 ?X;
1?  = ?X /1 |1 ?X;

+   = {} |"+" ?sign[];
-   = {} |"-" ?sign[];
+?  = ?sign[] /"+" +;
-?  = ?sign[] /"-" -;

not_bit = ?bit[] < /0 1, /1 0 > ?bit[];
and_bit = ?{ bit[] x, bit[] y } <
  { .x 0? _x, .y ?bit[] _y } 0,
  { .x 1? _x, .y ?bit[] y } .y
> ?bit[];
or_bit = ?{ bit[] x, bit[] y } <
  { .x 1? _x, .y ?bit[] _y } 1,
  { .x 0? _x, .y ?bit[] y } .y
> ?bit[];
xor_bit = ?{ bit[] x, bit[] y } <
  { .x 0? _x, .y ?bit[] y } .y,
  { .x 1? _x, .y ?bit[] y } .y not_bit
> ?bit[];

// Arithmetic-specific patterns and ripple-carry helpers.

// Small utility products for pairing bits or signs.
bit_pair[] = { bit[] x, bit[] y };
sign_pair[] = { sign[] x, sign[] y };

// Comparator states and result lattice (accounts for NaN unordered case).
cmp_state[] = < {} eq, {} gt, {} lt >;
cmp[] = < {} eq_exact, {} eq_zero, {} gt, {} lt, {} unordered_nan >;

// Rounding and exception flags per operation.

flags_add[] = <
  {} none, {} invalid, {} overflow, {} underflow, {} inexact
>;
flags_sub[] = <
  {} none, {} invalid, {} overflow, {} underflow, {} inexact
>;
flags_mul[] = <
  {} none, {} invalid, {} overflow, {} underflow, {} inexact
>;
flags_div[] = <
  {} none, {} invalid, {} div_by_zero,
  {} overflow, {} underflow, {} inexact
>;

// Bundles pairing an arithmetic result with its raised flags.
add_result[] = { float64[] result, flags_add[] flags };
sub_result[] = { float64[] result, flags_sub[] flags };
mul_result[] = { float64[] result, flags_mul[] flags };
div_result[] = { float64[] result, flags_div[] flags };

// Common products for operand pairs and extended significands.
float_pair[] = { float64[] x, float64[] y };
sig53[] = {
  bit[] 00, bit[] 01, bit[] 02, bit[] 03, bit[] 04, bit[] 05,
  bit[] 06, bit[] 07, bit[] 08, bit[] 09, bit[] 10, bit[] 11,
  bit[] 12, bit[] 13, bit[] 14, bit[] 15, bit[] 16, bit[] 17,
  bit[] 18, bit[] 19, bit[] 20, bit[] 21, bit[] 22, bit[] 23,
  bit[] 24, bit[] 25, bit[] 26, bit[] 27, bit[] 28, bit[] 29,
  bit[] 30, bit[] 31, bit[] 32, bit[] 33, bit[] 34, bit[] 35,
  bit[] 36, bit[] 37, bit[] 38, bit[] 39, bit[] 40, bit[] 41,
  bit[] 42, bit[] 43, bit[] 44, bit[] 45, bit[] 46, bit[] 47,
  bit[] 48, bit[] 49, bit[] 50, bit[] 51, bit[] 52
};
sig56[] = {
  bit[] 00, bit[] 01, bit[] 02, bit[] 03, bit[] 04, bit[] 05,
  bit[] 06, bit[] 07, bit[] 08, bit[] 09, bit[] 10, bit[] 11,
  bit[] 12, bit[] 13, bit[] 14, bit[] 15, bit[] 16, bit[] 17,
  bit[] 18, bit[] 19, bit[] 20, bit[] 21, bit[] 22, bit[] 23,
  bit[] 24, bit[] 25, bit[] 26, bit[] 27, bit[] 28, bit[] 29,
  bit[] 30, bit[] 31, bit[] 32, bit[] 33, bit[] 34, bit[] 35,
  bit[] 36, bit[] 37, bit[] 38, bit[] 39, bit[] 40, bit[] 41,
  bit[] 42, bit[] 43, bit[] 44, bit[] 45, bit[] 46, bit[] 47,
  bit[] 48, bit[] 49, bit[] 50, bit[] 51, bit[] 52, bit[] 53,
  bit[] 54, bit[] 55
};

// Helper shapes for ripple-carry adders and small shifts.
exp_sum[] = { exp11[] sum, bit[] carry };
sig56_sum[] = { sig56[] sum, bit[] carry };
adder_out[] = { bit[] sum, bit[] carry };
shift6[] = { bit[] 0, bit[] 1, bit[] 2, bit[] 3, bit[] 4, bit[] 5 };

// Pairings used during exponent/fraction comparisons.
exp_pair[]  = { exp11[] x, exp11[] y };
frac_pair[] = { frac52[] x, frac52[] y };

// Comparator pipelines carry current state alongside bit pairs.
cmp_step_in[]  = { bit_pair[] bits, cmp_state[] state };
cmp_exp_ctx[]  = { exp_pair[] pair, cmp_state[] state };
cmp_frac_ctx[] = { frac_pair[] pair, cmp_state[] state };

// Flag constructors for exception enums.
none = {} |none;
invalid = {} |invalid;
overflow = {} |overflow;
underflow = {} |underflow;
inexact = {} |inexact;
div_by_zero = {} |div_by_zero;

// 3-input XOR helper.
xor_abc =
  {{.a x, .b y} xor_bit x, .c y} xor_bit;

// Single-bit full adder: sum plus carry-out.
full_adder =
  {
    {.a a, .b b, .c_in c} xor_abc sum,
    {
      {.a x, .b y} and_bit x,
      {{.a x, .b y} xor_bit x, .c_in y} and_bit y
    } or_bit carry
  } ;

// Bitwise inversion across the 11-bit exponent field.
exp11_not =  {
  .10 not_bit 10,
  .09 not_bit 09,
  .08 not_bit 08,
  .07 not_bit 07,
  .06 not_bit 06,
  .05 not_bit 05,
  .04 not_bit 04,
  .03 not_bit 03,
  .02 not_bit 02,
  .01 not_bit 01,
  .00 not_bit 00
} ;

// Ripple-carry add for two exp11 fields with an incoming carry.
exp11_add_cin =
  {
    .x x,
    .y y,
    .c_in c_in,
    {.x .10 a, .y .10 b, .c_in c_in} full_adder fa0
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    {.x .09 a, .y .09 b, .fa0.carry c_in} full_adder fa1
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    {.x .08 a, .y .08 b, .fa1.carry c_in} full_adder fa2
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    {.x .07 a, .y .07 b, .fa2.carry c_in} full_adder fa3
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    {.x .06 a, .y .06 b, .fa3.carry c_in} full_adder fa4
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    {.x .05 a, .y .05 b, .fa4.carry c_in} full_adder fa5
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    .fa5 fa5,
    {.x .04 a, .y .04 b, .fa5.carry c_in} full_adder fa6
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    .fa5 fa5,
    .fa6 fa6,
    {.x .03 a, .y .03 b, .fa6.carry c_in} full_adder fa7
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    .fa5 fa5,
    .fa6 fa6,
    .fa7 fa7,
    {.x .02 a, .y .02 b, .fa7.carry c_in} full_adder fa8
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    .fa5 fa5,
    .fa6 fa6,
    .fa7 fa7,
    .fa8 fa8,
    {.x .01 a, .y .01 b, .fa8.carry c_in} full_adder fa9
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    .fa5 fa5,
    .fa6 fa6,
    .fa7 fa7,
    .fa8 fa8,
    .fa9 fa9,
    {.x .00 a, .y .00 b, .fa9.carry c_in} full_adder fa10
  }
  {
    {.fa0.sum 10, .fa1.sum 09, .fa2.sum 08, .fa3.sum 07, .fa4.sum 06, .fa5.sum 05, .fa6.sum 04, .fa7.sum 03, .fa8.sum 02, .fa9.sum 01, .fa10.sum 00} sum,
    .fa10.carry carry
  } ;

// Unsigned add of two exp11 values; exposes carry-out.
exp11_add =  {.x x, .y y, 0 c_in} exp11_add_cin ;

// Two's-complement subtract for exp11 (x - y).
exp11_sub =
  {.x x, (.y exp11_not) y, 1 c_in}
  exp11_add_cin
  ;

// Convenience projection: subtract and return only the exponent sum.
exp11_sub_sum =
  {.x x, .y y} exp11_sub .sum
  ;

// Bitwise inversion over a 56-bit significand slice.
sig56_not =  {
  .55 not_bit 55,
  .54 not_bit 54,
  .53 not_bit 53,
  .52 not_bit 52,
  .51 not_bit 51,
  .50 not_bit 50,
  .49 not_bit 49,
  .48 not_bit 48,
  .47 not_bit 47,
  .46 not_bit 46,
  .45 not_bit 45,
  .44 not_bit 44,
  .43 not_bit 43,
  .42 not_bit 42,
  .41 not_bit 41,
  .40 not_bit 40,
  .39 not_bit 39,
  .38 not_bit 38,
  .37 not_bit 37,
  .36 not_bit 36,
  .35 not_bit 35,
  .34 not_bit 34,
  .33 not_bit 33,
  .32 not_bit 32,
  .31 not_bit 31,
  .30 not_bit 30,
  .29 not_bit 29,
  .28 not_bit 28,
  .27 not_bit 27,
  .26 not_bit 26,
  .25 not_bit 25,
  .24 not_bit 24,
  .23 not_bit 23,
  .22 not_bit 22,
  .21 not_bit 21,
  .20 not_bit 20,
  .19 not_bit 19,
  .18 not_bit 18,
  .17 not_bit 17,
  .16 not_bit 16,
  .15 not_bit 15,
  .14 not_bit 14,
  .13 not_bit 13,
  .12 not_bit 12,
  .11 not_bit 11,
  .10 not_bit 10,
  .09 not_bit 09,
  .08 not_bit 08,
  .07 not_bit 07,
  .06 not_bit 06,
  .05 not_bit 05,
  .04 not_bit 04,
  .03 not_bit 03,
  .02 not_bit 02,
  .01 not_bit 01,
  .00 not_bit 00
} ;

// 56-bit ripple-carry add with optional incoming carry.
// 14-bit ripple-carry adder
sig14[] = {
  bit[] 0, bit[] 1, bit[] 2, bit[] 3, bit[] 4, bit[] 5, bit[] 6,
  bit[] 7, bit[] 8, bit[] 9, bit[] 10, bit[] 11, bit[] 12, bit[] 13
};
sig14_sum[] = { sig14[] sum, bit[] carry };
sig14_add_cin =
  {
    .x x,
    .y y,
    .c_in c_in,
    {.x .13 a, .y .13 b, .c_in c_in} full_adder fa0
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    {.x .12 a, .y .12 b, .fa0.carry c_in} full_adder fa1
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    {.x .11 a, .y .11 b, .fa1.carry c_in} full_adder fa2
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    {.x .10 a, .y .10 b, .fa2.carry c_in} full_adder fa3
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    {.x .09 a, .y .09 b, .fa3.carry c_in} full_adder fa4
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    {.x .08 a, .y .08 b, .fa4.carry c_in} full_adder fa5
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    .fa5 fa5,
    {.x .07 a, .y .07 b, .fa5.carry c_in} full_adder fa6
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    .fa5 fa5,
    .fa6 fa6,
    {.x .06 a, .y .06 b, .fa6.carry c_in} full_adder fa7
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    .fa5 fa5,
    .fa6 fa6,
    .fa7 fa7,
    {.x .05 a, .y .05 b, .fa7.carry c_in} full_adder fa8
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    .fa5 fa5,
    .fa6 fa6,
    .fa7 fa7,
    .fa8 fa8,
    {.x .04 a, .y .04 b, .fa8.carry c_in} full_adder fa9
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    .fa5 fa5,
    .fa6 fa6,
    .fa7 fa7,
    .fa8 fa8,
    .fa9 fa9,
    {.x .03 a, .y .03 b, .fa9.carry c_in} full_adder fa10
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    .fa5 fa5,
    .fa6 fa6,
    .fa7 fa7,
    .fa8 fa8,
    .fa9 fa9,
    .fa10 fa10,
    {.x .02 a, .y .02 b, .fa10.carry c_in} full_adder fa11
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    .fa5 fa5,
    .fa6 fa6,
    .fa7 fa7,
    .fa8 fa8,
    .fa9 fa9,
    .fa10 fa10,
    .fa11 fa11,
    {.x .01 a, .y .01 b, .fa11.carry c_in} full_adder fa12
  }
  {
    .x x,
    .y y,
    .fa0 fa0,
    .fa1 fa1,
    .fa2 fa2,
    .fa3 fa3,
    .fa4 fa4,
    .fa5 fa5,
    .fa6 fa6,
    .fa7 fa7,
    .fa8 fa8,
    .fa9 fa9,
    .fa10 fa10,
    .fa11 fa11,
    .fa12 fa12,
    {.x .00 a, .y .00 b, .fa12.carry c_in} full_adder fa13
  }
  {
    {.fa0.sum 13, .fa1.sum 12, .fa2.sum 11, .fa3.sum 10, .fa4.sum 09, .fa5.sum 08, .fa6.sum 07, .fa7.sum 06, .fa8.sum 05, .fa9.sum 04, .fa10.sum 03, .fa11.sum 02, .fa12.sum 01, .fa13.sum 00} sum,
    .fa13.carry carry
  } ;

// 56-bit adder composed of 4x 14-bit adders
sig56_add_cin =
  {
    .x x,
    .y y,
    {
      {.x .55 13, .x .54 12, .x .53 11, .x .52 10, .x .51 09, .x .50 08, .x .49 07, .x .48 06, .x .47 05, .x .46 04, .x .45 03, .x .44 02, .x .43 01, .x .42 00} x,
      {.y .55 13, .y .54 12, .y .53 11, .y .52 10, .y .51 09, .y .50 08, .y .49 07, .y .48 06, .y .47 05, .y .46 04, .y .45 03, .y .44 02, .y .43 01, .y .42 00} y,
      .c_in c_in
    } sig14_add_cin b0
  }
  {
    .x x,
    .y y,
    .b0 b0,
    {
      {.x .41 13, .x .40 12, .x .39 11, .x .38 10, .x .37 09, .x .36 08, .x .35 07, .x .34 06, .x .33 05, .x .32 04, .x .31 03, .x .30 02, .x .29 01, .x .28 00} x,
      {.y .41 13, .y .40 12, .y .39 11, .y .38 10, .y .37 09, .y .36 08, .y .35 07, .y .34 06, .y .33 05, .y .32 04, .y .31 03, .y .30 02, .y .29 01, .y .28 00} y,
      .b0.carry c_in
    } sig14_add_cin b1
  }
  {
    .x x,
    .y y,
    .b0 b0,
    .b1 b1,
    {
      {.x .27 13, .x .26 12, .x .25 11, .x .24 10, .x .23 09, .x .22 08, .x .21 07, .x .20 06, .x .19 05, .x .18 04, .x .17 03, .x .16 02, .x .15 01, .x .14 00} x,
      {.y .27 13, .y .26 12, .y .25 11, .y .24 10, .y .23 09, .y .22 08, .y .21 07, .y .20 06, .y .19 05, .y .18 04, .y .17 03, .y .16 02, .y .15 01, .y .14 00} y,
      .b1.carry c_in
    } sig14_add_cin b2
  }
  {
    .b0 b0,
    .b1 b1,
    .b2 b2,
    {
      {.x .13 13, .x .12 12, .x .11 11, .x .10 10, .x .09 09, .x .08 08, .x .07 07, .x .06 06, .x .05 05, .x .04 04, .x .03 03, .x .02 02, .x .01 01, .x .00 00} x,
      {.y .13 13, .y .12 12, .y .11 11, .y .10 10, .y .09 09, .y .08 08, .y .07 07, .y .06 06, .y .05 05, .y .04 04, .y .03 03, .y .02 02, .y .01 01, .y .00 00} y,
      .b2.carry c_in
    } sig14_add_cin b3
  }
  {
    {
      .b0.sum.13 55, .b0.sum.12 54, .b0.sum.11 53, .b0.sum.10 52, .b0.sum.09 51, .b0.sum.08 50, .b0.sum.07 49, .b0.sum.06 48, .b0.sum.05 47, .b0.sum.04 46, .b0.sum.03 45, .b0.sum.02 44, .b0.sum.01 43, .b0.sum.00 42,
      .b1.sum.13 41, .b1.sum.12 40, .b1.sum.11 39, .b1.sum.10 38, .b1.sum.09 37, .b1.sum.08 36, .b1.sum.07 35, .b1.sum.06 34, .b1.sum.05 33, .b1.sum.04 32, .b1.sum.03 31, .b1.sum.02 30, .b1.sum.01 29, .b1.sum.00 28,
      .b2.sum.13 27, .b2.sum.12 26, .b2.sum.11 25, .b2.sum.10 24, .b2.sum.09 23, .b2.sum.08 22, .b2.sum.07 21, .b2.sum.06 20, .b2.sum.05 19, .b2.sum.04 18, .b2.sum.03 17, .b2.sum.02 16, .b2.sum.01 15, .b2.sum.00 14,
      .b3.sum.13 13, .b3.sum.12 12, .b3.sum.11 11, .b3.sum.10 10, .b3.sum.09 09, .b3.sum.08 08, .b3.sum.07 07, .b3.sum.06 06, .b3.sum.05 05, .b3.sum.04 04, .b3.sum.03 03, .b3.sum.02 02, .b3.sum.01 01, .b3.sum.00 00
    } sum,
    .b3.carry carry
  } ;
sig56_add =  {.x x, .y y, 0 c_in} sig56_add_cin ;

// Two's-complement subtract for sig56 (x - y).
sig56_sub =
  {.x x, (.y sig56_not) y, 1 c_in}
  sig56_add_cin
  ;

// Convenience projection: subtract and return only the significand sum.
sig56_sub_sum =
  {.x x, .y y} sig56_sub .sum
  ;

// Compare sig56 >= by inspecting subtract carry.
sig56_ge_bit =
  {.x x, .y y} sig56_sub .carry
  ;

// 1-bit mux controlled by sel.
mux_bit =
  <
    {.sel 0? if, .a then} .then,
    {.sel 1? if, .b then} .then
  > ;

# --- sig112 helpers (mul/div) ------------------------------------------------
// Wide 112-bit slice used for intermediate mul/div significands.
sig112[] = {
  bit[] 000, bit[] 001, bit[] 002, bit[] 003, bit[] 004, bit[] 005, bit[] 006, bit[] 007,
  bit[] 008, bit[] 009, bit[] 010, bit[] 011, bit[] 012, bit[] 013, bit[] 014, bit[] 015,
  bit[] 016, bit[] 017, bit[] 018, bit[] 019, bit[] 020, bit[] 021, bit[] 022, bit[] 023,
  bit[] 024, bit[] 025, bit[] 026, bit[] 027, bit[] 028, bit[] 029, bit[] 030, bit[] 031,
  bit[] 032, bit[] 033, bit[] 034, bit[] 035, bit[] 036, bit[] 037, bit[] 038, bit[] 039,
  bit[] 040, bit[] 041, bit[] 042, bit[] 043, bit[] 044, bit[] 045, bit[] 046, bit[] 047,
  bit[] 048, bit[] 049, bit[] 050, bit[] 051, bit[] 052, bit[] 053, bit[] 054, bit[] 055,
  bit[] 056, bit[] 057, bit[] 058, bit[] 059, bit[] 060, bit[] 061, bit[] 062, bit[] 063,
  bit[] 064, bit[] 065, bit[] 066, bit[] 067, bit[] 068, bit[] 069, bit[] 070, bit[] 071,
  bit[] 072, bit[] 073, bit[] 074, bit[] 075, bit[] 076, bit[] 077, bit[] 078, bit[] 079,
  bit[] 080, bit[] 081, bit[] 082, bit[] 083, bit[] 084, bit[] 085, bit[] 086, bit[] 087,
  bit[] 088, bit[] 089, bit[] 090, bit[] 091, bit[] 092, bit[] 093, bit[] 094, bit[] 095,
  bit[] 096, bit[] 097, bit[] 098, bit[] 099, bit[] 100, bit[] 101, bit[] 102, bit[] 103,
  bit[] 104, bit[] 105, bit[] 106, bit[] 107, bit[] 108, bit[] 109, bit[] 110, bit[] 111
};
// Helper shape: sum and carry for wide 112-bit arithmetic.
sig112_sum[] = { sig112[] sum, bit[] carry };
// Bitwise inversion across the 112-bit extended significand.
sig112_not =  {
  .111 not_bit 111,
  .110 not_bit 110,
  .109 not_bit 109,
  .108 not_bit 108,
  .107 not_bit 107,
  .106 not_bit 106,
  .105 not_bit 105,
  .104 not_bit 104,
  .103 not_bit 103,
  .102 not_bit 102,
  .101 not_bit 101,
  .100 not_bit 100,
  .099 not_bit 099,
  .098 not_bit 098,
  .097 not_bit 097,
  .096 not_bit 096,
  .095 not_bit 095,
  .094 not_bit 094,
  .093 not_bit 093,
  .092 not_bit 092,
  .091 not_bit 091,
  .090 not_bit 090,
  .089 not_bit 089,
  .088 not_bit 088,
  .087 not_bit 087,
  .086 not_bit 086,
  .085 not_bit 085,
  .084 not_bit 084,
  .083 not_bit 083,
  .082 not_bit 082,
  .081 not_bit 081,
  .080 not_bit 080,
  .079 not_bit 079,
  .078 not_bit 078,
  .077 not_bit 077,
  .076 not_bit 076,
  .075 not_bit 075,
  .074 not_bit 074,
  .073 not_bit 073,
  .072 not_bit 072,
  .071 not_bit 071,
  .070 not_bit 070,
  .069 not_bit 069,
  .068 not_bit 068,
  .067 not_bit 067,
  .066 not_bit 066,
  .065 not_bit 065,
  .064 not_bit 064,
  .063 not_bit 063,
  .062 not_bit 062,
  .061 not_bit 061,
  .060 not_bit 060,
  .059 not_bit 059,
  .058 not_bit 058,
  .057 not_bit 057,
  .056 not_bit 056,
  .055 not_bit 055,
  .054 not_bit 054,
  .053 not_bit 053,
  .052 not_bit 052,
  .051 not_bit 051,
  .050 not_bit 050,
  .049 not_bit 049,
  .048 not_bit 048,
  .047 not_bit 047,
  .046 not_bit 046,
  .045 not_bit 045,
  .044 not_bit 044,
  .043 not_bit 043,
  .042 not_bit 042,
  .041 not_bit 041,
  .040 not_bit 040,
  .039 not_bit 039,
  .038 not_bit 038,
  .037 not_bit 037,
  .036 not_bit 036,
  .035 not_bit 035,
  .034 not_bit 034,
  .033 not_bit 033,
  .032 not_bit 032,
  .031 not_bit 031,
  .030 not_bit 030,
  .029 not_bit 029,
  .028 not_bit 028,
  .027 not_bit 027,
  .026 not_bit 026,
  .025 not_bit 025,
  .024 not_bit 024,
  .023 not_bit 023,
  .022 not_bit 022,
  .021 not_bit 021,
  .020 not_bit 020,
  .019 not_bit 019,
  .018 not_bit 018,
  .017 not_bit 017,
  .016 not_bit 016,
  .015 not_bit 015,
  .014 not_bit 014,
  .013 not_bit 013,
  .012 not_bit 012,
  .011 not_bit 011,
  .010 not_bit 010,
  .009 not_bit 009,
  .008 not_bit 008,
  .007 not_bit 007,
  .006 not_bit 006,
  .005 not_bit 005,
  .004 not_bit 004,
  .003 not_bit 003,
  .002 not_bit 002,
  .001 not_bit 001,
  .000 not_bit 000
} ;
// 112-bit ripple-carry add with optional incoming carry.
// 112-bit adder composed of 2x 56-bit adders
sig112_add_cin =
  {
    .x x,
    .y y,
    {
      {.x .111 55, .x .110 54, .x .109 53, .x .108 52, .x .107 51, .x .106 50, .x .105 49, .x .104 48, .x .103 47, .x .102 46, .x .101 45, .x .100 44, .x .099 43, .x .098 42, .x .097 41, .x .096 40, .x .095 39, .x .094 38, .x .093 37, .x .092 36, .x .091 35, .x .090 34, .x .089 33, .x .088 32, .x .087 31, .x .086 30, .x .085 29, .x .084 28, .x .083 27, .x .082 26, .x .081 25, .x .080 24, .x .079 23, .x .078 22, .x .077 21, .x .076 20, .x .075 19, .x .074 18, .x .073 17, .x .072 16, .x .071 15, .x .070 14, .x .069 13, .x .068 12, .x .067 11, .x .066 10, .x .065 09, .x .064 08, .x .063 07, .x .062 06, .x .061 05, .x .060 04, .x .059 03, .x .058 02, .x .057 01, .x .056 00} x,
      {.y .111 55, .y .110 54, .y .109 53, .y .108 52, .y .107 51, .y .106 50, .y .105 49, .y .104 48, .y .103 47, .y .102 46, .y .101 45, .y .100 44, .y .099 43, .y .098 42, .y .097 41, .y .096 40, .y .095 39, .y .094 38, .y .093 37, .y .092 36, .y .091 35, .y .090 34, .y .089 33, .y .088 32, .y .087 31, .y .086 30, .y .085 29, .y .084 28, .y .083 27, .y .082 26, .y .081 25, .y .080 24, .y .079 23, .y .078 22, .y .077 21, .y .076 20, .y .075 19, .y .074 18, .y .073 17, .y .072 16, .y .071 15, .y .070 14, .y .069 13, .y .068 12, .y .067 11, .y .066 10, .y .065 09, .y .064 08, .y .063 07, .y .062 06, .y .061 05, .y .060 04, .y .059 03, .y .058 02, .y .057 01, .y .056 00} y,
      .c_in c_in
    } sig56_add_cin b0
  }
  {
    .b0 b0,
    {
      {.x .055 55, .x .054 54, .x .053 53, .x .052 52, .x .051 51, .x .050 50, .x .049 49, .x .048 48, .x .047 47, .x .046 46, .x .045 45, .x .044 44, .x .043 43, .x .042 42, .x .041 41, .x .040 40, .x .039 39, .x .038 38, .x .037 37, .x .036 36, .x .035 35, .x .034 34, .x .033 33, .x .032 32, .x .031 31, .x .030 30, .x .029 29, .x .028 28, .x .027 27, .x .026 26, .x .025 25, .x .024 24, .x .023 23, .x .022 22, .x .021 21, .x .020 20, .x .019 19, .x .018 18, .x .017 17, .x .016 16, .x .015 15, .x .014 14, .x .013 13, .x .012 12, .x .011 11, .x .010 10, .x .009 09, .x .008 08, .x .007 07, .x .006 06, .x .005 05, .x .004 04, .x .003 03, .x .002 02, .x .001 01, .x .000 00} x,
      {.y .055 55, .y .054 54, .y .053 53, .y .052 52, .y .051 51, .y .050 50, .y .049 49, .y .048 48, .y .047 47, .y .046 46, .y .045 45, .y .044 44, .y .043 43, .y .042 42, .y .041 41, .y .040 40, .y .039 39, .y .038 38, .y .037 37, .y .036 36, .y .035 35, .y .034 34, .y .033 33, .y .032 32, .y .031 31, .y .030 30, .y .029 29, .y .028 28, .y .027 27, .y .026 26, .y .025 25, .y .024 24, .y .023 23, .y .022 22, .y .021 21, .y .020 20, .y .019 19, .y .018 18, .y .017 17, .y .016 16, .y .015 15, .y .014 14, .y .013 13, .y .012 12, .y .011 11, .y .010 10, .y .009 09, .y .008 08, .y .007 07, .y .006 06, .y .005 05, .y .004 04, .y .003 03, .y .002 02, .y .001 01, .y .000 00} y,
      .b0.carry c_in
    } sig56_add_cin b1
  }
  {
    {
      .b0.sum.55 111, .b0.sum.54 110, .b0.sum.53 109, .b0.sum.52 108, .b0.sum.51 107, .b0.sum.50 106, .b0.sum.49 105, .b0.sum.48 104, .b0.sum.47 103, .b0.sum.46 102, .b0.sum.45 101, .b0.sum.44 100, .b0.sum.43 099, .b0.sum.42 098, .b0.sum.41 097, .b0.sum.40 096, .b0.sum.39 095, .b0.sum.38 094, .b0.sum.37 093, .b0.sum.36 092, .b0.sum.35 091, .b0.sum.34 090, .b0.sum.33 089, .b0.sum.32 088, .b0.sum.31 087, .b0.sum.30 086, .b0.sum.29 085, .b0.sum.28 084, .b0.sum.27 083, .b0.sum.26 082, .b0.sum.25 081, .b0.sum.24 080, .b0.sum.23 079, .b0.sum.22 078, .b0.sum.21 077, .b0.sum.20 076, .b0.sum.19 075, .b0.sum.18 074, .b0.sum.17 073, .b0.sum.16 072, .b0.sum.15 071, .b0.sum.14 070, .b0.sum.13 069, .b0.sum.12 068, .b0.sum.11 067, .b0.sum.10 066, .b0.sum.09 065, .b0.sum.08 064, .b0.sum.07 063, .b0.sum.06 062, .b0.sum.05 061, .b0.sum.04 060, .b0.sum.03 059, .b0.sum.02 058, .b0.sum.01 057, .b0.sum.00 056,
      .b1.sum.55 055, .b1.sum.54 054, .b1.sum.53 053, .b1.sum.52 052, .b1.sum.51 051, .b1.sum.50 050, .b1.sum.49 049, .b1.sum.48 048, .b1.sum.47 047, .b1.sum.46 046, .b1.sum.45 045, .b1.sum.44 044, .b1.sum.43 043, .b1.sum.42 042, .b1.sum.41 041, .b1.sum.40 040, .b1.sum.39 039, .b1.sum.38 038, .b1.sum.37 037, .b1.sum.36 036, .b1.sum.35 035, .b1.sum.34 034, .b1.sum.33 033, .b1.sum.32 032, .b1.sum.31 031, .b1.sum.30 030, .b1.sum.29 029, .b1.sum.28 028, .b1.sum.27 027, .b1.sum.26 026, .b1.sum.25 025, .b1.sum.24 024, .b1.sum.23 023, .b1.sum.22 022, .b1.sum.21 021, .b1.sum.20 020, .b1.sum.19 019, .b1.sum.18 018, .b1.sum.17 017, .b1.sum.16 016, .b1.sum.15 015, .b1.sum.14 014, .b1.sum.13 013, .b1.sum.12 012, .b1.sum.11 011, .b1.sum.10 010, .b1.sum.09 009, .b1.sum.08 008, .b1.sum.07 007, .b1.sum.06 006, .b1.sum.05 005, .b1.sum.04 004, .b1.sum.03 003, .b1.sum.02 002, .b1.sum.01 001, .b1.sum.00 000
    } sum,
    .b1.carry carry
  } ;
sig112_add =  {.x x, .y y, 0 c_in} sig112_add_cin ;

sig112_sub =
  {.x x, (.y sig112_not) y, 1 c_in}
  sig112_add_cin
  ;
sig112_zero = {0 111, 0 110, 0 109, 0 108, 0 107, 0 106, 0 105, 0 104, 0 103, 0 102, 0 101, 0 100, 0 099, 0 098, 0 097, 0 096, 0 095, 0 094, 0 093, 0 092, 0 091, 0 090, 0 089, 0 088, 0 087, 0 086, 0 085, 0 084, 0 083, 0 082, 0 081, 0 080, 0 079, 0 078, 0 077, 0 076, 0 075, 0 074, 0 073, 0 072, 0 071, 0 070, 0 069, 0 068, 0 067, 0 066, 0 065, 0 064, 0 063, 0 062, 0 061, 0 060, 0 059, 0 058, 0 057, 0 056, 0 055, 0 054, 0 053, 0 052, 0 051, 0 050, 0 049, 0 048, 0 047, 0 046, 0 045, 0 044, 0 043, 0 042, 0 041, 0 040, 0 039, 0 038, 0 037, 0 036, 0 035, 0 034, 0 033, 0 032, 0 031, 0 030, 0 029, 0 028, 0 027, 0 026, 0 025, 0 024, 0 023, 0 022, 0 021, 0 020, 0 019, 0 018, 0 017, 0 016, 0 015, 0 014, 0 013, 0 012, 0 011, 0 010, 0 009, 0 008, 0 007, 0 006, 0 005, 0 004, 0 003, 0 002, 0 001, 0 000} ;
sig112_shift_left1 =
  {
    0 111,
    .111 110,
    .110 109,
    .109 108,
    .108 107,
    .107 106,
    .106 105,
    .105 104,
    .104 103,
    .103 102,
    .102 101,
    .101 100,
    .100 099,
    .099 098,
    .098 097,
    .097 096,
    .096 095,
    .095 094,
    .094 093,
    .093 092,
    .092 091,
    .091 090,
    .090 089,
    .089 088,
    .088 087,
    .087 086,
    .086 085,
    .085 084,
    .084 083,
    .083 082,
    .082 081,
    .081 080,
    .080 079,
    .079 078,
    .078 077,
    .077 076,
    .076 075,
    .075 074,
    .074 073,
    .073 072,
    .072 071,
    .071 070,
    .070 069,
    .069 068,
    .068 067,
    .067 066,
    .066 065,
    .065 064,
    .064 063,
    .063 062,
    .062 061,
    .061 060,
    .060 059,
    .059 058,
    .058 057,
    .057 056,
    .056 055,
    .055 054,
    .054 053,
    .053 052,
    .052 051,
    .051 050,
    .050 049,
    .049 048,
    .048 047,
    .047 046,
    .046 045,
    .045 044,
    .044 043,
    .043 042,
    .042 041,
    .041 040,
    .040 039,
    .039 038,
    .038 037,
    .037 036,
    .036 035,
    .035 034,
    .034 033,
    .033 032,
    .032 031,
    .031 030,
    .030 029,
    .029 028,
    .028 027,
    .027 026,
    .026 025,
    .025 024,
    .024 023,
    .023 022,
    .022 021,
    .021 020,
    .020 019,
    .019 018,
    .018 017,
    .017 016,
    .016 015,
    .015 014,
    .014 013,
    .013 012,
    .012 011,
    .011 010,
    .010 009,
    .009 008,
    .008 007,
    .007 006,
    .006 005,
    .005 004,
    .004 003,
    .003 002,
    .002 001,
    .001 000
  } ;
sig112_shift_right1 =
  {
    .110 111,
    .109 110,
    .108 109,
    .107 108,
    .106 107,
    .105 106,
    .104 105,
    .103 104,
    .102 103,
    .101 102,
    .100 101,
    .099 100,
    .098 099,
    .097 098,
    .096 097,
    .095 096,
    .094 095,
    .093 094,
    .092 093,
    .091 092,
    .090 091,
    .089 090,
    .088 089,
    .087 088,
    .086 087,
    .085 086,
    .084 085,
    .083 084,
    .082 083,
    .081 082,
    .080 081,
    .079 080,
    .078 079,
    .077 078,
    .076 077,
    .075 076,
    .074 075,
    .073 074,
    .072 073,
    .071 072,
    .070 071,
    .069 070,
    .068 069,
    .067 068,
    .066 067,
    .065 066,
    .064 065,
    .063 064,
    .062 063,
    .061 062,
    .060 061,
    .059 060,
    .058 059,
    .057 058,
    .056 057,
    .055 056,
    .054 055,
    .053 054,
    .052 053,
    .051 052,
    .050 051,
    .049 050,
    .048 049,
    .047 048,
    .046 047,
    .045 046,
    .044 045,
    .043 044,
    .042 043,
    .041 042,
    .040 041,
    .039 040,
    .038 039,
    .037 038,
    .036 037,
    .035 036,
    .034 035,
    .033 034,
    .032 033,
    .031 032,
    .030 031,
    .029 030,
    .028 029,
    .027 028,
    .026 027,
    .025 026,
    .024 025,
    .023 024,
    .022 023,
    .021 022,
    .020 021,
    .019 020,
    .018 019,
    .017 018,
    .016 017,
    .015 016,
    .014 015,
    .013 014,
    .012 013,
    .011 012,
    .010 011,
    .009 010,
    .008 009,
    .007 008,
    .006 007,
    .005 006,
    .004 005,
    .003 004,
    .002 003,
    .001 002,
    .000 001,
    0 000
  } ;
sig112_from_sig56 =
  {
    .55 111,
    .54 110,
    .53 109,
    .52 108,
    .51 107,
    .50 106,
    .49 105,
    .48 104,
    .47 103,
    .46 102,
    .45 101,
    .44 100,
    .43 099,
    .42 098,
    .41 097,
    .40 096,
    .39 095,
    .38 094,
    .37 093,
    .36 092,
    .35 091,
    .34 090,
    .33 089,
    .32 088,
    .31 087,
    .30 086,
    .29 085,
    .28 084,
    .27 083,
    .26 082,
    .25 081,
    .24 080,
    .23 079,
    .22 078,
    .21 077,
    .20 076,
    .19 075,
    .18 074,
    .17 073,
    .16 072,
    .15 071,
    .14 070,
    .13 069,
    .12 068,
    .11 067,
    .10 066,
    .09 065,
    .08 064,
    .07 063,
    .06 062,
    .05 061,
    .04 060,
    .03 059,
    .02 058,
    .01 057,
    .00 056,
    0 055,
    0 054,
    0 053,
    0 052,
    0 051,
    0 050,
    0 049,
    0 048,
    0 047,
    0 046,
    0 045,
    0 044,
    0 043,
    0 042,
    0 041,
    0 040,
    0 039,
    0 038,
    0 037,
    0 036,
    0 035,
    0 034,
    0 033,
    0 032,
    0 031,
    0 030,
    0 029,
    0 028,
    0 027,
    0 026,
    0 025,
    0 024,
    0 023,
    0 022,
    0 021,
    0 020,
    0 019,
    0 018,
    0 017,
    0 016,
    0 015,
    0 014,
    0 013,
    0 012,
    0 011,
    0 010,
    0 009,
    0 008,
    0 007,
    0 006,
    0 005,
    0 004,
    0 003,
    0 002,
    0 001,
    0 000
  } ;
sig112_from_sig56_shift55 =
  {
    0 111,
    0 110,
    0 109,
    0 108,
    0 107,
    0 106,
    0 105,
    0 104,
    0 103,
    0 102,
    0 101,
    0 100,
    0 099,
    0 098,
    0 097,
    0 096,
    0 095,
    0 094,
    0 093,
    0 092,
    0 091,
    0 090,
    0 089,
    0 088,
    0 087,
    0 086,
    0 085,
    0 084,
    0 083,
    0 082,
    0 081,
    0 080,
    0 079,
    0 078,
    0 077,
    0 076,
    0 075,
    0 074,
    0 073,
    0 072,
    0 071,
    0 070,
    0 069,
    0 068,
    0 067,
    0 066,
    0 065,
    0 064,
    0 063,
    0 062,
    0 061,
    0 060,
    0 059,
    0 058,
    0 057,
    .55 056,
    .54 055,
    .53 054,
    .52 053,
    .51 052,
    .50 051,
    .49 050,
    .48 049,
    .47 048,
    .46 047,
    .45 046,
    .44 045,
    .43 044,
    .42 043,
    .41 042,
    .40 041,
    .39 040,
    .38 039,
    .37 038,
    .36 037,
    .35 036,
    .34 035,
    .33 034,
    .32 033,
    .31 032,
    .30 031,
    .29 030,
    .28 029,
    .27 028,
    .26 027,
    .25 026,
    .24 025,
    .23 024,
    .22 023,
    .21 022,
    .20 021,
    .19 020,
    .18 019,
    .17 018,
    .16 017,
    .15 016,
    .14 015,
    .13 014,
    .12 013,
    .11 012,
    .10 011,
    .09 010,
    .08 009,
    .07 008,
    .06 007,
    .05 006,
    .04 005,
    .03 004,
    .02 003,
    .01 002,
    .00 001,
    0 000
  } ;
sig112_low56 =
  {
    .111 55,
    .110 54,
    .109 53,
    .108 52,
    .107 51,
    .106 50,
    .105 49,
    .104 48,
    .103 47,
    .102 46,
    .101 45,
    .100 44,
    .099 43,
    .098 42,
    .097 41,
    .096 40,
    .095 39,
    .094 38,
    .093 37,
    .092 36,
    .091 35,
    .090 34,
    .089 33,
    .088 32,
    .087 31,
    .086 30,
    .085 29,
    .084 28,
    .083 27,
    .082 26,
    .081 25,
    .080 24,
    .079 23,
    .078 22,
    .077 21,
    .076 20,
    .075 19,
    .074 18,
    .073 17,
    .072 16,
    .071 15,
    .070 14,
    .069 13,
    .068 12,
    .067 11,
    .066 10,
    .065 09,
    .064 08,
    .063 07,
    .062 06,
    .061 05,
    .060 04,
    .059 03,
    .058 02,
    .057 01,
    .056 00
  } ;
sig112_low56_any1 =
  sig112_low56 sig56_any1
  ;
sig112_any1 =
  {{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{.111 x, .110 y} or_bit x, .109 y} or_bit x, .108 y} or_bit x, .107 y} or_bit x, .106 y} or_bit x, .105 y} or_bit x, .104 y} or_bit x, .103 y} or_bit x, .102 y} or_bit x, .101 y} or_bit x, .100 y} or_bit x, .099 y} or_bit x, .098 y} or_bit x, .097 y} or_bit x, .096 y} or_bit x, .095 y} or_bit x, .094 y} or_bit x, .093 y} or_bit x, .092 y} or_bit x, .091 y} or_bit x, .090 y} or_bit x, .089 y} or_bit x, .088 y} or_bit x, .087 y} or_bit x, .086 y} or_bit x, .085 y} or_bit x, .084 y} or_bit x, .083 y} or_bit x, .082 y} or_bit x, .081 y} or_bit x, .080 y} or_bit x, .079 y} or_bit x, .078 y} or_bit x, .077 y} or_bit x, .076 y} or_bit x, .075 y} or_bit x, .074 y} or_bit x, .073 y} or_bit x, .072 y} or_bit x, .071 y} or_bit x, .070 y} or_bit x, .069 y} or_bit x, .068 y} or_bit x, .067 y} or_bit x, .066 y} or_bit x, .065 y} or_bit x, .064 y} or_bit x, .063 y} or_bit x, .062 y} or_bit x, .061 y} or_bit x, .060 y} or_bit x, .059 y} or_bit x, .058 y} or_bit x, .057 y} or_bit x, .056 y} or_bit x, .055 y} or_bit x, .054 y} or_bit x, .053 y} or_bit x, .052 y} or_bit x, .051 y} or_bit x, .050 y} or_bit x, .049 y} or_bit x, .048 y} or_bit x, .047 y} or_bit x, .046 y} or_bit x, .045 y} or_bit x, .044 y} or_bit x, .043 y} or_bit x, .042 y} or_bit x, .041 y} or_bit x, .040 y} or_bit x, .039 y} or_bit x, .038 y} or_bit x, .037 y} or_bit x, .036 y} or_bit x, .035 y} or_bit x, .034 y} or_bit x, .033 y} or_bit x, .032 y} or_bit x, .031 y} or_bit x, .030 y} or_bit x, .029 y} or_bit x, .028 y} or_bit x, .027 y} or_bit x, .026 y} or_bit x, .025 y} or_bit x, .024 y} or_bit x, .023 y} or_bit x, .022 y} or_bit x, .021 y} or_bit x, .020 y} or_bit x, .019 y} or_bit x, .018 y} or_bit x, .017 y} or_bit x, .016 y} or_bit x, .015 y} or_bit x, .014 y} or_bit x, .013 y} or_bit x, .012 y} or_bit x, .011 y} or_bit x, .010 y} or_bit x, .009 y} or_bit x, .008 y} or_bit x, .007 y} or_bit x, .006 y} or_bit x, .005 y} or_bit x, .004 y} or_bit x, .003 y} or_bit x, .002 y} or_bit x, .001 y} or_bit x, .000 y} or_bit
  ;
mux_sig112 =
  {
    {.sel sel, .a .111 a, .b .111 b} mux_bit 111,
    {.sel sel, .a .110 a, .b .110 b} mux_bit 110,
    {.sel sel, .a .109 a, .b .109 b} mux_bit 109,
    {.sel sel, .a .108 a, .b .108 b} mux_bit 108,
    {.sel sel, .a .107 a, .b .107 b} mux_bit 107,
    {.sel sel, .a .106 a, .b .106 b} mux_bit 106,
    {.sel sel, .a .105 a, .b .105 b} mux_bit 105,
    {.sel sel, .a .104 a, .b .104 b} mux_bit 104,
    {.sel sel, .a .103 a, .b .103 b} mux_bit 103,
    {.sel sel, .a .102 a, .b .102 b} mux_bit 102,
    {.sel sel, .a .101 a, .b .101 b} mux_bit 101,
    {.sel sel, .a .100 a, .b .100 b} mux_bit 100,
    {.sel sel, .a .099 a, .b .099 b} mux_bit 099,
    {.sel sel, .a .098 a, .b .098 b} mux_bit 098,
    {.sel sel, .a .097 a, .b .097 b} mux_bit 097,
    {.sel sel, .a .096 a, .b .096 b} mux_bit 096,
    {.sel sel, .a .095 a, .b .095 b} mux_bit 095,
    {.sel sel, .a .094 a, .b .094 b} mux_bit 094,
    {.sel sel, .a .093 a, .b .093 b} mux_bit 093,
    {.sel sel, .a .092 a, .b .092 b} mux_bit 092,
    {.sel sel, .a .091 a, .b .091 b} mux_bit 091,
    {.sel sel, .a .090 a, .b .090 b} mux_bit 090,
    {.sel sel, .a .089 a, .b .089 b} mux_bit 089,
    {.sel sel, .a .088 a, .b .088 b} mux_bit 088,
    {.sel sel, .a .087 a, .b .087 b} mux_bit 087,
    {.sel sel, .a .086 a, .b .086 b} mux_bit 086,
    {.sel sel, .a .085 a, .b .085 b} mux_bit 085,
    {.sel sel, .a .084 a, .b .084 b} mux_bit 084,
    {.sel sel, .a .083 a, .b .083 b} mux_bit 083,
    {.sel sel, .a .082 a, .b .082 b} mux_bit 082,
    {.sel sel, .a .081 a, .b .081 b} mux_bit 081,
    {.sel sel, .a .080 a, .b .080 b} mux_bit 080,
    {.sel sel, .a .079 a, .b .079 b} mux_bit 079,
    {.sel sel, .a .078 a, .b .078 b} mux_bit 078,
    {.sel sel, .a .077 a, .b .077 b} mux_bit 077,
    {.sel sel, .a .076 a, .b .076 b} mux_bit 076,
    {.sel sel, .a .075 a, .b .075 b} mux_bit 075,
    {.sel sel, .a .074 a, .b .074 b} mux_bit 074,
    {.sel sel, .a .073 a, .b .073 b} mux_bit 073,
    {.sel sel, .a .072 a, .b .072 b} mux_bit 072,
    {.sel sel, .a .071 a, .b .071 b} mux_bit 071,
    {.sel sel, .a .070 a, .b .070 b} mux_bit 070,
    {.sel sel, .a .069 a, .b .069 b} mux_bit 069,
    {.sel sel, .a .068 a, .b .068 b} mux_bit 068,
    {.sel sel, .a .067 a, .b .067 b} mux_bit 067,
    {.sel sel, .a .066 a, .b .066 b} mux_bit 066,
    {.sel sel, .a .065 a, .b .065 b} mux_bit 065,
    {.sel sel, .a .064 a, .b .064 b} mux_bit 064,
    {.sel sel, .a .063 a, .b .063 b} mux_bit 063,
    {.sel sel, .a .062 a, .b .062 b} mux_bit 062,
    {.sel sel, .a .061 a, .b .061 b} mux_bit 061,
    {.sel sel, .a .060 a, .b .060 b} mux_bit 060,
    {.sel sel, .a .059 a, .b .059 b} mux_bit 059,
    {.sel sel, .a .058 a, .b .058 b} mux_bit 058,
    {.sel sel, .a .057 a, .b .057 b} mux_bit 057,
    {.sel sel, .a .056 a, .b .056 b} mux_bit 056,
    {.sel sel, .a .055 a, .b .055 b} mux_bit 055,
    {.sel sel, .a .054 a, .b .054 b} mux_bit 054,
    {.sel sel, .a .053 a, .b .053 b} mux_bit 053,
    {.sel sel, .a .052 a, .b .052 b} mux_bit 052,
    {.sel sel, .a .051 a, .b .051 b} mux_bit 051,
    {.sel sel, .a .050 a, .b .050 b} mux_bit 050,
    {.sel sel, .a .049 a, .b .049 b} mux_bit 049,
    {.sel sel, .a .048 a, .b .048 b} mux_bit 048,
    {.sel sel, .a .047 a, .b .047 b} mux_bit 047,
    {.sel sel, .a .046 a, .b .046 b} mux_bit 046,
    {.sel sel, .a .045 a, .b .045 b} mux_bit 045,
    {.sel sel, .a .044 a, .b .044 b} mux_bit 044,
    {.sel sel, .a .043 a, .b .043 b} mux_bit 043,
    {.sel sel, .a .042 a, .b .042 b} mux_bit 042,
    {.sel sel, .a .041 a, .b .041 b} mux_bit 041,
    {.sel sel, .a .040 a, .b .040 b} mux_bit 040,
    {.sel sel, .a .039 a, .b .039 b} mux_bit 039,
    {.sel sel, .a .038 a, .b .038 b} mux_bit 038,
    {.sel sel, .a .037 a, .b .037 b} mux_bit 037,
    {.sel sel, .a .036 a, .b .036 b} mux_bit 036,
    {.sel sel, .a .035 a, .b .035 b} mux_bit 035,
    {.sel sel, .a .034 a, .b .034 b} mux_bit 034,
    {.sel sel, .a .033 a, .b .033 b} mux_bit 033,
    {.sel sel, .a .032 a, .b .032 b} mux_bit 032,
    {.sel sel, .a .031 a, .b .031 b} mux_bit 031,
    {.sel sel, .a .030 a, .b .030 b} mux_bit 030,
    {.sel sel, .a .029 a, .b .029 b} mux_bit 029,
    {.sel sel, .a .028 a, .b .028 b} mux_bit 028,
    {.sel sel, .a .027 a, .b .027 b} mux_bit 027,
    {.sel sel, .a .026 a, .b .026 b} mux_bit 026,
    {.sel sel, .a .025 a, .b .025 b} mux_bit 025,
    {.sel sel, .a .024 a, .b .024 b} mux_bit 024,
    {.sel sel, .a .023 a, .b .023 b} mux_bit 023,
    {.sel sel, .a .022 a, .b .022 b} mux_bit 022,
    {.sel sel, .a .021 a, .b .021 b} mux_bit 021,
    {.sel sel, .a .020 a, .b .020 b} mux_bit 020,
    {.sel sel, .a .019 a, .b .019 b} mux_bit 019,
    {.sel sel, .a .018 a, .b .018 b} mux_bit 018,
    {.sel sel, .a .017 a, .b .017 b} mux_bit 017,
    {.sel sel, .a .016 a, .b .016 b} mux_bit 016,
    {.sel sel, .a .015 a, .b .015 b} mux_bit 015,
    {.sel sel, .a .014 a, .b .014 b} mux_bit 014,
    {.sel sel, .a .013 a, .b .013 b} mux_bit 013,
    {.sel sel, .a .012 a, .b .012 b} mux_bit 012,
    {.sel sel, .a .011 a, .b .011 b} mux_bit 011,
    {.sel sel, .a .010 a, .b .010 b} mux_bit 010,
    {.sel sel, .a .009 a, .b .009 b} mux_bit 009,
    {.sel sel, .a .008 a, .b .008 b} mux_bit 008,
    {.sel sel, .a .007 a, .b .007 b} mux_bit 007,
    {.sel sel, .a .006 a, .b .006 b} mux_bit 006,
    {.sel sel, .a .005 a, .b .005 b} mux_bit 005,
    {.sel sel, .a .004 a, .b .004 b} mux_bit 004,
    {.sel sel, .a .003 a, .b .003 b} mux_bit 003,
    {.sel sel, .a .002 a, .b .002 b} mux_bit 002,
    {.sel sel, .a .001 a, .b .001 b} mux_bit 001,
    {.sel sel, .a .000 a, .b .000 b} mux_bit 000
  } ;
sig112_add_if =
  {
    .acc acc,
    .add add,
    .sel sel,
    {.acc x, .add y} sig112_add sum
  }
  {
    .acc acc,
    .sum sum,
    .sel sel,
    {.sel sel, .acc a, .sum.sum b} mux_sig112 out
  }
  .out ;
sig56_mul_unsigned =
  {
    (.x sig112_from_sig56) add,
    () sig112_zero acc,
    .y y
  }
  {
    .y y,
    {.acc acc, .add add, .y .55 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .54 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .53 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .52 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .51 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .50 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .49 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .48 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .47 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .46 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .45 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .44 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .43 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .42 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .41 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .40 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .39 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .38 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .37 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .36 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .35 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .34 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .33 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .32 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .31 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .30 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .29 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .28 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .27 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .26 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .25 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .24 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .23 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .22 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .21 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .20 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .19 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .18 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .17 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .16 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .15 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .14 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .13 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .12 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .11 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .10 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .09 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .08 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .07 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .06 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .05 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .04 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .03 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .02 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .01 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  {
    .y y,
    {.acc acc, .add add, .y .00 sel} sig112_add_if acc,
    (.add sig112_shift_left1) add
  }
  .acc
  ;
sig56_div_unsigned =
  {
    (.x sig112_from_sig56_shift55) rem0,
    (.y sig112_from_sig56_shift55) div0
  }
  {
    .rem0 rem0,
    .div0 div0,
    {.rem0 x, .div0 y} sig112_sub sub55
  }
  {
    {.sub55.carry sel, .rem0 a, .sub55.sum b} mux_sig112 rem1,
    (.div0 sig112_shift_right1) div1,
    .sub55.carry b55
  }
  {
    .rem1 rem1,
    .div1 div1,
    .b55 b55,
    {.rem1 x, .div1 y} sig112_sub sub54
  }
  {
    .b55 b55,
    {.sub54.carry sel, .rem1 a, .sub54.sum b} mux_sig112 rem2,
    (.div1 sig112_shift_right1) div2,
    .sub54.carry b54
  }
  {
    .rem2 rem2,
    .div2 div2,
    .b55 b55,
    .b54 b54,
    {.rem2 x, .div2 y} sig112_sub sub53
  }
  {
    .b55 b55,
    .b54 b54,
    {.sub53.carry sel, .rem2 a, .sub53.sum b} mux_sig112 rem3,
    (.div2 sig112_shift_right1) div3,
    .sub53.carry b53
  }
  {
    .rem3 rem3,
    .div3 div3,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    {.rem3 x, .div3 y} sig112_sub sub52
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    {.sub52.carry sel, .rem3 a, .sub52.sum b} mux_sig112 rem4,
    (.div3 sig112_shift_right1) div4,
    .sub52.carry b52
  }
  {
    .rem4 rem4,
    .div4 div4,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    {.rem4 x, .div4 y} sig112_sub sub51
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    {.sub51.carry sel, .rem4 a, .sub51.sum b} mux_sig112 rem5,
    (.div4 sig112_shift_right1) div5,
    .sub51.carry b51
  }
  {
    .rem5 rem5,
    .div5 div5,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    {.rem5 x, .div5 y} sig112_sub sub50
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    {.sub50.carry sel, .rem5 a, .sub50.sum b} mux_sig112 rem6,
    (.div5 sig112_shift_right1) div6,
    .sub50.carry b50
  }
  {
    .rem6 rem6,
    .div6 div6,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    {.rem6 x, .div6 y} sig112_sub sub49
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    {.sub49.carry sel, .rem6 a, .sub49.sum b} mux_sig112 rem7,
    (.div6 sig112_shift_right1) div7,
    .sub49.carry b49
  }
  {
    .rem7 rem7,
    .div7 div7,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    {.rem7 x, .div7 y} sig112_sub sub48
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    {.sub48.carry sel, .rem7 a, .sub48.sum b} mux_sig112 rem8,
    (.div7 sig112_shift_right1) div8,
    .sub48.carry b48
  }
  {
    .rem8 rem8,
    .div8 div8,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    {.rem8 x, .div8 y} sig112_sub sub47
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    {.sub47.carry sel, .rem8 a, .sub47.sum b} mux_sig112 rem9,
    (.div8 sig112_shift_right1) div9,
    .sub47.carry b47
  }
  {
    .rem9 rem9,
    .div9 div9,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    {.rem9 x, .div9 y} sig112_sub sub46
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    {.sub46.carry sel, .rem9 a, .sub46.sum b} mux_sig112 rem10,
    (.div9 sig112_shift_right1) div10,
    .sub46.carry b46
  }
  {
    .rem10 rem10,
    .div10 div10,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    {.rem10 x, .div10 y} sig112_sub sub45
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    {.sub45.carry sel, .rem10 a, .sub45.sum b} mux_sig112 rem11,
    (.div10 sig112_shift_right1) div11,
    .sub45.carry b45
  }
  {
    .rem11 rem11,
    .div11 div11,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    {.rem11 x, .div11 y} sig112_sub sub44
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    {.sub44.carry sel, .rem11 a, .sub44.sum b} mux_sig112 rem12,
    (.div11 sig112_shift_right1) div12,
    .sub44.carry b44
  }
  {
    .rem12 rem12,
    .div12 div12,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    {.rem12 x, .div12 y} sig112_sub sub43
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    {.sub43.carry sel, .rem12 a, .sub43.sum b} mux_sig112 rem13,
    (.div12 sig112_shift_right1) div13,
    .sub43.carry b43
  }
  {
    .rem13 rem13,
    .div13 div13,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    {.rem13 x, .div13 y} sig112_sub sub42
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    {.sub42.carry sel, .rem13 a, .sub42.sum b} mux_sig112 rem14,
    (.div13 sig112_shift_right1) div14,
    .sub42.carry b42
  }
  {
    .rem14 rem14,
    .div14 div14,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    {.rem14 x, .div14 y} sig112_sub sub41
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    {.sub41.carry sel, .rem14 a, .sub41.sum b} mux_sig112 rem15,
    (.div14 sig112_shift_right1) div15,
    .sub41.carry b41
  }
  {
    .rem15 rem15,
    .div15 div15,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    {.rem15 x, .div15 y} sig112_sub sub40
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    {.sub40.carry sel, .rem15 a, .sub40.sum b} mux_sig112 rem16,
    (.div15 sig112_shift_right1) div16,
    .sub40.carry b40
  }
  {
    .rem16 rem16,
    .div16 div16,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    {.rem16 x, .div16 y} sig112_sub sub39
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    {.sub39.carry sel, .rem16 a, .sub39.sum b} mux_sig112 rem17,
    (.div16 sig112_shift_right1) div17,
    .sub39.carry b39
  }
  {
    .rem17 rem17,
    .div17 div17,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    {.rem17 x, .div17 y} sig112_sub sub38
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    {.sub38.carry sel, .rem17 a, .sub38.sum b} mux_sig112 rem18,
    (.div17 sig112_shift_right1) div18,
    .sub38.carry b38
  }
  {
    .rem18 rem18,
    .div18 div18,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    {.rem18 x, .div18 y} sig112_sub sub37
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    {.sub37.carry sel, .rem18 a, .sub37.sum b} mux_sig112 rem19,
    (.div18 sig112_shift_right1) div19,
    .sub37.carry b37
  }
  {
    .rem19 rem19,
    .div19 div19,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    {.rem19 x, .div19 y} sig112_sub sub36
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    {.sub36.carry sel, .rem19 a, .sub36.sum b} mux_sig112 rem20,
    (.div19 sig112_shift_right1) div20,
    .sub36.carry b36
  }
  {
    .rem20 rem20,
    .div20 div20,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    {.rem20 x, .div20 y} sig112_sub sub35
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    {.sub35.carry sel, .rem20 a, .sub35.sum b} mux_sig112 rem21,
    (.div20 sig112_shift_right1) div21,
    .sub35.carry b35
  }
  {
    .rem21 rem21,
    .div21 div21,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    {.rem21 x, .div21 y} sig112_sub sub34
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    {.sub34.carry sel, .rem21 a, .sub34.sum b} mux_sig112 rem22,
    (.div21 sig112_shift_right1) div22,
    .sub34.carry b34
  }
  {
    .rem22 rem22,
    .div22 div22,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    {.rem22 x, .div22 y} sig112_sub sub33
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    {.sub33.carry sel, .rem22 a, .sub33.sum b} mux_sig112 rem23,
    (.div22 sig112_shift_right1) div23,
    .sub33.carry b33
  }
  {
    .rem23 rem23,
    .div23 div23,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    {.rem23 x, .div23 y} sig112_sub sub32
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    {.sub32.carry sel, .rem23 a, .sub32.sum b} mux_sig112 rem24,
    (.div23 sig112_shift_right1) div24,
    .sub32.carry b32
  }
  {
    .rem24 rem24,
    .div24 div24,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    {.rem24 x, .div24 y} sig112_sub sub31
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    {.sub31.carry sel, .rem24 a, .sub31.sum b} mux_sig112 rem25,
    (.div24 sig112_shift_right1) div25,
    .sub31.carry b31
  }
  {
    .rem25 rem25,
    .div25 div25,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    {.rem25 x, .div25 y} sig112_sub sub30
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    {.sub30.carry sel, .rem25 a, .sub30.sum b} mux_sig112 rem26,
    (.div25 sig112_shift_right1) div26,
    .sub30.carry b30
  }
  {
    .rem26 rem26,
    .div26 div26,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    {.rem26 x, .div26 y} sig112_sub sub29
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    {.sub29.carry sel, .rem26 a, .sub29.sum b} mux_sig112 rem27,
    (.div26 sig112_shift_right1) div27,
    .sub29.carry b29
  }
  {
    .rem27 rem27,
    .div27 div27,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    {.rem27 x, .div27 y} sig112_sub sub28
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    {.sub28.carry sel, .rem27 a, .sub28.sum b} mux_sig112 rem28,
    (.div27 sig112_shift_right1) div28,
    .sub28.carry b28
  }
  {
    .rem28 rem28,
    .div28 div28,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    {.rem28 x, .div28 y} sig112_sub sub27
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    {.sub27.carry sel, .rem28 a, .sub27.sum b} mux_sig112 rem29,
    (.div28 sig112_shift_right1) div29,
    .sub27.carry b27
  }
  {
    .rem29 rem29,
    .div29 div29,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    {.rem29 x, .div29 y} sig112_sub sub26
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    {.sub26.carry sel, .rem29 a, .sub26.sum b} mux_sig112 rem30,
    (.div29 sig112_shift_right1) div30,
    .sub26.carry b26
  }
  {
    .rem30 rem30,
    .div30 div30,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    {.rem30 x, .div30 y} sig112_sub sub25
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    {.sub25.carry sel, .rem30 a, .sub25.sum b} mux_sig112 rem31,
    (.div30 sig112_shift_right1) div31,
    .sub25.carry b25
  }
  {
    .rem31 rem31,
    .div31 div31,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    {.rem31 x, .div31 y} sig112_sub sub24
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    {.sub24.carry sel, .rem31 a, .sub24.sum b} mux_sig112 rem32,
    (.div31 sig112_shift_right1) div32,
    .sub24.carry b24
  }
  {
    .rem32 rem32,
    .div32 div32,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    {.rem32 x, .div32 y} sig112_sub sub23
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    {.sub23.carry sel, .rem32 a, .sub23.sum b} mux_sig112 rem33,
    (.div32 sig112_shift_right1) div33,
    .sub23.carry b23
  }
  {
    .rem33 rem33,
    .div33 div33,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    {.rem33 x, .div33 y} sig112_sub sub22
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    {.sub22.carry sel, .rem33 a, .sub22.sum b} mux_sig112 rem34,
    (.div33 sig112_shift_right1) div34,
    .sub22.carry b22
  }
  {
    .rem34 rem34,
    .div34 div34,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    {.rem34 x, .div34 y} sig112_sub sub21
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    {.sub21.carry sel, .rem34 a, .sub21.sum b} mux_sig112 rem35,
    (.div34 sig112_shift_right1) div35,
    .sub21.carry b21
  }
  {
    .rem35 rem35,
    .div35 div35,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    {.rem35 x, .div35 y} sig112_sub sub20
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    {.sub20.carry sel, .rem35 a, .sub20.sum b} mux_sig112 rem36,
    (.div35 sig112_shift_right1) div36,
    .sub20.carry b20
  }
  {
    .rem36 rem36,
    .div36 div36,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    {.rem36 x, .div36 y} sig112_sub sub19
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    {.sub19.carry sel, .rem36 a, .sub19.sum b} mux_sig112 rem37,
    (.div36 sig112_shift_right1) div37,
    .sub19.carry b19
  }
  {
    .rem37 rem37,
    .div37 div37,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    {.rem37 x, .div37 y} sig112_sub sub18
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    {.sub18.carry sel, .rem37 a, .sub18.sum b} mux_sig112 rem38,
    (.div37 sig112_shift_right1) div38,
    .sub18.carry b18
  }
  {
    .rem38 rem38,
    .div38 div38,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    {.rem38 x, .div38 y} sig112_sub sub17
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    {.sub17.carry sel, .rem38 a, .sub17.sum b} mux_sig112 rem39,
    (.div38 sig112_shift_right1) div39,
    .sub17.carry b17
  }
  {
    .rem39 rem39,
    .div39 div39,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    {.rem39 x, .div39 y} sig112_sub sub16
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    {.sub16.carry sel, .rem39 a, .sub16.sum b} mux_sig112 rem40,
    (.div39 sig112_shift_right1) div40,
    .sub16.carry b16
  }
  {
    .rem40 rem40,
    .div40 div40,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    {.rem40 x, .div40 y} sig112_sub sub15
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    {.sub15.carry sel, .rem40 a, .sub15.sum b} mux_sig112 rem41,
    (.div40 sig112_shift_right1) div41,
    .sub15.carry b15
  }
  {
    .rem41 rem41,
    .div41 div41,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    {.rem41 x, .div41 y} sig112_sub sub14
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    {.sub14.carry sel, .rem41 a, .sub14.sum b} mux_sig112 rem42,
    (.div41 sig112_shift_right1) div42,
    .sub14.carry b14
  }
  {
    .rem42 rem42,
    .div42 div42,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    {.rem42 x, .div42 y} sig112_sub sub13
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    {.sub13.carry sel, .rem42 a, .sub13.sum b} mux_sig112 rem43,
    (.div42 sig112_shift_right1) div43,
    .sub13.carry b13
  }
  {
    .rem43 rem43,
    .div43 div43,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    {.rem43 x, .div43 y} sig112_sub sub12
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    {.sub12.carry sel, .rem43 a, .sub12.sum b} mux_sig112 rem44,
    (.div43 sig112_shift_right1) div44,
    .sub12.carry b12
  }
  {
    .rem44 rem44,
    .div44 div44,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    {.rem44 x, .div44 y} sig112_sub sub11
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    {.sub11.carry sel, .rem44 a, .sub11.sum b} mux_sig112 rem45,
    (.div44 sig112_shift_right1) div45,
    .sub11.carry b11
  }
  {
    .rem45 rem45,
    .div45 div45,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    {.rem45 x, .div45 y} sig112_sub sub10
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    {.sub10.carry sel, .rem45 a, .sub10.sum b} mux_sig112 rem46,
    (.div45 sig112_shift_right1) div46,
    .sub10.carry b10
  }
  {
    .rem46 rem46,
    .div46 div46,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    {.rem46 x, .div46 y} sig112_sub sub9
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    {.sub9.carry sel, .rem46 a, .sub9.sum b} mux_sig112 rem47,
    (.div46 sig112_shift_right1) div47,
    .sub9.carry b9
  }
  {
    .rem47 rem47,
    .div47 div47,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    {.rem47 x, .div47 y} sig112_sub sub8
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    {.sub8.carry sel, .rem47 a, .sub8.sum b} mux_sig112 rem48,
    (.div47 sig112_shift_right1) div48,
    .sub8.carry b8
  }
  {
    .rem48 rem48,
    .div48 div48,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    {.rem48 x, .div48 y} sig112_sub sub7
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    {.sub7.carry sel, .rem48 a, .sub7.sum b} mux_sig112 rem49,
    (.div48 sig112_shift_right1) div49,
    .sub7.carry b7
  }
  {
    .rem49 rem49,
    .div49 div49,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    .b7 b7,
    {.rem49 x, .div49 y} sig112_sub sub6
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    .b7 b7,
    {.sub6.carry sel, .rem49 a, .sub6.sum b} mux_sig112 rem50,
    (.div49 sig112_shift_right1) div50,
    .sub6.carry b6
  }
  {
    .rem50 rem50,
    .div50 div50,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    .b7 b7,
    .b6 b6,
    {.rem50 x, .div50 y} sig112_sub sub5
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    .b7 b7,
    .b6 b6,
    {.sub5.carry sel, .rem50 a, .sub5.sum b} mux_sig112 rem51,
    (.div50 sig112_shift_right1) div51,
    .sub5.carry b5
  }
  {
    .rem51 rem51,
    .div51 div51,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    .b7 b7,
    .b6 b6,
    .b5 b5,
    {.rem51 x, .div51 y} sig112_sub sub4
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    .b7 b7,
    .b6 b6,
    .b5 b5,
    {.sub4.carry sel, .rem51 a, .sub4.sum b} mux_sig112 rem52,
    (.div51 sig112_shift_right1) div52,
    .sub4.carry b4
  }
  {
    .rem52 rem52,
    .div52 div52,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    .b7 b7,
    .b6 b6,
    .b5 b5,
    .b4 b4,
    {.rem52 x, .div52 y} sig112_sub sub3
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    .b7 b7,
    .b6 b6,
    .b5 b5,
    .b4 b4,
    {.sub3.carry sel, .rem52 a, .sub3.sum b} mux_sig112 rem53,
    (.div52 sig112_shift_right1) div53,
    .sub3.carry b3
  }
  {
    .rem53 rem53,
    .div53 div53,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    .b7 b7,
    .b6 b6,
    .b5 b5,
    .b4 b4,
    .b3 b3,
    {.rem53 x, .div53 y} sig112_sub sub2
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    .b7 b7,
    .b6 b6,
    .b5 b5,
    .b4 b4,
    .b3 b3,
    {.sub2.carry sel, .rem53 a, .sub2.sum b} mux_sig112 rem54,
    (.div53 sig112_shift_right1) div54,
    .sub2.carry b2
  }
  {
    .rem54 rem54,
    .div54 div54,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    .b7 b7,
    .b6 b6,
    .b5 b5,
    .b4 b4,
    .b3 b3,
    .b2 b2,
    {.rem54 x, .div54 y} sig112_sub sub1
  }
  {
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    .b7 b7,
    .b6 b6,
    .b5 b5,
    .b4 b4,
    .b3 b3,
    .b2 b2,
    {.sub1.carry sel, .rem54 a, .sub1.sum b} mux_sig112 rem55,
    .sub1.carry b1
  }
  {
    .rem55 rem55,
    .b55 b55,
    .b54 b54,
    .b53 b53,
    .b52 b52,
    .b51 b51,
    .b50 b50,
    .b49 b49,
    .b48 b48,
    .b47 b47,
    .b46 b46,
    .b45 b45,
    .b44 b44,
    .b43 b43,
    .b42 b42,
    .b41 b41,
    .b40 b40,
    .b39 b39,
    .b38 b38,
    .b37 b37,
    .b36 b36,
    .b35 b35,
    .b34 b34,
    .b33 b33,
    .b32 b32,
    .b31 b31,
    .b30 b30,
    .b29 b29,
    .b28 b28,
    .b27 b27,
    .b26 b26,
    .b25 b25,
    .b24 b24,
    .b23 b23,
    .b22 b22,
    .b21 b21,
    .b20 b20,
    .b19 b19,
    .b18 b18,
    .b17 b17,
    .b16 b16,
    .b15 b15,
    .b14 b14,
    .b13 b13,
    .b12 b12,
    .b11 b11,
    .b10 b10,
    .b9 b9,
    .b8 b8,
    .b7 b7,
    .b6 b6,
    .b5 b5,
    .b4 b4,
    .b3 b3,
    .b2 b2,
    .b1 b1,
    (.rem55 sig112_any1) sticky
  }
  {
    .rem55 rem,
    .sticky sticky,
    {.b55 00, .b54 01, .b53 02, .b52 03, .b51 04, .b50 05, .b49 06, .b48 07, .b47 08, .b46 09, .b45 10, .b44 11, .b43 12, .b42 13, .b41 14, .b40 15, .b39 16, .b38 17, .b37 18, .b36 19, .b35 20, .b34 21, .b33 22, .b32 23, .b31 24, .b30 25, .b29 26, .b28 27, .b27 28, .b26 29, .b25 30, .b24 31, .b23 32, .b22 33, .b21 34, .b20 35, .b19 36, .b18 37, .b17 38, .b16 39, .b15 40, .b14 41, .b13 42, .b12 43, .b11 44, .b10 45, .b9 46, .b8 47, .b7 48, .b6 49, .b5 50, .b4 51, .b3 52, .b2 53, .b1 54, .sticky 55} sig
  }
  .sig ;
sig56_from_sig112_shift55 =
  {
    .001 00,
    .002 01,
    .003 02,
    .004 03,
    .005 04,
    .006 05,
    .007 06,
    .008 07,
    .009 08,
    .010 09,
    .011 10,
    .012 11,
    .013 12,
    .014 13,
    .015 14,
    .016 15,
    .017 16,
    .018 17,
    .019 18,
    .020 19,
    .021 20,
    .022 21,
    .023 22,
    .024 23,
    .025 24,
    .026 25,
    .027 26,
    .028 27,
    .029 28,
    .030 29,
    .031 30,
    .032 31,
    .033 32,
    .034 33,
    .035 34,
    .036 35,
    .037 36,
    .038 37,
    .039 38,
    .040 39,
    .041 40,
    .042 41,
    .043 42,
    .044 43,
    .045 44,
    .046 45,
    .047 46,
    .048 47,
    .049 48,
    .050 49,
    .051 50,
    .052 51,
    .053 52,
    .054 53,
    .055 54,
    sig112_low56_any1 55
  } ;
sig56_from_sig112_shift56 =
  {
    .000 00,
    .001 01,
    .002 02,
    .003 03,
    .004 04,
    .005 05,
    .006 06,
    .007 07,
    .008 08,
    .009 09,
    .010 10,
    .011 11,
    .012 12,
    .013 13,
    .014 14,
    .015 15,
    .016 16,
    .017 17,
    .018 18,
    .019 19,
    .020 20,
    .021 21,
    .022 22,
    .023 23,
    .024 24,
    .025 25,
    .026 26,
    .027 27,
    .028 28,
    .029 29,
    .030 30,
    .031 31,
    .032 32,
    .033 33,
    .034 34,
    .035 35,
    .036 36,
    .037 37,
    .038 38,
    .039 39,
    .040 40,
    .041 41,
    .042 42,
    .043 43,
    .044 44,
    .045 45,
    .046 46,
    .047 47,
    .048 48,
    .049 49,
    .050 50,
    .051 51,
    .052 52,
    .053 53,
    .054 54,
    { .055 x, sig112_low56_any1 y } or_bit 55
  } ;

shift_right_sig56_1 =
  {
    {.55 x, .54 y} or_bit 55,
    .53 54,
    .52 53,
    .51 52,
    .50 51,
    .49 50,
    .48 49,
    .47 48,
    .46 47,
    .45 46,
    .44 45,
    .43 44,
    .42 43,
    .41 42,
    .40 41,
    .39 40,
    .38 39,
    .37 38,
    .36 37,
    .35 36,
    .34 35,
    .33 34,
    .32 33,
    .31 32,
    .30 31,
    .29 30,
    .28 29,
    .27 28,
    .26 27,
    .25 26,
    .24 25,
    .23 24,
    .22 23,
    .21 22,
    .20 21,
    .19 20,
    .18 19,
    .17 18,
    .16 17,
    .15 16,
    .14 15,
    .13 14,
    .12 13,
    .11 12,
    .10 11,
    .09 10,
    .08 09,
    .07 08,
    .06 07,
    .05 06,
    .04 05,
    .03 04,
    .02 03,
    .01 02,
    .00 01,
    0 00
  } ;

shift_right_sig56_2 =
  {
    {{.55 x, .54 y} or_bit x, .53 y} or_bit 55,
    .52 54,
    .51 53,
    .50 52,
    .49 51,
    .48 50,
    .47 49,
    .46 48,
    .45 47,
    .44 46,
    .43 45,
    .42 44,
    .41 43,
    .40 42,
    .39 41,
    .38 40,
    .37 39,
    .36 38,
    .35 37,
    .34 36,
    .33 35,
    .32 34,
    .31 33,
    .30 32,
    .29 31,
    .28 30,
    .27 29,
    .26 28,
    .25 27,
    .24 26,
    .23 25,
    .22 24,
    .21 23,
    .20 22,
    .19 21,
    .18 20,
    .17 19,
    .16 18,
    .15 17,
    .14 16,
    .13 15,
    .12 14,
    .11 13,
    .10 12,
    .09 11,
    .08 10,
    .07 09,
    .06 08,
    .05 07,
    .04 06,
    .03 05,
    .02 04,
    .01 03,
    .00 02,
    0 01,
    0 00
  } ;

shift_right_sig56_4 =
  {
    {{{{.55 x, .54 y} or_bit x, .53 y} or_bit x, .52 y} or_bit x, .51 y} or_bit 55,
    .50 54,
    .49 53,
    .48 52,
    .47 51,
    .46 50,
    .45 49,
    .44 48,
    .43 47,
    .42 46,
    .41 45,
    .40 44,
    .39 43,
    .38 42,
    .37 41,
    .36 40,
    .35 39,
    .34 38,
    .33 37,
    .32 36,
    .31 35,
    .30 34,
    .29 33,
    .28 32,
    .27 31,
    .26 30,
    .25 29,
    .24 28,
    .23 27,
    .22 26,
    .21 25,
    .20 24,
    .19 23,
    .18 22,
    .17 21,
    .16 20,
    .15 19,
    .14 18,
    .13 17,
    .12 16,
    .11 15,
    .10 14,
    .09 13,
    .08 12,
    .07 11,
    .06 10,
    .05 09,
    .04 08,
    .03 07,
    .02 06,
    .01 05,
    .00 04,
    0 03,
    0 02,
    0 01,
    0 00
  } ;

shift_right_sig56_8 =
  {
    {{{{{{{{.55 x, .54 y} or_bit x, .53 y} or_bit x, .52 y} or_bit x, .51 y} or_bit x, .50 y} or_bit x, .49 y} or_bit x, .48 y} or_bit x, .47 y} or_bit 55,
    .46 54,
    .45 53,
    .44 52,
    .43 51,
    .42 50,
    .41 49,
    .40 48,
    .39 47,
    .38 46,
    .37 45,
    .36 44,
    .35 43,
    .34 42,
    .33 41,
    .32 40,
    .31 39,
    .30 38,
    .29 37,
    .28 36,
    .27 35,
    .26 34,
    .25 33,
    .24 32,
    .23 31,
    .22 30,
    .21 29,
    .20 28,
    .19 27,
    .18 26,
    .17 25,
    .16 24,
    .15 23,
    .14 22,
    .13 21,
    .12 20,
    .11 19,
    .10 18,
    .09 17,
    .08 16,
    .07 15,
    .06 14,
    .05 13,
    .04 12,
    .03 11,
    .02 10,
    .01 09,
    .00 08,
    0 07,
    0 06,
    0 05,
    0 04,
    0 03,
    0 02,
    0 01,
    0 00
  } ;

shift_right_sig56_16 =
  {
    {{{{{{{{{{{{{{{{.55 x, .54 y} or_bit x, .53 y} or_bit x, .52 y} or_bit x, .51 y} or_bit x, .50 y} or_bit x, .49 y} or_bit x, .48 y} or_bit x, .47 y} or_bit x, .46 y} or_bit x, .45 y} or_bit x, .44 y} or_bit x, .43 y} or_bit x, .42 y} or_bit x, .41 y} or_bit x, .40 y} or_bit x, .39 y} or_bit 55,
    .38 54,
    .37 53,
    .36 52,
    .35 51,
    .34 50,
    .33 49,
    .32 48,
    .31 47,
    .30 46,
    .29 45,
    .28 44,
    .27 43,
    .26 42,
    .25 41,
    .24 40,
    .23 39,
    .22 38,
    .21 37,
    .20 36,
    .19 35,
    .18 34,
    .17 33,
    .16 32,
    .15 31,
    .14 30,
    .13 29,
    .12 28,
    .11 27,
    .10 26,
    .09 25,
    .08 24,
    .07 23,
    .06 22,
    .05 21,
    .04 20,
    .03 19,
    .02 18,
    .01 17,
    .00 16,
    0 15,
    0 14,
    0 13,
    0 12,
    0 11,
    0 10,
    0 09,
    0 08,
    0 07,
    0 06,
    0 05,
    0 04,
    0 03,
    0 02,
    0 01,
    0 00
  } ;

shift_right_sig56_32 =
  {
    {{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{.55 x, .54 y} or_bit x, .53 y} or_bit x, .52 y} or_bit x, .51 y} or_bit x, .50 y} or_bit x, .49 y} or_bit x, .48 y} or_bit x, .47 y} or_bit x, .46 y} or_bit x, .45 y} or_bit x, .44 y} or_bit x, .43 y} or_bit x, .42 y} or_bit x, .41 y} or_bit x, .40 y} or_bit x, .39 y} or_bit x, .38 y} or_bit x, .37 y} or_bit x, .36 y} or_bit x, .35 y} or_bit x, .34 y} or_bit x, .33 y} or_bit x, .32 y} or_bit x, .31 y} or_bit x, .30 y} or_bit x, .29 y} or_bit x, .28 y} or_bit x, .27 y} or_bit x, .26 y} or_bit x, .25 y} or_bit x, .24 y} or_bit x, .23 y} or_bit 55,
    .22 54,
    .21 53,
    .20 52,
    .19 51,
    .18 50,
    .17 49,
    .16 48,
    .15 47,
    .14 46,
    .13 45,
    .12 44,
    .11 43,
    .10 42,
    .09 41,
    .08 40,
    .07 39,
    .06 38,
    .05 37,
    .04 36,
    .03 35,
    .02 34,
    .01 33,
    .00 32,
    0 31,
    0 30,
    0 29,
    0 28,
    0 27,
    0 26,
    0 25,
    0 24,
    0 23,
    0 22,
    0 21,
    0 20,
    0 19,
    0 18,
    0 17,
    0 16,
    0 15,
    0 14,
    0 13,
    0 12,
    0 11,
    0 10,
    0 09,
    0 08,
    0 07,
    0 06,
    0 05,
    0 04,
    0 03,
    0 02,
    0 01,
    0 00
  } ;

mux_sig56 =
  {
    {.sel sel, .a .55 a, .b .55 b} mux_bit 55,
    {.sel sel, .a .54 a, .b .54 b} mux_bit 54,
    {.sel sel, .a .53 a, .b .53 b} mux_bit 53,
    {.sel sel, .a .52 a, .b .52 b} mux_bit 52,
    {.sel sel, .a .51 a, .b .51 b} mux_bit 51,
    {.sel sel, .a .50 a, .b .50 b} mux_bit 50,
    {.sel sel, .a .49 a, .b .49 b} mux_bit 49,
    {.sel sel, .a .48 a, .b .48 b} mux_bit 48,
    {.sel sel, .a .47 a, .b .47 b} mux_bit 47,
    {.sel sel, .a .46 a, .b .46 b} mux_bit 46,
    {.sel sel, .a .45 a, .b .45 b} mux_bit 45,
    {.sel sel, .a .44 a, .b .44 b} mux_bit 44,
    {.sel sel, .a .43 a, .b .43 b} mux_bit 43,
    {.sel sel, .a .42 a, .b .42 b} mux_bit 42,
    {.sel sel, .a .41 a, .b .41 b} mux_bit 41,
    {.sel sel, .a .40 a, .b .40 b} mux_bit 40,
    {.sel sel, .a .39 a, .b .39 b} mux_bit 39,
    {.sel sel, .a .38 a, .b .38 b} mux_bit 38,
    {.sel sel, .a .37 a, .b .37 b} mux_bit 37,
    {.sel sel, .a .36 a, .b .36 b} mux_bit 36,
    {.sel sel, .a .35 a, .b .35 b} mux_bit 35,
    {.sel sel, .a .34 a, .b .34 b} mux_bit 34,
    {.sel sel, .a .33 a, .b .33 b} mux_bit 33,
    {.sel sel, .a .32 a, .b .32 b} mux_bit 32,
    {.sel sel, .a .31 a, .b .31 b} mux_bit 31,
    {.sel sel, .a .30 a, .b .30 b} mux_bit 30,
    {.sel sel, .a .29 a, .b .29 b} mux_bit 29,
    {.sel sel, .a .28 a, .b .28 b} mux_bit 28,
    {.sel sel, .a .27 a, .b .27 b} mux_bit 27,
    {.sel sel, .a .26 a, .b .26 b} mux_bit 26,
    {.sel sel, .a .25 a, .b .25 b} mux_bit 25,
    {.sel sel, .a .24 a, .b .24 b} mux_bit 24,
    {.sel sel, .a .23 a, .b .23 b} mux_bit 23,
    {.sel sel, .a .22 a, .b .22 b} mux_bit 22,
    {.sel sel, .a .21 a, .b .21 b} mux_bit 21,
    {.sel sel, .a .20 a, .b .20 b} mux_bit 20,
    {.sel sel, .a .19 a, .b .19 b} mux_bit 19,
    {.sel sel, .a .18 a, .b .18 b} mux_bit 18,
    {.sel sel, .a .17 a, .b .17 b} mux_bit 17,
    {.sel sel, .a .16 a, .b .16 b} mux_bit 16,
    {.sel sel, .a .15 a, .b .15 b} mux_bit 15,
    {.sel sel, .a .14 a, .b .14 b} mux_bit 14,
    {.sel sel, .a .13 a, .b .13 b} mux_bit 13,
    {.sel sel, .a .12 a, .b .12 b} mux_bit 12,
    {.sel sel, .a .11 a, .b .11 b} mux_bit 11,
    {.sel sel, .a .10 a, .b .10 b} mux_bit 10,
    {.sel sel, .a .09 a, .b .09 b} mux_bit 09,
    {.sel sel, .a .08 a, .b .08 b} mux_bit 08,
    {.sel sel, .a .07 a, .b .07 b} mux_bit 07,
    {.sel sel, .a .06 a, .b .06 b} mux_bit 06,
    {.sel sel, .a .05 a, .b .05 b} mux_bit 05,
    {.sel sel, .a .04 a, .b .04 b} mux_bit 04,
    {.sel sel, .a .03 a, .b .03 b} mux_bit 03,
    {.sel sel, .a .02 a, .b .02 b} mux_bit 02,
    {.sel sel, .a .01 a, .b .01 b} mux_bit 01,
    {.sel sel, .a .00 a, .b .00 b} mux_bit 00
  } ;

shift_right_sig56 =
  {.x x, .s s, (.x shift_right_sig56_1) sh1}
  {.s s, {.s .5 sel, .x a, .sh1 b} mux_sig56 st1}
  {.s s, .st1 st1, (.st1 shift_right_sig56_2) sh2}
  {.s s, {.s .4 sel, .st1 a, .sh2 b} mux_sig56 st2}
  {.s s, .st2 st2, (.st2 shift_right_sig56_4) sh4}
  {.s s, {.s .3 sel, .st2 a, .sh4 b} mux_sig56 st3}
  {.s s, .st3 st3, (.st3 shift_right_sig56_8) sh8}
  {.s s, {.s .2 sel, .st3 a, .sh8 b} mux_sig56 st4}
  {.s s, .st4 st4, (.st4 shift_right_sig56_16) sh16}
  {.s s, {.s .1 sel, .st4 a, .sh16 b} mux_sig56 st5}
  {.s s, .st5 st5, (.st5 shift_right_sig56_32) sh32}
  {.s s, {.s .0 sel, .st5 a, .sh32 b} mux_sig56 st6}
  .st6 ;

mux_exp11 =
  {
    {.sel sel, .a .10 a, .b .10 b} mux_bit 10,
    {.sel sel, .a .09 a, .b .09 b} mux_bit 09,
    {.sel sel, .a .08 a, .b .08 b} mux_bit 08,
    {.sel sel, .a .07 a, .b .07 b} mux_bit 07,
    {.sel sel, .a .06 a, .b .06 b} mux_bit 06,
    {.sel sel, .a .05 a, .b .05 b} mux_bit 05,
    {.sel sel, .a .04 a, .b .04 b} mux_bit 04,
    {.sel sel, .a .03 a, .b .03 b} mux_bit 03,
    {.sel sel, .a .02 a, .b .02 b} mux_bit 02,
    {.sel sel, .a .01 a, .b .01 b} mux_bit 01,
    {.sel sel, .a .00 a, .b .00 b} mux_bit 00
  } ;

exp1 = {1 10, 0 09, 0 08, 0 07, 0 06, 0 05, 0 04, 0 03, 0 02, 0 01, 0 00} ;

# exponent = 1023 (bias): 0b01111111111
exp_1023 =
  { 0 00,
    1 01, 1 02, 1 03, 1 04, 1 05, 1 06, 1 07, 1 08, 1 09, 1 10
  } ;

exp11_add_sum =
  {.x x, .y y} exp11_add .sum
  ;

exp11_inc =
  {() x, () exp1 y} exp11_add_sum
  ;

exp11_dec =
  {() x, () exp1 y} exp11_sub_sum
  ;

exp_nonzero_bit =
  <
    {zero_exponent? if, 0 then} .then,
    1
  > ;

shift_left_sig56_1 =
  {
    0 55,
    .55 54,
    .54 53,
    .53 52,
    .52 51,
    .51 50,
    .50 49,
    .49 48,
    .48 47,
    .47 46,
    .46 45,
    .45 44,
    .44 43,
    .43 42,
    .42 41,
    .41 40,
    .40 39,
    .39 38,
    .38 37,
    .37 36,
    .36 35,
    .35 34,
    .34 33,
    .33 32,
    .32 31,
    .31 30,
    .30 29,
    .29 28,
    .28 27,
    .27 26,
    .26 25,
    .25 24,
    .24 23,
    .23 22,
    .22 21,
    .21 20,
    .20 19,
    .19 18,
    .18 17,
    .17 16,
    .16 15,
    .15 14,
    .14 13,
    .13 12,
    .12 11,
    .11 10,
    .10 09,
    .09 08,
    .08 07,
    .07 06,
    .06 05,
    .05 04,
    .04 03,
    .03 02,
    .02 01,
    .01 00
  } ;

sig56_any1 =
  {{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{.55 x, .54 y} or_bit x, .53 y} or_bit x, .52 y} or_bit x, .51 y} or_bit x, .50 y} or_bit x, .49 y} or_bit x, .48 y} or_bit x, .47 y} or_bit x, .46 y} or_bit x, .45 y} or_bit x, .44 y} or_bit x, .43 y} or_bit x, .42 y} or_bit x, .41 y} or_bit x, .40 y} or_bit x, .39 y} or_bit x, .38 y} or_bit x, .37 y} or_bit x, .36 y} or_bit x, .35 y} or_bit x, .34 y} or_bit x, .33 y} or_bit x, .32 y} or_bit x, .31 y} or_bit x, .30 y} or_bit x, .29 y} or_bit x, .28 y} or_bit x, .27 y} or_bit x, .26 y} or_bit x, .25 y} or_bit x, .24 y} or_bit x, .23 y} or_bit x, .22 y} or_bit x, .21 y} or_bit x, .20 y} or_bit x, .19 y} or_bit x, .18 y} or_bit x, .17 y} or_bit x, .16 y} or_bit x, .15 y} or_bit x, .14 y} or_bit x, .13 y} or_bit x, .12 y} or_bit x, .11 y} or_bit x, .10 y} or_bit x, .09 y} or_bit x, .08 y} or_bit x, .07 y} or_bit x, .06 y} or_bit x, .05 y} or_bit x, .04 y} or_bit x, .03 y} or_bit x, .02 y} or_bit x, .01 y} or_bit x, .00 y} or_bit
  ;

sig56_zero_bit =
  <
    {sig56_any1 /0 if, 1 then} .then,
    0
  > ;

frac52_from_sig56 =
  { .52 51, .51 50, .50 49, .49 48, .48 47, .47 46, .46 45, .45 44, .44 43, .43 42,
    .42 41, .41 40, .40 39, .39 38, .38 37, .37 36, .36 35, .35 34, .34 33, .33 32,
    .32 31, .31 30, .30 29, .29 28, .28 27, .27 26, .26 25, .25 24, .24 23, .23 22,
    .22 21, .21 20, .20 19, .19 18, .18 17, .17 16, .16 15, .15 14, .14 13, .13 12,
    .12 11, .11 10, .10 09, .09 08, .08 07, .07 06, .06 05, .05 04, .04 03, .03 02,
    .02 01, .01 00 }
  ;

normalize_left_step =
  {
    .sig sig,
    .exp exp,
    (.sig shift_left_sig56_1) sh,
    (.exp exp11_dec) exp_dec,
    (.exp exp_nonzero_bit) exp_nz,
    .sig .00 msb
  }
  {
    .sig sig,
    .exp exp,
    .sh sh,
    .exp_dec exp_dec,
    .exp_nz exp_nz,
    (.msb not_bit) msb0
  }
  {
    .sig sig,
    .exp exp,
    .exp_dec exp_dec,
    .msb0 msb0,
    .exp_nz exp_nz,
    .sh sh,
    {.msb0 x, .exp_nz y} and_bit shift_en
  }
  {
    .exp exp,
    .sh sh,
    .exp_dec exp_dec,
    .shift_en shift_en,
    {.shift_en sel, .sig a, .sh b} mux_sig56 sig_out
  }
  {
    .exp_dec exp_dec,
    .shift_en shift_en,
    .sig_out sig_out,
    {.shift_en sel, .exp a, .exp_dec b} mux_exp11 exp_out
  }
  { .sig_out sig, .exp_out exp }
  ;

normalize_left =
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  normalize_left_step
  ;

shift6_from_exp11 =
  {
    {{{{.04 x, .03 y} or_bit x, .02 y} or_bit x, .01 y} or_bit x, .00 y} or_bit high,
    .10 b0, .09 b1, .08 b2, .07 b3, .06 b4, .05 b5
  }
  <
    {.high 1? if, {1 5, 1 4, 1 3, 1 2, 1 1, 1 0} then} .then,
    {.high 0? if, {.b0 5, .b1 4, .b2 3, .b3 2, .b4 1, .b5 0} then} .then
  >
  ;

sig56_from_float64 =
  <
    {.1_exp11 zero_exponent? if,
     {
       0 00,
       .2_fraction .00 01,
       .2_fraction .01 02,
       .2_fraction .02 03,
       .2_fraction .03 04,
       .2_fraction .04 05,
       .2_fraction .05 06,
       .2_fraction .06 07,
       .2_fraction .07 08,
       .2_fraction .08 09,
       .2_fraction .09 10,
       .2_fraction .10 11,
       .2_fraction .11 12,
       .2_fraction .12 13,
       .2_fraction .13 14,
       .2_fraction .14 15,
       .2_fraction .15 16,
       .2_fraction .16 17,
       .2_fraction .17 18,
       .2_fraction .18 19,
       .2_fraction .19 20,
       .2_fraction .20 21,
       .2_fraction .21 22,
       .2_fraction .22 23,
       .2_fraction .23 24,
       .2_fraction .24 25,
       .2_fraction .25 26,
       .2_fraction .26 27,
       .2_fraction .27 28,
       .2_fraction .28 29,
       .2_fraction .29 30,
       .2_fraction .30 31,
       .2_fraction .31 32,
       .2_fraction .32 33,
       .2_fraction .33 34,
       .2_fraction .34 35,
       .2_fraction .35 36,
       .2_fraction .36 37,
       .2_fraction .37 38,
       .2_fraction .38 39,
       .2_fraction .39 40,
       .2_fraction .40 41,
       .2_fraction .41 42,
       .2_fraction .42 43,
       .2_fraction .43 44,
       .2_fraction .44 45,
       .2_fraction .45 46,
       .2_fraction .46 47,
       .2_fraction .47 48,
       .2_fraction .48 49,
       .2_fraction .49 50,
       .2_fraction .50 51,
       .2_fraction .51 52,
       0 53, 0 54, 0 55
     } then} .then,
    { {
       1 00,
       .2_fraction .00 01,
       .2_fraction .01 02,
       .2_fraction .02 03,
       .2_fraction .03 04,
       .2_fraction .04 05,
       .2_fraction .05 06,
       .2_fraction .06 07,
       .2_fraction .07 08,
       .2_fraction .08 09,
       .2_fraction .09 10,
       .2_fraction .10 11,
       .2_fraction .11 12,
       .2_fraction .12 13,
       .2_fraction .13 14,
       .2_fraction .14 15,
       .2_fraction .15 16,
       .2_fraction .16 17,
       .2_fraction .17 18,
       .2_fraction .18 19,
       .2_fraction .19 20,
       .2_fraction .20 21,
       .2_fraction .21 22,
       .2_fraction .22 23,
       .2_fraction .23 24,
       .2_fraction .24 25,
       .2_fraction .25 26,
       .2_fraction .26 27,
       .2_fraction .27 28,
       .2_fraction .28 29,
       .2_fraction .29 30,
       .2_fraction .30 31,
       .2_fraction .31 32,
       .2_fraction .32 33,
       .2_fraction .33 34,
       .2_fraction .34 35,
       .2_fraction .35 36,
       .2_fraction .36 37,
       .2_fraction .37 38,
       .2_fraction .38 39,
       .2_fraction .39 40,
       .2_fraction .40 41,
       .2_fraction .41 42,
       .2_fraction .42 43,
       .2_fraction .43 44,
       .2_fraction .44 45,
       .2_fraction .45 46,
       .2_fraction .46 47,
       .2_fraction .47 48,
       .2_fraction .48 49,
       .2_fraction .49 50,
       .2_fraction .50 51,
       .2_fraction .51 52,
       0 53, 0 54, 0 55
     } then} .then
  > ;

exp11_max =
  <
    {gt_exponent? if, .x then} .then,
    {lt_exponent? if, .y then} .then,
    {eq_exponent? if, .x then} .then
  > ;

exp11_abs_diff =
  <
    {gt_exponent? if, {.x x, .y y} exp11_sub_sum then} .then,
    {lt_exponent? if, {.y x, .x y} exp11_sub_sum then} .then,
    {eq_exponent? if, exp0 then} .then
  > ;

exp11_adjust =
  {exp_nonzero_bit sel, exp1 a, () b}
  mux_exp11
  ;

exp_gt_bit =
  <
    {cmp_exponent /gt if, 1 then} .then,
    0
  > ;

exp_lt_bit =
  <
    {cmp_exponent /lt if, 1 then} .then,
    0
  > ;

mag_gt_bit =
  <
    {gt_magnitude_float64? if, 1 then} .then,
    0
  > ;

mag_eq_bit =
  <
    {{.x .1_exp11 x, .y .1_exp11 y} eq_exponent? ife,
     {.x .2_fraction x, .y .2_fraction y} eq_fraction? iff,
     1 then} .then,
    0
  > ;

sig56_shift_right_carry =
  {
    .sum sum,
    .carry carry,
    {.sum .54 x, .sum .55 y} or_bit bit0
  }
  {
    .carry 00,
    .sum .00 01,
    .sum .01 02,
    .sum .02 03,
    .sum .03 04,
    .sum .04 05,
    .sum .05 06,
    .sum .06 07,
    .sum .07 08,
    .sum .08 09,
    .sum .09 10,
    .sum .10 11,
    .sum .11 12,
    .sum .12 13,
    .sum .13 14,
    .sum .14 15,
    .sum .15 16,
    .sum .16 17,
    .sum .17 18,
    .sum .18 19,
    .sum .19 20,
    .sum .20 21,
    .sum .21 22,
    .sum .22 23,
    .sum .23 24,
    .sum .24 25,
    .sum .25 26,
    .sum .26 27,
    .sum .27 28,
    .sum .28 29,
    .sum .29 30,
    .sum .30 31,
    .sum .31 32,
    .sum .32 33,
    .sum .33 34,
    .sum .34 35,
    .sum .35 36,
    .sum .36 37,
    .sum .37 38,
    .sum .38 39,
    .sum .39 40,
    .sum .40 41,
    .sum .41 42,
    .sum .42 43,
    .sum .43 44,
    .sum .44 45,
    .sum .45 46,
    .sum .46 47,
    .sum .47 48,
    .sum .48 49,
    .sum .49 50,
    .sum .50 51,
    .sum .51 52,
    .sum .52 53,
    .sum .53 54,
    .bit0 55
  } ;

sig56_drop_grs =
  {
    0 55,
    0 54,
    0 53,
    .52 52,
    .51 51,
    .50 50,
    .49 49,
    .48 48,
    .47 47,
    .46 46,
    .45 45,
    .44 44,
    .43 43,
    .42 42,
    .41 41,
    .40 40,
    .39 39,
    .38 38,
    .37 37,
    .36 36,
    .35 35,
    .34 34,
    .33 33,
    .32 32,
    .31 31,
    .30 30,
    .29 29,
    .28 28,
    .27 27,
    .26 26,
    .25 25,
    .24 24,
    .23 23,
    .22 22,
    .21 21,
    .20 20,
    .19 19,
    .18 18,
    .17 17,
    .16 16,
    .15 15,
    .14 14,
    .13 13,
    .12 12,
    .11 11,
    .10 10,
    .09 09,
    .08 08,
    .07 07,
    .06 06,
    .05 05,
    .04 04,
    .03 03,
    .02 02,
    .01 01,
    .00 00
  } ;

sig56_ulp = { 0 55, 0 54, 0 53, 1 52, 0 51, 0 50, 0 49, 0 48, 0 47, 0 46, 0 45, 0 44, 0 43, 0 42, 0 41, 0 40, 0 39, 0 38, 0 37, 0 36, 0 35, 0 34, 0 33, 0 32, 0 31, 0 30, 0 29, 0 28, 0 27, 0 26, 0 25, 0 24, 0 23, 0 22, 0 21, 0 20, 0 19, 0 18, 0 17, 0 16, 0 15, 0 14, 0 13, 0 12, 0 11, 0 10, 0 09, 0 08, 0 07, 0 06, 0 05, 0 04, 0 03, 0 02, 0 01, 0 00 } ;

flags_add_from_bits =
  <
    {.overflow 1? if, overflow then} .then,
    {.underflow 1? if, underflow then} .then,
    {.inexact 1? if, inexact then} .then,
    none
  > ;

flags_sub_from_bits =
  <
    {.overflow 1? if, overflow then} .then,
    {.underflow 1? if, underflow then} .then,
    {.inexact 1? if, inexact then} .then,
    none
  > ;

flags_mul_from_bits =
  <
    {.overflow 1? if, overflow then} .then,
    {.underflow 1? if, underflow then} .then,
    {.inexact 1? if, inexact then} .then,
    none
  > ;

flags_div_from_bits =
  <
    {.div_by_zero 1? if, div_by_zero then} .then,
    {.overflow 1? if, overflow then} .then,
    {.underflow 1? if, underflow then} .then,
    {.inexact 1? if, inexact then} .then,
    none
  > ;

flags_sub_from_add =
  <
    {/none if, none then} .then,
    {/invalid if, invalid then} .then,
    {/overflow if, overflow then} .then,
    {/underflow if, underflow then} .then,
    {/inexact if, inexact then} .then
  > ;

exp_all_ones_bit =
  <
    {all_ones_exponent? if, 1 then} .then,
    0
  > ;

exp_zero_bit =
  <
    {zero_exponent? if, 1 then} .then,
    0
  > ;

underflow_bit_of =
  <
    {.exp zero_exponent? ife, .inexact 1? ifi, 1 then} .then,
    0
  > ;

sign_eq_bit =
  <
    {eq_sign? if, 1 then} .then,
    0
  > ;

mux_sign =
  <
    {.sel 0? if, .a then} .then,
    {.sel 1? if, .b then} .then
  > ;

round_sig56 =
  {
    .sig sig,
    .exp exp,
    .sig .53 guard,
    .sig .54 round,
    .sig .55 sticky
  }
  {
    .sig sig,
    .exp exp,
    .guard guard,
    .round round,
    .sticky sticky,
    {.guard x, {{.round x, .sticky y} or_bit x, .sig .52 y} or_bit y} and_bit inc,
    {.guard x, {.round x, .sticky y} or_bit y} or_bit inexact
  }
  {
    .sig sig,
    .exp exp,
    .inc inc,
    .inexact inexact,
    (.sig sig56_drop_grs) trunc,
    () sig56_ulp ulp
  }
  {
    .exp exp,
    .inc inc,
    .inexact inexact,
    .trunc trunc,
    .ulp ulp,
    {.trunc x, .ulp y} sig56_add sum1
  }
  {
    .exp exp,
    .inc inc,
    .inexact inexact,
    .trunc trunc,
    .sum1 sum1,
    {.inc sel, .trunc a, .sum1.sum b} mux_sig56 sig_inc,
    .sum1.carry carry_inc,
    (.exp exp11_inc) exp_inc
  }
  {
    .sig_inc sig_inc,
    .exp exp,
    .inexact inexact,
    .carry_inc carry_inc,
    .exp_inc exp_inc,
    {.carry_inc sel, .sig_inc a, {.sig_inc sum, .carry_inc carry} sig56_shift_right_carry b} mux_sig56 sig_out,
    {.carry_inc sel, .exp a, .exp_inc b} mux_exp11 exp_out
  }
  { .sig_out sig, .exp_out exp, .inexact inexact }
  ;

eq = {} |eq ;
gt = {} |gt ;
lt = {} |lt ;

eq_exact_cmp      = {} |eq_exact ;
eq_zero_cmp       = {} |eq_zero ;
gt_cmp            = {} |gt ;
lt_cmp            = {} |lt ;
unordered_nan_cmp = {} |unordered_nan ;

eq_bit? =
  <
    {.x 0? ifx, .y 0? ify, () then} .then,
    {.x 1? ifx, .y 1? ify, () then} .then
  > ;

gt_bit? =
  {.x 1? ifx, .y 0? ify, () then} .then
  ;

lt_bit? =
  {.x 0? ifx, .y 1? ify, () then} .then
  ;

eq_sign? =
  <
    {.x +? ifx, .y +? ify, () then} .then,
    {.x -? ifx, .y -? ify, () then} .then
  > ;

ordered_float64? =
  <finite_float64?, inf_float64?>
  ;

cmp_step =
  <
    {.state /gt if, gt then} .then,
    {.state /lt if, lt then} .then,
    {.state /eq if,
      <
        {.bits gt_bit? if, gt then} .then,
        {.bits lt_bit? if, lt then} .then,
        {.bits eq_bit? if, eq then} .then
      > then
    } .then
  > ;

stepE10 =  {{.state state, {.pair .x .00 x, .pair .y .00 y} bits} cmp_step state, .pair pair} ;
stepE9  =  {{.state state, {.pair .x .01  x, .pair .y .01  y} bits} cmp_step state, .pair pair} ;
stepE8  =  {{.state state, {.pair .x .02  x, .pair .y .02  y} bits} cmp_step state, .pair pair} ;
stepE7  =  {{.state state, {.pair .x .03  x, .pair .y .03  y} bits} cmp_step state, .pair pair} ;
stepE6  =  {{.state state, {.pair .x .04  x, .pair .y .04  y} bits} cmp_step state, .pair pair} ;
stepE5  =  {{.state state, {.pair .x .05  x, .pair .y .05  y} bits} cmp_step state, .pair pair} ;
stepE4  =  {{.state state, {.pair .x .06  x, .pair .y .06  y} bits} cmp_step state, .pair pair} ;
stepE3  =  {{.state state, {.pair .x .07  x, .pair .y .07  y} bits} cmp_step state, .pair pair} ;
stepE2  =  {{.state state, {.pair .x .08  x, .pair .y .08  y} bits} cmp_step state, .pair pair} ;
stepE1  =  {{.state state, {.pair .x .09  x, .pair .y .09  y} bits} cmp_step state, .pair pair} ;
stepE0  =  {{.state state, {.pair .x .10  x, .pair .y .10  y} bits} cmp_step state, .pair pair} ;

cmp_exponent =
  {eq state, () pair}
  stepE10 stepE9 stepE8 stepE7 stepE6 stepE5 stepE4 stepE3 stepE2 stepE1 stepE0
  .state
  ;

gt_exponent? =  {cmp_exponent /gt if, () then} .then ;
eq_exponent? =  {cmp_exponent /eq if, () then} .then ;
lt_exponent? =  {cmp_exponent /lt if, () then} .then ;

stepF51 =  {{.state state, {.pair .x .00 x, .pair .y .00 y} bits} cmp_step state, .pair pair} ;
stepF50 =  {{.state state, {.pair .x .01 x, .pair .y .01 y} bits} cmp_step state, .pair pair} ;
stepF49 =  {{.state state, {.pair .x .02 x, .pair .y .02 y} bits} cmp_step state, .pair pair} ;
stepF48 =  {{.state state, {.pair .x .03 x, .pair .y .03 y} bits} cmp_step state, .pair pair} ;
stepF47 =  {{.state state, {.pair .x .04 x, .pair .y .04 y} bits} cmp_step state, .pair pair} ;
stepF46 =  {{.state state, {.pair .x .05 x, .pair .y .05 y} bits} cmp_step state, .pair pair} ;
stepF45 =  {{.state state, {.pair .x .06 x, .pair .y .06 y} bits} cmp_step state, .pair pair} ;
stepF44 =  {{.state state, {.pair .x .07 x, .pair .y .07 y} bits} cmp_step state, .pair pair} ;
stepF43 =  {{.state state, {.pair .x .08 x, .pair .y .08 y} bits} cmp_step state, .pair pair} ;
stepF42 =  {{.state state, {.pair .x .09 x, .pair .y .09 y} bits} cmp_step state, .pair pair} ;
stepF41 =  {{.state state, {.pair .x .10 x, .pair .y .10 y} bits} cmp_step state, .pair pair} ;
stepF40 =  {{.state state, {.pair .x .11 x, .pair .y .11 y} bits} cmp_step state, .pair pair} ;
stepF39 =  {{.state state, {.pair .x .12 x, .pair .y .12 y} bits} cmp_step state, .pair pair} ;
stepF38 =  {{.state state, {.pair .x .13 x, .pair .y .13 y} bits} cmp_step state, .pair pair} ;
stepF37 =  {{.state state, {.pair .x .14 x, .pair .y .14 y} bits} cmp_step state, .pair pair} ;
stepF36 =  {{.state state, {.pair .x .15 x, .pair .y .15 y} bits} cmp_step state, .pair pair} ;
stepF35 =  {{.state state, {.pair .x .16 x, .pair .y .16 y} bits} cmp_step state, .pair pair} ;
stepF34 =  {{.state state, {.pair .x .17 x, .pair .y .17 y} bits} cmp_step state, .pair pair} ;
stepF33 =  {{.state state, {.pair .x .18 x, .pair .y .18 y} bits} cmp_step state, .pair pair} ;
stepF32 =  {{.state state, {.pair .x .19 x, .pair .y .19 y} bits} cmp_step state, .pair pair} ;
stepF31 =  {{.state state, {.pair .x .20 x, .pair .y .20 y} bits} cmp_step state, .pair pair} ;
stepF30 =  {{.state state, {.pair .x .21 x, .pair .y .21 y} bits} cmp_step state, .pair pair} ;
stepF29 =  {{.state state, {.pair .x .22 x, .pair .y .22 y} bits} cmp_step state, .pair pair} ;
stepF28 =  {{.state state, {.pair .x .23 x, .pair .y .23 y} bits} cmp_step state, .pair pair} ;
stepF27 =  {{.state state, {.pair .x .24 x, .pair .y .24 y} bits} cmp_step state, .pair pair} ;
stepF26 =  {{.state state, {.pair .x .25 x, .pair .y .25 y} bits} cmp_step state, .pair pair} ;
stepF25 =  {{.state state, {.pair .x .26 x, .pair .y .26 y} bits} cmp_step state, .pair pair} ;
stepF24 =  {{.state state, {.pair .x .27 x, .pair .y .27 y} bits} cmp_step state, .pair pair} ;
stepF23 =  {{.state state, {.pair .x .28 x, .pair .y .28 y} bits} cmp_step state, .pair pair} ;
stepF22 =  {{.state state, {.pair .x .29 x, .pair .y .29 y} bits} cmp_step state, .pair pair} ;
stepF21 =  {{.state state, {.pair .x .30 x, .pair .y .30 y} bits} cmp_step state, .pair pair} ;
stepF20 =  {{.state state, {.pair .x .31 x, .pair .y .31 y} bits} cmp_step state, .pair pair} ;
stepF19 =  {{.state state, {.pair .x .32 x, .pair .y .32 y} bits} cmp_step state, .pair pair} ;
stepF18 =  {{.state state, {.pair .x .33 x, .pair .y .33 y} bits} cmp_step state, .pair pair} ;
stepF17 =  {{.state state, {.pair .x .34 x, .pair .y .34 y} bits} cmp_step state, .pair pair} ;
stepF16 =  {{.state state, {.pair .x .35 x, .pair .y .35 y} bits} cmp_step state, .pair pair} ;
stepF15 =  {{.state state, {.pair .x .36 x, .pair .y .36 y} bits} cmp_step state, .pair pair} ;
stepF14 =  {{.state state, {.pair .x .37 x, .pair .y .37 y} bits} cmp_step state, .pair pair} ;
stepF13 =  {{.state state, {.pair .x .38 x, .pair .y .38 y} bits} cmp_step state, .pair pair} ;
stepF12 =  {{.state state, {.pair .x .39 x, .pair .y .39 y} bits} cmp_step state, .pair pair} ;
stepF11 =  {{.state state, {.pair .x .40 x, .pair .y .40 y} bits} cmp_step state, .pair pair} ;
stepF10 =  {{.state state, {.pair .x .41 x, .pair .y .41 y} bits} cmp_step state, .pair pair} ;
stepF9  =  {{.state state, {.pair .x .42  x, .pair .y .42  y} bits} cmp_step state, .pair pair} ;
stepF8  =  {{.state state, {.pair .x .43  x, .pair .y .43  y} bits} cmp_step state, .pair pair} ;
stepF7  =  {{.state state, {.pair .x .44  x, .pair .y .44  y} bits} cmp_step state, .pair pair} ;
stepF6  =  {{.state state, {.pair .x .45  x, .pair .y .45  y} bits} cmp_step state, .pair pair} ;
stepF5  =  {{.state state, {.pair .x .46  x, .pair .y .46  y} bits} cmp_step state, .pair pair} ;
stepF4  =  {{.state state, {.pair .x .47  x, .pair .y .47  y} bits} cmp_step state, .pair pair} ;
stepF3  =  {{.state state, {.pair .x .48  x, .pair .y .48  y} bits} cmp_step state, .pair pair} ;
stepF2  =  {{.state state, {.pair .x .49  x, .pair .y .49  y} bits} cmp_step state, .pair pair} ;
stepF1  =  {{.state state, {.pair .x .50  x, .pair .y .50  y} bits} cmp_step state, .pair pair} ;
stepF0  =  {{.state state, {.pair .x .51  x, .pair .y .51  y} bits} cmp_step state, .pair pair} ;

cmp_fraction =
  {eq state, () pair}
  stepF51 stepF50 stepF49 stepF48 stepF47 stepF46 stepF45 stepF44 stepF43 stepF42 stepF41 stepF40 stepF39 stepF38 stepF37 stepF36 stepF35 stepF34 stepF33 stepF32 stepF31 stepF30
  stepF29 stepF28 stepF27 stepF26 stepF25 stepF24 stepF23 stepF22 stepF21 stepF20 stepF19 stepF18 stepF17 stepF16 stepF15 stepF14 stepF13 stepF12 stepF11 stepF10 stepF9 stepF8 stepF7 stepF6 stepF5 stepF4 stepF3 stepF2 stepF1 stepF0
  .state
  ;

gt_fraction? =  {cmp_fraction /gt if, () then} .then ;
eq_fraction? =  {cmp_fraction /eq if, () then} .then ;

gt_magnitude_float64? =
  <
    {{.x .1_exp11 x, .y .1_exp11 y} gt_exponent? if, () then} .then,
    {{.x .1_exp11 x, .y .1_exp11 y} eq_exponent? ife, {.x .2_fraction x, .y .2_fraction y} gt_fraction? iff, () then} .then
  > ;

cmp_float64 =
  <
    {<.x nan_float64?, .y nan_float64?> if, unordered_nan_cmp then} .then,
    {.x zero_float64? ifx, .y zero_float64? ify, eq_zero_cmp then} .then,
    {.x ordered_float64? ifx, .y ordered_float64? ify,
     {.x .0_sign x, .y .0_sign y} eq_sign? ifs,
     {.x .1_exp11 x, .y .1_exp11 y} eq_exponent? ife,
     {.x .2_fraction x, .y .2_fraction y} eq_fraction? iff,
     eq_exact_cmp then} .then,
    {.x ordered_float64? ifx, .y ordered_float64? ify, .x .0_sign +? ifsx, .y .0_sign -? ifsy, gt_cmp then} .then,
    {.x ordered_float64? ifx, .y ordered_float64? ify, .x .0_sign -? ifsx, .y .0_sign +? ifsy, lt_cmp then} .then,
    {.x ordered_float64? ifx, .y ordered_float64? ify, .x .0_sign +? ifsx, .y .0_sign +? ifsy, gt_magnitude_float64? ifm, gt_cmp then} .then,
    {.x ordered_float64? ifx, .y ordered_float64? ify, .x .0_sign +? ifsx, .y .0_sign +? ifsy, {.y x, .x y} gt_magnitude_float64? ifm, lt_cmp then} .then,
    {.x ordered_float64? ifx, .y ordered_float64? ify, .x .0_sign -? ifsx, .y .0_sign -? ifsy, {.y x, .x y} gt_magnitude_float64? ifm, gt_cmp then} .then,
    {.x ordered_float64? ifx, .y ordered_float64? ify, .x .0_sign -? ifsx, .y .0_sign -? ifsy, gt_magnitude_float64? ifm, lt_cmp then} .then
  > ;

eq_float64? =  {<cmp_float64 /eq_zero, cmp_float64 /eq_exact> if, () then} .then ;
gt_float64? =  {cmp_float64 /gt if, () then} .then ;
lt_float64? =  {cmp_float64 /lt if, () then} .then ;
le_float64? =  {<cmp_float64 /lt, cmp_float64 /eq_zero, cmp_float64 /eq_exact> if, () then} .then ;
ge_float64? =  {<cmp_float64 /gt, cmp_float64 /eq_zero, cmp_float64 /eq_exact> if, () then} .then ;

xor_sign =
  <
    {.x +? ifx, .y +? ify, + then} .then,
    {.x +? ifx, .y -? ify, - then} .then,
    {.x -? ifx, .y +? ify, - then} .then,
    {.x -? ifx, .y -? ify, + then} .then
  > ;

opp_sign? =
  <
    {.x +? ifx, .y -? ify, () then} .then,
    {.x -? ifx, .y +? ify, () then} .then
  > ;

inf_of_sign =
  <
    {+? if, pos_inf then} .then,
    {-? if, neg_inf then} .then
  > ;

zero_of_sign =
  <
    {+? if, pos_zero then} .then,
    {-? if, neg_zero then} .then
  > ;

pair_signs =
  {.x .0_sign x, .y .0_sign y}
  ;

xor_sign_of_pair =
  pair_signs xor_sign
  ;

opp_signs_of_pair? =
  pair_signs opp_sign?
  ;

inf_from_pair_sign =
  xor_sign_of_pair inf_of_sign
  ;

zero_from_pair_sign =
  xor_sign_of_pair zero_of_sign
  ;

add_float64 =
  float64_add
  .result
  ;

float64_from_parts =
  {.sign 0_sign, .exponent 1_exp11, (.sig frac52_from_sig56) 2_fraction}
  ;

add_same_sign =
  {
    .exp exp,
    .sign sign,
    {.x x, .y y} sig56_add sum1
  }
  {
    .exp exp,
    .sign sign,
    .sum1 sum1,
    (.exp exp11_inc) exp_inc
  }
  {
    .sign sign,
    {.sum1.carry sel, .exp a, .exp_inc b} mux_exp11 exp_pre,
    {.sum1.carry sel, .sum1.sum a, {.sum1.sum sum, .sum1.carry carry} sig56_shift_right_carry b} mux_sig56 sig_pre
  }
  {
    .sign sign,
    .sig_pre sig_pre,
    .exp_pre exp_pre,
    { .sig_pre sig, .exp_pre exp } round_sig56 round_out
  }
  {
    .sign sign,
    .round_out .sig sig_round,
    .round_out .exp exp_round,
    .round_out .inexact inexact
  }
  {
    .sign sign,
    .sig_round sig_round,
    .exp_round exp_round,
    .inexact inexact,
    (.exp_round exp_all_ones_bit) overflow,
    { .exp_round exp, .inexact inexact} underflow_bit_of underflow
  }
  {
    .sign sign,
    .sig_round sig_round,
    .exp_round exp_round,
    .inexact inexact,
    .overflow overflow,
    .underflow underflow,
    {.overflow x, .inexact y} or_bit inexact_final
  }
  { .sig_round sig, .exp_round exp, .inexact_final inexact, .overflow overflow, .underflow underflow, .sign sign }
  ;

sub_same_sign =
  {
    .exp exp,
    .sign sign,
    {.big x, .small y} sig56_sub_sum diff
  }
  {
    .exp exp,
    .sign sign,
    .diff diff,
    { .diff sig, .exp exp } normalize_left norm
  }
  {
    .sign sign,
    .norm norm,
    .norm .sig sig_norm,
    .norm .exp exp_norm
  }
  {
    .sign sign,
    .sig_norm sig_norm,
    .exp_norm exp_norm,
    { .sig_norm sig, .exp_norm exp } round_sig56 round_out
  }
  {
    .sign sign,
    .round_out .sig sig_round,
    .round_out .exp exp_round,
    .round_out .inexact inexact
  }
  {
    .sign sign,
    .sig_round sig_round,
    .exp_round exp_round,
    .inexact inexact,
    (.exp_round exp_all_ones_bit) overflow,
    { .exp_round exp, .inexact inexact} underflow_bit_of underflow
  }
  {
    .sign sign,
    .sig_round sig_round,
    .exp_round exp_round,
    .inexact inexact,
    .overflow overflow,
    .underflow underflow,
    {.overflow x, .inexact y} or_bit inexact_final
  }
  { .sig_round sig, .exp_round exp, .inexact_final inexact, .overflow overflow, .underflow underflow, .sign sign }
  ;

float64_add_finite =
  {
    .x x,
    .y y,
    (.x sig56_from_float64) sigx,
    (.y sig56_from_float64) sigy,
    {.x .1_exp11 x, .y .1_exp11 y} exp_pair,
    {.x .0_sign x, .y .0_sign y} sign_pair,
    .x .0_sign sign_x,
    .y .0_sign sign_y,
    {.x x, .y y} mag_gt_bit mag_gt,
    {.x x, .y y} mag_eq_bit mag_eq
  }
  {
    .sigx sigx,
    .sigy sigy,
    (.exp_pair exp11_max) exp_max,
    (.exp_pair exp11_abs_diff) exp_diff,
    (.exp_pair exp_gt_bit) exp_gt,
    (.exp_pair exp_lt_bit) exp_lt,
    (.sign_pair sign_eq_bit) sign_eq,
    .sign_x sign_x,
    .sign_y sign_y,
    .mag_gt mag_gt,
    .mag_eq mag_eq
  }
  {
    .sigx sigx,
    .sigy sigy,
    .exp_max exp_max,
    (.exp_diff shift6_from_exp11) shamt,
    .exp_gt exp_gt,
    .exp_lt exp_lt,
    .sign_eq sign_eq,
    .sign_x sign_x,
    .sign_y sign_y,
    .mag_gt mag_gt,
    .mag_eq mag_eq
  }
  {
    .sigx sigx,
    .sigy sigy,
    .exp_max exp_max,
    .exp_gt exp_gt,
    .exp_lt exp_lt,
    .sign_eq sign_eq,
    .sign_x sign_x,
    .sign_y sign_y,
    .mag_gt mag_gt,
    .mag_eq mag_eq,
    {.sigx x, .shamt s} shift_right_sig56 shx,
    {.sigy x, .shamt s} shift_right_sig56 shy
  }
  {
    .exp_max exp_max,
    .sign_eq sign_eq,
    .sign_x sign_x,
    .sign_y sign_y,
    .mag_gt mag_gt,
    .mag_eq mag_eq,
    {.exp_lt sel, .sigx a, .shx b} mux_sig56 sigx_al,
    {.exp_gt sel, .sigy a, .shy b} mux_sig56 sigy_al
  }
  <
    {.sign_eq 1? if,
     {
       .sign_x sign_x,
       {.sigx_al x, .sigy_al y, .exp_max exp, .sign_x sign} add_same_sign out
     }
     {
       .sign_x sign_x,
       .out out,
       .out .sig sig_round,
       .out .exp exp_round,
       .out .inexact inexact,
       .out .overflow overflow,
       .out .underflow underflow
     }
     {
       .sign_x sign_x,
       .sig_round sig_round,
       .exp_round exp_round,
       .overflow overflow,
       {.overflow overflow, .underflow underflow, .inexact inexact} flags_add_from_bits flags,
       (.sign_x inf_of_sign) inf_res
     }
     {
       .flags flags,
       .overflow overflow,
       .inf_res inf_res,
       {.sign_x 0_sign, .exp_round 1_exp11, (.sig_round frac52_from_sig56) 2_fraction} float_res
     }
     <
       {.overflow 1? if, {.inf_res result, .flags flags} then} .then,
       {.overflow 0? if, {.float_res result, .flags flags} then} .then
     > then} .then,
    {.sign_eq 0? if,
     <
       {.mag_eq 1? if, {pos_zero result, none flags} then} .then,
       {.mag_eq 0? if,
        {
          .exp_max exp_max,
          {.mag_gt sel, .sigy_al a, .sigx_al b} mux_sig56 big,
          {.mag_gt sel, .sigx_al a, .sigy_al b} mux_sig56 small,
          {.mag_gt sel, .sign_y a, .sign_x b} mux_sign sign_out
        }
        {
          .sign_out sign_out,
          {.big big, .small small, .exp_max exp, .sign_out sign} sub_same_sign out
        }
        {
          .sign_out sign_out,
          .out out,
          .out .sig sig_round,
          .out .exp exp_round,
          .out .inexact inexact,
          .out .overflow overflow,
          .out .underflow underflow
        }
        {
          .sign_out sign_out,
          .sig_round sig_round,
          .exp_round exp_round,
          .overflow overflow,
          {.overflow overflow, .underflow underflow, .inexact inexact} flags_add_from_bits flags,
          (.sign_out inf_of_sign) inf_res
        }
        {
          .flags flags,
          .overflow overflow,
          .inf_res inf_res,
          {.sign_out 0_sign, .exp_round 1_exp11, (.sig_round frac52_from_sig56) 2_fraction} float_res
        }
        <
          {.overflow 1? if, {.inf_res result, .flags flags} then} .then,
          {.overflow 0? if, {.float_res result, .flags flags} then} .then
        > then} .then
     > then} .then
  > ;

float64_add =
  <
    {.x nan_float64? ifx, {qnan result, none flags} then} .then,
    {.y nan_float64? ify, {qnan result, none flags} then} .then,
    {.x inf_float64? ifx, .y inf_float64? ify, opp_signs_of_pair? ifs, {qnan result, invalid flags} then} .then,
    {.x inf_float64? ifx, {.x result, none flags} then} .then,
    {.y inf_float64? ify, {.y result, none flags} then} .then,
    {.x zero_float64? ifx, .y zero_float64? ify, {pos_zero result, none flags} then} .then,
    {.x zero_float64? ifx, {.y result, none flags} then} .then,
    {.y zero_float64? ify, {.x result, none flags} then} .then,
    {.x finite_float64? ifx, .y finite_float64? ify, float64_add_finite then} .then
  > ;

negate_y_pair =
  {.x x, (.y negate_float64) y}
  ;

sub_float64 =
  negate_y_pair
  add_float64
  ;

float64_sub =
  negate_y_pair
  float64_add
  { .result result, (.flags flags_sub_from_add) flags }
  ;

float64_mul_finite =
  { {.x x, .y y} args }
  { .args args, {.args .x .0_sign x, .args .y .0_sign y} xor_sign sign_out }
  { .args args, .sign_out sign_out, .args .x .1_exp11 exp_x }
  { .args args, .sign_out sign_out, .exp_x exp_x, .args .y .1_exp11 exp_y }
  { .args args, .sign_out sign_out, .exp_x exp_x, .exp_y exp_y, {.exp_x x, .exp_y y} exp11_add_sum exp_sum }
  { .args args, .sign_out sign_out, .exp_sum exp_sum, (.args .x sig56_from_float64) sigx }
  { .sign_out sign_out, .exp_sum exp_sum, .sigx sigx, (.args .y sig56_from_float64) sigy }
  { .sign_out sign_out, .sigx sigx, .sigy sigy, .exp_sum exp_sum, {.exp_sum x, () exp_1023 y} exp11_sub_sum exp_pre }
  { .sign_out sign_out, .exp_pre exp_pre, .sigx sigx, .sigy sigy, {.sigx x, .sigy y} sig56_mul_unsigned prod }
  { .sign_out sign_out, .exp_pre exp_pre, .prod prod, .prod .000 msb111 }
  { .sign_out sign_out, .exp_pre exp_pre, .prod prod, .msb111 msb111, (.exp_pre exp11_inc) exp_inc }
  { .sign_out sign_out, .exp_pre exp_pre, .prod prod, .msb111 msb111, .exp_inc exp_inc, (.prod sig56_from_sig112_shift55) sig_pre0 }
  { .sign_out sign_out, .exp_pre exp_pre, .msb111 msb111, .exp_inc exp_inc, .sig_pre0 sig_pre0, (.prod sig56_from_sig112_shift56) sig_pre1 }
  { .sign_out sign_out, .msb111 msb111, .exp_pre exp_pre, .exp_inc exp_inc, .sig_pre0 sig_pre0, .sig_pre1 sig_pre1, {.msb111 sel, .exp_pre a, .exp_inc b} mux_exp11 exp_norm }
  { .sign_out sign_out, .exp_norm exp_norm, .msb111 msb111, .sig_pre0 sig_pre0, .sig_pre1 sig_pre1, {.msb111 sel, .sig_pre0 a, .sig_pre1 b} mux_sig56 sig_pre }
  { .sign_out sign_out, .exp_norm exp_norm, .sig_pre sig_pre, { .sig_pre sig, .exp_norm exp } round_sig56 round_out }
  { .sign_out sign_out, .round_out round_out, .round_out .sig sig_round }
  { .sign_out sign_out, .round_out round_out, .sig_round sig_round, .round_out .exp exp_round }
  { .sign_out sign_out, .sig_round sig_round, .exp_round exp_round, .round_out .inexact inexact }
  { .sign_out sign_out, .sig_round sig_round, .exp_round exp_round, .inexact inexact, (.exp_round exp_all_ones_bit) overflow }
  { .sign_out sign_out, .sig_round sig_round, .exp_round exp_round, .overflow overflow, .inexact inexact, { .exp_round exp, .inexact inexact} underflow_bit_of underflow }
  { .sign_out sign_out, .sig_round sig_round, .exp_round exp_round, .overflow overflow, .underflow underflow, .inexact inexact, {.overflow x, .inexact y} or_bit inexact_final }
  { .sign_out sign_out, .sig_round sig_round, .exp_round exp_round, .overflow overflow, .underflow underflow, .inexact_final inexact_final, {.overflow overflow, .underflow underflow, .inexact_final inexact} flags_mul_from_bits flags }
  { .sign_out sign_out, .sig_round sig_round, .exp_round exp_round, .overflow overflow, .flags flags, (.sign_out inf_of_sign) inf_res }
  { .overflow overflow, .flags flags, .inf_res inf_res, {.sign_out 0_sign, .exp_round 1_exp11, (.sig_round frac52_from_sig56) 2_fraction} float_res }
  { .overflow overflow, .flags flags, .inf_res inf_res, .float_res float_res }
  <
    {.overflow 1? if, {.inf_res result, .flags flags} then} .then,
    {.overflow 0? if, {.float_res result, .flags flags} then} .then
  > ;

float64_mul =
  <
    {.x nan_float64? ifx, {qnan result, none flags} then} .then,
    {.y nan_float64? ify, {qnan result, none flags} then} .then,
    {.x inf_float64? ifx, .y zero_float64? ify, {qnan result, invalid flags} then} .then,
    {.x zero_float64? ifx, .y inf_float64? ify, {qnan result, invalid flags} then} .then,
    {.x inf_float64? ifx, .y ordered_float64? ify, {inf_from_pair_sign result, none flags} then} .then,
    {.y inf_float64? ify, .x ordered_float64? ifx, {inf_from_pair_sign result, none flags} then} .then,
    {.x zero_float64? ifx, .y ordered_float64? ify, {zero_from_pair_sign result, none flags} then} .then,
    {.y zero_float64? ify, .x ordered_float64? ifx, {zero_from_pair_sign result, none flags} then} .then,
    {.x finite_float64? ifx, .y finite_float64? ify, float64_mul_finite then} .then
  > ;

mul_float64 =
  float64_mul
  .result
  ;

float64_div_finite =
  {
    (.x sig56_from_float64) sigx,
    (.y sig56_from_float64) sigy,
    {.x .0_sign x, .y .0_sign y} xor_sign sign_out,
    {.x .1_exp11 x, .y .1_exp11 y} exp11_sub_sum exp_diff
  }
  {
    .sign_out sign_out,
    .sigx sigx,
    .sigy sigy,
    {.exp_diff x, () exp_1023 y} exp11_add_sum exp_pre
  }
  {
    .sign_out sign_out,
    .exp_pre exp_pre,
    {.sigx x, .sigy y} sig56_div_unsigned quot
  }
  {
    .sign_out sign_out,
    .exp_pre exp_pre,
    .quot quot,
    .quot .00 msb55,
    (.exp_pre exp11_dec) exp_dec,
    (.quot shift_left_sig56_1) quot_sh
  }
  {
    .sign_out sign_out,
    {.msb55 sel, .exp_dec a, .exp_pre b} mux_exp11 exp_adj,
    {.msb55 sel, .quot_sh a, .quot b} mux_sig56 sig_pre
  }
  {
    .sign_out sign_out,
    .exp_adj exp_adj,
    .sig_pre sig_pre,
    { .sig_pre sig, .exp_adj exp } round_sig56 round_out
  }
  {
    .sign_out sign_out,
    .round_out .sig sig_round,
    .round_out .exp exp_round,
    .round_out .inexact inexact
  }
  {
    .sign_out sign_out,
    .sig_round sig_round,
    .exp_round exp_round,
    .inexact inexact,
    (.exp_round exp_all_ones_bit) overflow
  }
  {
    .sign_out sign_out,
    .sig_round sig_round,
    .exp_round exp_round,
    .inexact inexact,
    .overflow overflow,
    { .exp_round exp, .inexact inexact} underflow_bit_of underflow
  }
  {
    .sign_out sign_out,
    .sig_round sig_round,
    .exp_round exp_round,
    .overflow overflow,
    .underflow underflow,
    .inexact inexact,
    {.overflow x, .inexact y} or_bit inexact_final
  }
  {
    .sign_out sign_out,
    .sig_round sig_round,
    .exp_round exp_round,
    .overflow overflow,
    .underflow underflow,
    .inexact_final inexact_final,
    {0 div_by_zero, .overflow overflow, .underflow underflow, .inexact_final inexact} flags_div_from_bits flags,
    (.sign_out inf_of_sign) inf_res,
    {.sign_out 0_sign, .exp_round 1_exp11, (.sig_round frac52_from_sig56) 2_fraction} float_res
  }
  {
    .flags flags,
    .overflow overflow,
    .inf_res inf_res,
    .float_res float_res
  }
  <
    {.overflow 1? if, {.inf_res result, .flags flags} then} .then,
    {.overflow 0? if, {.float_res result, .flags flags} then} .then
  > ;

float64_div =
  <
    {.x nan_float64? ifx, {qnan result, none flags} then} .then,
    {.y nan_float64? ify, {qnan result, none flags} then} .then,
    {.x zero_float64? ifx, .y zero_float64? ify, {qnan result, invalid flags} then} .then,
    {.x inf_float64? ifx, .y inf_float64? ify, {qnan result, invalid flags} then} .then,
    {.x inf_float64? ifx, .y ordered_float64? ify, {inf_from_pair_sign result, none flags} then} .then,
    {.x ordered_float64? ifx, .y inf_float64? ify, {zero_from_pair_sign result, none flags} then} .then,
    {.x ordered_float64? ifx, .y zero_float64? ify, {inf_from_pair_sign result, div_by_zero flags} then} .then,
    {.x zero_float64? ifx, .y ordered_float64? ify, {zero_from_pair_sign result, none flags} then} .then,
    {.x finite_float64? ifx, .y finite_float64? ify, float64_div_finite then} .then
  > ;

div_float64 =
  float64_div
  .result
  ;

# -----------------------------------------------------------------------------
# Public API
# -----------------------------------------------------------------------------
# Operations return a product with:
#   result : float64
#   flags  : operation-specific exception flags
#
# Use `add .result`, `mul .result`, etc. when only the numeric result is needed.

add = float64_add;
sub = float64_sub;
mul = float64_mul;
div = float64_div;

cmp = cmp_float64;
eq? = eq_float64?;
lt? = lt_float64?;
le? = le_float64?;
gt? = gt_float64?;
ge? = ge_float64?;

neg = negate_float64;

# --- useful float64 constants (IEEE-754 binary64) ---

# 1.0  exponent = 1023 = 0b01111111111
exp_1 = {1 10, 1 09, 1 08, 1 07, 1 06, 1 05, 1 04, 1 03, 1 02, 1 01, 0 00} ;

# 10.0 exponent = 1026 = 1023 + 3 = 0b10000000010
exp_10 = {0 10, 1 09, 0 08, 0 07, 0 06, 0 05, 0 04, 0 03, 0 02, 0 01, 1 00} ;

# 10.0 significand = 1.01b => fraction field 01 = 1 (2^-2), everything else 0
frac_10 = {0 51, 0 50, 0 49, 0 48, 0 47, 0 46, 0 45, 0 44, 0 43, 0 42, 0 41, 0 40, 0 39, 0 38, 0 37, 0 36,
              0 35, 0 34, 0 33, 0 32, 0 31, 0 30, 0 29, 0 28, 0 27, 0 26, 0 25, 0 24, 0 23, 0 22, 0 21, 0 20,
              0 19, 0 18, 0 17, 0 16, 0 15, 0 14, 0 13, 0 12, 0 11, 0 10, 0 09, 0 08, 0 07, 0 06, 0 05, 0 04,
              0 03, 0 02, 1 01, 0 00} ;

# signed zeros (aliases)
0f = pos_zero;
-0f = neg_zero;

# 1.0, -1.0, 10.0
1f  = {+ 0_sign,  exp_1  1_exp11, frac0   2_fraction} ;
-1f = {- 0_sign,  exp_1  1_exp11, frac0   2_fraction} ;
10f = {+ 0_sign,  exp_10 1_exp11, frac_10 2_fraction} ;
