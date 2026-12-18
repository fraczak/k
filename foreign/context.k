# --lib core.k --use list[] string[]

-- Canonical skeleton applications, shared variables and nominal live leaves.
term[] = <
  { string[] name, list[T] args } pattern,
  string[] variable,
  string[] resource
> = T;
signature[] = { term[] input, term[] output };

relation[] = <
  {
    string[] operation, string[] spec, signature[] signature,
    < {} undefined, {} type_error > failure
  } define,
  { string[] name, signature[] signature } substitute
>;

artifact[] = <
  string[] sha256,
  { string[] repository, string[] commit, string[] path } git
>;
step[] = < string[] field, string[] tag >;
writes[] = < {} unknown, list[list[step[]]] only >;
provider[] = {
  artifact[] artifact, string[] entry, string[] target, string[] abi,
  < {} wire, {} live > carrier, writes[] writes
};

binding[] = {
  relation[] relation, < {} static, {} runtime > when, provider[] provider
};
context[] = list[binding[]];

?context[]
