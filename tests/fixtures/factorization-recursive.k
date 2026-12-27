-- Each definition is tested as a separate entry with many input envelopes.
chain[X] = < {} end, { X item, L next, ... } node, ... > = L;
items[X] = < {} nil, { X car, L cdr } cons > = L;

-- A failed recursive call selects the current item or the entire current row.
last_item = ?chain[X] /node < .next last_item, .item > ?X;
last_row  = ?chain[X] /node < .next last_row, () >;

-- Forward the terminal variant, including tags outside the signature.
terminal = ?chain[X] < /node .next terminal, () > ?chain[X];

-- Rebuild a closed spine. An unrecognized terminal makes the whole call fail.
collect = ?chain[X] <
  /end |nil,
  /node { .item car, .next collect cdr } |cons
> ?items[X];

even = ?chain[X] < /end, /node .next odd > ?{};
odd  = ?chain[X] /node .next even ?{};

tree[X] = < { X item, ... } tip, { T left, T right, ... } fork, ... > = T;
plain[X] = < X tip, { T left, T right } fork > = T;

-- Search in opposite orders. One returns an element, the other its whole row.
first_item = ?tree[X] < /tip .item, /fork .left first_item, /fork .right first_item > ?X;
right_row  = ?tree[X] < /tip, /fork .right right_row, /fork .left right_row >;
mirror = ?tree[X] <
  /tip .item |tip,
  /fork { .right mirror left, .left mirror right } |fork
> ?plain[X];

-- Two occurrences of X can arrive under different open unions.
pair_path[X] = < { X left, X right, ... } pair, { T next, ... } step, ... > = T;
take_left  = ?pair_path[X] < /pair .left, /step .next take_right > ?X;
take_right = ?pair_path[X] < /pair .right, /step .next take_left > ?X;
