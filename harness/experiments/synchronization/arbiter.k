-- A finite experiment with two token colors. Lists preserve multiplicity.
token[] = < {} a, {} b >;
list[X] = < {} nil, {X car, L cdr} cons > = L;
bag[] = list[token[]];

-- Remove one matching token, failing if none is available.
take = ?{token[] want, bag[] pool} <
  { .want /a test, .pool /cons .car /a match, .pool /cons .cdr rest } .rest,
  { .want /b test, .pool /cons .car /b match, .pool /cons .cdr rest } .rest,
  { .pool /cons .car car, { .want want, .pool /cons .cdr pool } take cdr } |cons
> ?bag[];

-- An incomplete claim fails without exposing a partially depleted pool.
claim = ?{bag[] need, bag[] pool} <
  { .need /nil test, .pool rest } .rest,
  { .need /cons .cdr need, { .need /cons .car want, .pool pool } take pool } claim
> ?bag[];

-- Ordered choice tries the next request with the original pool.
-- Each skip advances one position. A grant carries the remaining tokens.
decision[] = < bag[] grant, D skip > = D;
choose = ?{list[bag[]] waiting, bag[] pool} <
  { .waiting /cons .car need, .pool pool } claim |grant,
  { .waiting /cons .cdr waiting, .pool pool } choose |skip
> ?decision[];
