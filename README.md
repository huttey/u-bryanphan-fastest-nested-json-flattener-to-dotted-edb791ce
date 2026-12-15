# Fastest Nested JSON Flattener to Dotted CSV

[![make.fun](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![rank](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/huttey/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/rank.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![reward](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/huttey/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/reward.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)

Flattens a JSON array of nested objects into one dotted-column CSV table,
byte-exact: columns sorted in JS default string order, LF line ends, quoting
only where a field holds a comma, quote, LF or CR.

## Approach

Two engines share one output builder, and a 16KB sample of the input picks
between them:

- **Scanner** (default): a custom single-pass parser. No object allocation,
  numbers and arrays are copied verbatim (the input bounds guarantee both are
  already in `JSON.stringify` form apart from whitespace), unescaped strings
  are sliced, and only escaped strings are decoded.
- **`JSON.parse`** (flat escape-dense or pretty-printed input): V8 decodes
  escapes and whitespace in C++ faster than JS can, so those shapes parse
  natively and flatten the resulting objects.

Both intern columns in a key trie, so each dotted column name is built once
per distinct path instead of once per cell, and store only non-empty cells as
(column, text) pairs. Output splices cells into precomputed comma runs when
the table is sparse (the practice case is 1008 rows × 912 columns at ~11
cells per row) and joins a reused row array when it is dense.

Benchmarks (median ms per run, excluding Node startup, local VM; lower is
better):

| Shape | Scanner | JSON.parse | Picked |
|---|---|---|---|
| Practice p1 (783KB in, 1.4MB out) | 32.5 | 38.8 | Scanner |
| Dense 50k rows × 5 cols | 77.1 | 106.8 | Scanner |
| Wide sparse 2k rows, ~1800 cols | 16.4 | 19.9 | Scanner |
| Deep nesting 10k rows | 34.6 | 45.8 | Scanner |
| Long strings 4k rows | 11.3 | 12.9 | Scanner |
| Array-heavy 15k rows | 69.7 | 103.3 | Scanner |
| Dense 3k rows × 100 cols | 83.0 | 84.2 | Scanner |
| Flat, 3 `\u` escapes per string | 31.7 | 20.4 | JSON.parse |
| Flat, 8 `\u` escapes per string | 43.7 | 24.5 | JSON.parse |
| Pretty-printed 10k rows | 34.1 | 28.1 | JSON.parse |

Verified byte-identical against all five kit examples and against an
independent naive implementation on 2000+ randomized cases (dotted/comma/
quote/newline keys, `__proto__`, integer-like keys, astral keys, escapes,
empty objects, nulls, nested arrays, extreme numbers).

Play it: https://make.fun/r/rsq9xkyh
