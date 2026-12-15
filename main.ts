// Fastest Nested JSON Flattener to Dotted CSV
// Two engines, one output builder:
//  A) JSON.parse + trie flatten — wins on flat, escape-dense or pretty-printed input
//     (V8 decodes escapes/whitespace in C++).
//  B) Custom scanner + trie — wins elsewhere: no object allocation, numbers and
//     arrays copied verbatim, strings sliced when unescaped.
// A 16KB sample picks the engine. Columns are interned in a key trie so dotted
// names are built once per distinct path, not once per cell. Output splices
// cells into comma runs when sparse, joins a reused row array when dense.
const fs = require('fs');
const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const name = fs.readdirSync(inDir)[0];
const id = name.slice(0, -3);
const text = fs.readFileSync(inDir + '/' + name, 'utf8');

const NEEDQ = /[,"\n\r]/;
function escCell(s) {
  if (!NEEDQ.test(s)) return s;
  return '"' + (s.indexOf('"') < 0 ? s : s.replaceAll('"', '""')) + '"';
}
function escArray(s) {
  // JSON array text holds no literal LF/CR, so only , and " can force quoting.
  if (s.indexOf(',') < 0 && s.indexOf('"') < 0) return s;
  return '"' + (s.indexOf('"') < 0 ? s : s.replaceAll('"', '""')) + '"';
}

function buildOutput(names, colMap, rowStarts, cellIdx, cellStr, nRows) {
  const sorted = names.slice().sort(); // JS default order, as specified
  const nCols = sorted.length;
  const pos = new Int32Array(names.length);
  for (let i = 0; i < nCols; i++) pos[colMap.get(sorted[i])] = i;
  const head = new Array(nCols);
  for (let i = 0; i < nCols; i++) head[i] = escCell(sorted[i]);
  const lines = new Array(nRows + 1);
  lines[0] = head.join(',');
  if (nCols <= 48 || (nRows > 0 && cellIdx.length > nRows * nCols * 0.25)) {
    const row = new Array(nCols);
    for (let r = 0; r < nRows; r++) {
      row.fill('');
      const a = rowStarts[r], b = rowStarts[r + 1];
      for (let k = a; k < b; k++) row[pos[cellIdx[k]]] = cellStr[k];
      lines[r + 1] = row.join(',');
    }
    return lines.join('\n') + '\n';
  }
  if (nCols === 0) { lines.fill('', 1); return lines.join('\n') + '\n'; }
  const commas = ','.repeat(nCols);
  let ps = new Int32Array(64), cs = new Array(64);
  for (let r = 0; r < nRows; r++) {
    const a = rowStarts[r], b = rowStarts[r + 1], m = b - a;
    if (m === 0) { lines[r + 1] = commas.slice(0, nCols - 1); continue; }
    if (m > ps.length) { ps = new Int32Array(m * 2); cs = new Array(m * 2); }
    for (let k = 0; k < m; k++) { ps[k] = pos[cellIdx[a + k]]; cs[k] = cellStr[a + k]; }
    for (let i = 1; i < m; i++) { // insertion sort: rows are sparse here
      const p = ps[i], c = cs[i]; let j = i - 1;
      while (j >= 0 && ps[j] > p) { ps[j + 1] = ps[j]; cs[j + 1] = cs[j]; j--; }
      ps[j + 1] = p; cs[j + 1] = c;
    }
    let line = commas.slice(0, ps[0]) + cs[0];
    for (let k = 1; k < m; k++) line += commas.slice(0, ps[k] - ps[k - 1]) + cs[k];
    line += commas.slice(0, nCols - 1 - ps[m - 1]);
    lines[r + 1] = line;
  }
  return lines.join('\n') + '\n';
}

// Register a leaf column for a trie node on first use (empty objects name none).
function colOf(node, names, colMap) {
  if (node.col === -2) {
    let idx = colMap.get(node.name);
    if (idx === undefined) { idx = names.length; colMap.set(node.name, idx); names.push(node.name); }
    node.col = idx;
  }
  return node.col;
}
function childOf(node, k) {
  let child = node.map.get(k);
  if (child === undefined) {
    child = { map: null, name: node.name === '' ? k : node.name + '.' + k, col: -2 };
    node.map.set(k, child);
  }
  return child;
}

// ---- Engine A: JSON.parse ----
function runA(s) {
  const data = JSON.parse(s);
  const names = [], colMap = new Map();
  const rowStarts = [0], cellIdx = [], cellStr = [];
  const root = { map: new Map(), name: '', col: -1 };
  function walk(obj, node) {
    for (const k in obj) {
      const child = childOf(node, k);
      const v = obj[k];
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        if (child.map === null) child.map = new Map();
        walk(v, child);
      } else if (v !== null) {
        const col = colOf(child, names, colMap), t = typeof v;
        cellIdx.push(col);
        cellStr.push(t === 'string' ? escCell(v)
          : t === 'number' ? String(v)
          : t === 'boolean' ? (v ? 'true' : 'false')
          : escArray(JSON.stringify(v)));
      } else {
        colOf(child, names, colMap); // null: column exists, cell empty
      }
    }
  }
  for (let r = 0; r < data.length; r++) { walk(data[r], root); rowStarts.push(cellIdx.length); }
  return buildOutput(names, colMap, rowStarts, cellIdx, cellStr, data.length);
}

// ---- Engine B: custom scanner ----
function runB(s) {
  const n = s.length;
  let i = 0;
  const names = [], colMap = new Map();
  const rowStarts = [0], cellIdx = [], cellStr = [];
  const root = { map: new Map(), name: '', col: -1 };
  function hex(c) { return c <= 57 ? c - 48 : (c | 32) - 87; }
  // Decode the escaped string token at s[i] == '"', advancing i past it.
  function decodeEscaped() {
    let out = '';
    let run = i + 1, j = i + 1, escCount = 0;
    while (true) {
      if (++escCount > 64) { // manual loop for very escape-dense long strings
        while (true) {
          let k = j;
          while (true) {
            const c = s.charCodeAt(k);
            if (c === 34) { out += s.slice(run, k); i = k + 1; return out; }
            if (c === 92) break;
            k++;
          }
          if (k > run) out += s.slice(run, k);
          const e = s.charCodeAt(k + 1);
          if (e === 117) {
            out += String.fromCharCode((hex(s.charCodeAt(k + 2)) << 12) | (hex(s.charCodeAt(k + 3)) << 8) | (hex(s.charCodeAt(k + 4)) << 4) | hex(s.charCodeAt(k + 5)));
            j = k + 6;
          } else {
            out += e === 110 ? '\n' : e === 116 ? '\t' : e === 114 ? '\r' : e === 98 ? '\b' : e === 102 ? '\f' : s[k + 1];
            j = k + 2;
          }
          run = j;
        }
      }
      const bs = s.indexOf('\\', j);
      const q = s.indexOf('"', j);
      if (bs < 0 || q < bs) { out += s.slice(run, q); i = q + 1; return out; }
      if (bs > run) out += s.slice(run, bs);
      const e = s.charCodeAt(bs + 1);
      if (e === 117) {
        out += String.fromCharCode((hex(s.charCodeAt(bs + 2)) << 12) | (hex(s.charCodeAt(bs + 3)) << 8) | (hex(s.charCodeAt(bs + 4)) << 4) | hex(s.charCodeAt(bs + 5)));
        j = bs + 6;
      } else {
        out += e === 110 ? '\n' : e === 116 ? '\t' : e === 114 ? '\r' : e === 98 ? '\b' : e === 102 ? '\f' : s[bs + 1];
        j = bs + 2;
      }
      run = j;
    }
  }
  // Array leaf: its text minus inter-token whitespace is its JSON.stringify
  // form (guaranteed by the input bounds), so copy it verbatim.
  function scanArray() {
    const start = i;
    let depth = 0, ws = false, j = i;
    while (j < n) {
      const c = s.charCodeAt(j);
      if (c === 34) {
        j++;
        while (true) { const d = s.charCodeAt(j); if (d === 92) j += 2; else if (d === 34) { j++; break; } else j++; }
        continue;
      }
      if (c === 91 || c === 123) depth++;
      else if (c === 93 || c === 125) { depth--; if (depth === 0) { j++; break; } }
      else if (c <= 32) ws = true;
      j++;
    }
    i = j;
    if (!ws) return s.slice(start, j);
    const parts = [];
    let run = start; j = start;
    while (j < i) {
      const c = s.charCodeAt(j);
      if (c === 34) {
        j++;
        while (true) { const d = s.charCodeAt(j); if (d === 92) j += 2; else if (d === 34) { j++; break; } else j++; }
        continue;
      }
      if (c <= 32) {
        if (j > run) parts.push(s.slice(run, j));
        j++;
        while (j < i && s.charCodeAt(j) <= 32) j++;
        run = j;
        continue;
      }
      j++;
    }
    if (i > run) parts.push(s.slice(run, i));
    return parts.join('');
  }
  function skipWs() { if (s.charCodeAt(i) <= 32) { while (s.charCodeAt(i) <= 32) i++; } }
  function walkObj(node) {
    i++; // '{'
    skipWs();
    if (s.charCodeAt(i) === 125) { i++; return; }
    while (true) {
      // Key: manual scan for short keys, indexOf for long ones.
      let k;
      let j = i + 1;
      const lim = j + 24;
      while (true) {
        if (j >= lim) {
          const q = s.indexOf('"', j);
          if (s.slice(j, q).indexOf('\\') < 0) { k = s.slice(i + 1, q); i = q + 1; }
          else k = decodeEscaped();
          break;
        }
        const c = s.charCodeAt(j);
        if (c === 34) { k = s.slice(i + 1, j); i = j + 1; break; }
        if (c === 92) { k = decodeEscaped(); break; }
        j++;
      }
      const child = childOf(node, k);
      skipWs();
      i++; // ':'
      skipWs();
      const c = s.charCodeAt(i);
      if (c === 123) {
        if (child.map === null) child.map = new Map();
        walkObj(child);
      } else {
        const col = colOf(child, names, colMap);
        if (c === 34) {
          // String cell: unescaped text can only need quoting for a comma.
          let j2 = i + 1, comma = false;
          const lim2 = j2 + 24;
          while (true) {
            if (j2 >= lim2) {
              const q = s.indexOf('"', j2);
              const tail = s.slice(j2, q);
              if (tail.indexOf('\\') < 0) {
                const raw = s.slice(i + 1, q);
                i = q + 1;
                cellIdx.push(col);
                cellStr.push(comma || tail.indexOf(',') >= 0 ? '"' + raw + '"' : raw);
              } else {
                cellIdx.push(col);
                cellStr.push(escCell(decodeEscaped()));
              }
              break;
            }
            const d = s.charCodeAt(j2);
            if (d === 34) {
              const raw = s.slice(i + 1, j2);
              i = j2 + 1;
              cellIdx.push(col);
              cellStr.push(comma ? '"' + raw + '"' : raw);
              break;
            }
            if (d === 92) {
              cellIdx.push(col);
              cellStr.push(escCell(decodeEscaped()));
              break;
            }
            if (d === 44) comma = true;
            j2++;
          }
        } else if (c === 91) {
          cellIdx.push(col);
          cellStr.push(escArray(scanArray()));
        } else if (c === 116) { i += 4; cellIdx.push(col); cellStr.push('true'); }
        else if (c === 102) { i += 5; cellIdx.push(col); cellStr.push('false'); }
        else if (c === 110) { i += 4; } // null: column only
        else { // number, already in JSON.stringify form: copy verbatim
          let j3 = i + 1;
          while (j3 < n) { const d = s.charCodeAt(j3); if (d === 44 || d === 125 || d <= 32) break; j3++; }
          cellIdx.push(col); cellStr.push(s.slice(i, j3)); i = j3;
        }
      }
      skipWs();
      if (s.charCodeAt(i) === 44) { i++; skipWs(); continue; }
      i++; return; // '}'
    }
  }
  skipWs();
  i++; // '['
  skipWs();
  let nRows = 0;
  if (s.charCodeAt(i) !== 93) {
    while (true) {
      walkObj(root); nRows++; rowStarts.push(cellIdx.length);
      skipWs();
      if (s.charCodeAt(i) === 44) { i++; skipWs(); continue; }
      break;
    }
  }
  return buildOutput(names, colMap, rowStarts, cellIdx, cellStr, nRows);
}

// Pick engine A for pretty-printed input (literal LF/CR/tab can only be
// whitespace) or flat escape-dense input; engine B otherwise.
function useParse(s) {
  if (s.length < 32768) return false;
  const end = 16384;
  let bs = 0, ws = 0, objs = 0, arrs = 0, rows = 1;
  for (let i = 0; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c === 92) bs++;
    else if (c === 10 || c === 13 || c === 9) ws++;
    else if (c === 123) { objs++; if (s.charCodeAt(i - 1) === 44 && s.charCodeAt(i - 2) === 125) rows++; }
    else if (c === 91) arrs++;
  }
  if (ws > end * 0.01) return true;
  if (bs <= end * 0.012) return false;
  return objs < rows * 1.5 && arrs - 1 < rows * 0.5;
}

fs.writeFileSync(outDir + '/' + id + '.out', useParse(text) ? runA(text) : runB(text));
