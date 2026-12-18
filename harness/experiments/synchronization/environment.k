-- For { f1 first, f2 second, f3 third }. Token a signals completion of first.
none = {} |nil;
next = { {} |a car, none cdr } |cons;

environment = {
  { none requires, next produces } first,
  { next requires, none produces } second,
  { none requires, none produces } third
};

environment
