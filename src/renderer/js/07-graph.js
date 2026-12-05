// ============================================
// GRAPH LAYOUT ALGORITHM
// ============================================
// Standard "lane" commit-graph layout. Processes commits top-to-bottom (newest
// first). At every row we know which lanes are active and which commit each lane
// is currently "routing toward" (its next expected commit = the parent it follows).
//
// CRITICAL: edges only ever connect ONE row to the NEXT row. A vertical line that
// spans many rows is emitted as many short row→row+1 segments. A lane only bends
// (curves) at the single row boundary where it actually shifts columns. This is
// what keeps lines tracking their dots instead of swooping across the whole graph.
//
// Returns: { positions: Map<hash,{row,lane,colorIdx,branchLine}>, edges: [{fromLane,toLane,fromRow,toRow,colorLane,colorIdx,owner,type}], laneCount }
//
// branchLine (#lanelabel): Git stores no "which branch was this commit made on" — a branch is
// just a movable pointer, and that information is gone once the branch is deleted or
// fast-forward-merged. We approximate the *visual* branch line each commit sits on by tagging
// every lane with a name: the lane's tip ref when it's born at a branch head, or the source
// branch parsed out of a "Merge branch 'X'" message for a merged-in side line (the one place
// Git actually records a now-deleted feature branch's name).

// Pick the name that best identifies a branch LINE from a commit's refs: prefer a local branch,
// then a remote-tracking branch, then HEAD. Tags don't name a line, so they're skipped.
function pickLaneLabel(refs) {
  if (!refs || !refs.length) return null;
  const local = refs.find(r => r.type === 'local');
  if (local) return local.name;
  const remote = refs.find(r => r.type === 'remote');
  if (remote) return remote.name;
  const head = refs.find(r => r.type === 'head');
  if (head) return 'HEAD';
  return null;
}

// Extract the source branch name Git auto-records in a merge commit's message. This is the only
// trace of a feature branch's name that survives after the branch is deleted, so it's what lets
// a merged-in lane stay labelled. Returns null for messages we can't parse.
function parseMergeSource(msg) {
  if (!msg) return null;
  let m = msg.match(/^Merge branch '([^']+)'/);
  if (m) return m[1];
  m = msg.match(/^Merge remote-tracking branch '([^']+)'/);
  if (m) return m[1];
  m = msg.match(/^Merge pull request #\d+ from (\S+)/);
  if (m) { const i = m[1].indexOf('/'); return i >= 0 ? m[1].slice(i + 1) : m[1]; }
  return null;
}

function layoutGraph(commits, opts) {
  // filtered: the commit list is a search-narrowed subset (not the full loaded window). In that
  // mode a "missing first parent" means the parent was filtered out, NOT that history ran off
  // the loaded window — so we must not draw the long "continues below" line down to the bottom.
  const filtered = !!(opts && opts.filtered);
  // Filtered, a lane must not be held for a parent the filter removed: nothing will ever
  // land on it, so it stays occupied to the end of the list and every later chain of
  // matches opens a new lane to its right — a staircase wide enough to push the message,
  // author and date columns off-screen. (Unfiltered, holding it is right: the parent is
  // beyond the loaded window and the line is drawn on to the bottom edge.)
  const present = filtered ? new Set(commits.map(c => c.hash)) : null;
  const holdsLane = (hash) => !filtered || present.has(hash);
  // parentsOverride: a folded commit's parents, its first parent skipping the folded run
  // (computeGraphFolds); foldedAnchors: those commits, whose first-parent line is drawn dashed.
  const parentsOverride = (opts && opts.parentsOverride) || null;
  const foldedAnchors = (opts && opts.foldedAnchors) || null;
  const parentsOf = (c) => (parentsOverride && parentsOverride.get(c.hash)) || c.parents || [];
  const positions = new Map();
  const edges = [];

  // lanes[i] = hash that lane i is currently routing toward (the next commit it
  // expects to land on), or null if the lane is free.
  let lanes = [];
  let maxLaneCount = 0;

  // Per-lane color assignment (#10). Coloring by lane index alone makes lane N and lane
  // N+PALETTE share a color even when both are visible at once. Instead each lane is
  // GREEDILY given the lowest color index not currently used by another *active* lane, so
  // simultaneously-visible branches stay distinct as long as there are ≤ PALETTE of them.
  // A lane keeps its color for its whole lifetime (until freed), so a branch line is one
  // consistent color top-to-bottom. laneColorIdx[i] = color index, or -1 when lane i free.
  const PALETTE = LANE_COLORS.length;
  let laneColorIdx = [];

  // laneRef[i] = the branch-line name owning lane i (see branchLine note above), or null. It
  // travels with the lane for its whole lifetime — set when the lane is born (at a tip ref or a
  // merge's parsed source branch) and cleared when the lane is freed/reused.
  let laneRef = [];
  const assignColor = (laneIdx) => {
    const used = new Set();
    for (let i = 0; i < lanes.length; i++) {
      if (i !== laneIdx && lanes[i] !== null && laneColorIdx[i] >= 0) used.add(laneColorIdx[i]);
    }
    let ci = 0;
    while (ci < PALETTE && used.has(ci)) ci++;
    if (ci >= PALETTE) ci = laneIdx % PALETTE; // more concurrent lanes than colors — spread
    laneColorIdx[laneIdx] = ci;
    return ci;
  };

  const findLane = (hash) => {
    for (let i = 0; i < lanes.length; i++) if (lanes[i] === hash) return i;
    return -1;
  };
  const allocLane = () => {
    for (let i = 0; i < lanes.length; i++) if (lanes[i] === null) return i;
    lanes.push(null);
    laneColorIdx.push(-1);
    laneRef.push(null);
    return lanes.length - 1;
  };

  for (let row = 0; row < commits.length; row++) {
    const c = commits[row];
    const parents = parentsOf(c);

    // 1. Which lane is this commit on? The lane that was routing toward it.
    let myLane = findLane(c.hash);
    if (myLane === -1) {
      // A brand-new branch tip (nothing routed to it yet) — give it a lane and a color.
      myLane = allocLane();
      lanes[myLane] = c.hash; // mark active so assignColor counts it among live lanes
      assignColor(myLane);
      // The lane is born here at a branch head, so name it after that tip's ref (if any).
      laneRef[myLane] = pickLaneLabel(c.refs);
    }
    const myColorIdx = laneColorIdx[myLane];
    positions.set(c.hash, { row, lane: myLane, colorIdx: myColorIdx, branchLine: laneRef[myLane] });

    // 2. Collect every lane currently routing toward THIS commit (besides myLane).
    //    Those lanes converge into myLane at this row (merge of branch lines).
    const convergingLanes = [];
    for (let i = 0; i < lanes.length; i++) {
      if (i !== myLane && lanes[i] === c.hash) convergingLanes.push(i);
    }

    // 3. Snapshot the lane state BEFORE this commit reassigns anything. We need it
    //    to draw the segments from THIS row down to the NEXT row.
    //    First, update lane assignments for the row below:
    //    - myLane now routes toward the first parent (continues the line straight).
    //    - converging lanes are freed (they joined myLane here).
    //    - extra parents (merge) claim lanes routing toward them.

    // Free converging lanes (they merged into myLane at this row) and release their colors.
    for (const i of convergingLanes) { lanes[i] = null; laneColorIdx[i] = -1; laneRef[i] = null; }

    // Assign myLane to follow the first parent
    if (parents.length > 0 && holdsLane(parents[0])) {
      lanes[myLane] = parents[0];
    } else {
      lanes[myLane] = null; // root commit, or a parent filtered out of view; lane ends
      laneColorIdx[myLane] = -1;
      laneRef[myLane] = null;
    }

    // Extra parents (merge commits): route each toward its parent in some lane.
    const mergeParentLanes = [];
    // The merge message names the branch that was merged in (e.g. "Merge branch 'feature'");
    // it labels the first merged-in side line even after that branch is deleted.
    const mergeSource = parseMergeSource(c.message);
    for (let p = 1; p < parents.length; p++) {
      const par = parents[p];
      if (!holdsLane(par)) continue; // filtered out: drawn as a merge-out stub in pass 2c
      let pl = findLane(par);
      if (pl === -1) {
        pl = allocLane();
        lanes[pl] = par;
        assignColor(pl); // new side-branch lane → its own distinct color
        // Name the freshly-born side lane after the merge's source branch (first extra parent
        // only — multi-parent octopus messages don't reliably map names to parents).
        if (p === 1 && mergeSource) laneRef[pl] = mergeSource;
      }
      mergeParentLanes.push({ parent: par, lane: pl });
    }

    // 4. Emit edges from THIS row (row) to the NEXT row (row+1) for every lane that
    //    is active after the reassignment. Each active lane draws a segment from its
    //    position at `row` to its position at `row+1`.
    //
    //    But a lane's column at `row` may differ from its column at `row+1` only when:
    //      (a) it's myLane and it just took over (came from myLane, continues at myLane) — vertical
    //      (b) it's a converging lane — handled below as a join segment into myLane
    //      (c) it's a merge-parent lane that was newly allocated at a different column
    //
    //    The simplest correct model: for each lane active in the NEXT row, draw a
    //    segment from where that lane's line was at THIS row to where it is at row+1.
    //    A lane that existed before at column X and still exists at column X → vertical.

    // Converging lanes are freed here; their visual descent into myLane is already
    // drawn by the first-parent carry segments emitted in pass 2 (the final segment
    // of each converging branch bends into myLane's column). No separate join edge
    // is needed, which avoids double-drawing.

    // For myLane continuing to first parent: the parent may be in a different column
    // than myLane (it usually isn't until the parent is actually placed). We DON'T know
    // the parent's final column yet, so we emit a per-row vertical "carry" below in pass 2.

    // Merge-parent connections (second+ parents) are drawn entirely in Pass 2c, where
    // every commit's final row/lane is known — so we can route the line in the correct
    // direction (the parent may be above OR below this merge commit). We only needed
    // the lane bookkeeping above (mergeParentLanes) to reserve lanes for the layout.
    void mergeParentLanes;

    if (lanes.length > maxLaneCount) maxLaneCount = lanes.length;
  }

  // ----- Pass 2: carry segments -----
  // For every commit, its first-parent line descends from this commit's row to the
  // parent's row, occupying myLane's column the whole way (until the parent, which may
  // shift columns at the very last row). A long straight run is emitted as ONE multi-row
  // segment (#2) — only the final boundary, where the line may bend into the parent's
  // column, is a separate one-row segment. This keeps the SVG node count proportional to
  // the number of branch turns rather than the number of rows.
  for (let row = 0; row < commits.length; row++) {
    const c = commits[row];
    const pos = positions.get(c.hash);
    if (!pos) continue;
    const parents = parentsOf(c);
    if (!parents.length) continue;
    const folded = !!(foldedAnchors && foldedAnchors.has(c.hash));

    const firstParent = parents[0];
    const fpPos = positions.get(firstParent);
    if (!fpPos) {
      if (filtered) {
        // Filter mode: the parent exists but was filtered out of view. Draw only a short dashed
        // stub off the dot ("history continues, hidden by the filter") instead of a full-height
        // line to the bottom edge — the long lines are what made filtered graphs look tangled.
        edges.push({ fromLane: pos.lane, toLane: pos.lane, fromRow: row, toRow: row, colorLane: pos.lane, colorIdx: pos.colorIdx, owner: c.hash, type: 'stub-down' });
        continue;
      }
      // First parent is outside the loaded window. Draw the line continuing straight down
      // to the bottom edge so it reads as "history continues below". One solid run to the
      // last row, then a dashed "continue-down" stub that fades off past the bottom.
      const lastRow = commits.length - 1;
      if (lastRow > row) {
        edges.push({ fromLane: pos.lane, toLane: pos.lane, fromRow: row, toRow: lastRow, colorLane: pos.lane, colorIdx: pos.colorIdx, owner: c.hash, type: 'carry' });
      }
      edges.push({ fromLane: pos.lane, toLane: pos.lane, fromRow: lastRow, toRow: lastRow + 1, colorLane: pos.lane, colorIdx: pos.colorIdx, owner: c.hash, type: 'continue-down' });
      continue;
    }

    // Straight run from this row to just above the parent, then a final segment that bends
    // into the parent's column (a no-op vertical when the lane doesn't change).
    const bendRow = fpPos.row - 1;
    if (bendRow > row) {
      edges.push({ fromLane: pos.lane, toLane: pos.lane, fromRow: row, toRow: bendRow, colorLane: pos.lane, colorIdx: pos.colorIdx, owner: c.hash, type: 'carry', folded });
    }
    edges.push({ fromLane: pos.lane, toLane: fpPos.lane, fromRow: bendRow, toRow: fpPos.row, colorLane: pos.lane, colorIdx: pos.colorIdx, owner: c.hash, type: 'carry', folded });
  }

  // ----- Pass 2c: draw merge-parent (side branch) connections -----
  // For each merge commit, connect its dot to every extra parent (2nd, 3rd, ...).
  // The parent may sit BELOW (normal: branch merged in from history below) or ABOVE
  // (the merged-in branch tip is newer / drawn above the merge). We route per-row
  // segments in the correct direction so the side line is never cut off.
  for (let row = 0; row < commits.length; row++) {
    const c = commits[row];
    const pos = positions.get(c.hash);
    if (!pos) continue;
    const parents = parentsOf(c);
    if (parents.length < 2) continue;

    for (let p = 1; p < parents.length; p++) {
      const par = parents[p];
      const pp = positions.get(par);
      if (!pp) {
        // Parent outside window — short stub down off this commit.
        edges.push({ fromLane: pos.lane, toLane: pos.lane, fromRow: row, toRow: row + 1, colorLane: pos.lane, colorIdx: pos.colorIdx, owner: c.hash, type: 'merge-out' });
        continue;
      }
      if (pp.row > pos.row) {
        // Parent is BELOW: bend out from the merge dot to the parent's lane, then run
        // straight down to the parent row as a single coalesced segment (#2).
        edges.push({ fromLane: pos.lane, toLane: pp.lane, fromRow: row, toRow: row + 1, colorLane: pp.lane, colorIdx: pp.colorIdx, owner: c.hash, type: 'merge-out' });
        if (pp.row > row + 1) {
          edges.push({ fromLane: pp.lane, toLane: pp.lane, fromRow: row + 1, toRow: pp.row, colorLane: pp.lane, colorIdx: pp.colorIdx, owner: c.hash, type: 'carry' });
        }
      } else if (pp.row < pos.row) {
        // Parent is ABOVE: run straight down the parent's lane from the parent row to just
        // above the merge, then a final segment bending into the merge dot's lane (#2).
        const bendRow = row - 1;
        if (bendRow > pp.row) {
          edges.push({ fromLane: pp.lane, toLane: pp.lane, fromRow: pp.row, toRow: bendRow, colorLane: pp.lane, colorIdx: pp.colorIdx, owner: c.hash, type: 'carry' });
        }
        edges.push({ fromLane: pp.lane, toLane: pos.lane, fromRow: bendRow, toRow: row, colorLane: pp.lane, colorIdx: pp.colorIdx, owner: c.hash, type: 'carry' });
      }
    }
  }

  return { positions, edges, laneCount: Math.max(1, maxLaneCount) };
}

// ============================================
// GRAPH RENDERING
// ============================================
const GRAPH_ROW_H = 30;     // pixels per row
const GRAPH_LANE_W = 18;    // pixels per lane
const GRAPH_LANE_X0 = 14;   // left padding
// Lane colors for the graph. Rebuilt from the active theme's palette so the graph
// never clashes with a theme (e.g. red dots on a green theme). Defaults to the
// Crusader palette; refreshThemeLaneColors() overrides per theme.
let LANE_COLORS = [
  '#d4302f', '#c8a04a', '#6b8e23', '#6db8c4',
  '#b388d3', '#e2a5a5', '#c1d9a0', '#efe6d4'
];
const laneColor = (lane) => LANE_COLORS[lane % LANE_COLORS.length];

// Resolve any CSS color expression (incl. color-mix / var) to a concrete rgb() string,
// since SVG presentation attributes (fill/stroke) don't accept color-mix().
let _colorResolverEl = null;
function resolveColor(expr) {
  try {
    if (!_colorResolverEl) {
      _colorResolverEl = document.createElement('span');
      _colorResolverEl.style.display = 'none';
      document.body.appendChild(_colorResolverEl);
    }
    _colorResolverEl.style.color = '';
    _colorResolverEl.style.color = expr;
    const c = getComputedStyle(_colorResolverEl).color;
    return c || expr;
  } catch (e) { return expr; }
}

// Build a harmonious 8-lane palette around the theme's accent. Reads the resolved
// CSS variables so it works for every theme including the custom ones.
function refreshThemeLaneColors() {
  try {
    const cs = getComputedStyle(document.documentElement);
    const v = (name, fb) => {
      const x = (cs.getPropertyValue(name) || '').trim();
      return x || fb;
    };
    const html = document.documentElement;
    const themed = /theme-/.test(html.className);
    if (!themed) {
      LANE_COLORS = ['#d4302f', '#c8a04a', '#6b8e23', '#6db8c4', '#b388d3', '#e2a5a5', '#c1d9a0', '#efe6d4'];
      return;
    }
    // A theme can name its lanes outright (the gem themes do: a monochrome palette would
    // otherwise give eight shades of grey). Comma-separated colours in --lane-colors.
    const named = v('--lane-colors', '').split(',').map(x => x.trim()).filter(Boolean);
    if (named.length >= 2) { LANE_COLORS = named.map(resolveColor); return; }
    const accentBright = v('--accent-bright', '#d4302f');
    const accent = v('--accent', '#b22222');
    const gold = v('--gold-accent', '#c8a04a');
    const added = v('--added', '#3fa34d');
    const text = v('--text', '#efe6d4');
    const dim = v('--text-dim', '#c1b89a');
    LANE_COLORS = [
      accentBright,
      gold,
      added,
      resolveColor(`color-mix(in srgb, ${accentBright} 55%, ${text})`),
      resolveColor(`color-mix(in srgb, ${accent} 65%, white)`),
      dim,
      resolveColor(`color-mix(in srgb, ${gold} 55%, ${text})`),
      text
    ].map(resolveColor);
  } catch (e) { /* keep current palette */ }
}

// ----- Lane line styles -----
// Purely cosmetic skins over the same geometry: 'default' | 'dragon' | 'gears' |
// 'constellations'. Each styled edge is a <g class="graph-edge"> of stacked strokes, so the
// ancestry dimming (opacity on .graph-edge) works unchanged. Commit dots stay plain <circle>s —
// every click/drag/hover selector keys on `circle.commit-dot` — and a style's per-commit
// ornament is drawn in its own pointer-events:none layer underneath them.
const GRAPH_LINE_STYLES = ['default', 'dragon', 'gears', 'constellations'];
function graphLineStyle() {
  const s = typeof state !== 'undefined' && state.graphLineStyle;
  // A gem theme may bring its own default (Argyle Violet: constellations); a style the user
  // actually picked always wins.
  if ((!s || s === 'default') && typeof gemDefaultLineStyle === 'function') {
    const g = gemDefaultLineStyle();
    if (g) return g;
  }
  return GRAPH_LINE_STYLES.includes(s) ? s : 'default';
}

// Dark / light companions of each lane colour, resolved once per render (SVG attributes
// can't take color-mix, and resolving per edge would touch the DOM hundreds of times).
function graphLaneShades() {
  return LANE_COLORS.map(c => ({
    base: c,
    dark: resolveColor(`color-mix(in srgb, ${c} 38%, black)`),
    light: resolveColor(`color-mix(in srgb, ${c} 55%, white)`),
  }));
}

// A star polygon (alternating outer/inner radius). Serves the dragon's spiked knot, the
// gear's cog (square-ish teeth via `teeth`) and the constellation's four-point sparkle.
function graphStarPath(cx, cy, rOut, rIn, points, rot) {
  const f = (n) => Math.round(n * 10) / 10;
  let d = '';
  for (let i = 0; i < points * 2; i++) {
    const a = (rot || 0) + (Math.PI * i) / points;
    const r = i % 2 ? rIn : rOut;
    d += (i ? 'L' : 'M') + f(cx + r * Math.sin(a)) + ' ' + f(cy - r * Math.cos(a));
  }
  return d + 'Z';
}
function graphGearPath(cx, cy, rOut, rIn, teeth) {
  const f = (n) => Math.round(n * 10) / 10;
  const step = (Math.PI * 2) / teeth;
  let d = '';
  for (let i = 0; i < teeth; i++) {
    const a = i * step;
    // root → flank up → tooth top → flank down, each tooth ~45% of its pitch
    const pts = [[rIn, a], [rOut, a + step * 0.12], [rOut, a + step * 0.45], [rIn, a + step * 0.57]];
    for (const [r, t] of pts) d += (d ? 'L' : 'M') + f(cx + r * Math.sin(t)) + ' ' + f(cy - r * Math.cos(t));
  }
  return d + 'Z';
}

// <defs> + backdrop for a style, emitted once per render into the graph's <svg>.
function graphStyleDefs(style, shades, width, height) {
  if (style === 'dragon') {
    // One scale texture per lane colour. userSpaceOnUse, so the scales sit still in document
    // space and the lane reads as a hide the stroke is cut from.
    const pats = shades.map((s, i) =>
      `<pattern id="gg-scale-${i}" width="5" height="5" patternUnits="userSpaceOnUse">` +
        `<rect width="5" height="5" fill="${s.base}"/>` +
        `<path d="M0.9 0.4a1.6 1.6 0 0 0 3.2 0M-1.6 2.9a1.6 1.6 0 0 0 3.2 0M3.4 2.9a1.6 1.6 0 0 0 3.2 0" fill="none" stroke="${s.light}" stroke-width="0.6" opacity="0.55"/>` +
        `<path d="M0 0a2.5 2.5 0 0 0 5 0M-2.5 2.5a2.5 2.5 0 0 0 5 0M2.5 2.5a2.5 2.5 0 0 0 5 0" fill="none" stroke="${s.dark}" stroke-width="0.8"/>` +
      `</pattern>`).join('');
    return { defs: `<defs>${pats}</defs>`, backdrop: '' };
  }
  if (style === 'constellations') {
    const star = resolveColor('var(--text, #efe6d4)');
    const field = [[7, 5, 0.6, 0.7], [31, 13, 0.4, 0.5], [52, 3, 0.5, 0.45], [18, 27, 0.7, 0.6],
      [44, 34, 0.4, 0.5], [3, 41, 0.5, 0.4], [26, 48, 0.4, 0.55], [57, 22, 0.6, 0.35], [38, 55, 0.5, 0.6]];
    const dots = field.map(([x, y, r, o]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${star}" opacity="${o}"/>`).join('');
    return {
      defs: `<defs><pattern id="gg-starfield" width="61" height="59" patternUnits="userSpaceOnUse">${dots}</pattern></defs>`,
      backdrop: `<rect class="graph-backdrop" x="0" y="0" width="${width}" height="${height}" fill="url(#gg-starfield)" opacity="0.55"/>`,
    };
  }
  return { defs: '', backdrop: '' };
}

// The path `d` for a lane-changing edge. Constellations draw star-chart angles; every other
// style keeps the default S-curve.
function graphCrossEdgePath(style, x1, y1, x2, y2) {
  const midY = y1 + (y2 - y1) / 2;
  if (style === 'constellations') {
    const h = Math.min(GRAPH_ROW_H / 2, (y2 - y1) / 2);
    return `M ${x1} ${y1} L ${x1} ${midY - h} L ${x2} ${midY + h} L ${x2} ${y2}`;
  }
  return `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
}

// The stacked strokes for one solid edge in a non-default style. `d` is a path; straight runs
// are passed as a path too so every layer can share one geometry.
function graphStyledEdge(style, d, shade, idx, cls, owner) {
  const p = (attrs) => `<path d="${d}" fill="none" ${attrs}/>`;
  let inner = '';
  if (style === 'dragon') {
    // dark hide outline → scaled body → a faint dorsal ridge
    inner = p(`stroke="${shade.dark}" stroke-width="7.5" stroke-linecap="round" stroke-linejoin="round"`) +
      p(`stroke="url(#gg-scale-${idx})" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"`) +
      p(`stroke="${shade.light}" stroke-width="0.9" stroke-dasharray="4 3" opacity="0.5"`);
  } else if (style === 'gears') {
    // toothed rack → dark rail → brass core → rivets
    inner = p(`stroke="${shade.base}" stroke-width="8" stroke-dasharray="2 2.4" opacity="0.85"`) +
      p(`stroke="${shade.dark}" stroke-width="4.5"`) +
      p(`stroke="${shade.base}" stroke-width="2.2"`) +
      p(`stroke="${shade.light}" stroke-width="1.6" stroke-linecap="round" stroke-dasharray="0 9"`);
  } else if (style === 'constellations') {
    // soft glow under a fine chart line
    inner = p(`stroke="${shade.base}" stroke-width="4" opacity="0.14" stroke-linejoin="round"`) +
      p(`stroke="${shade.light}" stroke-width="1.1" opacity="0.9" stroke-linejoin="round"`);
  }
  return `<g class="${cls}"${owner}>${inner}</g>`;
}

// The ornament drawn under a commit dot (radius `r`) for a style; '' for default.
function graphStyledDeco(style, cx, cy, r, shade, cls) {
  if (style === 'dragon') {
    return `<path class="${cls}" d="${graphStarPath(cx, cy, r + 6, r + 0.5, 5, 0)}" fill="${shade.dark}" stroke="${shade.base}" stroke-width="0.8" stroke-linejoin="round"/>`;
  }
  if (style === 'gears') {
    return `<path class="${cls}" d="${graphGearPath(cx, cy, r + 4, r + 2, 9)}" fill="${shade.dark}" stroke="${shade.base}" stroke-width="0.9" stroke-linejoin="round"/>`;
  }
  if (style === 'constellations') {
    return `<path class="${cls}" d="${graphStarPath(cx, cy, r + 6, 1.4, 4, 0)}" fill="${shade.light}" opacity="0.7"/>` +
      `<circle class="${cls}" cx="${cx}" cy="${cy}" r="${r + 2.5}" fill="${shade.base}" opacity="0.18"/>`;
  }
  return '';
}

// ----- Branches column width (#readability) -----
// Refs (branches/tags/HEAD) render in their own column to the left of the commit message
// (GitKraken style). The column auto-grows to fit the busiest commit, so its width must be
// computed ONCE per layout (not per virtualized window) or it would jitter while scrolling.
// We estimate each commit's ref-block width cheaply via canvas measureText (no DOM/reflow):
// the pill text width plus a fixed per-pill chrome constant (padding + border + leading
// icon glyph), summed with the inter-pill gap. The result is clamped so a commit with many
// long branch names can't swallow the whole pane.
let _refMeasureCtx = null;
const REF_PILL_CHROME = 32;  // px: padding (14) + border (2) + icon glyph + gap (~16)
const REF_PILL_GAP = 5;      // px between pills
const REF_CELL_PAD = 14;     // px: cell padding + divider breathing room
function _refMeasureContext() {
  if (!_refMeasureCtx) {
    const cs = getComputedStyle(document.documentElement);
    const mono = (cs.getPropertyValue('--font-mono') || 'monospace').trim() || 'monospace';
    _refMeasureCtx = document.createElement('canvas').getContext('2d');
    _refMeasureCtx.font = `600 10px ${mono}`;
  }
  return _refMeasureCtx;
}
// Resolve a commit's refs to the { ref, label } list that will actually be drawn, honoring the
// graph display toggles: local branches are dropped when `graphHideLocal` is on, and remote
// branches lose their "<remote>/" prefix when `graphStripRemotePrefix` is on. Shared by the
// width measurer and the cell renderer so the reserved column width matches what's shown.
function visibleRefsForDisplay(refs) {
  if (!refs || !refs.length) return [];
  const hideLocal = !!(typeof state !== 'undefined' && state.graphHideLocal);
  const stripPrefix = !!(typeof state !== 'undefined' && state.graphStripRemotePrefix);
  const out = [];
  for (const r of refs) {
    if (r.type === 'local' && hideLocal) continue;
    let label;
    if (r.type === 'head') label = 'HEAD';
    else if (r.type === 'remote' && stripPrefix) label = (r.name || '').replace(/^[^/]+\//, '');
    else label = r.name || '';
    out.push({ ref: r, label });
  }
  return out;
}
// ----- Packing a crowded ref cell -----
// A commit can carry dozens of refs (every feature branch merged into it, each with its remote
// twin), and the column is clamped, so they cannot all be drawn. They are ranked, the cell
// shows as many as fit — the most important one nearest the lanes, since the cell is
// right-aligned and overflow falls off the left — and the rest collapse into a "+N" chip
// whose hover opens a popover listing every ref (showRefPopover).
//
// Two things make that ranking pay off:
// - A local branch and its remote twin at the same commit ("x" and "origin/x") are one
//   fact, "x is pushed", so they draw as ONE pill with a ⟁ mark. That alone halves the
//   usual crowd. Only by name: an upstream with a different name stays a separate pill.
// - Ranking: what you are on (HEAD) → local branches (mainline names first) → tags →
//   remote-only branches (mainline first) → the remote's symbolic HEAD (origin/HEAD), which
//   only ever repeats what another pill already says.
const REF_MAINLINE = new Set(['main', 'master', 'develop', 'devel', 'trunk']);
const REF_SYNC_CHROME = 12;  // px: the ⟁ mark a merged local+remote pill carries
function refRank(item) {
  const r = item.ref;
  if (r.type === 'head' || (r.type === 'local' && r.isHead)) return 0;
  if (r.type === 'local') return REF_MAINLINE.has(r.name) ? 1 : 2;
  if (r.type === 'tag') return 3;
  if (r.type === 'remote') {
    const short = (r.name || '').replace(/^[^/]+\//, '');
    if (short === 'HEAD') return 7;
    return REF_MAINLINE.has(short) ? 4 : 5;
  }
  return 6;
}
// A commit's refs as the pills to draw, ranked: [{ ref, label, synced: [remote names] }].
function rankedRefItems(refs) {
  const shown = visibleRefsForDisplay(refs);
  const localByName = new Map();
  const items = [];
  for (const s of shown) {
    if (s.ref.type !== 'local') continue;
    const item = { ref: s.ref, label: s.label, synced: [] };
    localByName.set(s.ref.name, item);
    items.push(item);
  }
  for (const s of shown) {
    if (s.ref.type === 'local') continue;
    if (s.ref.type === 'remote') {
      const twin = localByName.get((s.ref.name || '').replace(/^[^/]+\//, ''));
      if (twin) { twin.synced.push(s.ref.name); continue; }
    }
    items.push({ ref: s.ref, label: s.label, synced: [] });
  }
  // Branch filter: the branch searched for is the reason this row is on screen, so it goes
  // first — otherwise a commit carrying several refs could pack it behind "+N".
  const terms = activeBranchFilterTerms();
  if (terms) {
    for (const it of items) {
      it.match = branchRefMatches(it.ref, terms) || it.synced.some(n => branchNameMatches(n, terms));
    }
  }
  // Array.prototype.sort is stable, so equal ranks keep git's own order.
  return items.sort((a, b) => ((b.match ? 1 : 0) - (a.match ? 1 : 0)) || (refRank(a) - refRank(b)));
}
function refItemWidth(item) {
  return Math.ceil(_refMeasureContext().measureText(item.label).width) + REF_PILL_CHROME +
    (item.synced.length ? REF_SYNC_CHROME : 0);
}
// Split ranked items into what fits in `avail` px and what goes behind the "+N" chip. The top
// item is always shown, even if it alone overflows (the hover ticker reveals it). Stops at the
// first item that doesn't fit rather than skipping to a shorter one, so the visible pills are
// always the top of the ranking, never a lower-ranked one that merely happened to be short.
function packRefItems(items, avail) {
  const moreW = (n) => Math.ceil(_refMeasureContext().measureText('+' + n).width) + 18;
  let used = 0, k = 0;
  for (; k < items.length; k++) {
    const w = refItemWidth(items[k]) + (k > 0 ? REF_PILL_GAP : 0);
    const left = items.length - k - 1;
    if (k > 0 && used + w + (left ? moreW(left) : 0) > avail) break;
    used += w;
  }
  return { shown: items.slice(0, k), hidden: items.slice(k) };
}

// One ref as a pill. data-ref-name always keeps the FULL ref name so context-menu actions get
// the real ref; `synced` lists remote twins folded into a local pill.
function refPillHtml(r, label, hash, synced) {
  if (r.type === 'tag') {
    // state.remoteTags is null until a fetch has actually asked the remote what it has,
    // and an unmarked pill is the honest rendering of "we don't know yet".
    const unpub = state.remoteTags && !state.remoteTags.has(r.name);
    const tip = unpub ? ` title="Not pushed to ${escapeHtml(state.remoteTagsRemote || 'the remote')}"` : '';
    return `<span class="ref-pill tag${unpub ? ' unpublished' : ''}" data-ref-type="tag" data-ref-name="${escapeHtml(r.name)}"${tip}>${escapeHtml(label)}</span>`;
  }
  // The branch the graph's Branch filter matched (a local pill also matches through its
  // folded remote twin).
  const terms = activeBranchFilterTerms();
  const matchCls = terms && (branchRefMatches(r, terms) || (synced || []).some(n => branchNameMatches(n, terms)))
    ? ' filter-match' : '';
  if (r.type === 'local') {
    const headCls = r.isHead ? ' head' : '';
    const sync = synced && synced.length
      ? `<span class="ref-sync" title="${escapeHtml(synced.join(', '))} ${synced.length === 1 ? 'is' : 'are'} at this commit too">⟁</span>`
      : '';
    return `<span class="ref-pill local${headCls}${matchCls}" draggable="true" data-ref-type="local" data-ref-name="${escapeHtml(r.name)}" data-ref-hash="${escapeHtml(hash)}">${escapeHtml(label)}${sync}</span>`;
  }
  if (r.type === 'remote') return `<span class="ref-pill remote${matchCls}" data-ref-type="remote" data-ref-name="${escapeHtml(r.name)}">${escapeHtml(label)}</span>`;
  if (r.type === 'head') return `<span class="ref-pill head-only" data-ref-type="head">HEAD</span>`;
  return `<span class="ref-pill" data-ref-type="other">${escapeHtml(label)}</span>`;
}

// ----- The "+N" popover: every ref on one commit -----
// Lives on <body>, outside the clipped column. Lists the refs unmerged and grouped, so the
// remote twin folded into a local pill gets its own pill (and its own context menu) here.
let _refPopover = null, _refPopShowT = 0, _refPopHideT = 0, _refPopHash = null;
function refPopoverEl() {
  if (_refPopover) return _refPopover;
  const el = document.createElement('div');
  el.className = 'ref-popover hidden';
  el.addEventListener('mouseenter', () => clearTimeout(_refPopHideT));
  el.addEventListener('mouseleave', () => scheduleHideRefPopover());
  el.addEventListener('contextmenu', (e) => {
    const pill = e.target.closest('.ref-pill');
    if (!pill) return;
    e.preventDefault();
    e.stopPropagation();
    hideRefPopover();
    showRefContextMenu(pill.dataset.refType, pill.dataset.refName, e.pageX, e.pageY);
  });
  // Dragging a local branch out of the popover onto a commit row works as from the column.
  // The popover is faded, not removed: removing a drag's source element cancels the drag.
  el.addEventListener('dragstart', (e) => {
    const pill = e.target.closest('.ref-pill[draggable="true"]');
    if (!pill) return;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-gitgood-branch', pill.dataset.refName);
    e.dataTransfer.setData('text/plain', pill.dataset.refName);
    el.classList.add('dragging');
  });
  el.addEventListener('dragend', () => { el.classList.remove('dragging'); hideRefPopover(); });
  document.body.appendChild(el);
  _refPopover = el;
  return el;
}
function showRefPopover(cell, commit) {
  const el = refPopoverEl();
  const all = visibleRefsForDisplay(commit.refs)
    .map(s => ({ ref: s.ref, label: s.label, synced: [] }))
    .sort((a, b) => refRank(a) - refRank(b));
  const group = (title, list) => list.length
    ? `<div class="ref-popover-group"><div class="ref-popover-title">${title} · ${list.length}</div>` +
      `<div class="ref-popover-pills">${list.map(i => refPillHtml(i.ref, i.label, commit.hash)).join('')}</div></div>`
    : '';
  const t = (i) => i.ref.type;
  el.innerHTML =
    `<div class="ref-popover-head">${all.length} refs at <code>${escapeHtml(commit.hash.slice(0, 7))}</code></div>` +
    group('Branches', all.filter(i => t(i) === 'local' || t(i) === 'head')) +
    group('Remote', all.filter(i => t(i) === 'remote')) +
    group('Tags', all.filter(i => t(i) === 'tag')) +
    group('Other', all.filter(i => !['local', 'head', 'remote', 'tag'].includes(t(i))));
  el.classList.remove('hidden');
  // Under the cell, left edges aligned; flipped above it when the window has no room below.
  const r = cell.getBoundingClientRect();
  const w = el.offsetWidth, h = el.offsetHeight;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
  const top = (r.bottom + 4 + h <= window.innerHeight - 8) ? r.bottom + 4 : Math.max(8, r.top - h - 4);
  el.style.left = left + 'px';
  el.style.top = top + 'px';
  _refPopHash = commit.hash;
}
function scheduleShowRefPopover(cell, commit) {
  clearTimeout(_refPopHideT);
  clearTimeout(_refPopShowT);
  if (_refPopHash === commit.hash && _refPopover && !_refPopover.classList.contains('hidden')) return;
  _refPopShowT = setTimeout(() => { if (cell.isConnected) showRefPopover(cell, commit); }, 220);
}
function scheduleHideRefPopover() {
  clearTimeout(_refPopShowT);
  clearTimeout(_refPopHideT);
  _refPopHideT = setTimeout(hideRefPopover, 180);
}
function hideRefPopover() {
  clearTimeout(_refPopShowT);
  clearTimeout(_refPopHideT);
  if (_refPopover) _refPopover.classList.add('hidden');
  _refPopHash = null;
}

function measureRefBlockWidth(commit) {
  const items = rankedRefItems(commit && commit.refs);
  if (!items.length) return 0;
  let w = REF_CELL_PAD;
  for (let i = 0; i < items.length; i++) {
    w += refItemWidth(items[i]);
    if (i > 0) w += REF_PILL_GAP;
  }
  return w;
}
// The widest ref block across ALL commits, clamped to a sane ceiling. 0 when no commit
// carries a ref (so the column collapses entirely on ref-less history).
function computeRefColWidth(commits, paneWidth) {
  let max = 0;
  for (const c of commits) {
    const w = measureRefBlockWidth(c);
    if (w > max) max = w;
  }
  if (max <= 0) return 0;
  const ceiling = Math.max(120, Math.min(360, Math.round((paneWidth || 800) * 0.4)));
  return Math.min(max, ceiling);
}

// Build a case-insensitive regex that matches any of the search terms, for highlighting
// filter matches (#5). Terms are escaped for HTML (so they match the escaped haystack) and
// for regex meta-chars. Returns null when there's nothing to highlight.
function buildHighlightRegex(terms) {
  if (!terms || !terms.length) return null;
  const parts = terms
    .map(t => escapeHtml(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .filter(Boolean);
  if (!parts.length) return null;
  return new RegExp('(' + parts.join('|') + ')', 'gi');
}

// HTML-escape `text` and wrap matches of `re` (from buildHighlightRegex) in <mark>. The
// result is escaped HTML, safe to inject. `re` may be null (no active highlight).
function highlightSearchTerms(text, re) {
  const escaped = escapeHtml(text);
  if (!re) return escaped;
  return escaped.replace(re, '<mark class="graph-match">$1</mark>');
}

// Bring the selected commit back into view. Used when a filter is cleared: the narrowed
// graph the user was reading is gone, and the commit they had selected is now somewhere
// down the full history. Adjusts scrollTop directly rather than calling
// Element.scrollIntoView, because the rows are virtualized — the target row usually has no
// DOM node until the scroll itself repaints the window. Returns false when the commit isn't
// in the current layout (filtered out, or collapsed away), so callers can tell nothing moved.
function scrollGraphToSelectedCommit() {
  const hash = state.selectedGraphHash;
  if (!hash) return false;
  const container = $('#graph-container');
  const positions = state.graph && state.graph.positions;
  if (!container || !positions) return false;
  const pos = positions.get(hash);
  if (!pos) return false;
  // Centre it rather than nudging it to the nearest edge: after a filter clears, the
  // history around the commit is exactly what the user came back for.
  const target = pos.row * GRAPH_ROW_H - Math.max(0, (container.clientHeight - GRAPH_ROW_H) / 2);
  container.scrollTop = Math.max(0, target);
  return true;
}

function renderGraph() {
  const container = $('#graph-container');
  if (!container) return;
  const { commits, head, positions, edges, laneCount, collapsedSet } = state.graph;
  const folds = state.graph.folds || new Map();
  const parentsOverride = state.graph.parentsOverride || null;
  const parentsOf = (c) => (parentsOverride && parentsOverride.get(c.hash)) || c.parents || [];

  if (!commits || !commits.length) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">⚔</div>
        <p>${state.graphLoading ? 'Summoning chronicle…' : 'No chronicles to display.'}</p>
      </div>
    `;
    renderGraphDetail(null);
    return;
  }

  // Build a hash → commit lookup once so click handlers don't do O(n) lookups
  const commitByHash = new Map();
  for (const c of commits) commitByHash.set(c.hash, c);

  // Width of the branches column (#readability). Computed once here so it's stable across
  // the virtualized scroll; buildRow gives every row this exact width so the message text
  // starts at the same x on every line, forming an aligned GitKraken-style ref column.
  const refColWidth = computeRefColWidth(commits, container.clientWidth);

  // Search-match highlighting (#5): when a text filter is active, mark the matched terms
  // in the message/author. Only the 'message'/'all' modes match visible text — for the
  // 'files'/'content' modes the match lives in data we don't show, so there's nothing to
  // mark inline.
  const _gq = (state.graphFilter || '').trim();
  const _gMode = state.graphFilterMode || 'message';
  const highlightRe = (_gq && (_gMode === 'message' || _gMode === 'all'))
    ? buildHighlightRegex(_gq.split(/\s+/).filter(Boolean))
    : null;

  const totalHeight = commits.length * GRAPH_ROW_H;
  const svgWidth = GRAPH_LANE_X0 + laneCount * GRAPH_LANE_W + 8;

  // Precompute each edge's vertical row span so the window filter (below) is a cheap
  // numeric compare. 'continue-down' fades off the bottom edge, so treat its span as
  // reaching the last row.
  const edgeLo = new Array(edges.length);
  const edgeHi = new Array(edges.length);
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    edgeLo[i] = Math.min(e.fromRow, e.toRow);
    // 'continue-down' fades all the way off the bottom; 'stub-down' is a short tick just below
    // its own dot, so its span reaches one row past `fromRow`.
    edgeHi[i] = e.type === 'continue-down' ? commits.length
      : e.type === 'stub-down' ? e.fromRow + 1
      : Math.max(e.fromRow, e.toRow);
  }

  // `relatedSet` (declared here, set by applyAncestryHighlight) is the lineage of the
  // selected commit; the builders below add a `rel` class to elements in it (#3).
  let relatedSet = null;

  // SVG virtualization (#OOM): the <svg> is only ever as tall as the viewport (not the full
  // history), so it never becomes a giant composited layer that exhausts GPU memory. Geometry
  // is still authored in absolute document coordinates; instead of moving every node, we PAN
  // the svg's viewBox to the current scroll offset (one cheap attribute write per frame in
  // renderWindow). The outer <svg> clips anything outside its viewBox, so off-screen buffer
  // geometry and long carry lines that overshoot the viewport cost nothing extra. Only the
  // windowed subset of dots/edges exists in the DOM, rebuilt when the row window changes.

  // Lane line style (cosmetic skin; see graphLineStyle) and its colour shades, resolved once.
  const lineStyle = graphLineStyle();
  const shades = lineStyle !== 'default' ? graphLaneShades() : null;
  const styleDefs = graphStyleDefs(lineStyle, shades, svgWidth, totalHeight);
  // Gem themes draw each commit as the stone's cut (25-gem-world.js), in a layer under the
  // circles — which stay, transparent, as the hit targets every handler here keys on.
  const gemCuts = typeof gemDotSvg === 'function' && typeof gemThemeId === 'function' && !!gemThemeId();
  const gemEdge = typeof gemEdgeExtra === 'function' ? gemEdgeExtra : null;
  if (gemEdge && typeof gemMarkVines === 'function') gemMarkVines(edges);
  const gemAge = typeof gemFreshAge === 'function' ? gemFreshAge : null;

  // Build the SVG string for one edge. A straight run is a single <line> spanning all its
  // rows (#2); a column change is a short cubic.
  const buildEdge = (e) => {
    const x1 = GRAPH_LANE_X0 + e.fromLane * GRAPH_LANE_W;
    const x2 = GRAPH_LANE_X0 + e.toLane * GRAPH_LANE_W;
    const colorKey = e.colorIdx != null ? e.colorIdx : (e.colorLane != null ? e.colorLane : e.fromLane);
    const color = laneColor(colorKey);
    const owner = e.owner ? ` data-owner="${e.owner}"` : '';
    const relCls = (relatedSet && e.owner && relatedSet.has(e.owner)) ? ' rel' : '';
    if (e.type === 'continue-down') {
      const yStart = e.fromRow * GRAPH_ROW_H + GRAPH_ROW_H / 2;
      return `<line class="graph-edge${relCls}"${owner} x1="${x1}" y1="${yStart}" x2="${x1}" y2="${totalHeight}" stroke="${color}" stroke-width="2" stroke-dasharray="3 3" opacity="0.55"/>`;
    }
    if (e.type === 'stub-down') {
      // Short dashed tick just below the dot: the first parent exists but is filtered out.
      const yStart = e.fromRow * GRAPH_ROW_H + GRAPH_ROW_H / 2;
      const yEnd = yStart + GRAPH_ROW_H * 0.6;
      return `<line class="graph-edge${relCls}"${owner} x1="${x1}" y1="${yStart}" x2="${x1}" y2="${yEnd}" stroke="${color}" stroke-width="2" stroke-dasharray="3 3" opacity="0.45"/>`;
    }
    const y1 = e.fromRow * GRAPH_ROW_H + GRAPH_ROW_H / 2;
    const y2 = e.toRow * GRAPH_ROW_H + GRAPH_ROW_H / 2;
    const extra = gemEdge ? gemEdge(e, x1, y1, x2, y2, color) : '';
    if (lineStyle !== 'default') {
      const idx = colorKey % shades.length;
      const d = x1 === x2 ? `M ${x1} ${y1} L ${x2} ${y2}` : graphCrossEdgePath(lineStyle, x1, y1, x2, y2);
      return graphStyledEdge(lineStyle, d, shades[idx], idx, `graph-edge styled${relCls}`, owner) + extra;
    }
    // A line across a fold is dashed: commits are hidden between its two ends.
    const dash = e.folded ? ' stroke-dasharray="2 4"' : '';
    if (x1 === x2) {
      return `<line class="graph-edge${relCls}${e.folded ? ' folded' : ''}"${owner} x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="2"${dash}/>` + extra;
    }
    const midY = y1 + (y2 - y1) / 2;
    return `<path class="graph-edge${relCls}${e.folded ? ' folded' : ''}"${owner} d="M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}" stroke="${color}" stroke-width="2" fill="none"${dash}/>`;
  };

  // Is `c` collapsible? Only when it has a run below it to fold (computeGraphFolds) —
  // a toggle that hides nothing is noise.
  const isCollapsibleCommit = (c) => folds.has(c.hash);
  const foldCountText = (n) => `${n.toLocaleString()} commit${n === 1 ? '' : 's'}`;

  // Build the SVG circle for one commit's dot.
  const buildDot = (c, pos) => {
    const cx = GRAPH_LANE_X0 + pos.lane * GRAPH_LANE_W;
    const cy = pos.row * GRAPH_ROW_H + GRAPH_ROW_H / 2;
    const color = laneColor(pos.colorIdx != null ? pos.colorIdx : pos.lane);
    const isMerge = (c.parents || []).length > 1;
    const isHead = c.hash === head;
    const isCollapsed = collapsedSet && collapsedSet.has(c.hash);
    const collapsible = isCollapsibleCommit(c);
    const relCls = (relatedSet && relatedSet.has(c.hash)) ? ' rel' : '';
    const cls = 'commit-dot'
      + (isMerge ? ' merge' : '')
      + (isHead ? ' head' : '')
      + (isCollapsed ? ' collapsed' : '')
      + relCls;
    const r = isMerge ? 6 : 5;
    let dot = `<circle class="${cls}" cx="${cx}" cy="${cy}" r="${r}" fill="${color}" stroke="${isHead ? '#efe6d4' : '#0a0606'}" stroke-width="${isHead ? 2 : 1.5}" data-hash="${c.hash}" data-foldable="${collapsible ? '1' : ''}">`;
    // Hover tooltip (#lanelabel): name the branch line this dot sits on, falling back to a note
    // when the line's branch is gone (deleted / outside the loaded window). Append the fold hint
    // if the dot is also collapsible, so the dot keeps a single native <title>.
    const lineLabel = pos.branchLine
      ? `Branch line: ${pos.branchLine}`
      : 'Branch line: unknown (branch deleted or outside view)';
    const foldN = collapsible ? folds.get(c.hash).count : 0;
    const foldHint = collapsible
      ? (isCollapsed ? ` — ${foldCountText(foldN)} folded below; right-click to expand`
        : ` — right-click to fold the ${foldCountText(foldN)} below`)
      : '';
    dot += `<title style="pointer-events:none">${escapeHtml(lineLabel + foldHint)}</title>`;
    return dot + `</circle>`;
  };

  // The style's ornament under one commit dot (never a <circle.commit-dot>, and in a
  // pointer-events:none layer, so every dot interaction is untouched).
  const buildDeco = (c, pos) => {
    const cx = GRAPH_LANE_X0 + pos.lane * GRAPH_LANE_W;
    const cy = pos.row * GRAPH_ROW_H + GRAPH_ROW_H / 2;
    const key = pos.colorIdx != null ? pos.colorIdx : pos.lane;
    const r = (c.parents || []).length > 1 ? 6 : 5;
    const relCls = (relatedSet && relatedSet.has(c.hash)) ? ' rel' : '';
    return graphStyledDeco(lineStyle, cx, cy, r, shades[key % shades.length], `graph-deco-item${relCls}`);
  };

  // The commit as a cut stone (gem themes only; see gemCuts above).
  const buildGem = (c, pos) => {
    const cx = GRAPH_LANE_X0 + pos.lane * GRAPH_LANE_W;
    const cy = pos.row * GRAPH_ROW_H + GRAPH_ROW_H / 2;
    const isMerge = (c.parents || []).length > 1;
    return gemDotSvg(cx, cy, isMerge ? 6 : 5, laneColor(pos.colorIdx != null ? pos.colorIdx : pos.lane), {
      head: c.hash === head, merge: isMerge,
      tagged: (c.refs || []).some(r => r.type === 'tag'),
      rel: !!(relatedSet && relatedSet.has(c.hash)),
      selected: state.selectedGraphHash === c.hash,
      fresh: !!(gemAge && gemAge(c.hash) != null),
    });
  };

  // Build the branch-column cell for one commit. Refs live in their OWN virtualized column
  // to the LEFT of the lane graph (GitKraken style), so this is rendered separately from the
  // row. Only commits that actually carry a ref get a cell; the fixed column width keeps the
  // lane graph aligned regardless. Pills are right-aligned so their labels point at the lanes.
  const buildRefCell = (c, pos) => {
    // Ranked, local+remote twins merged, then packed into the column (see packRefItems).
    const items = rankedRefItems(c.refs);
    if (!items.length) return '';
    const { shown, hidden } = packRefItems(items, refColWidth - 4);
    // Right-aligned, so the DOM runs least → most important: the top-ranked pill sits next
    // to the lanes, and the "+N" chip at the far left.
    let refPills = hidden.length
      ? `<span class="ref-more" title="${hidden.length} more — hover to see every ref">+${hidden.length}</span>`
      : '';
    for (let i = shown.length - 1; i >= 0; i--) {
      refPills += refPillHtml(shown[i].ref, shown[i].label, c.hash, shown[i].synced);
    }
    // A packed cell (anything hidden or folded into a twin) opens the full popover on hover,
    // which replaces the plain title tooltip.
    const packed = hidden.length > 0 || items.some(i => i.synced.length);
    const refTitle = packed ? '' : ` title="${escapeHtml(items.map(s => s.label).join('  '))}"`;
    const relCls = (relatedSet && relatedSet.has(c.hash)) ? ' rel' : '';
    // Pills go in an inner track so a lone pill longer than the clamped column can still
    // ping-pong into view on hover (see startRefMarquee).
    return `<div class="graph-ref-cell${relCls}${packed ? ' packed' : ''}" data-hash="${c.hash}"${refTitle} style="top:${pos.row * GRAPH_ROW_H}px;height:${GRAPH_ROW_H}px"><div class="graph-ref-track">${refPills}</div></div>`;
  };

  // Build the row HTML for one commit. Rows are absolutely positioned at their row offset
  // so only the visible ones need to exist in the DOM (#1).
  const buildRow = (c, pos) => {
    const isHead = c.hash === head;
    const isCollapsed = collapsedSet && collapsedSet.has(c.hash);
    const collapsible = isCollapsibleCommit(c);

    const shortHash = (c.hash || '').slice(0, 7);
    const dateStr = c.date ? relativeTime(c.date) : '';
    // Absolute timestamp shown on hover over the relative date (#6).
    const dateTitle = c.date ? new Date(c.date).toLocaleString() : '';
    const selectedCls = state.selectedGraphHash === c.hash ? ' selected' : '';
    const headCls = isHead ? ' head' : '';
    const relCls = (relatedSet && relatedSet.has(c.hash)) ? ' rel' : '';
    // The fold toggle is hidden by default and revealed on row hover/selection (CSS); the
    // spacer keeps the message indent stable for non-foldable rows.
    const foldN = collapsible ? folds.get(c.hash).count : 0;
    const foldTitle = isCollapsed ? `Expand: show the ${foldCountText(foldN)} folded below`
      : `Fold the ${foldCountText(foldN)} below, up to the next branch point`;
    const foldToggle = collapsible
      ? `<button class="graph-fold-btn${isCollapsed ? ' collapsed' : ''}" data-fold="${c.hash}" title="${foldTitle}" tabindex="-1">${isCollapsed ? '▸' : '▾'}</button>`
      : `<span class="graph-fold-spacer"></span>`;
    // A folded row says how much it hides, right after the message; clicking it expands.
    const foldBadge = isCollapsed
      ? `<span class="graph-fold-badge" data-fold="${c.hash}" title="Show the ${foldCountText(foldN)} folded below">⋯ ${foldN.toLocaleString()}</span>`
      : '';
    const msgHtml = highlightSearchTerms(c.message || '', highlightRe);
    const authorHtml = highlightSearchTerms(c.author_name || '', highlightRe);
    // Message hover tooltip also names the branch line (#lanelabel) so the wide row is a hover
    // target for it too, not just the small dot.
    const lineNote = pos.branchLine
      ? `\n\nBranch line: ${pos.branchLine}`
      : '\n\nBranch line: unknown (branch deleted or outside view)';
    // Hope: a commit that arrived with a pull glows and fades over minutes. The fade is one
    // CSS animation started `age` seconds in the past, so a redraw never restarts it.
    const freshAge = gemAge ? gemAge(c.hash) : null;
    const freshCls = freshAge != null ? ' gem-fresh' : '';
    const freshStyle = freshAge != null ? `;--fresh-delay:-${freshAge.toFixed(1)}s` : '';
    return `<div class="graph-row${selectedCls}${headCls}${relCls}${freshCls}" data-hash="${c.hash}" style="top:${pos.row * GRAPH_ROW_H}px;height:${GRAPH_ROW_H}px${freshStyle}">` +
        foldToggle +
        `<span class="graph-row-msg" title="${escapeHtml((c.message || '') + lineNote)}">${msgHtml}</span>` +
        foldBadge +
        `<span class="graph-row-author">${authorHtml}</span>` +
        `<span class="graph-row-date" title="${escapeHtml(dateTitle)}">${escapeHtml(dateStr)}</span>` +
        `<span class="graph-row-hash">${escapeHtml(shortHash)}</span>` +
      `</div>`;
  };

  // Skeleton. Column layout (left → right):
  //   [branches] (gap) [lane graph SVG] [message rows]
  // The branches column and message rows are virtualized lists of absolutely-positioned cells
  // (full-height spacers reserve the scroll range). The lane graph is a viewport-height SVG,
  // sticky so it stays pinned in view while the column scrolls — see the SVG virtualization
  // note above; its height/viewBox are (re)set per window in renderWindow(). When no commit
  // carries a ref the branches column (and its gap) are dropped entirely.
  const GRAPH_REF_GAP = 8; // px gap between the branches column and the lane graph
  const refsColHtml = refColWidth > 0
    ? `<div class="graph-refs-col" style="height:${totalHeight}px;width:${refColWidth}px"></div>` +
      `<div class="graph-col-gap"></div>`
    : '';
  const gridCols = refColWidth > 0
    ? `${refColWidth}px ${GRAPH_REF_GAP}px ${svgWidth}px 1fr`
    : `${svgWidth}px 1fr`;
  container.innerHTML =
    `<div class="graph-svg-wrap${refColWidth > 0 ? ' has-refs' : ''}" style="grid-template-columns: ${gridCols}">` +
      refsColHtml +
      `<div class="graph-svg-col" style="height:${totalHeight}px;width:${svgWidth}px">` +
        `<svg class="graph-svg line-style-${lineStyle}${gemCuts ? ' has-gemcuts' : ''}" width="${svgWidth}" height="0" viewBox="0 0 ${svgWidth} 0" preserveAspectRatio="xMinYMin slice">` +
          styleDefs.defs + styleDefs.backdrop +
          `<g class="graph-edges"></g>` +
          `<g class="graph-deco"></g>` +
          `<g class="graph-gemcuts"></g>` +
          `<g class="graph-dots"></g>` +
        `</svg>` +
      `</div>` +
      `<div class="graph-rows" style="height:${totalHeight}px"></div>` +
    `</div>`;
  container.classList.remove('graph-highlight-active');

  const edgesG = container.querySelector('.graph-edges');
  const dotsG = container.querySelector('.graph-dots');
  const decoG = container.querySelector('.graph-deco');
  const gemG = container.querySelector('.graph-gemcuts');
  const rowsEl = container.querySelector('.graph-rows');
  const svgEl = container.querySelector('.graph-svg');
  const refsColEl = container.querySelector('.graph-refs-col');

  // ----- Row windowing (#1) -----
  // Render only the rows in the viewport (plus a buffer), and the dots/edges that touch
  // that row span. Called on first paint, on scroll, on resize, and whenever the highlight
  // or selection changes. Keeps the live DOM bounded no matter how many commits are loaded.
  const BUFFER_ROWS = 8;
  let winStart = -1, winEnd = -1;
  let svgViewH = -1;
  const renderWindow = (force) => {
    const viewH = container.clientHeight || 600;
    const scrollTop = container.scrollTop;

    // SVG virtualization: keep the (sticky, viewport-tall) <svg> showing exactly the scrolled
    // slice of the absolute-coordinate geometry by panning its viewBox. This runs every frame
    // — including when the row window is unchanged — so dots/edges stay glued to their rows
    // between window rebuilds. Height/width only change on resize.
    if (svgEl) {
      if (viewH !== svgViewH) { svgEl.setAttribute('height', viewH); svgViewH = viewH; }
      svgEl.setAttribute('viewBox', `0 ${scrollTop} ${svgWidth} ${viewH}`);
    }

    let start = Math.floor(scrollTop / GRAPH_ROW_H) - BUFFER_ROWS;
    let end = Math.ceil((scrollTop + viewH) / GRAPH_ROW_H) + BUFFER_ROWS;
    if (start < 0) start = 0;
    if (end > commits.length - 1) end = commits.length - 1;
    if (!force && start === winStart && end === winEnd) return;
    winStart = start; winEnd = end;

    const rowParts = [];
    const dotParts = [];
    const refParts = [];
    const decoParts = [];
    const gemParts = [];
    const withDeco = lineStyle !== 'default';
    for (let i = start; i <= end; i++) {
      const c = commits[i];
      const pos = positions.get(c.hash);
      if (!pos) continue;
      dotParts.push(buildDot(c, pos));
      if (withDeco) decoParts.push(buildDeco(c, pos));
      if (gemCuts) gemParts.push(buildGem(c, pos));
      rowParts.push(buildRow(c, pos));
      if (refsColEl) refParts.push(buildRefCell(c, pos));
    }
    dotsG.innerHTML = dotParts.join('');
    if (withDeco) decoG.innerHTML = decoParts.join('');
    if (gemCuts) gemG.innerHTML = gemParts.join('');
    rowsEl.innerHTML = rowParts.join('');
    if (refsColEl) refsColEl.innerHTML = refParts.join('');

    const edgeParts = [];
    for (let i = 0; i < edges.length; i++) {
      if (edgeHi[i] >= start && edgeLo[i] <= end) edgeParts.push(buildEdge(edges[i]));
    }
    edgesG.innerHTML = edgeParts.join('');

    container.classList.toggle('graph-highlight-active', !!relatedSet);
  };

  // ----- Event delegation ----- (one listener per kind on the container)
  // Cache for click handler — we look up commits via the map, no per-row .find()
  container._graphCommitsByHash = commitByHash;

  // Child→parent adjacency, so we can highlight a commit's full lineage (#3).
  const childrenByHash = new Map();
  for (const c of commits) {
    for (const p of parentsOf(c)) {
      let arr = childrenByHash.get(p);
      if (!arr) { arr = []; childrenByHash.set(p, arr); }
      arr.push(c.hash);
    }
  }

  // The set of commits related to `hash`: itself + every ancestor (walk parents) +
  // every descendant (walk children), restricted to commits currently laid out.
  const computeRelated = (hash) => {
    const related = new Set([hash]);
    const up = [hash];
    while (up.length) {
      const c = commitByHash.get(up.pop());
      if (!c) continue;
      for (const p of parentsOf(c)) {
        if (commitByHash.has(p) && !related.has(p)) { related.add(p); up.push(p); }
      }
    }
    const down = [hash];
    while (down.length) {
      for (const ch of (childrenByHash.get(down.pop()) || [])) {
        if (!related.has(ch)) { related.add(ch); down.push(ch); }
      }
    }
    return related;
  };

  // Ancestry highlight (#3): recompute the lineage set for `hash` (or clear it) and repaint
  // the visible window so the `rel`/dim marks apply to the virtualized rows on screen. The
  // builders read `relatedSet`, so marks are also re-applied as new rows scroll into view.
  const applyAncestryHighlight = (hash) => {
    relatedSet = (hash && commitByHash.has(hash)) ? computeRelated(hash) : null;
    renderWindow(true);
  };

  // Replace previously-attached delegated handlers (if any) to avoid stacking
  hideRefPopover(); // its cell is about to be replaced
  if (container._graphHandlers) {
    container.removeEventListener('click', container._graphHandlers.click);
    container.removeEventListener('dblclick', container._graphHandlers.dblclick);
    container.removeEventListener('contextmenu', container._graphHandlers.context);
    container.removeEventListener('dragstart', container._graphHandlers.dragstart);
    container.removeEventListener('dragend', container._graphHandlers.dragend);
    container.removeEventListener('dragover', container._graphHandlers.dragover);
    container.removeEventListener('dragleave', container._graphHandlers.dragleave);
    container.removeEventListener('drop', container._graphHandlers.drop);
    if (container._graphHandlers.mouseover) container.removeEventListener('mouseover', container._graphHandlers.mouseover);
    if (container._graphHandlers.mouseout) container.removeEventListener('mouseout', container._graphHandlers.mouseout);
    if (container._graphHandlers.mousedown) container.removeEventListener('mousedown', container._graphHandlers.mousedown);
    if (container._graphHandlers.keydown) container.removeEventListener('keydown', container._graphHandlers.keydown);
    if (container._graphHandlers.scroll) container.removeEventListener('scroll', container._graphHandlers.scroll);
  }
  // Tear down the previous layout's resize observer / pending scroll frame before rewiring.
  if (container._graphResizeObs) { container._graphResizeObs.disconnect(); container._graphResizeObs = null; }
  if (container._graphScrollRaf) { cancelAnimationFrame(container._graphScrollRaf); container._graphScrollRaf = 0; }

  // Bring row `idx` into view by adjusting scrollTop directly. Works even when the target
  // row isn't currently in the DOM (virtualized), unlike Element.scrollIntoView.
  const scrollRowIntoView = (idx) => {
    const top = idx * GRAPH_ROW_H;
    const bottom = top + GRAPH_ROW_H;
    const viewTop = container.scrollTop;
    const viewBottom = viewTop + container.clientHeight;
    if (top < viewTop) container.scrollTop = top;
    else if (bottom > viewBottom) container.scrollTop = bottom - container.clientHeight;
  };

  // Select a commit by hash: update state, optionally scroll it into view, then repaint the
  // window (which applies the `.selected` row class + lineage highlight) and show its diff.
  const selectCommit = (hash, opts) => {
    if (!hash) return;
    state.selectedGraphHash = hash;
    if (opts && opts.scroll) {
      const p = positions.get(hash);
      if (p) scrollRowIntoView(p.row);
    }
    applyAncestryHighlight(hash);
    const commit = container._graphCommitsByHash.get(hash);
    if (commit) renderGraphDetail(commit);
  };

  const onClick = (e) => {
    // The inline fold toggle, or a folded row's "⋯ N" badge, folds/unfolds its run.
    const foldBtn = e.target.closest('.graph-fold-btn, .graph-fold-badge');
    if (foldBtn && foldBtn.dataset.fold) {
      e.preventDefault();
      e.stopPropagation();
      toggleCommitFold(foldBtn.dataset.fold);
      return;
    }
    // Left-click on a commit dot, its row, OR its branch-column cell selects the commit.
    const dot = e.target.closest('circle.commit-dot');
    const row = e.target.closest('.graph-row');
    const refCell = e.target.closest('.graph-ref-cell');
    const hash = (dot && dot.dataset.hash) || (row && row.dataset.hash) || (refCell && refCell.dataset.hash);
    if (!hash) return;
    // Focus the container (without scrolling) so arrow-key navigation works after a click.
    container.focus({ preventScroll: true });
    selectCommit(hash);
  };

  // Keyboard navigation (#8): ↑/↓ move the selection through the visible commits, Home/End
  // jump to the newest/oldest, Enter re-opens the selected commit's detail. Works when the
  // graph container has focus (it's given tabindex below).
  const onKeyDown = (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter'].includes(e.key)) return;
    const list = (state.graph && state.graph.commits) || [];
    if (!list.length) return;
    e.preventDefault();
    let idx = list.findIndex(c => c.hash === state.selectedGraphHash);
    if (e.key === 'ArrowDown') idx = idx < 0 ? 0 : Math.min(list.length - 1, idx + 1);
    else if (e.key === 'ArrowUp') idx = idx < 0 ? 0 : Math.max(0, idx - 1);
    else if (e.key === 'Home') idx = 0;
    else if (e.key === 'End') idx = list.length - 1;
    else if (e.key === 'Enter') { if (idx < 0) idx = 0; }
    const target = list[idx];
    if (target) selectCommit(target.hash, { scroll: true });
  };

  // Double-click a commit row or dot to fold/unfold its branch line (reliable,
  // easy-to-hit alternative to right-clicking the small dot).
  const onDblClick = (e) => {
    const dot = e.target.closest('circle.commit-dot');
    const row = e.target.closest('.graph-row');
    const hash = (dot && dot.dataset.hash) || (row && row.dataset.hash);
    if (!hash) return;
    if (commitIsFoldable(hash)) {
      e.preventDefault();
      toggleCommitFold(hash);
    }
  };

  const onContext = (e) => {
    hideRefPopover();
    // Ref-pill right click — handle ref menu instead
    const pill = e.target.closest('.ref-pill');
    if (pill) {
      e.preventDefault();
      e.stopPropagation();
      showRefContextMenu(pill.dataset.refType, pill.dataset.refName, e.pageX, e.pageY);
      return;
    }
    // Right-click directly on a commit DOT toggles folding of its branch line.
    const dot = e.target.closest('circle.commit-dot');
    if (dot && dot.dataset.hash) {
      const h = dot.dataset.hash;
      if (commitIsFoldable(h)) {
        e.preventDefault();
        e.stopPropagation();
        toggleCommitFold(h);
        return;
      }
      // Not foldable — fall through to the normal commit context menu.
    }
    // Right-click elsewhere on the row shows the commit context menu.
    const row = e.target.closest('.graph-row');
    if (!row) return;
    e.preventDefault();
    e.stopPropagation();
    showCommitContextMenu(row.dataset.hash, e.pageX, e.pageY);
  };

  const onDragStart = (e) => {
    const pill = e.target.closest('.ref-pill[draggable="true"]');
    if (!pill) return;
    pill.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-gitgood-branch', pill.dataset.refName);
    e.dataTransfer.setData('text/plain', pill.dataset.refName);
  };

  const onDragEnd = (e) => {
    const pill = e.target.closest('.ref-pill.dragging');
    if (pill) pill.classList.remove('dragging');
  };

  const onDragOver = (e) => {
    if (!e.dataTransfer.types.includes('application/x-gitgood-branch')) return;
    const row = e.target.closest('.graph-row');
    if (!row) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    // Avoid setting class on every move; only set if not already set
    if (!row.classList.contains('drop-allowed')) {
      // Clear previous highlight
      const prev = container.querySelector('.graph-row.drop-allowed');
      if (prev) prev.classList.remove('drop-allowed');
      row.classList.add('drop-allowed');
    }
  };

  const onDragLeave = (e) => {
    const row = e.target.closest('.graph-row');
    if (row && !row.contains(e.relatedTarget)) row.classList.remove('drop-allowed');
  };

  const onDrop = async (e) => {
    const row = e.target.closest('.graph-row');
    if (!row) return;
    row.classList.remove('drop-allowed');
    const branch = e.dataTransfer.getData('application/x-gitgood-branch');
    const targetHash = row.dataset.hash;
    if (!branch || !targetHash) return;
    e.preventDefault();
    await handleBranchDrop(branch, targetHash);
  };

  // Row ↔ dot hover sync (#4): the text rows and the SVG dots live in separate grid
  // columns, so a plain CSS `:hover` can't reach across. Mirror the hover here by
  // toggling a class on the matching circle when the pointer enters/leaves a row.
  const dotForHash = (hash) =>
    hash ? container.querySelector(`.graph-svg circle.commit-dot[data-hash="${CSS.escape(hash)}"]`) : null;
  const refCellForHash = (hash) =>
    hash ? container.querySelector(`.graph-refs-col .graph-ref-cell[data-hash="${CSS.escape(hash)}"]`) : null;

  // Ticker for an overflowing branch column: when a commit carries more (or longer) branch
  // pills than the clamped column can show, hovering its row slowly slides the hidden pills
  // into view and back (ping-pong) like a news ticker so every branch name can be read.
  const startRefMarquee = (hash) => {
    const cell = refCellForHash(hash);
    if (!cell) return;
    const track = cell.querySelector('.graph-ref-track');
    if (!track) return;
    // How far the track overflows the clamped cell's content box. Right-aligned, so the
    // overflow is hidden off the LEFT edge; translating the track right by this amount
    // reveals it. clientWidth includes the cell's 2px×2 padding, so subtract it.
    const overflow = Math.round(track.scrollWidth - (cell.clientWidth - 4));
    if (overflow <= 2) return; // fits — nothing to scroll
    track.style.setProperty('--marquee-shift', overflow + 'px');
    // Slow, readable pace (~45px/s) with a sensible floor so tiny overflows still ease.
    track.style.setProperty('--marquee-dur', Math.max(2.5, overflow / 45).toFixed(2) + 's');
    track.classList.add('marquee');
  };
  const stopRefMarquee = (hash) => {
    const cell = refCellForHash(hash);
    const track = cell && cell.querySelector('.graph-ref-track');
    if (track) track.classList.remove('marquee');
  };

  const onMouseOver = (e) => {
    const packedCell = e.target.closest('.graph-ref-cell.packed');
    if (packedCell) {
      const commit = container._graphCommitsByHash.get(packedCell.dataset.hash);
      if (commit) scheduleShowRefPopover(packedCell, commit);
      return;
    }
    const row = e.target.closest('.graph-row');
    if (!row || !row.dataset.hash) return;
    const dot = dotForHash(row.dataset.hash);
    if (dot) dot.classList.add('row-hover');
    startRefMarquee(row.dataset.hash);
  };
  const onMouseOut = (e) => {
    const packedCell = e.target.closest('.graph-ref-cell.packed');
    if (packedCell) {
      // Into the popover (or between the cell's own pills) keeps it; anywhere else hides it.
      if (!packedCell.contains(e.relatedTarget)) scheduleHideRefPopover();
      return;
    }
    const row = e.target.closest('.graph-row');
    if (!row || !row.dataset.hash) return;
    // Ignore moves between the row's own children — only clear when truly leaving it.
    if (row.contains(e.relatedTarget)) return;
    const dot = dotForHash(row.dataset.hash);
    if (dot) dot.classList.remove('row-hover');
    stopRefMarquee(row.dataset.hash);
  };

  // ----- Cherry-pick by dragging a commit onto another (#cherrypick) -----
  // SVG <circle>s don't participate in HTML5 drag-and-drop reliably in Chromium, so we run
  // our own pointer drag: press a commit's dot OR its message row, move past a threshold to
  // begin, release over another commit to replay the pressed commit onto that commit's branch
  // (see handleCherryPickDrop). A plain press-release with no movement falls through to
  // onClick (commit selection).
  let dotDrag = null;          // { hash, startX, startY, active }
  let dotDragLabel = null;     // floating chip that follows the cursor while dragging
  let lastDropTarget = null;   // row currently flagged as the hovered drop target

  const clearDropTarget = () => {
    if (lastDropTarget) { lastDropTarget.classList.remove('drop-allowed', 'drop-denied'); lastDropTarget = null; }
  };
  // The commit/row under a viewport point (a dot in the SVG column or a message row).
  const targetAtPoint = (x, y) => {
    const el = document.elementFromPoint(x, y);
    if (!el || !el.closest) return { hash: null, row: null };
    const dot = el.closest('circle.commit-dot');
    const row = el.closest('.graph-row');
    return { hash: (dot && dot.dataset.hash) || (row && row.dataset.hash) || null, row };
  };
  const endDotDrag = () => {
    document.removeEventListener('mousemove', onDotDragMove);
    document.removeEventListener('mouseup', onDotDragUp);
    if (dotDragLabel) { dotDragLabel.remove(); dotDragLabel = null; }
    clearDropTarget();
    container.classList.remove('dot-dragging');
    const src = container.querySelector('circle.commit-dot.drag-source');
    if (src) src.classList.remove('drag-source');
    dotDrag = null;
  };
  const onDotDragMove = (e) => {
    if (!dotDrag) return;
    if (!dotDrag.active) {
      // Don't commit to a drag until the pointer clearly moves — keeps clicks as clicks.
      if (Math.hypot(e.clientX - dotDrag.startX, e.clientY - dotDrag.startY) < 5) return;
      dotDrag.active = true;
      container.classList.add('dot-dragging');
      const src = dotForHash(dotDrag.hash);
      if (src) src.classList.add('drag-source');
      dotDragLabel = document.createElement('div');
      dotDragLabel.className = 'dot-drag-label';
      dotDragLabel.textContent = '⚒ Cherry-pick ' + dotDrag.hash.slice(0, 7);
      document.body.appendChild(dotDragLabel);
    }
    dotDragLabel.style.left = (e.clientX + 14) + 'px';
    dotDragLabel.style.top = (e.clientY + 14) + 'px';
    // Flag the hovered target: allowed only if it's a DIFFERENT commit carrying a local
    // branch (the cherry-pick lands on a branch tip).
    const { hash, row } = targetAtPoint(e.clientX, e.clientY);
    clearDropTarget();
    if (row && hash && hash !== dotDrag.hash) {
      const c = commitByHash.get(hash);
      const hasLocal = !!(c && (c.refs || []).some(r => r.type === 'local'));
      row.classList.add(hasLocal ? 'drop-allowed' : 'drop-denied');
      lastDropTarget = row;
    }
  };
  const onDotDragUp = (e) => {
    if (!dotDrag) return;
    const wasActive = dotDrag.active;
    const sourceHash = dotDrag.hash;
    const target = wasActive ? targetAtPoint(e.clientX, e.clientY) : { hash: null };
    endDotDrag();
    if (!wasActive) return;                       // a click, not a drag — leave to onClick
    if (!target.hash || target.hash === sourceHash) return;
    handleCherryPickDrop(sourceHash, target.hash);
  };
  const onDotMouseDown = (e) => {
    if (e.button !== 0) return;
    // The fold toggle and draggable ref pills have their own behaviour — don't hijack them.
    if (e.target.closest('.graph-fold-btn') || e.target.closest('.ref-pill')) return;
    // Start a cherry-pick drag from either the commit dot OR its message row (the row is the
    // bigger, more natural grab area). Pills live in a separate column, so they're excluded.
    const dot = e.target.closest('circle.commit-dot');
    const row = e.target.closest('.graph-row');
    const hash = (dot && dot.dataset.hash) || (row && row.dataset.hash);
    if (!hash) return;
    // Suppress the browser's text-selection on the row; the 5px threshold still lets a plain
    // press fall through to onClick (selection) since no click is cancelled here.
    e.preventDefault();
    dotDrag = { hash, startX: e.clientX, startY: e.clientY, active: false };
    document.addEventListener('mousemove', onDotDragMove);
    document.addEventListener('mouseup', onDotDragUp);
  };

  container.addEventListener('click', onClick);
  container.addEventListener('dblclick', onDblClick);
  container.addEventListener('contextmenu', onContext);
  container.addEventListener('dragstart', onDragStart);
  container.addEventListener('dragend', onDragEnd);
  container.addEventListener('dragover', onDragOver);
  container.addEventListener('dragleave', onDragLeave);
  container.addEventListener('drop', onDrop);
  container.addEventListener('mouseover', onMouseOver);
  container.addEventListener('mouseout', onMouseOut);
  container.addEventListener('mousedown', onDotMouseDown);
  // Make the graph focusable so it can receive arrow-key navigation (#8).
  if (!container.hasAttribute('tabindex')) container.tabIndex = 0;
  container.addEventListener('keydown', onKeyDown);

  // Repaint the window on scroll, throttled to one paint per animation frame (#1).
  const onScroll = () => {
    // Anchored to a cell by viewport position, so it would float away from it.
    if (_refPopHash) hideRefPopover();
    if (container._graphScrollRaf) return;
    container._graphScrollRaf = requestAnimationFrame(() => {
      container._graphScrollRaf = 0;
      renderWindow(false);
    });
  };
  container.addEventListener('scroll', onScroll, { passive: true });

  container._graphHandlers = { click: onClick, dblclick: onDblClick, context: onContext, dragstart: onDragStart, dragend: onDragEnd, dragover: onDragOver, dragleave: onDragLeave, drop: onDrop, mouseover: onMouseOver, mouseout: onMouseOut, mousedown: onDotMouseDown, keydown: onKeyDown, scroll: onScroll };

  // The viewport height affects how many rows are visible — repaint when the pane resizes.
  if (typeof ResizeObserver !== 'undefined') {
    container._graphResizeObs = new ResizeObserver(() => renderWindow(true));
    container._graphResizeObs.observe(container);
  }

  // First paint of the visible window.
  renderWindow(true);

  // If selection is still valid, show its detail and re-apply its lineage highlight (which
  // repaints the window with the marks); else clear.
  if (state.selectedGraphHash) {
    const sel = commitByHash.get(state.selectedGraphHash);
    if (sel) { renderGraphDetail(sel); applyAncestryHighlight(state.selectedGraphHash); }
    else { state.selectedGraphHash = null; renderGraphDetail(null); }
  }
}

async function renderGraphDetail(commit) {
  const panel = $('#graph-detail');
  if (!panel) return;
  if (!commit) {
    panel.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">⚜</div>
        <p>Select a commit to inspect its deeds.</p>
      </div>
    `;
    return;
  }
  // Track the request so a slow load doesn't overwrite a newer selection
  const requestedHash = commit.hash;

  // Render metadata immediately
  panel.innerHTML = `
    <div class="detail-section">
      <div class="detail-header">⚜ Deed</div>
      <div class="detail-text">${escapeHtml(commit.message)}</div>
      ${commit.body ? `<div class="detail-text" style="margin-top:8px;color:var(--text-dim);font-size:13px">${escapeHtml(commit.body)}</div>` : ''}
    </div>
    <div class="detail-section">
      <div class="detail-header">⚔ Author</div>
      <div class="detail-meta">${escapeHtml(commit.author_name || '')}</div>
      ${commit.author_email ? `<div class="detail-meta"><span>${escapeHtml(displayAuthorEmail(commit.author_email))}</span></div>` : ''}
      <div class="detail-meta"><span>${commit.date ? new Date(commit.date).toLocaleString() : ''}</span></div>
    </div>
    <div class="detail-section">
      <div class="detail-header">⚜ Hash</div>
      <div class="detail-meta text-mono" style="word-break:break-all">${escapeHtml(commit.hash)}</div>
      <div class="sig-slot" data-sig-hash="${escapeHtml(commit.hash)}"></div>
      <div class="checks-slot" data-checks-sha="${escapeHtml(commit.hash)}"></div>
    </div>
    ${commit.parents && commit.parents.length > 1
      ? `<div class="detail-section"><div class="detail-header">⚒ Merge of ${commit.parents.length} parents</div><div class="detail-meta text-mono" style="word-break:break-all">${commit.parents.map(p => escapeHtml(p.slice(0,7))).join(' + ')}</div></div>`
      : ''}
    <div class="detail-section">
      <div class="detail-header detail-header-row">
        <span>⚒ Changes</span>
        ${diffModeToggleHtml()}
      </div>
      <div class="diff-content" id="graph-diff-content" style="border:1px solid var(--border);max-height:55vh"><div class="empty-state"><span class="loading"></span></div></div>
    </div>
  `;

  // Signature check runs on its own — one gpg/ssh-keygen process, and the diff below is
  // usually the slower of the two. Unsigned commits leave the slot empty (see 17-signing).
  if (typeof hydrateSignatureBadge === 'function') {
    hydrateSignatureBadge(panel.querySelector('.sig-slot'), requestedHash);
  }
  // CI state, if this repository has a forge connected. Silent when it doesn't.
  if (typeof hydrateChecksBadge === 'function') {
    hydrateChecksBadge(panel.querySelector('.checks-slot'), requestedHash);
  }

  let details;
  try {
    details = await getCommitDetails(requestedHash);
  } catch (err) {
    const diffEl = panel.querySelector('#graph-diff-content');
    if (diffEl && state.selectedGraphHash === requestedHash) {
      diffEl.innerHTML = `<div class="empty-state"><p style="color:var(--crusader-red-bright)">⚔ Failed to load commit: ${escapeHtml(err.message || String(err))}</p></div>`;
    }
    return;
  }
  // Skip if user has selected a different commit while we were loading
  if (state.selectedGraphHash !== requestedHash) return;

  // Defer the diff render to a separate paint frame so metadata paints first.
  requestAnimationFrame(() => {
    // Re-check selection — user may have switched again during raf delay
    if (state.selectedGraphHash !== requestedHash) return;
    const diffEl = panel.querySelector('#graph-diff-content');
    if (!diffEl) return;
    renderCommitFileBrowser(diffEl, details.diff, {
      hash: requestedHash,
      diffTruncated: details.diffTruncated,
      diffBytes: details.diffBytes,
      fileList: details.fileList,
      merge: details.merge,
      // Seed the per-commit file filter with the same query whenever the filter is about
      // file contents or file names — in both modes the commit is on screen *because* of
      // particular files, so those are the ones to surface in its file list. Message mode
      // is deliberately excluded: its query says nothing about which file to look at.
      fileFilter: ((state.graphFilterMode === 'content' || state.graphFilterMode === 'files' || state.graphFilterMode === 'all')
        && (state.graphFilter || '').trim()) || ''
    });
  });
}

// ============================================
// CONTEXT MENUS — commits and refs
// ============================================
function showCommitContextMenu(hash, x, y) {
  const shortHash = hash.slice(0, 7);
  const fold = state.graph && state.graph.folds && state.graph.folds.get(hash);
  const isCollapsed = !!(fold && fold.collapsed);
  const foldable = !!fold;
  const foldN = fold ? `${fold.count.toLocaleString()} commit${fold.count === 1 ? '' : 's'}` : '';
  const items = [
    { label: 'Copy hash', icon: '⎘', action: () => copyText(hash, 'Hash copied') },
    { label: 'Copy short hash', icon: '⎘', action: () => copyText(shortHash, 'Short hash copied') },
    'sep',
    { label: `Checkout ${shortHash}`, icon: '⑂', action: () => checkoutCommit(hash) },
    { label: 'Create branch here…', icon: '+', action: () => showCreateBranchDialog(hash) },
    { label: 'Create tag here…', icon: '✠', action: () => showCreateTagDialog(hash) },
    'sep',
    { label: 'Cherry-pick onto current', icon: '⚒', action: () => doCherryPick(hash) },
    // Same replay, minus the files you untick — for a pushed commit that carries one
    // change too many.
    { label: 'Cherry-pick files…', icon: '⚒', action: () => openPartialCherryPick(hash) },
    { label: 'Revert this commit', icon: '↶', action: () => doRevert(hash) },
    'sep',
    // Trace, compare, Unity checks and an automatic bisect, with this commit as Start.
    { label: 'Debug from here…', icon: '⚑', action: () => openDebugToolkit(hash) },
    'sep',
    { label: 'Reset current branch to here…', icon: '↺', action: () => showResetDialog(hash) }
  ];
  if (foldable) {
    items.push('sep');
    items.push({
      label: isCollapsed ? `Expand the ${foldN} folded below` : `Fold the ${foldN} below`,
      icon: isCollapsed ? '⊞' : '⊟',
      action: () => toggleCommitFold(hash)
    });
  }
  showContextMenu(items, x, y);
}

// Does the commit have a run below it to fold (or one folded already)? See computeGraphFolds.
function commitIsFoldable(hash) {
  const g = state.graph;
  return !!(g && g.folds && g.folds.has(hash));
}

// Fold or unfold one commit's run. While compressed, opening a fold records an exception
// (expandedFolds) instead, so "Compress all" stays in force for the rest of the graph.
function toggleCommitFold(hash) {
  if (!state.collapsedCommits) state.collapsedCommits = new Set();
  if (!state.expandedFolds) state.expandedFolds = new Set();
  const fold = state.graph && state.graph.folds && state.graph.folds.get(hash);
  if (fold && fold.collapsed) {
    state.collapsedCommits.delete(hash);
    if (state.graphCompressed) state.expandedFolds.add(hash);
  } else {
    state.collapsedCommits.add(hash);
    state.expandedFolds.delete(hash);
  }
  relayoutGraph();
}

// Toolbar: fold every run in the graph, or open every fold.
function compressGraph() {
  state.graphCompressed = true;
  state.collapsedCommits = new Set();
  state.expandedFolds = new Set();
  relayoutGraph();
}
function expandGraph() {
  state.graphCompressed = false;
  state.collapsedCommits = new Set();
  state.expandedFolds = new Set();
  relayoutGraph();
}

function showRefContextMenu(refType, refName, x, y) {
  if (refType === 'local') {
    const current = state.branches.local && state.branches.local.current;
    const isCurrent = refName === current;
    const items = [];
    if (!isCurrent) {
      items.push({ label: `Checkout ${refName}`, icon: '⑂', action: () => checkoutBranch(refName) });
      items.push({ label: `Merge ${refName} into current (smart)`, icon: '⚒', action: () => showSmartMergeDialog(refName) });
      items.push({ label: `Rebase current onto ${refName}`, icon: '⚔', action: () => showRebaseDialog(refName) });
      items.push({ label: `Interactive rebase onto ${refName}…`, icon: '☰', action: () => showInteractiveRebaseDialog(refName) });
    } else {
      items.push({ label: 'Interactive rebase…', icon: '☰', action: () => promptInteractiveRebaseTarget() });
    }
    items.push({ label: 'Rename branch…', icon: '✎', action: () => showRenameBranchDialog(refName) });
    items.push('sep');
    items.push({ label: 'Delete branch', icon: '✗', danger: true, action: () => deleteBranch(refName, false) });
    items.push({ label: 'Force delete', icon: '⚔', danger: true, action: () => deleteBranch(refName, true) });
    showContextMenu(items, x, y);
  } else if (refType === 'remote') {
    const local = refName.replace(/^[^/]+\//, '');
    showContextMenu([
      { label: `Checkout as local "${local}"`, icon: '⑂', action: () => checkoutRemoteBranch(refName, local) },
      { label: `Merge ${refName} into current (smart)`, icon: '⚒', action: () => showSmartMergeDialog(refName) },
      { label: `Rebase current onto ${refName}`, icon: '⚔', action: () => showRebaseDialog(refName) },
      'sep',
      { label: 'Copy ref name', icon: '⎘', action: () => copyText(refName, 'Copied') },
      { label: 'Delete remote branch', icon: '✗', danger: true, action: () => deleteRemoteBranch(refName) }
    ], x, y);
  } else if (refType === 'tag') {
    const remote = preferredRemote();
    const items = [
      { label: `Checkout ${refName}`, icon: '⑂', action: () => checkoutCommit(refName) },
      { label: 'Copy tag name', icon: '⎘', action: () => copyText(refName, 'Copied') }
    ];
    // Without a remote there is nowhere to publish to, so those entries would only mislead.
    if (remote) {
      items.push('sep');
      items.push({ label: `Push tag to ${remote}`, icon: '↑', action: () => doPushTag(refName) });
    }
    items.push('sep');
    items.push({ label: 'Delete tag', icon: '✗', danger: true, action: () => doDeleteTag(refName) });
    if (remote) {
      items.push({ label: `Delete tag on ${remote}`, icon: '✗', danger: true,
                   action: () => doDeleteRemoteTag(refName) });
    }
    showContextMenu(items, x, y);
  }
}

async function doCherryPick(hash) {
  const r = await withLoading('Cherry-picking', () => gs.cherryPick(hash));
  if (handleResult(r, 'Cherry-picked')) await refreshAll();
}
async function doRevert(hash) {
  const confirmed = await modal.confirm({
    title: 'Revert Commit',
    message: `Revert commit ${hash.slice(0, 7)}? A new commit will be created that undoes its changes.`,
    confirmText: 'Revert'
  });
  if (!confirmed) return;
  const r = await withLoading('Reverting', () => gs.revert(hash));
  if (handleResult(r, 'Reverted')) await refreshAll();
}
async function doDeleteTag(tagName) {
  const confirmed = await modal.confirm({
    title: 'Delete Tag',
    message: `Delete tag "${tagName}"?`,
    danger: true, confirmText: 'Delete'
  });
  if (!confirmed) return;
  const r = await gs.rawCommand(['tag', '-d', tagName]);
  if (!handleResult(r, 'Tag deleted')) return;
  await refreshAll();

  // A local delete leaves the tag on the server, so it comes back on the next fetch — the
  // classic "deleted tag won't die" surprise. Offer the remote half, but only when we
  // actually know the remote has it; the context menu covers the case where we don't.
  const remote = preferredRemote();
  if (remote && state.remoteTags && state.remoteTags.has(tagName)) {
    const alsoRemote = await modal.confirm({
      title: 'Delete on Remote Too?',
      message: `"${tagName}" also exists on ${remote}. Delete it there as well?\n\n`
             + `If you leave it, the tag will reappear the next time you fetch.`,
      danger: true, confirmText: `Delete on ${remote}`
    });
    if (alsoRemote) await doDeleteRemoteTag(tagName, true);
  }
}

// Publish one tag. Lightweight tags never travel with a branch push, so this is the only
// way most tags reach the remote at all.
async function doPushTag(tagName) {
  const remote = preferredRemote();
  if (!remote) { showToast('No remote configured to push to.', 'error', 6000); return; }

  let r = await withLoading(`Pushing ${tagName}`, () => gs.pushTag({ tag: tagName, remote }));

  if (!r.ok) {
    if (!/already has a tag named/i.test(r.error || '')) {
      showToast(r.error || 'Push failed', 'error', 7000);
      return;
    }
    // The remote has this name on a different commit. Only a force push can move it, and
    // that rewrites what everyone else already fetched — so it is opt-in and spelled out.
    const force = await modal.confirm({
      title: 'Tag Already on Remote',
      message: `${remote} already has "${tagName}", pointing at a different commit.\n\n`
             + `Force-push to move it? Anyone who already fetched the old tag keeps it until they prune.`,
      danger: true, confirmText: 'Force Push Tag'
    });
    if (!force) return;
    r = await withLoading(`Force-pushing ${tagName}`, () => gs.pushTag({ tag: tagName, remote, force: true }));
    if (!r.ok) { showToast(r.error || 'Force push failed', 'error', 7000); return; }
    showToast(`Tag ${tagName} force-pushed to ${remote}`, 'success');
    document.dispatchEvent(new CustomEvent('gitgood:tag-pushed', { detail: { tag: tagName } }));
  } else {
    showToast(r.data.result === 'up-to-date'
      ? `${remote} already has ${tagName}`
      : `Tag ${tagName} pushed to ${remote}`, 'success');
    // A tag reaching the remote is a release going out: gem themes celebrate it
    // (24-gem-juice.js, 25-gem-world.js). Not for "already there".
    if (r.data.result !== 'up-to-date') document.dispatchEvent(new CustomEvent('gitgood:tag-pushed', { detail: { tag: tagName } }));
  }

  // Only refine a set we already have. Seeding it from a single push would imply every
  // other tag is unpublished, which we have no basis for.
  if (state.remoteTags) {
    state.remoteTags.add(tagName);
    if (state.currentTab === 'graph') renderGraph();
  }
}

async function doDeleteRemoteTag(tagName, skipConfirm) {
  const remote = preferredRemote();
  if (!remote) { showToast('No remote configured.', 'error', 6000); return; }
  if (!skipConfirm) {
    const ok = await modal.confirm({
      title: 'Delete Remote Tag',
      message: `Delete tag "${tagName}" on ${remote}?\n\nThe local tag stays. Anyone who already fetched it keeps their copy.`,
      danger: true, confirmText: `Delete on ${remote}`
    });
    if (!ok) return;
  }
  const r = await withLoading('Deleting remote tag', () => gs.deleteRemoteTag({ tag: tagName, remote }));
  if (!r.ok) { showToast(r.error || 'Delete failed', 'error', 7000); return; }
  showToast(`Deleted ${tagName} on ${remote}`, 'success');
  if (state.remoteTags) {
    state.remoteTags.delete(tagName);
    if (state.currentTab === 'graph') renderGraph();
  }
}

function showCreateTagDialog(hash) {
  const remote = preferredRemote();
  const body = document.createElement('div');
  body.innerHTML = `
    <p class="modal-text">Tag commit <code class="text-mono text-red">${escapeHtml(hash.slice(0,7))}</code></p>
    <div class="modal-field"><label>Tag Name</label><input class="modal-input" id="new-tag-name" placeholder="v1.0.0" /></div>
    <div class="modal-field"><label>Message (optional, creates annotated tag)</label><input class="modal-input" id="new-tag-msg" placeholder="Release notes…" /></div>
    <label class="modal-checkbox" id="new-tag-sign-row" hidden><input type="checkbox" id="new-tag-sign" />
      Sign this tag with your signing key (always annotated)</label>
    ${remote ? `<label class="modal-checkbox"><input type="checkbox" id="new-tag-push" />
      Push to ${escapeHtml(remote)} after creating (a tag is not shared until it is pushed)</label>` : ''}
  `;
  // Only offer signing once a key exists; ticked by default when tag.gpgsign is already on.
  if (typeof loadSigningStatus === 'function') {
    loadSigningStatus().then(st => {
      if (!st || !st.effective || !st.effective.key) return;
      const row = body.querySelector('#new-tag-sign-row');
      const cb = body.querySelector('#new-tag-sign');
      if (row) row.hidden = false;
      if (cb) cb.checked = !!st.effective.tagSign;
    });
  }
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn-medieval'; cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = () => modal.hide();
  const createBtn = document.createElement('button');
  createBtn.className = 'btn-medieval primary'; createBtn.textContent = 'Create Tag';
  createBtn.onclick = async () => {
    const name = $('#new-tag-name').value.trim();
    const msg = $('#new-tag-msg').value.trim();
    const push = !!(body.querySelector('#new-tag-push') || {}).checked;
    const sign = !!(body.querySelector('#new-tag-sign') || {}).checked;
    if (!name) { showToast('Tag name required', 'error'); return; }
    modal.hide();
    const args = ['tag'];
    // -s implies an annotated tag, and an annotated tag must carry a message — fall back to
    // the tag's own name rather than dropping the user into git's editor, which never opens.
    if (sign) args.push('-s', name, '-m', msg || name, hash);
    else if (msg) args.push('-a', name, '-m', msg, hash);
    else args.push(name, hash);
    const r = await gs.rawCommand(args);
    if (!handleResult(r, `Tag ${name} forged`)) return;
    await refreshAll();
    if (push) await doPushTag(name);
  };
  modal.show({ title: 'Create Tag', body, footer: [cancelBtn, createBtn] });
}

// Rename a local branch. `branch -m` keeps the upstream config and moves the branch's
// reflog with it, so a rename is not a delete-and-recreate — but the upstream it keeps
// still names the OLD remote branch. Git then refuses a plain push ("the upstream branch
// of your current branch does not match the name of your current branch"), which is why a
// published branch gets the option to carry the rename to the remote as well.
async function showRenameBranchDialog(oldName) {
  // for-each-ref, not `rev-parse --abbrev-ref <name>@{u}`: that exits non-zero for a branch
  // with no upstream, and simple-git resolves rather than rejects when git writes nothing
  // to stderr. This prints an empty line instead, which is unambiguous.
  let upstream = '';
  try {
    const u = await gs.rawCommand(['for-each-ref', '--format=%(upstream:short)', 'refs/heads/' + oldName]);
    if (u && u.ok) upstream = String(u.data || '').trim();
  } catch (e) { /* offer the local-only rename */ }
  const slash = upstream.indexOf('/');
  const upRemote = slash > 0 ? upstream.slice(0, slash) : '';
  const upBranch = slash > 0 ? upstream.slice(slash + 1) : '';
  const published = !!(upRemote && upBranch);

  const body = document.createElement('div');
  body.innerHTML = `
    <p class="modal-text">Rename branch <code class="text-mono text-red">${escapeHtml(oldName)}</code></p>
    <div class="modal-field"><label>New Name</label><input class="modal-input" id="rename-branch-name" value="${escapeHtml(oldName)}" /></div>
    ${published ? `
    <p class="modal-text">This branch is published as <code class="text-mono">${escapeHtml(upstream)}</code>. A remote branch cannot be renamed in place — the rename is published by pushing the new name and deleting the old one.</p>
    <label class="modal-checkbox"><input type="checkbox" id="rename-push-new" checked />
      Push the new name to ${escapeHtml(upRemote)} and track it</label>
    <label class="modal-checkbox"><input type="checkbox" id="rename-del-old" checked />
      Then delete <code class="text-mono">${escapeHtml(upstream)}</code> — it affects everyone, and an open pull request from that branch is closed with it</label>
    ` : ''}
  `;

  const delBox = body.querySelector('#rename-del-old');
  const pushBox = body.querySelector('#rename-push-new');
  // Deleting the old remote branch without pushing the new one would throw the work away,
  // so the second option only exists while the first is ticked.
  if (pushBox && delBox) {
    pushBox.onchange = () => {
      delBox.disabled = !pushBox.checked;
      if (!pushBox.checked) delBox.checked = false;
    };
  }

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn-medieval'; cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = () => modal.hide();
  const okBtn = document.createElement('button');
  okBtn.className = 'btn-medieval primary'; okBtn.textContent = 'Rename';
  const submit = async () => {
    const newName = $('#rename-branch-name').value.trim();
    if (!newName) { showToast('Name required', 'error'); return; }
    if (newName === oldName) { modal.hide(); return; }
    const pushNew = !!(pushBox && pushBox.checked);
    const delOld = !!(delBox && delBox.checked && pushNew);
    modal.hide();

    const r = await gs.rawCommand(['branch', '-m', oldName, newName]);
    if (!handleResult(r, `Renamed to ${newName}`)) return;
    await refreshAll();
    if (!published || !pushNew) {
      if (published) showToast(`${newName} still tracks ${upstream} — push will need a new upstream`, 'info', 6000);
      return;
    }

    // Push the new name with -u, which also repoints the upstream away from the old ref.
    const pr = await withLoading(`Pushing ${newName}`,
      () => gs.push({ setUpstream: true, remote: upRemote, branch: newName }));
    if (!handleResult(pr, `Pushed ${upRemote}/${newName} and set it as the upstream`)) {
      // The old remote branch is still the only published copy — leave it alone.
      showToast(`${newName} was renamed locally; ${upstream} is unchanged`, 'error', 7000);
      return;
    }
    if (delOld) {
      const dr = await withLoading(`Deleting ${upstream}`, () => gs.deleteRemoteBranch(upstream));
      handleResult(dr, `Deleted ${upstream} on the remote`);
    }
    await refreshAll();
  };
  okBtn.onclick = submit;
  const input = body.querySelector('#rename-branch-name');
  input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } };
  // The field is pre-filled with the old name; select it so typing replaces it.
  setTimeout(() => input.select(), 60);
  modal.show({ title: 'Rename Branch', body, footer: [cancelBtn, okBtn] });
}

function showResetDialog(hash) {
  const body = document.createElement('div');
  body.innerHTML = `
    <p class="modal-text">Reset the current branch to <code class="text-mono text-red">${escapeHtml(hash.slice(0,7))}</code>.</p>
    <div class="merge-strategies">
      <label class="merge-strategy selected">
        <input type="radio" name="reset-mode" value="mixed" checked />
        <div class="merge-strategy-body">
          <div class="merge-strategy-title">Mixed (default)</div>
          <div class="merge-strategy-desc">Move HEAD to this commit. Keep working tree changes but unstage them. <strong>Safe.</strong></div>
        </div>
      </label>
      <label class="merge-strategy">
        <input type="radio" name="reset-mode" value="soft" />
        <div class="merge-strategy-body">
          <div class="merge-strategy-title">Soft</div>
          <div class="merge-strategy-desc">Move HEAD only. Keep everything staged and in the working tree. <strong>Safest.</strong></div>
        </div>
      </label>
      <label class="merge-strategy">
        <input type="radio" name="reset-mode" value="hard" />
        <div class="merge-strategy-body">
          <div class="merge-strategy-title">Hard ⚠</div>
          <div class="merge-strategy-desc">Move HEAD and <strong>discard all uncommitted changes and staged files</strong>. Cannot be undone.</div>
        </div>
      </label>
    </div>
  `;
  // Radio selection visuals
  body.querySelectorAll('.merge-strategy').forEach(card => {
    card.onclick = (e) => {
      const radio = card.querySelector('input[type="radio"]');
      if (radio) radio.checked = true;
      body.querySelectorAll('.merge-strategy').forEach(c => c.classList.remove('selected'));
      card.classList.add('selected');
    };
  });

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn-medieval'; cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = () => modal.hide();
  const okBtn = document.createElement('button');
  okBtn.className = 'btn-medieval danger'; okBtn.textContent = 'Reset';
  okBtn.onclick = async () => {
    const mode = body.querySelector('input[name="reset-mode"]:checked').value;
    modal.hide();
    if (mode === 'hard') {
      const sure = await modal.confirm({
        title: 'Confirm Hard Reset',
        message: 'This will permanently discard uncommitted changes. Continue?',
        danger: true, confirmText: 'Yes, reset hard'
      });
      if (!sure) return;
    }
    const r = await withLoading('Resetting', () => gs.reset({ hash, mode }));
    if (handleResult(r, `Reset (${mode}) complete`)) await refreshAll();
  };
  modal.show({ title: 'Reset Current Branch', body, footer: [cancelBtn, okBtn] });
}

// ============================================
// BRANCH DROP — drag a branch pill onto a commit row
// ============================================
async function handleBranchDrop(branch, targetHash) {
  // Confirm — if it's the current branch, this triggers a reset-hard via moveBranch
  const isCurrent = state.branches.local && state.branches.local.current === branch;
  const message = isCurrent
    ? `Move the CURRENT branch "${branch}" to commit ${targetHash.slice(0,7)}? This performs a hard reset and discards uncommitted changes.`
    : `Move branch "${branch}" to commit ${targetHash.slice(0,7)}? (Uses git branch -f)`;
  const confirmed = await modal.confirm({
    title: isCurrent ? 'Move Current Branch (Hard Reset)' : 'Move Branch',
    message,
    danger: isCurrent,
    confirmText: 'Move'
  });
  if (!confirmed) return;
  const r = await withLoading('Moving branch', () => gs.moveBranch({ branch, hash: targetHash }));
  if (handleResult(r, `Moved ${branch}`)) await refreshAll();
}

// ============================================
// CHERRY-PICK DROP — drag a commit dot onto another commit to replay it there
// ============================================
// Cherry-pick replays the SOURCE commit's changes as a NEW commit on top of a branch tip.
// The DESTINATION is the dropped-on commit, which must carry at least one LOCAL branch (that
// branch is what the new commit lands on, and it's checked out first if it isn't current).
// If several local branches sit on the destination, the user picks which one.
async function handleCherryPickDrop(sourceHash, targetHash) {
  const commits = (state.graph && state.graph.commits) || [];
  const source = commits.find(c => c.hash === sourceHash);
  const target = commits.find(c => c.hash === targetHash);
  if (!source || !target) return;
  const locals = (target.refs || []).filter(r => r.type === 'local').map(r => r.name);
  if (!locals.length) {
    showToast('Drop onto a commit that has a local branch — that’s where the cherry-pick lands.', 'error', 6000);
    return;
  }
  const srcShort = sourceHash.slice(0, 7);
  const srcMsg = (source.message || '').length > 60 ? source.message.slice(0, 60) + '…' : (source.message || '');
  if (locals.length === 1) {
    const current = (state.branches.local && state.branches.local.current) || '';
    const note = locals[0] === current ? '' : ` "${locals[0]}" will be checked out first.`;
    const confirmed = await modal.confirm({
      title: 'Cherry-pick Commit',
      message: `Replay ${srcShort}${srcMsg ? ` "${srcMsg}"` : ''} as a new commit on branch "${locals[0]}".${note}`,
      confirmText: 'Cherry-pick'
    });
    if (!confirmed) return;
    await runCherryPickOnto(sourceHash, locals[0]);
  } else {
    showCherryPickBranchDialog(sourceHash, srcShort, srcMsg, locals);
  }
}

// Destination commit carries several local branches — let the user choose which one the
// cherry-picked commit lands on (the chosen branch is checked out if it isn't current).
function showCherryPickBranchDialog(sourceHash, srcShort, srcMsg, locals) {
  const current = (state.branches.local && state.branches.local.current) || '';
  const body = document.createElement('div');
  const rows = locals.map((b, i) => `
    <label class="cp-branch-row">
      <input type="radio" name="cp-branch" value="${escapeHtml(b)}" ${i === 0 ? 'checked' : ''} />
      <span class="ref-pill local${b === current ? ' head' : ''}" style="cursor:default">${escapeHtml(b)}</span>
      <span class="text-muted" style="font-size:11px">${b === current ? 'current' : 'will be checked out'}</span>
    </label>`).join('');
  body.innerHTML = `
    <p class="modal-text">Replay <code class="text-mono text-red">${escapeHtml(srcShort)}</code>${srcMsg ? ` "${escapeHtml(srcMsg)}"` : ''} as a new commit on a branch.</p>
    <p class="modal-text text-muted" style="font-size:12px">The target commit has several local branches — choose which one the cherry-pick should land on:</p>
    <div class="cp-branch-list">${rows}</div>`;
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn-medieval'; cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = () => modal.hide();
  const okBtn = document.createElement('button');
  okBtn.className = 'btn-medieval primary'; okBtn.textContent = 'Cherry-pick';
  okBtn.onclick = async () => {
    const sel = body.querySelector('input[name="cp-branch"]:checked');
    if (!sel) { showToast('Select a branch', 'error'); return; }
    modal.hide();
    await runCherryPickOnto(sourceHash, sel.value);
  };
  modal.show({ title: 'Cherry-pick onto Branch', body, footer: [cancelBtn, okBtn] });
}

// Check out `destBranch` (if not already current), then cherry-pick `sourceHash` onto it.
// Always refreshes afterwards so a conflicting cherry-pick surfaces the conflict resolver.
async function runCherryPickOnto(sourceHash, destBranch) {
  const current = (state.branches.local && state.branches.local.current) || '';
  if (destBranch !== current) {
    const co = await withLoading(`Checking out ${destBranch}`, () => gs.checkoutSafe({ branch: destBranch }));
    if (!co.ok) { showToast('Checkout failed: ' + co.error, 'error', 6000); return; }
    if (!(co.data && co.data.switched)) {
      showToast(`Couldn’t switch to ${destBranch} — commit or stash your changes first.`, 'error', 6000);
      return;
    }
  }
  const r = await withLoading('Cherry-picking', () => gs.cherryPick(sourceHash));
  if (r.ok) showToast(`Cherry-picked ${sourceHash.slice(0, 7)} onto ${destBranch}`, 'success');
  else showToast('Cherry-pick: ' + r.error, 'error', 7000);
  await refreshAll();
}

// ============================================
// PARTIAL CHERRY-PICK — take a commit, leave a file behind
// ============================================
// The case this exists for: a colleague's commit carries the work you want *and* a file
// that should never have been pushed. The commit is already on the remote, so it cannot be
// edited — the only way to take one without the other is a new commit on your branch
// holding just the files you keep. Ticked means included; the dialog is the exclude list.
// The whole operation is refused rather than half-done (see repo:cherryPickPaths), so a
// selection that conflicts leaves the repository untouched.
//
// The dialog's second mode goes the other way: when the commit is on the current branch,
// "Replace it in history" swaps it for one without the unticked files and replays what
// followed (repo:rewriteCommitPaths). That mode is offered or refused by rewritePlan in
// main, and the dialog only draws its answer.

// git's name-status letters, mapped onto the status classes the file lists already style.
const PICK_STATUS_CLASS = { A: 'added', M: 'modified', D: 'deleted', T: 'modified', R: 'renamed', C: 'renamed' };

async function openPartialCherryPick(hash, preselected) {
  if (!hash) return;
  // Always ask main for the file list rather than reading the preview's: a large commit's
  // diff is truncated before it is rendered, and a file that was cut off the bottom must
  // still be excludable — it is exactly the file nobody looked at.
  const [r, rw] = await withLoading('Reading commit',
    () => Promise.all([gs.commitPathList(hash), gs.rewritePreview(hash)]));
  if (!r.ok) { showToast(r.error || 'Could not read that commit', 'error', 6000); return; }
  const data = r.data || {};
  const files = data.files || [];
  if (!files.length) { showToast('That commit changes no files.', 'error'); return; }
  // Whether the commit can be replaced in place is a separate question; failing to answer
  // it only disables that mode.
  const rewrite = rw.ok ? (rw.data || {}) : { canRewrite: false, reason: rw.error || 'Could not inspect the branch.' };
  showPartialCherryPickDialog(hash, data, files, preselected, rewrite);
}

function showPartialCherryPickDialog(hash, meta, files, preselected, rewrite) {
  rewrite = rewrite || { canRewrite: false, reason: '' };
  // A selection carried in from the commit preview means "these ones"; no selection means
  // the whole commit, which the user then narrows by unticking.
  const pre = (preselected && preselected.length) ? new Set(preselected) : null;
  const current = (state.branches.local && state.branches.local.current) || 'HEAD';
  const short = meta.short || hash.slice(0, 7);

  const body = document.createElement('div');
  body.className = 'cpick';
  const later = rewrite.descendants || 0;
  const others = rewrite.otherBranches || [];
  body.innerHTML = `
    <p class="modal-text"><code class="text-mono text-red">${escapeHtml(short)}</code>
      ${meta.subject ? escapeHtml(meta.subject) : ''}${meta.author ? ` <span class="text-muted">— ${escapeHtml(meta.author)}</span>` : ''}</p>
    <div class="cpick-modes">
      <label class="cpick-mode"><input type="radio" name="cpick-mode" value="pick" checked />
        <span><strong>New commit</strong> on <code class="text-mono">${escapeHtml(current)}</code> with the ticked files —
          ${escapeHtml(short)} itself is never changed, so this is safe on work that is already pushed.</span></label>
      <label class="cpick-mode${rewrite.canRewrite ? '' : ' disabled'}"><input type="radio" name="cpick-mode" value="rewrite"${rewrite.canRewrite ? '' : ' disabled'} />
        <span><strong>Replace it in history</strong> — ${escapeHtml(short)} becomes a commit that never carried the unticked files${
          rewrite.canRewrite ? `, and ${later === 1 ? 'the 1 commit' : `the ${later} commits`} after it on ${escapeHtml(rewrite.branch || current)} ${later === 1 ? 'is' : 'are'} replayed on top.` : '.'}
          ${rewrite.canRewrite ? '' : `<span class="cpick-why">${escapeHtml(rewrite.reason || '')}</span>`}</span></label>
    </div>
    <input type="search" class="modal-input cpick-filter" placeholder="Filter files…" />
    <div class="cpick-list">${files.map((f, i) =>
      `<label class="cpick-row" data-cpick="${i}">` +
        `<input type="checkbox" class="cpick-check" data-cpick-check="${i}"${(!pre || pre.has(f.path)) ? ' checked' : ''} />` +
        `<span class="cfile-status ${PICK_STATUS_CLASS[(f.status || 'M')[0]] || 'modified'}">${escapeHtml((f.status || 'M')[0])}</span>` +
        `<span class="cpick-path" title="${escapeHtml(f.path)}">${escapeHtml(f.path)}</span>` +
      `</label>`).join('')}</div>
    <div class="cpick-bar">
      <button type="button" class="cpick-mini cpick-all">All</button>
      <button type="button" class="cpick-mini cpick-none">None</button>
      <span class="cpick-count" aria-live="polite"></span>
    </div>
    <div class="modal-field"><label>Commit message</label><textarea class="modal-input cpick-msg" rows="4"></textarea></div>
    <label class="modal-checkbox cpick-pick-only"><input type="checkbox" class="cpick-commit" checked />
      Commit now — untick to leave the changes staged and commit them yourself</label>
    <div class="cpick-rewrite-only" hidden>
      <p class="cpick-warn">This rewrites the history of <strong>${escapeHtml(rewrite.branch || current)}</strong>. Every commit from
        ${escapeHtml(short)} onward gets a new hash, and the unticked files disappear from your working tree too${
        rewrite.onUpstream ? `. Anyone who already pulled ${escapeHtml(rewrite.upstream || '')} will need to reset onto the new history.` : '.'}${
        others.length ? ` The original stays on ${others.slice(0, 3).map(b => escapeHtml(b)).join(', ')}${others.length > 3 ? ` and ${others.length - 3} more` : ''}, which ${others.length === 1 ? 'is' : 'are'} not rewritten.` : ''}</p>
      <label class="modal-checkbox${rewrite.canPush ? '' : ' disabled'}"><input type="checkbox" class="cpick-push"${rewrite.canPush ? ' checked' : ' disabled'} />
        Force-push to ${escapeHtml(rewrite.upstream || 'the remote')} afterwards (with lease), so the remote loses the original too</label>
      ${rewrite.canPush ? '' : `<p class="cpick-why">${escapeHtml(rewrite.pushReason || '')}</p>`}
      <label class="modal-checkbox"><input type="checkbox" class="cpick-backup" checked />
        Keep a backup branch of the current tip (gitgood-backup/…) — the original stays
        visible in the graph beside its replacement until you delete it</label>
    </div>
  `;

  // Set by property, not markup: a message full of quotes and newlines has no business
  // going through HTML.
  const msgBox = body.querySelector('.cpick-msg');
  msgBox.value = (meta.body || meta.subject || '').replace(/\s+$/, '');

  const checks = () => Array.from(body.querySelectorAll('.cpick-check'));
  const checkedPaths = () => checks().filter(c => c.checked)
    .map(c => files[parseInt(c.dataset.cpickCheck, 10)]).filter(Boolean).map(f => f.path);

  const countEl = body.querySelector('.cpick-count');
  const okBtn = document.createElement('button');
  const mode = () => (body.querySelector('input[name="cpick-mode"]:checked') || {}).value || 'pick';
  const sync = () => {
    const n = checkedPaths().length;
    const out = files.length - n;
    const replacing = mode() === 'rewrite';
    countEl.textContent = `${n} of ${files.length} ${replacing ? 'kept' : 'included'}` + (out ? ` · ${out} ${replacing ? 'removed from history' : 'left behind'}` : '');
    body.querySelectorAll('.cpick-row').forEach(row => {
      const cb = row.querySelector('.cpick-check');
      row.classList.toggle('excluded', !(cb && cb.checked));
    });
    body.querySelector('.cpick-pick-only').hidden = replacing;
    body.querySelector('.cpick-rewrite-only').hidden = !replacing;
    // Replacing with nothing left out would rewrite the branch for no change at all.
    okBtn.disabled = n === 0 || (replacing && out === 0);
    okBtn.className = replacing ? 'btn-medieval danger' : 'btn-medieval primary';
    okBtn.textContent = replacing ? 'Rewrite History'
      : (n === 1 ? 'Pick 1 File' : `Pick ${n} Files`);
  };

  body.addEventListener('change', (e) => {
    if (e.target.closest('.cpick-check') || e.target.name === 'cpick-mode') sync();
  });
  body.querySelector('.cpick-all').onclick = () => { checks().forEach(c => { if (!c.closest('.cpick-row').hidden) c.checked = true; }); sync(); };
  body.querySelector('.cpick-none').onclick = () => { checks().forEach(c => { if (!c.closest('.cpick-row').hidden) c.checked = false; }); sync(); };

  // The filter hides rows; All/None deliberately act on what is visible, so narrowing to
  // "Library/" and pressing None is how a hundred unwanted files get excluded at once.
  const filter = body.querySelector('.cpick-filter');
  filter.oninput = () => {
    const terms = filter.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    body.querySelectorAll('.cpick-row').forEach(row => {
      const f = files[parseInt(row.dataset.cpick, 10)] || {};
      const p = (f.path || '').toLowerCase();
      row.hidden = terms.length > 0 && !terms.every(t => p.includes(t));
    });
  };

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn-medieval'; cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = () => modal.hide();

  okBtn.onclick = async () => {
    const paths = checkedPaths();
    if (!paths.length) return;
    const message = msgBox.value;
    if (mode() === 'rewrite') {
      const push = !!body.querySelector('.cpick-push').checked;
      const backup = !!body.querySelector('.cpick-backup').checked;
      modal.hide();
      const sign = typeof commitSignChoice === 'function' ? commitSignChoice() : undefined;
      await runRewriteCommitPaths({ hash, paths, message, sign, push, backup });
      return;
    }
    const doCommit = !!body.querySelector('.cpick-commit').checked;
    modal.hide();
    // The commit box's tick is the truth about signing, the same as an ordinary commit.
    const sign = (doCommit && typeof commitSignChoice === 'function') ? commitSignChoice() : undefined;
    const r = await withLoading(doCommit ? 'Cherry-picking files' : 'Staging files',
      () => gs.cherryPickPaths({ hash, paths, message, commit: doCommit, sign }));
    await refreshAll();
    if (!r.ok) { showToast(r.error || 'Cherry-pick failed', 'error', 12000); return; }
    const d = r.data || {};
    const left = d.excluded ? `, ${d.excluded} left behind` : '';
    showToast(d.committed
      ? `Picked ${d.files} file${d.files === 1 ? '' : 's'}${left} into ${String(d.hash || '').slice(0, 7)}`
      : `Staged ${d.files} file${d.files === 1 ? '' : 's'}${left} — review, then commit`,
      'success', 6000);
  };

  sync();
  modal.show({ title: 'Cherry-pick Files', body, footer: [cancelBtn, okBtn] });
}

// The "Replace it in history" half of the dialog (repo:rewriteCommitPaths). Three outcomes:
// done, done locally but the remote refused, or paused on a conflict because a later
// commit touched a file that was taken out — the last is an ordinary rebase from there.
async function runRewriteCommitPaths(opts) {
  const r = await withLoading(opts.push ? 'Rewriting history and pushing' : 'Rewriting history',
    () => gs.rewriteCommitPaths(opts));
  await refreshAll();
  if (!r.ok) { showToast(r.error || 'Could not rewrite the commit', 'error', 12000); return; }
  const d = r.data || {};
  const backup = d.backupRef ? ` Backup: ${d.backupRef}.` : '';
  if (d.conflicted) {
    showToast('A later commit also changed a removed file, so the replay paused on a conflict. Resolve it, then Continue.'
      + (d.pushSkipped ? ' Nothing was pushed — force-push once the rebase is finished.' : '') + backup, 'info', 12000);
    if (typeof openConflictResolver === 'function') openConflictResolver();
    return;
  }
  const n = d.excluded || 0;
  const what = `Replaced ${String(opts.hash).slice(0, 7)} with ${String(d.replacement || '').slice(0, 7)} — ${n} file${n === 1 ? '' : 's'} removed from history`;
  if (opts.push && !d.pushed) {
    showToast(`${what}, but the push failed: ${d.pushError || 'unknown error'}.${backup}`, 'error', 15000);
    return;
  }
  showToast(`${what}${d.pushed ? `, and ${d.upstream} was force-pushed` : ''}.${backup}`, 'success', 9000);
}

// ============================================
// SMART MERGE MODAL
// ============================================

// The "contested files" table: every file both sides changed since the merge base, with what
// git's line merge will do (from `merge-tree`, run in memory by repo:mergePreview) and, for
// Unity assets git cannot merge, what the object-level merge would make of it.
// → { html, smartRelevant } — smartRelevant: a Unity asset is among git's conflicts (or git
// is too old to say), so the smart-merge option is worth offering.
function mergeContestedHtml(analysis) {
  if (!analysis) return { html: '', smartRelevant: false };
  if (analysis.error) {
    return { html: `<p class="merge-contested-summary">Could not analyse contested files: ${escapeHtml(analysis.error)}</p>`, smartRelevant: false };
  }
  const files = analysis.files || [];
  if (!files.length) {
    return { html: `<p class="merge-contested-summary">✓ No file was changed on both sides — nothing can conflict.</p>`, smartRelevant: false };
  }

  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const where = (c) => [c.object, c.type, c.property].filter(Boolean).join(' › ') || 'an object';
  const verdict = (f) => {
    if (f.gitConflict === false) return ['ok', '✓ Git merges it line by line — the changes do not overlap'];
    if (f.kind === 'unity') {
      const s = f.smart || {};
      const st = s.stats || {};
      const parts = [];
      if (st.fromTheirs) parts.push(`${st.fromTheirs} from them`);
      if (st.fromOurs) parts.push(`${st.fromOurs} from you`);
      if (st.merged) parts.push(`${st.merged} merged property by property`);
      const objs = parts.length ? ` (objects: ${parts.join(', ')})` : '';
      switch (s.status) {
        case 'clean': return ['smart', `⚜ Smart merge resolves it${objs}${f.lfs ? ' — git alone would conflict on the LFS pointer' : ''}`];
        case 'conflict': return ['warn', `⚔ ${s.conflictCount || 0} ${s.conflictCount === 1 ? 'property' : 'properties'} changed on both sides; smart merge settles the rest${objs}`];
        case 'lfsMissing': return ['', 'LFS content not downloaded yet — smart merge will fetch it while merging, then decide'];
        case 'binary': return ['warn', 'Saved with Binary serialization — set Asset Serialization to Force Text to merge it; you will pick one side'];
        case 'tooLarge': return ['warn', 'Too large to merge in memory — you will pick one side'];
        case 'encoding': return ['warn', 'Not valid UTF-8 — left to git'];
        case 'deleted': return ['warn', 'Deleted on one side and changed on the other — you will choose keep or delete'];
        case 'unsupported': return ['warn', 'Not readable as Unity YAML — left to git'];
        case 'skipped': return ['', 'Not analysed (preview limit reached) — smart merge still runs on it'];
        case 'error': return ['warn', `Could not analyse: ${s.error || 'unknown error'}`];
        default: return ['', f.gitConflict ? 'Git will conflict' : 'Changed on both sides'];
      }
    }
    if (f.kind === 'binary') {
      return ['warn', f.gitConflict === null ? 'Binary changed on both sides — if they differ, you will pick one version' : 'Binary changed on both sides — you will pick one version'];
    }
    return f.gitConflict === null ? ['', 'Changed on both sides — git will try a line merge'] : ['warn', '⚔ Conflict — the hunk editor will open'];
  };

  let gitConflicts = 0, smartClean = 0, smartConflict = 0;
  const rows = files.map(f => {
    if (f.gitConflict) gitConflicts++;
    const st = f.smart && f.smart.status;
    if (st === 'clean') smartClean++;
    if (st === 'conflict') smartConflict++;
    const [cls, text] = verdict(f);
    const props = st === 'conflict' && f.smart.conflicts && f.smart.conflicts.length
      ? `<div class="merge-contested-props">${f.smart.conflicts.slice(0, 5).map(c => `• ${escapeHtml(where(c))}${c.kind && c.kind !== 'property' ? ` <span class="text-muted">(${escapeHtml(c.kind === 'added-both' ? 'added on both sides' : 'deleted on one side, changed on the other')})</span>` : ''}`).join('<br>')}${f.smart.conflictCount > 5 ? `<br>…and ${f.smart.conflictCount - 5} more` : ''}</div>`
      : '';
    const tags = [f.kind === 'unity' ? 'Unity' : f.kind === 'binary' ? 'binary' : '', f.lfs ? 'LFS' : '']
      .filter(Boolean).map(t => `<span class="tag">${t}</span>`).join('');
    return `<div class="merge-contested-row">
      <div class="merge-contested-path" title="${escapeHtml(f.path)}">${escapeHtml(f.path)}${tags}</div>
      <div class="merge-contested-verdict ${cls}">${escapeHtml(text)}</div>${props}
    </div>`;
  }).join('');

  const summary = [plural(analysis.total || files.length, 'file') + ' changed on both sides'];
  if (analysis.mergeTree) summary.push(gitConflicts ? `${plural(gitConflicts, "conflict")} for git` : 'git merges them all');
  else summary.push('git too old to predict conflicts (needs 2.38+)');
  if (smartClean) summary.push(`${smartClean} resolved by smart merge`);
  if (smartConflict) summary.push(`${smartConflict} with property conflicts`);

  const smartRelevant = files.some(f => f.kind === 'unity' && f.gitConflict !== false);
  return {
    smartRelevant,
    html: `<label class="branches-label" style="display:block;margin-bottom:6px">⚔ Contested Files</label>
      <p class="merge-contested-summary">${escapeHtml(summary.join(' · '))}${analysis.truncated ? ' · first 300 shown' : ''}</p>
      <div class="merge-contested">${rows}</div>`,
  };
}

async function showSmartMergeDialog(branch) {
  if (!branch) return;
  // Fetch a preview from main
  const previewResult = await withLoading(`Analyzing merge of ${branch}`, () => gs.mergePreview(branch));
  if (!previewResult.ok) {
    showToast('Preview failed: ' + previewResult.error, 'error', 6000);
    return;
  }
  const preview = previewResult.data;
  const current = (state.branches.local && state.branches.local.current) || 'current branch';
  const contested = mergeContestedHtml(preview.analysis);

  const incomingHtml = (preview.incoming || []).slice(0, 30).map(c => `
    <div class="merge-incoming-row">
      <span class="text-red text-mono">${escapeHtml(c.hash || '')}</span>
      <span>${escapeHtml(c.message || '')}</span>
      <span class="text-muted text-mono">${escapeHtml(c.author || '')}</span>
    </div>
  `).join('');

  const body = document.createElement('div');
  body.innerHTML = `
    <p class="modal-text">Merge <strong class="text-red">${escapeHtml(branch)}</strong> into <strong>${escapeHtml(current)}</strong></p>

    <div class="merge-preview">
      <div class="merge-preview-row">
        <span>Incoming commits</span>
        <strong>${preview.behind || 0}</strong>
      </div>
      <div class="merge-preview-row">
        <span>Local-only commits</span>
        <strong>${preview.ahead || 0}</strong>
      </div>
      <div class="merge-preview-row">
        <span>Fast-forward possible</span>
        ${preview.canFastForward
          ? '<span class="merge-preview-ok">✓ Yes</span>'
          : '<span class="merge-preview-warn">✗ Diverged — merge commit needed</span>'}
      </div>
    </div>

    ${(preview.incoming && preview.incoming.length)
      ? `<label class="branches-label" style="display:block;margin-bottom:6px">⚒ Incoming Commits</label>
         <div class="merge-incoming">${incomingHtml}${preview.incoming.length > 30 ? `<div class="merge-incoming-row text-muted" style="grid-template-columns:1fr"><span>…and ${(preview.behind || 0) - 30} more</span></div>` : ''}</div>`
      : ''}

    ${contested.html}

    <label class="branches-label" style="display:block;margin-bottom:6px">⚜ Strategy</label>
    <div class="merge-strategies" id="merge-strategy-cards">
      <label class="merge-strategy${!preview.canFastForward ? ' disabled' : ''}">
        <input type="radio" name="merge-strategy" value="ff-only" ${!preview.canFastForward ? 'disabled' : ''} />
        <div class="merge-strategy-body">
          <div class="merge-strategy-title">Fast-forward (clean)</div>
          <div class="merge-strategy-desc">Just move the current branch pointer forward — no merge happens, so no conflicts can ever appear. ${preview.canFastForward ? 'Available because branches have not diverged.' : 'Not available — branches have diverged.'}</div>
        </div>
      </label>
      <label class="merge-strategy selected">
        <input type="radio" name="merge-strategy" value="auto" checked />
        <div class="merge-strategy-body">
          <div class="merge-strategy-title">Default (auto, recommended)</div>
          <div class="merge-strategy-desc">Fast-forward when possible, otherwise create a merge commit. Conflicts surface here if histories disagree.</div>
        </div>
      </label>
      <label class="merge-strategy">
        <input type="radio" name="merge-strategy" value="no-ff" />
        <div class="merge-strategy-body">
          <div class="merge-strategy-title">Always create merge commit</div>
          <div class="merge-strategy-desc">Force a merge commit even when fast-forward is possible. Preserves branch history visually.</div>
        </div>
      </label>
      <label class="merge-strategy">
        <input type="radio" name="merge-strategy" value="squash" />
        <div class="merge-strategy-body">
          <div class="merge-strategy-title">Squash</div>
          <div class="merge-strategy-desc">Combine all incoming commits into a single new commit on the current branch.</div>
        </div>
      </label>
    </div>

    ${contested.smartRelevant ? `
    <label class="merge-smart-toggle">
      <input type="checkbox" id="merge-smart-unity" checked />
      <div class="merge-strategy-body">
        <div class="merge-strategy-title">⚜ Smart-merge Unity scenes &amp; prefabs</div>
        <div class="merge-strategy-desc">After git merges, conflicted Unity YAML assets (LFS-tracked ones too) are merged again object by object and property by property, so edits to different objects or properties all survive. Files that merge fully are staged; a file with real conflicts keeps markers only around the disputed properties.</div>
      </div>
    </label>` : ''}

    <div class="modal-field" id="merge-msg-field" style="display:none">
      <label>Merge Commit Message</label>
      <input class="modal-input" id="merge-msg" placeholder="${escapeHtml(`Merge branch '${branch}' into ${current}`)}" />
    </div>
  `;

  // Radio interaction — toggle visual selection and show/hide message field
  const cards = body.querySelectorAll('.merge-strategy');
  const msgField = body.querySelector('#merge-msg-field');
  function syncSelectionUI() {
    const sel = body.querySelector('input[name="merge-strategy"]:checked');
    const val = sel ? sel.value : 'auto';
    cards.forEach(c => {
      const r = c.querySelector('input[type="radio"]');
      c.classList.toggle('selected', r && r.checked);
    });
    msgField.style.display = (val === 'no-ff' || val === 'squash') ? 'block' : 'none';
  }
  cards.forEach(card => {
    card.onclick = (e) => {
      const radio = card.querySelector('input[type="radio"]');
      if (radio && !radio.disabled) {
        radio.checked = true;
        syncSelectionUI();
      }
    };
  });
  syncSelectionUI();

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn-medieval'; cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = () => modal.hide();
  const okBtn = document.createElement('button');
  okBtn.className = 'btn-medieval primary'; okBtn.innerHTML = '<span class="btn-icon">⚒</span> Merge';
  okBtn.onclick = async () => {
    const strategy = body.querySelector('input[name="merge-strategy"]:checked').value;
    const messageInput = body.querySelector('#merge-msg');
    const message = (messageInput && messageInput.value.trim()) || undefined;
    const smartBox = body.querySelector('#merge-smart-unity');
    modal.hide();
    await runMerge(branch, strategy, message, { smartUnity: !!(smartBox && smartBox.checked) });
  };
  modal.show({ title: 'Smart Merge', body, footer: [cancelBtn, okBtn] });
}

// A conflict occurred — take the user straight into resolution. Switches to the Changes
// tab (which shows the conflict banner + per-file resolve controls, including modify/
// delete handling) and opens the 3-way resolver on the first text conflict if present.
function openMergeResolution(branch) {
  const conflicts = (state.conflicts && state.conflicts.files) || [];
  // Make sure the Changes tab is visible so the conflict section + banner are in view.
  const tab = document.querySelector('.tab[data-tab="changes"]');
  if (tab) tab.click();

  const firstText = conflicts.find(f => {
    const c = /U/.test(f.indexStatus || '') || /U/.test(f.workingDir || '');
    return c && !f.isBinary && !f.deletedInOurs && !f.deletedInTheirs;
  });
  if (firstText) {
    // Open the 3-way resolver on the first editable conflict.
    setTimeout(() => openConflictResolver(firstText.path), 60);
  } else if (conflicts.length) {
    // Only non-text conflicts (modify/delete, binary). The Changes-tab conflict section
    // shows Keep/Delete/Use-ours/Use-theirs controls for these.
    showToast(`Merge produced ${conflicts.length} conflict(s) needing a choice — resolve them in the Changes tab.`, 'info', 7000);
  } else {
    showToast('Merge conflict detected — see the Changes tab.', 'info', 6000);
  }
}

// Run a merge, handling (a) genuine conflicts → resolver, and (b) a dirty working tree
// that blocks the merge (uncommitted or untracked changes) → offer to stash & retry.
async function runMerge(branch, strategy, message, opts = {}) {
  // The branch being merged may have uncommitted work that the app auto-stashed when you
  // last left it. Git merges only COMMITTED history, so that stashed work will NOT be
  // included — warn instead of silently producing an "Already up to date" no-op.
  try {
    const bare = String(branch).replace(/^[^/]+\//, ''); // strip remote prefix if any
    let asr = await gs.stashFindByPrefix(autoStashMarkerFor(branch));
    let hidden = (asr.ok && asr.data) ? asr.data : [];
    if (!hidden.length && bare !== branch) {
      asr = await gs.stashFindByPrefix(autoStashMarkerFor(bare));
      hidden = (asr.ok && asr.data) ? asr.data : [];
    }
    if (hidden.length) {
      const proceed = await new Promise((resolve) => {
        const cancel = document.createElement('button');
        cancel.className = 'btn-medieval'; cancel.textContent = 'Cancel';
        cancel.onclick = () => { modal.hide(); resolve(false); };
        const go = document.createElement('button');
        go.className = 'btn-medieval primary'; go.textContent = 'Merge Committed Work Anyway';
        go.onclick = () => { modal.hide(); resolve(true); };
        modal.show({
          title: 'Branch Has Uncommitted Work',
          body: `<p class="modal-text"><strong>${escapeHtml(branch)}</strong> has uncommitted changes that were auto-stashed when you switched away from it.</p>
                 <p class="modal-text text-muted" style="font-size:12px;margin-top:8px">A merge only includes <strong>committed</strong> history — those stashed changes won't be merged in. To merge that work, first switch to <strong>${escapeHtml(branch)}</strong>, restore its stash, commit, then merge. Continue merging only what's committed?</p>`,
          footer: [cancel, go]
        });
      });
      if (!proceed) return;
    }
  } catch (e) { /* non-fatal — proceed with the merge */ }

  const smartUnity = !!opts.smartUnity;
  const r = await withLoading(smartUnity ? `Merging ${branch} (smart Unity merge)` : `Merging ${branch}`,
    () => gs.merge({ branch, strategy, message, smartUnity }));
  if (r.ok) {
    const smart = r.data && r.data.smart;
    const n = smart && smart.resolved ? smart.resolved.length : 0;
    showToast(n ? `Merged ${branch} — smart merge resolved ${n} Unity file${n === 1 ? '' : 's'} that git could not` : `Merged ${branch}`, 'success', n ? 8000 : undefined);
    await refreshAll();
    return;
  }

  const err = r.error || '';

  // Genuine merge conflict → open the resolver immediately.
  if (/conflict/i.test(err) || /CONFLICT/.test(err)) {
    await refreshAll();
    // repo:merge reports what the smart merge already settled inside the conflict message.
    const settled = /Smart merge resolved (\d+) Unity file/.exec(err);
    if (settled) showToast(`Smart merge resolved ${settled[1]} Unity file(s); the rest need you.`, 'info', 8000);
    openMergeResolution(branch);
    return;
  }

  // Fast-forward-only was requested but the branches have diverged, so git refuses. This
  // is correct git behavior — but ff-only can never produce a conflict either, so the user
  // probably wanted a real merge. Offer to retry with a strategy that actually merges.
  const ffNotPossible = /Not possible to fast-forward|fast-forward.*not possible|Diverging branches can't be fast-forwarded|Already up to date|can't be fast-forwarded/i.test(err) ||
    (strategy === 'ff-only' && /aborting|refusing/i.test(err));
  if (strategy === 'ff-only' && ffNotPossible) {
    const cancel = document.createElement('button');
    cancel.className = 'btn-medieval'; cancel.textContent = 'Cancel';
    cancel.onclick = () => modal.hide();
    const auto = document.createElement('button');
    auto.className = 'btn-medieval'; auto.textContent = 'Use Default (auto)';
    auto.onclick = async () => { modal.hide(); await runMerge(branch, 'auto', message, opts); };
    const noff = document.createElement('button');
    noff.className = 'btn-medieval primary'; noff.innerHTML = '<span class="btn-icon">⚒</span> Create Merge Commit';
    noff.onclick = async () => { modal.hide(); await runMerge(branch, 'no-ff', message || `Merge ${branch}`, opts); };
    modal.show({
      title: 'Fast-forward Not Possible',
      body: `<p class="modal-text">Your branch and <strong>${escapeHtml(branch)}</strong> have diverged — both have new commits — so git can't fast-forward.</p>
             <p class="modal-text text-muted" style="font-size:12px;margin-top:8px">Fast-forward only moves the branch pointer; it can never merge or produce conflicts. To combine the histories (and surface any conflicts), use a real merge strategy.</p>`,
      footer: [cancel, auto, noff]
    });
    return;
  }

  // Git refused to start the merge because the working tree has uncommitted or untracked
  // changes that the merge would overwrite. Show the relevant files in a scrollable,
  // multi-select list and let the user commit or stash the selected ones, then retry.
  const dirtyBlocked = /local changes to the following files would be overwritten|untracked working tree files would be overwritten|commit your changes or stash|Please commit your changes|cannot merge.*uncommitted|overwritten by merge/i.test(err);
  if (dirtyBlocked) {
    // Parse the exact blocking files from git's message (tab-indented lines).
    const blocking = err.split('\n').map(l => l.trim()).filter(l =>
      l && !/would be overwritten|please|aborting|commit your changes|move or remove|error:|^merge|^updating/i.test(l));
    await showPreMergeFilesDialog(branch, strategy, message, blocking, opts);
    return;
  }

  // Any other error.
  showToast(err, 'error', 8000);
}

// Pre-merge dialog: lists the uncommitted files that block the merge, with a scrollable
// multi-select list (+ select-all). The user commits or stashes the SELECTED files, then
// the merge is retried automatically. If unhandled blocking files remain, it reappears.
async function showPreMergeFilesDialog(branch, strategy, message, blockingFiles, opts = {}) {
  // Build the candidate file list. Prefer git's reported blocking files; fall back to the
  // full set of working-tree changes from status.
  let files = (blockingFiles || []).filter(Boolean);
  const st = await gs.status();
  const allDirty = (st.ok && st.data && st.data.files) ? st.data.files.map(f => f.path) : [];
  if (!files.length) files = allDirty;
  files = [...new Set(files)];
  if (!files.length) { showToast('No uncommitted changes detected.', 'info'); return; }

  // Map a path → status letter for the chip.
  const statusByPath = {};
  if (st.ok && st.data && st.data.files) {
    st.data.files.forEach(f => { statusByPath[f.path] = (f.index && f.index.trim()) || (f.working_dir && f.working_dir.trim()) || f.status || 'M'; });
  }
  const untrackedSet = new Set((st.ok && st.data && st.data.not_added) ? st.data.not_added : []);
  const letterFor = (p) => untrackedSet.has(p) ? 'U' : (statusByPath[p] || 'M');

  const body = document.createElement('div');
  body.innerHTML = `
    <p class="modal-text">Git won't merge <strong>${escapeHtml(branch)}</strong> yet — these uncommitted changes would be overwritten. Select the files, then <strong>commit</strong> or <strong>stash</strong> them. The merge runs automatically afterwards.</p>
    <div class="premerge-toolbar">
      <label class="premerge-selectall"><input type="checkbox" id="premerge-all" checked /> Select all</label>
      <span class="premerge-count" id="premerge-count"></span>
    </div>
    <ul class="premerge-list" id="premerge-list"></ul>
    <div class="modal-field" id="premerge-msg-wrap" style="margin-top:12px">
      <label>Commit message <span class="text-muted" style="font-weight:400">(only needed for “Commit selected”)</span></label>
      <textarea id="premerge-msg" rows="2" style="width:100%;font-family:var(--font-mono);font-size:13px;resize:vertical" placeholder="Changes before merging ${escapeHtml(branch)}"></textarea>
    </div>
  `;

  const listEl = body.querySelector('#premerge-list');
  files.forEach(path => {
    const li = document.createElement('li');
    li.className = 'premerge-item';
    li.innerHTML = `
      <label class="premerge-row">
        <input type="checkbox" class="premerge-cb" value="${escapeHtml(path)}" checked />
        <span class="premerge-status s-${letterFor(path)}">${letterFor(path)}</span>
        <span class="premerge-path" title="${escapeHtml(path)}">${escapeHtml(path)}</span>
      </label>`;
    listEl.appendChild(li);
  });

  const allCb = body.querySelector('#premerge-all');
  const countEl = body.querySelector('#premerge-count');
  const cbs = () => Array.from(body.querySelectorAll('.premerge-cb'));
  const selected = () => cbs().filter(c => c.checked).map(c => c.value);
  const updateCount = () => {
    const n = selected().length, total = cbs().length;
    countEl.textContent = `${n} of ${total} selected`;
    allCb.checked = n === total;
    allCb.indeterminate = n > 0 && n < total;
  };
  allCb.onclick = () => { cbs().forEach(c => { c.checked = allCb.checked; }); updateCount(); };
  cbs().forEach(c => c.onchange = updateCount);
  updateCount();

  const cancel = document.createElement('button');
  cancel.className = 'btn-medieval'; cancel.textContent = 'Cancel';
  cancel.onclick = () => modal.hide();

  const stashBtn = document.createElement('button');
  stashBtn.className = 'btn-medieval';
  stashBtn.innerHTML = '<span class="btn-icon">⚿</span> Stash selected';
  stashBtn.onclick = async () => {
    const paths = selected();
    if (!paths.length) { showToast('Select at least one file', 'error'); return; }
    modal.hide();
    const sr = await withLoading('Stashing selected', () =>
      gs.stash({ paths, includeUntracked: true, message: `[GitGood] before merging ${branch}` }));
    if (!sr.ok) { showToast('Stash failed: ' + sr.error, 'error', 7000); return; }
    await refreshAll();
    await runMerge(branch, strategy, message, opts);
  };

  const commitBtn = document.createElement('button');
  commitBtn.className = 'btn-medieval primary';
  commitBtn.innerHTML = '<span class="btn-icon">✓</span> Commit selected';
  commitBtn.onclick = async () => {
    const paths = selected();
    if (!paths.length) { showToast('Select at least one file', 'error'); return; }
    const msg = (body.querySelector('#premerge-msg').value || '').trim();
    if (!msg) { showToast('Enter a commit message to commit', 'error'); body.querySelector('#premerge-msg').focus(); return; }
    modal.hide();
    const cr = await withLoading('Committing selected', () => gs.commitPaths({ message: msg, paths }));
    if (!cr.ok) { showToast('Commit failed: ' + cr.error, 'error', 7000); return; }
    await refreshAll();
    await runMerge(branch, strategy, message, opts);
  };

  modal.show({ title: 'Resolve Uncommitted Changes', body, footer: [cancel, stashBtn, commitBtn] });
}

// ============================================
// CUSTOM SELECT DROPDOWN COMPONENT
// ============================================
// Used for the checkout / merge branch pickers in the Branches tab.
// Builds a styled dropdown with a search field, grouped by Local / Remote.
function setupCustomSelect({ triggerId, dropdownId, placeholder, onSelect, getCurrentValue }) {
  const trigger = document.getElementById(triggerId);
  const dropdown = document.getElementById(dropdownId);
  if (!trigger || !dropdown) return null;
  const container = trigger.parentElement;
  let currentSearch = '';
  let currentValue = null;

  function setLabel(value) {
    currentValue = value;
    const span = trigger.querySelector('.cs-text');
    if (!span) return;
    if (value) {
      span.textContent = value;
      span.classList.remove('placeholder');
    } else {
      span.textContent = placeholder || 'Select…';
      span.classList.add('placeholder');
    }
  }

  function close() {
    container.classList.remove('open');
    currentSearch = '';
  }

  function open() {
    // Close any other open dropdowns
    document.querySelectorAll('.custom-select.open').forEach(el => { if (el !== container) el.classList.remove('open'); });
    container.classList.add('open');
    rebuildOptions();
    setTimeout(() => {
      const s = dropdown.querySelector('.cs-search');
      if (s) s.focus();
    }, 50);
  }

  // Builds the dropdown shell once (persistent search input + an empty list
  // container). Re-typing must NOT recreate the <input>, or it loses focus on
  // every keystroke — so oninput only refreshes the list container, not this.
  function rebuildOptions() {
    dropdown.innerHTML = `
      <div class="cs-search-wrap">
        <input type="text" class="cs-search" placeholder="Filter branches…" value="${escapeHtml(currentSearch)}" />
      </div>
      <div class="cs-list"></div>
    `;

    const searchInput = dropdown.querySelector('.cs-search');
    if (searchInput) {
      searchInput.oninput = () => {
        currentSearch = searchInput.value;
        renderList();
      };
      searchInput.onkeydown = (e) => {
        if (e.key === 'Escape') { close(); trigger.focus(); }
      };
    }
    renderList();
  }

  function renderList() {
    const listEl = dropdown.querySelector('.cs-list');
    if (!listEl) return;

    const { local, remotes } = state.branches || {};
    const localAll = (local && local.all) || [];
    const remoteAll = (remotes && remotes.all) || [];
    const currentBranch = (local && local.current) || '';
    const filter = currentSearch.trim().toLowerCase();

    const filteredLocal = localAll.filter(b => !filter || b.toLowerCase().includes(filter));
    const filteredRemote = remoteAll.filter(b => !filter || b.toLowerCase().includes(filter));

    const parts = [];
    if (filteredLocal.length) {
      parts.push(`<div class="cs-group-label">Local</div>`);
      for (const b of filteredLocal) {
        const isCurrent = b === currentBranch;
        const isSelected = currentValue === b;
        const meta = isCurrent ? '<span class="cs-option-meta">current</span>' : '';
        parts.push(`
          <div class="cs-option${isSelected ? ' selected' : ''}${isCurrent ? ' disabled' : ''}" data-value="${escapeHtml(b)}" data-is-current="${isCurrent}">
            <span class="cs-option-icon">⑂</span>
            <span>${escapeHtml(b)}</span>
            ${meta}
          </div>
        `);
      }
    }
    if (filteredRemote.length) {
      parts.push(`<div class="cs-group-label">Remote</div>`);
      for (const b of filteredRemote) {
        const isSelected = currentValue === b;
        parts.push(`
          <div class="cs-option${isSelected ? ' selected' : ''}" data-value="${escapeHtml(b)}">
            <span class="cs-option-icon" style="color:#6b8e23">⟁</span>
            <span>${escapeHtml(b)}</span>
          </div>
        `);
      }
    }
    if (!filteredLocal.length && !filteredRemote.length) {
      parts.push(`<div class="cs-empty">${filter ? 'No matches' : 'No branches'}</div>`);
    }

    listEl.innerHTML = parts.join('');

    listEl.querySelectorAll('.cs-option').forEach(opt => {
      opt.onclick = () => {
        if (opt.classList.contains('disabled')) return;
        const val = opt.dataset.value;
        setLabel(val);
        close();
        if (onSelect) onSelect(val);
      };
    });
  }

  trigger.onclick = (e) => {
    e.stopPropagation();
    if (container.classList.contains('open')) close();
    else open();
  };
  // Close on outside click
  document.addEventListener('click', (e) => {
    if (!container.contains(e.target)) close();
  });

  // Initial label
  setLabel(getCurrentValue ? getCurrentValue() : null);

  return { setLabel, open, close, rebuild: rebuildOptions };
}

// ============================================
// BRANCHES TAB
// ============================================
let checkoutSelectCtl = null;
let mergeSelectCtl = null;

function renderBranchesTab() {
  // Update current banner card
  const card = $('#branches-current-card');
  if (card) {
    const current = (state.branches.local && state.branches.local.current) || '';
    card.textContent = current ? '⑂ ' + current : '— no branch —';
  }

  // Lazy-init the custom selects on first render
  if (!checkoutSelectCtl) {
    checkoutSelectCtl = setupCustomSelect({
      triggerId: 'checkout-trigger',
      dropdownId: 'checkout-dropdown',
      placeholder: 'Select a branch…',
      onSelect: (val) => { state.checkoutTarget = val; }
    });
  } else {
    checkoutSelectCtl.rebuild();
  }
  if (!mergeSelectCtl) {
    mergeSelectCtl = setupCustomSelect({
      triggerId: 'merge-trigger',
      dropdownId: 'merge-dropdown',
      placeholder: 'Select a branch to merge…',
      onSelect: (val) => { state.mergeTarget = val; }
    });
  } else {
    mergeSelectCtl.rebuild();
  }

  // Render the full branches list
  renderBranchesFullList();
}

function renderBranchesFullList() {
  const list = $('#branches-full-list');
  if (!list) return;
  const { local, remotes } = state.branches || {};
  const localAll = (local && local.all) || [];
  const remoteAll = (remotes && remotes.all) || [];
  const currentBranch = (local && local.current) || '';
  const filter = (state.branchesFilter || '').trim().toLowerCase();
  const matches = (b) => !filter || b.toLowerCase().includes(filter);

  const filteredLocal = localAll.filter(matches);
  const filteredRemote = remoteAll.filter(matches);

  const rows = [];

  filteredLocal.forEach(b => {
    const isCurrent = b === currentBranch;
    rows.push(`
      <li class="branch-row${isCurrent ? ' is-current' : ''}" data-branch="${escapeHtml(b)}" data-kind="local">
        <span class="branch-icon">⑂</span>
        <span class="branch-name">${escapeHtml(b)}</span>
        <span class="branch-type-pill">${isCurrent ? 'Current' : 'Local'}</span>
        <span class="branch-actions">
          ${!isCurrent ? `<button class="mini-btn" data-action="checkout">Checkout</button>` : ''}
          ${!isCurrent ? `<button class="mini-btn" data-action="merge">Merge</button>` : ''}
          ${!isCurrent ? `<button class="mini-btn" data-action="delete">Delete</button>` : ''}
        </span>
      </li>
    `);
  });
  filteredRemote.forEach(b => {
    rows.push(`
      <li class="branch-row is-remote" data-branch="${escapeHtml(b)}" data-kind="remote">
        <span class="branch-icon">⟁</span>
        <span class="branch-name">${escapeHtml(b)}</span>
        <span class="branch-type-pill">Remote</span>
        <span class="branch-actions">
          <button class="mini-btn" data-action="checkout-remote">Checkout</button>
          <button class="mini-btn" data-action="merge">Merge</button>
          <button class="mini-btn danger" data-action="delete-remote">Delete</button>
        </span>
      </li>
    `);
  });

  if (!rows.length) {
    list.innerHTML = `<li class="file-empty">${filter ? 'No matches' : 'No branches'}</li>`;
    return;
  }
  list.innerHTML = rows.join('');

  list.querySelectorAll('.branch-row').forEach(row => {
    const branch = row.dataset.branch;
    const kind = row.dataset.kind;
    row.oncontextmenu = (e) => {
      e.preventDefault();
      if (kind === 'local') showRefContextMenu('local', branch, e.pageX, e.pageY);
      else showRefContextMenu('remote', branch, e.pageX, e.pageY);
    };
    row.querySelectorAll('button[data-action]').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const a = btn.dataset.action;
        if (a === 'checkout') checkoutBranch(branch);
        else if (a === 'checkout-remote') {
          const local = branch.replace(/^[^/]+\//, '');
          checkoutRemoteBranch(branch, local);
        }
        else if (a === 'merge') showSmartMergeDialog(branch);
        else if (a === 'delete') deleteBranch(branch, false);
        else if (a === 'delete-remote') deleteRemoteBranch(branch);
      };
    });
  });
}

// Wire up branches tab buttons (once)
function wireBranchesTab() {
  const filter = $('#branches-filter');
  if (filter) {
    filter.oninput = () => { state.branchesFilter = filter.value; renderBranchesFullList(); };
  }
  const checkoutBtn = $('#checkout-btn');
  if (checkoutBtn) {
    checkoutBtn.onclick = () => {
      if (!state.checkoutTarget) { showToast('Select a branch first', 'error'); return; }
      const target = state.checkoutTarget;
      const remotes = (state.branches.remotes && state.branches.remotes.all) || [];
      if (remotes.includes(target)) {
        const local = target.replace(/^[^/]+\//, '');
        checkoutRemoteBranch(target, local);
      } else {
        checkoutBranch(target);
      }
    };
  }
  const mergeBtn = $('#merge-btn');
  if (mergeBtn) {
    mergeBtn.onclick = () => {
      if (!state.mergeTarget) { showToast('Select a branch first', 'error'); return; }
      showSmartMergeDialog(state.mergeTarget);
    };
  }
  const newBranchBtn = $('#new-branch-btn');
  if (newBranchBtn) {
    newBranchBtn.onclick = async () => {
      const name = $('#new-branch-input').value.trim();
      const checkout = $('#new-branch-checkout').checked;
      if (!name) { showToast('Branch name required', 'error'); return; }
      const r = await gs.createBranch({ name, checkout });
      if (handleResult(r, `Branch ${name} forged`)) {
        $('#new-branch-input').value = '';
        await refreshAll();
      }
    };
  }
  const newInput = $('#new-branch-input');
  if (newInput) {
    newInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('#new-branch-btn').click();
    });
  }
}

// Wire up graph tab controls (once)
function wireGraphTab() {
  const limit = $('#graph-limit');
  if (limit) {
    limit.onchange = async () => {
      let v = parseInt(limit.value, 10);
      if (isNaN(v) || v < 50) return;
      // Hard cap — beyond this the renderer becomes unresponsive without virtual scrolling.
      const HARD_CAP = 5000;
      if (v > HARD_CAP) {
        const ok = await modal.confirm({
          title: 'Large Chronicle',
          message: `Rendering more than ${HARD_CAP.toLocaleString()} commits may slow the app or cause it to lock up. Continue with ${v.toLocaleString()}? (Recommended: keep at ${HARD_CAP.toLocaleString()} or below.)`,
          danger: true,
          confirmText: 'Continue'
        });
        if (!ok) {
          v = HARD_CAP;
          limit.value = v;
        }
      }
      state.graphLimit = v;
      refreshGraph();
    };
  }
  const refresh = $('#graph-refresh');
  if (refresh) refresh.onclick = () => refreshGraph();

  // Load more (#9): bump the limit by a page and refetch. graphLog uses `--all --topo-order`
  // (a global ordering), so true offset-pagination isn't well-defined — refetching a larger
  // window is the correct, simple approach and reuses the existing layout pipeline.
  const loadMore = $('#graph-load-more');
  if (loadMore) loadMore.onclick = async () => {
    if (state.graphAtEnd) return;
    const STEP = 300;
    const HARD_CAP = 5000;
    let v = (state.graphLimit || 300) + STEP;
    if (v > HARD_CAP) {
      const ok = await modal.confirm({
        title: 'Large Chronicle',
        message: `Loading more than ${HARD_CAP.toLocaleString()} commits may slow the app or cause it to lock up. Continue?`,
        danger: true,
        confirmText: 'Continue'
      });
      if (!ok) return;
    }
    state.graphLimit = v;
    const limitInput = $('#graph-limit');
    if (limitInput) limitInput.value = v;
    refreshGraph();
  };

  const compressBtn = $('#graph-compress-all');
  if (compressBtn) compressBtn.onclick = () => compressGraph();
  const expandBtn = $('#graph-expand-all');
  if (expandBtn) expandBtn.onclick = () => expandGraph();
  updateGraphFoldButtons();

  // Graph display-options gear: branch-display toggles (hide local pills / strip remote prefix).
  const gearBtn = $('#graph-settings-btn');
  const gearMenu = $('#graph-settings-dropdown');
  if (gearBtn && gearMenu) {
    const hideLocalCb = $('#graph-opt-hide-local');
    const stripRemoteCb = $('#graph-opt-strip-remote');
    const hideLocalCommitsCb = $('#graph-opt-hide-local-commits');
    const lineStyleRadios = $$('input[name="graph-line-style"]');
    // Reflect persisted state onto the checkboxes each time the menu opens.
    const syncChecks = () => {
      if (hideLocalCb) hideLocalCb.checked = !!state.graphHideLocal;
      if (stripRemoteCb) stripRemoteCb.checked = !!state.graphStripRemotePrefix;
      if (hideLocalCommitsCb) hideLocalCommitsCb.checked = !!state.graphHideLocalCommits;
      const style = graphLineStyle();
      for (const rb of lineStyleRadios) rb.checked = rb.value === style;
    };
    const closeMenu = () => {
      gearMenu.hidden = true;
      gearBtn.setAttribute('aria-expanded', 'false');
      document.removeEventListener('mousedown', onDocDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
    const onDocDown = (e) => { if (!gearMenu.contains(e.target) && e.target !== gearBtn) closeMenu(); };
    const onKeyDown = (e) => { if (e.key === 'Escape') closeMenu(); };
    gearBtn.onclick = (e) => {
      e.stopPropagation();
      if (gearMenu.hidden) {
        syncChecks();
        gearMenu.hidden = false;
        gearBtn.setAttribute('aria-expanded', 'true');
        document.addEventListener('mousedown', onDocDown, true);
        document.addEventListener('keydown', onKeyDown, true);
      } else {
        closeMenu();
      }
    };
    // Persist to app settings and relayout so the change is immediate and sticky.
    const persist = () => { try { gs.setAppSettings({ graphHideLocal: !!state.graphHideLocal, graphStripRemotePrefix: !!state.graphStripRemotePrefix, graphHideLocalCommits: !!state.graphHideLocalCommits }); } catch (e) {} };
    if (hideLocalCb) hideLocalCb.onchange = () => { state.graphHideLocal = hideLocalCb.checked; persist(); relayoutGraph(); };
    if (stripRemoteCb) stripRemoteCb.onchange = () => { state.graphStripRemotePrefix = stripRemoteCb.checked; persist(); relayoutGraph(); };
    if (hideLocalCommitsCb) hideLocalCommitsCb.onchange = async () => {
      state.graphHideLocalCommits = hideLocalCommitsCb.checked;
      persist();
      // Load the local-only set before laying out so enabling it hides immediately.
      if (state.graphHideLocalCommits) await ensureLocalOnlyCommits();
      relayoutGraph();
    };
    // Line style is purely cosmetic: no relayout, just a repaint of the laid-out graph.
    for (const rb of lineStyleRadios) {
      rb.onchange = () => {
        if (!rb.checked) return;
        state.graphLineStyle = rb.value;
        try { gs.setAppSettings({ graphLineStyle: rb.value }); } catch (e) {}
        renderGraph();
      };
    }
  }

  // Graph search/filter (debounced so typing stays smooth on large graphs)
  const graphSearch = $('#graph-search');
  const graphMode = $('#graph-search-mode');
  if (graphSearch) {
    let t = null;
    graphSearch.value = state.graphFilter || '';
    if (graphMode) graphMode.value = state.graphFilterMode || 'message';
    const applyGraph = async () => {
      const hadFilter = !!(state.graphFilter || '').trim();
      state.graphFilter = graphSearch.value;
      // If filtering by files, make sure the commit→files map is loaded first; if filtering
      // by diff content, make sure the pickaxe match set for this query is loaded first.
      if ((state.graphFilterMode === 'files' || state.graphFilterMode === 'all') && state.graphFilter.trim()) {
        cancelContentSearch();
        await ensureCommitFilesMap();
      } else if (state.graphFilterMode === 'content' && state.graphFilter.trim()) {
        await ensureContentMatches(state.graphFilter);
      } else {
        // No content filter active — stop any diff search still running.
        cancelContentSearch();
        if (state.graphFilterMode === 'branch' && state.graphFilter.trim()) {
          await ensureBranchTipExtras(state.graphFilter);
        }
      }
      relayoutGraph();
      // Only on the way *out* of a filter: while one is active the selected commit is
      // already among the few rows on screen, so scrolling would just fight the user.
      if (hadFilter && !state.graphFilter.trim()) scrollGraphToSelectedCommit();
    };
    graphSearch.oninput = () => { clearTimeout(t); t = setTimeout(applyGraph, 180); };
    graphSearch.onkeydown = (e) => {
      if (e.key === 'Escape') {
        const hadFilter = !!(state.graphFilter || '').trim();
        graphSearch.value = ''; state.graphFilter = ''; cancelContentSearch(); relayoutGraph();
        if (hadFilter) scrollGraphToSelectedCommit();
      }
    };
    const syncPlaceholder = () => {
      graphSearch.placeholder = state.graphFilterMode === 'branch' ? 'Find branch…' : 'Filter commits…';
    };
    syncPlaceholder();
    if (graphMode) graphMode.onchange = () => {
      state.graphFilterMode = graphMode.value;
      syncPlaceholder();
      applyGraph();
    };
  }

  // History search/filter
  const historySearch = $('#history-search');
  const historyMode = $('#history-search-mode');
  if (historySearch) {
    let t2 = null;
    historySearch.value = state.historyFilter || '';
    if (historyMode) historyMode.value = state.historyFilterMode || 'message';
    const applyHistory = async () => {
      state.historyFilter = historySearch.value;
      if ((state.historyFilterMode === 'files' || state.historyFilterMode === 'all') && state.historyFilter.trim()) {
        cancelContentSearch();
        await ensureCommitFilesMap();
      } else if (state.historyFilterMode === 'content' && state.historyFilter.trim()) {
        await ensureContentMatches(state.historyFilter);
      } else {
        cancelContentSearch();
      }
      renderHistory();
    };
    historySearch.oninput = () => { clearTimeout(t2); t2 = setTimeout(applyHistory, 180); };
    historySearch.onkeydown = (e) => {
      if (e.key === 'Escape') { historySearch.value = ''; state.historyFilter = ''; cancelContentSearch(); renderHistory(); }
    };
    if (historyMode) historyMode.onchange = () => {
      state.historyFilterMode = historyMode.value;
      applyHistory();
    };
  }
}

// Reflect the fold state on the toolbar's Compress all / Expand all buttons. Each is
// disabled when it would change nothing; a filter turns folding off, so both are then.
function updateGraphFoldButtons() {
  const compressBtn = document.getElementById('graph-compress-all');
  const expandBtn = document.getElementById('graph-expand-all');
  if (!compressBtn || !expandBtn) return;
  const g = state.graph || {};
  const folds = g.folds || new Map();
  const filtered = !!g.filtered;
  let open = 0, closed = 0;
  for (const f of folds.values()) { if (f.collapsed) closed++; else open++; }
  const hidden = g.perCommitHidden || 0;
  compressBtn.disabled = filtered || open === 0;
  compressBtn.classList.toggle('active', !!state.graphCompressed && !filtered);
  compressBtn.title = filtered ? 'Folding is off while the graph is filtered'
    : open ? 'Fold every branch line down to its newest commit (tips, merges and branch points stay visible)'
    : 'Everything that can be folded is folded';
  expandBtn.disabled = filtered || closed === 0;
  expandBtn.title = filtered ? 'Folding is off while the graph is filtered'
    : closed ? `Show all ${hidden.toLocaleString()} folded commit${hidden === 1 ? '' : 's'}`
    : 'Nothing is folded';
}

// Reflect whether more history can be loaded on the "Load more" button (#9). When the last
// fetch returned fewer commits than requested, the whole history is loaded — disable it.
function updateLoadMoreButton() {
  const btn = document.getElementById('graph-load-more');
  if (!btn) return;
  if (state.graphAtEnd) {
    btn.disabled = true;
    btn.innerHTML = '↧ All loaded';
    btn.title = 'The entire history is already loaded';
  } else {
    btn.disabled = false;
    btn.innerHTML = '↧ Load more';
    btn.title = 'Load another batch of older commits';
  }
}

// Call wiring on load (idempotent since onclick reassigns)
wireBranchesTab();
wireGraphTab();

// Detached-HEAD banner buttons
(() => {
  const ret = document.getElementById('detached-banner-return');
  if (ret) ret.onclick = () => returnToBranch();
  const nb = document.getElementById('detached-banner-newbranch');
  if (nb) nb.onclick = () => {
    const head = (state.status && state.status.headHash) || 'HEAD';
    showCreateBranchDialog(head);
  };
})();

// ============================================
// OPERATION PROGRESS (clone/pull/push/fetch/lfs) — feeds real % into opProgress
// ============================================
(() => {
  if (!gs.onOpProgress) return;

  // Human-friendly labels for simple-git's stage names
  const STAGE_LABELS = {
    'receiving': 'Receiving',
    'counting': 'Counting',
    'compressing': 'Compressing',
    'writing': 'Writing',
    'resolving': 'Resolving',
    'remote:': 'Remote',
    'filtering': 'Checking out',
    'updating': 'Checking out',
    'lfs': 'LFS files'
  };

  gs.onOpProgress((p) => {
    // A large stage: its own operation's bar, label untouched (it is a stepped operation).
    if (p.local) {
      if (p.done || p.active === false) opProgress.streamOver(true);
      else {
        opProgress.setTransfer(p.transfer || null, true);
        if (typeof p.progress === 'number' && p.progress > 0) opProgress.setPercent(p.progress, '', true);
        else opProgress.indeterminate('', true);
      }
      return;
    }
    if (p.done || p.active === false) {
      // The withLoading wrapper around the operation will call end(); but if a
      // transfer finished without that wrapper, make sure we settle the bar.
      // We only force-complete the bar's fill here; hiding is handled by end().
      opProgress.setTransfer(null);
      opProgress.setPercent(100);
      return;
    }

    // Build label: "Method · Stage"
    const method = (p.method || '').toString();
    const stageRaw = (p.stage || '').toString().toLowerCase();
    const stage = STAGE_LABELS[stageRaw] || (p.stage || '');
    // keepLabel (checkout): the caller's "Checking out main" says more than git's stage does.
    const label = p.keepLabel ? '' : ([method, stage].filter(Boolean).join(' · ') || 'Working');

    if (p.transfer) opProgress.setTransfer(p.transfer);

    const hasPct = typeof p.progress === 'number' && !isNaN(p.progress) && p.progress > 0;
    if (hasPct) {
      opProgress.setPercent(p.progress, label);
    } else {
      // No percentage yet — keep an indeterminate bar with the label (without
      // touching the active-operation counter that begin()/end() manage).
      opProgress.indeterminate(label);
    }
  });
})();

// ============================================
// DIFF-CONTENT SEARCH STREAMING — matches arrive progressively from the pickaxe search
// ============================================
(() => {
  if (!gs.onSearchProgress) return;
  gs.onSearchProgress((payload) => {
    if (typeof applyContentSearchProgress === 'function') applyContentSearchProgress(payload);
  });
})();


gs.onMenu('menu-open-repo', () => openRepoDialog());
gs.onMenu('menu-clone-repo', () => showCloneDialog());
gs.onMenu('menu-about', () => {
  modal.show({
    title: 'About GitGood',
    body: `
      <div style="text-align:center;padding:20px">
        <div style="font-family:var(--font-display);font-size:32px;color:var(--bone-white);letter-spacing:0.15em;margin-bottom:8px">GitGood</div>
        <div style="font-family:var(--font-ornament);color:var(--parchment-dim);margin-bottom:16px">⚜ Version 1.0.0 ⚜</div>
        <p class="modal-text">A medieval-themed Git GUI client forged in the fires of the crusade.</p>
        <p class="modal-text" style="font-size:12px;color:var(--muted-text)">Built with Electron and simple-git.</p>
      </div>
    `,
    footer: (() => {
      const b = document.createElement('button');
      b.className = 'btn-medieval primary';
      b.textContent = 'Close';
      b.onclick = () => modal.hide();
      return b;
    })()
  });
});

// ============================================
// DISK MANAGEMENT
// ============================================
const _diskState = { loaded: false, lastData: null, stale: false };
let _diskScanGen = 0;  // increments each refreshDiskUsage call; stale calls bail out

// Show a subtle hint that the disk figures may be out of date (repo changed since
// the last scan). We don't rescan automatically — the user clicks Refresh to update.
function markDiskStale() {
  const refreshBtn = document.getElementById('disk-refresh');
  if (refreshBtn && _diskState.loaded) {
    refreshBtn.classList.add('stale');
    refreshBtn.title = 'Figures may be out of date — click to recalculate';
  }
}
function clearDiskStale() {
  _diskState.stale = false;
  const refreshBtn = document.getElementById('disk-refresh');
  if (refreshBtn) {
    refreshBtn.classList.remove('stale');
    refreshBtn.title = 'Recalculate disk usage';
  }
}

function fmtBytes(n) {
  if (n === null || n === undefined || isNaN(n)) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

// Subscription handle for disk progress; we unsubscribe between scans.
let _diskProgressUnsub = null;

async function refreshDiskUsage() {
  // Each call gets a generation id. If a newer call starts while this one is still
  // awaiting the backend, this (stale) call must not touch the UI when it resolves —
  // otherwise a just-cancelled scan's continuation can clobber the fresh scan's UI
  // (e.g. show "Cancelled" over a running retry).
  const myGen = ++_diskScanGen;
  const isStale = () => myGen !== _diskScanGen;

  const loading = $('#disk-loading');
  const summary = $('#disk-summary');
  const progress = $('#disk-progress');

  // Drop any previous progress subscription so its events don't bleed into this scan.
  if (_diskProgressUnsub) { try { _diskProgressUnsub(); } catch (e) {} _diskProgressUnsub = null; }

  // Subscribe to streaming progress for the upcoming scan. The backend automatically
  // cancels any in-flight scan when a new diskUsage() call arrives (token bump),
  // so we don't need a manual cancel here.
  _diskProgressUnsub = gs.onDiskProgress((payload) => {
    if (isStale() || !progress) return;
    if (payload.done) {
      progress.classList.add('hidden');
      return;
    }
    progress.classList.remove('hidden');
    const label = payload.label || payload.phase || 'Scanning';
    const bytes = payload.bytes ? fmtBytes(payload.bytes) : '';
    const files = payload.files ? payload.files.toLocaleString() + ' files' : '';
    const detail = [bytes, files].filter(Boolean).join(' · ');
    const labelEl = progress.querySelector('.disk-progress-label');
    const detailEl = progress.querySelector('.disk-progress-detail');
    if (labelEl) labelEl.textContent = label + '…';
    if (detailEl) detailEl.textContent = detail;
  });

  // Show progress UI
  if (loading) loading.style.display = 'none';
  if (progress) progress.classList.remove('hidden');
  if (summary) summary.style.display = 'flex';

  let r;
  try {
    r = await gs.diskUsage();
  } finally {
    // Only the most recent scan cleans up the shared progress UI/subscription.
    if (!isStale()) {
      if (_diskProgressUnsub) { try { _diskProgressUnsub(); } catch (e) {} _diskProgressUnsub = null; }
      if (progress) progress.classList.add('hidden');
    }
  }

  // A newer scan superseded this one — leave the UI entirely to that newer call.
  if (isStale()) return;

  if (!r.ok) {
    if (loading) { loading.style.display = ''; loading.textContent = 'Failed: ' + r.error; }
    if (summary) summary.style.display = 'none';
    return;
  }
  if (r.data && r.data.cancelled) {
    if (loading) { loading.style.display = ''; loading.textContent = 'Cancelled — click to retry'; }
    return;
  }
  _diskState.lastData = r.data;
  _diskState.loaded = true;
  clearDiskStale();
  if (loading) loading.style.display = 'none';
  if (summary) summary.style.display = 'flex';

  const { sizes, counts, lfs } = r.data;
  const total = sizes.workingTree + sizes.gitTotal;

  $('#disk-grand-total').textContent = fmtBytes(total);
  $('#disk-total-pill').textContent = fmtBytes(total);
  $('#disk-working').textContent = fmtBytes(sizes.workingTree);
  $('#disk-gitdir').textContent = fmtBytes(sizes.gitTotal);
  // A linked worktree has no objects of its own: these are the main repository's, and deleting
  // the worktree frees none of them.
  $('#disk-gitdir-label').textContent = r.data.sharedGitDir ? '.git (shared)' : '.git directory';
  $('#disk-gitdir-label').title = r.data.sharedGitDir ? `Shared with the main repository: ${r.data.sharedGitDir}` : '';
  $('#disk-packed').textContent = fmtBytes(sizes.objectsPacked);
  $('#disk-loose').textContent = fmtBytes(sizes.objectsLoose);
  $('#disk-logs').textContent = fmtBytes(sizes.logs);

  if (lfs.installed) {
    $('#disk-lfs-row').style.display = '';
    $('#disk-lfs').textContent = lfs.objectSize ? `${fmtBytes(lfs.objectSize)} (${lfs.objectCount} files)` : 'installed (no cache yet)';
    $('#disk-lfs-prune').style.display = '';
  } else {
    $('#disk-lfs-row').style.display = 'none';
    $('#disk-lfs-prune').style.display = 'none';
  }

  // Stacked bar
  const fill = $('#disk-bar-fill');
  const segs = [
    { cls: 'working', value: sizes.workingTree, label: 'Working' },
    { cls: 'packed',  value: sizes.objectsPacked, label: 'Packed' },
    { cls: 'loose',   value: sizes.objectsLoose,  label: 'Loose' },
    { cls: 'logs',    value: sizes.logs,          label: 'Logs' }
  ];
  if (lfs.installed && lfs.objectSize) {
    segs.push({ cls: 'lfs', value: lfs.objectSize, label: 'LFS' });
  }
  // "Other" = gitTotal - packed - loose - logs - lfs
  const accountedGit = sizes.objectsPacked + sizes.objectsLoose + sizes.logs + (lfs.installed ? lfs.objectSize : 0);
  const otherGit = Math.max(0, sizes.gitTotal - accountedGit);
  if (otherGit > 0) segs.push({ cls: 'other', value: otherGit, label: 'Other' });

  const sum = segs.reduce((a, s) => a + s.value, 0) || 1;
  fill.innerHTML = segs.filter(s => s.value > 0)
    .map(s => `<div class="disk-bar-seg ${s.cls}" style="width:${(s.value / sum * 100).toFixed(2)}%" title="${s.label}: ${fmtBytes(s.value)}"></div>`)
    .join('');

  // Legend (only segments with > 1% share)
  $('#disk-legend').innerHTML = segs.filter(s => s.value > 0)
    .map(s => `<span><span class="swatch" style="background:${segColor(s.cls)}"></span>${s.label}</span>`)
    .join('');

  // Counts
  $('#disk-c-local').textContent = counts.localBranches;
  $('#disk-c-remote').textContent = counts.remoteBranches;
  $('#disk-c-tags').textContent = counts.tags;
  $('#disk-c-stash').textContent = counts.stashes;
  $('#disk-c-reflog').textContent = counts.reflogEntries;
}

function segColor(cls) {
  return {
    working: '#6b8e23',
    packed: 'var(--crusader-red)',
    loose: 'var(--gold-accent)',
    logs: '#6db8c4',
    lfs: '#b388d3',
    other: 'var(--border-bright)'
  }[cls] || '#888';
}

// Wire up the disk management section
(() => {
  // Collapsible sidebar sections: clicking a section header toggles its collapsed state.
  // (Current Banner, Local/Remote Branches, Disk Management, Stashes, Remotes.)
  document.querySelectorAll('.sidebar-section.collapsible > .sidebar-header.clickable').forEach(header => {
    header.addEventListener('click', () => {
      const section = header.closest('.sidebar-section');
      if (section) section.classList.toggle('collapsed');
    });
  });

  // Clicking the header loads data the first time
  const section = document.getElementById('section-disk');
  if (section) {
    const header = section.querySelector('.sidebar-header');
    if (header) {
      header.addEventListener('click', () => {
        // After the collapse toggle (handled elsewhere), if expanded and not yet loaded, load
        setTimeout(() => {
          if (!section.classList.contains('collapsed') && !_diskState.loaded && state.repo) {
            refreshDiskUsage();
          }
        }, 50);
      });
    }
  }

  // Loading placeholder click also triggers load
  const loading = $('#disk-loading');
  if (loading) loading.onclick = () => {
    if (state.repo) refreshDiskUsage();
    else showToast('Open a repository first', 'error');
  };

  // Action buttons
  const wire = (id, handler) => {
    const el = document.getElementById(id);
    if (el) el.onclick = handler;
  };

  wire('disk-refresh', () => refreshDiskUsage());
  wire('disk-progress-cancel', async () => {
    try { await gs.diskUsageCancel(); } catch (e) {}
  });

  wire('disk-gc', async () => {
    const ok = await modal.confirm({
      title: 'Run Git Garbage Collection',
      message: 'Pack loose objects and remove unreachable ones older than 2 weeks. This is the standard cleanup operation.',
      confirmText: 'Run GC'
    });
    if (!ok) return;
    const r = await withLoading('Running gc', () => gs.gc({}));
    if (handleResult(r, 'GC complete')) await refreshDiskUsage();
  });

  wire('disk-gc-aggressive', async () => {
    const ok = await modal.confirm({
      title: 'Aggressive Garbage Collection',
      message: 'Slower but achieves maximum compression by repacking everything. Use sparingly — may take minutes on large repos.',
      confirmText: 'Run Aggressive GC'
    });
    if (!ok) return;
    const r = await withLoading('Aggressive gc — this may take a while', () => gs.gc({ aggressive: true, prune: true, pruneSpec: 'now' }));
    if (handleResult(r, 'Aggressive GC complete')) await refreshDiskUsage();
  });

  wire('disk-prune', async () => {
    const ok = await modal.confirm({
      title: 'Prune Unreachable Objects',
      message: 'Permanently delete loose objects that aren\'t reachable from any branch, tag, or reflog. Anything in the reflog (within its expiry window) is preserved.',
      danger: true,
      confirmText: 'Prune'
    });
    if (!ok) return;
    const r = await withLoading('Pruning', () => gs.prune());
    if (handleResult(r, 'Prune complete')) await refreshDiskUsage();
  });

  wire('disk-repack', async () => {
    const ok = await modal.confirm({
      title: 'Repack Objects',
      message: 'Repack all objects into a single pack file. Useful after large pulls or merges.',
      confirmText: 'Repack'
    });
    if (!ok) return;
    const r = await withLoading('Repacking', () => gs.repack());
    if (handleResult(r, 'Repack complete')) await refreshDiskUsage();
  });

  wire('disk-reflog', async () => {
    const body = document.createElement('div');
    body.innerHTML = `
      <p class="modal-text">Expire reflog entries to free disk space. The reflog records every HEAD update and grows over time.</p>
      <div class="merge-strategies">
        <label class="merge-strategy selected">
          <input type="radio" name="reflog-mode" value="all" checked />
          <div class="merge-strategy-body">
            <div class="merge-strategy-title">Expire All Now</div>
            <div class="merge-strategy-desc">Drop every reflog entry. <strong>You lose the ability to recover lost commits via the reflog.</strong></div>
          </div>
        </label>
        <label class="merge-strategy">
          <input type="radio" name="reflog-mode" value="unreachable" />
          <div class="merge-strategy-body">
            <div class="merge-strategy-title">Expire Unreachable</div>
            <div class="merge-strategy-desc">Drop only entries pointing to commits no longer reachable from refs. Safer.</div>
          </div>
        </label>
      </div>
    `;
    body.querySelectorAll('.merge-strategy').forEach(card => {
      card.onclick = () => {
        const radio = card.querySelector('input[type="radio"]');
        if (radio) radio.checked = true;
        body.querySelectorAll('.merge-strategy').forEach(c => c.classList.remove('selected'));
        card.classList.add('selected');
      };
    });
    const cancel = document.createElement('button');
    cancel.className = 'btn-medieval'; cancel.textContent = 'Cancel';
    cancel.onclick = () => modal.hide();
    const ok = document.createElement('button');
    ok.className = 'btn-medieval danger'; ok.textContent = 'Expire';
    ok.onclick = async () => {
      const mode = body.querySelector('input[name="reflog-mode"]:checked').value;
      modal.hide();
      const r = await withLoading('Expiring reflog', () => gs.reflogExpire(
        mode === 'all' ? { expire: 'now', expireUnreachable: 'now' } : { expire: 'never', expireUnreachable: 'now' }
      ));
      if (handleResult(r, 'Reflog expired')) await refreshDiskUsage();
    };
    modal.show({ title: 'Expire Reflog', body, footer: [cancel, ok] });
  });

  wire('disk-merged', async () => {
    const r = await withLoading('Listing branches', () => gs.mergedBranches());
    if (!r.ok) { showToast(r.error, 'error', 6000); return; }
    showBranchCleanupDialog(r.data);
  });

  wire('disk-largest', async () => {
    const r = await withLoading('Finding largest objects', () => gs.largestObjects(50));
    if (!r.ok) { showToast(r.error, 'error', 6000); return; }
    showLargestObjectsDialog(r.data.objects);
  });

  wire('disk-lfs-prune', async () => {
    const ok = await modal.confirm({
      title: 'Prune Git LFS Objects',
      message: 'Remove LFS objects no longer referenced by any commit reachable from the current branch.',
      confirmText: 'Prune LFS'
    });
    if (!ok) return;
    const r = await withLoading('Pruning LFS', () => gs.lfsPrune());
    if (handleResult(r, 'LFS pruned')) await refreshDiskUsage();
  });

  wire('disk-lfs-manage', () => showLfsManager());
})();

// ============================================
