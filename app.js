const state = { history: null, current: null };
const DEFAULT_LEAGUE_ID = '1368708195236724736';
const CACHE_KEY = 'ff_current_season_cache';
let selectedYear = null;
let selectedAwardsYear = 'All-Time';

async function loadData() {
  // These data files change independently of app.js/style.css (running
  // parse_history.py or Force Update updates them without touching the
  // code), so they can't rely on the "?v=N" cache-busting used for the code
  // files -- a timestamp query string plus cache: 'no-store' forces a fresh
  // fetch every page load instead of silently serving a stale cached copy.
  const noCacheFetch = (url) => fetch(`${url}?t=${Date.now()}`, { cache: 'no-store' });

  try {
    const res = await noCacheFetch('data/history.json');
    state.history = res.ok ? await res.json() : null;
  } catch (e) { state.history = null; }

  // Two possible sources for the live season: this browser's own Force
  // Update, and the snapshot the commissioner publishes to the repo
  // (data/current_season.json). Use whichever was pulled more recently, so
  // leaguemates see the published data and an old Force Update sitting in
  // someone's browser doesn't hide newer published data forever.
  const cached = readCache();
  let published = null;
  try {
    const res = await noCacheFetch('data/current_season.json');
    published = res.ok ? await res.json() : null;
  } catch (e) { published = null; }
  state.current = newerSeasonData(cached, published);

  try {
    const res = await noCacheFetch('data/manual_awards.json');
    state.manualAwardsFile = res.ok ? await res.json() : {};
  } catch (e) { state.manualAwardsFile = {}; }

  try {
    const res = await noCacheFetch('data/locked_previews.json');
    state.lockedPreviewsFile = res.ok ? await res.json() : {};
  } catch (e) { state.lockedPreviewsFile = {}; }

  renderHeader();
  renderCurrent();
  renderWeeklyPreview();
  renderArchive();
  renderAwards();
  renderBenchScores();
  renderBestInShow();
  renderWaiversTrades();
  renderPlayoffs();
  renderSetup();
}

// Pulls made before this change have no fetched_ts; a timestamped pull beats
// an untimestamped one, and on a tie this browser's own pull wins.
function newerSeasonData(cached, published) {
  if (!cached) return published || null;
  if (!published) return cached;
  const ct = cached.fetched_ts || 0, pt = published.fetched_ts || 0;
  return pt > ct ? published : cached;
}

function readCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

function writeCache(data) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(data)); } catch (e) { /* ignore */ }
}

/* Pulls straight from Sleeper's public API in the browser. Sleeper's API is
   read-only and generally reachable cross-origin; if a browser/network
   blocks it, we fall back to telling the user to run the Python script. */
/* Sleeper's projections feed gives each player's raw projected stats plus a
   generic "pts_ppr" total. That generic total ignores your league's custom
   scoring (6-pt pass TDs, bonuses, etc.), so it runs low. When the league's
   scoring settings are available we apply THEM to the raw stats instead, with
   a sanity check that falls back to the generic number if the result looks
   off (e.g. the stat names didn't line up). */
const PREVIEW_DIFF_SD = 50;   // spread (pts) of the gap between two teams' scores; calibrated to match Sleeper's displayed win %

function leagueScoredPoints(stats, scoring) {
  if (!stats || !scoring) return null;
  let total = 0, used = 0;
  Object.entries(scoring).forEach(([k, mult]) => {
    const v = stats[k];
    if (typeof v === 'number' && typeof mult === 'number') { total += v * mult; used++; }
  });
  return used ? total : null;
}

function buildProjectionMap(entries, scoring) {
  const rows = entries.map(p => {
    const pid = p.player_id || (p.player && p.player.player_id);
    const st = p.stats || {};
    const generic = st.pts_ppr ?? st.pts_half_ppr ?? st.pts_std;
    return { pid: pid ? String(pid) : null, generic: typeof generic === 'number' ? generic : null, league: leagueScoredPoints(st, scoring) };
  }).filter(r => r.pid);

  // Sanity check: league-scored vs generic should be in the same ballpark.
  const ratios = rows.filter(r => r.generic > 5 && r.league != null).map(r => r.league / r.generic).sort((a, b) => a - b);
  const median = ratios.length ? ratios[Math.floor(ratios.length / 2)] : null;
  const useLeague = ratios.length >= 20 && median >= 0.7 && median <= 1.4;

  const map = {};
  rows.forEach(r => {
    const v = useLeague && r.league != null ? r.league : r.generic;
    if (typeof v === 'number') map[r.pid] = v;
  });
  return { map, source: useLeague ? 'league' : 'generic' };
}

async function fetchSleeperLive(leagueId) {
  const base = 'https://api.sleeper.app/v1';
  const getJson = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url} -> ${res.status}`);
    return res.json();
  };

  const league = await getJson(`${base}/league/${leagueId}`);
  const users = await getJson(`${base}/league/${leagueId}/users`);
  const rosters = await getJson(`${base}/league/${leagueId}/rosters`);

  const userById = {};
  users.forEach(u => { userById[u.user_id] = u; });

  const teams = rosters.map(r => {
    const owner = userById[r.owner_id] || {};
    const metadata = owner.metadata || {};
    const settings = r.settings || {};
    return {
      roster_id: r.roster_id,
      owner_display_name: owner.display_name,
      team_name: metadata.team_name || owner.display_name || `Roster ${r.roster_id}`,
      avatar: owner.avatar,
      wins: settings.wins,
      losses: settings.losses,
      ties: settings.ties,
      fpts: (settings.fpts || 0) + (settings.fpts_decimal || 0) / 100,
      fpts_against: (settings.fpts_against || 0) + (settings.fpts_against_decimal || 0) / 100,
      waiver_budget_used: settings.waiver_budget_used,
    };
  }).sort((a, b) => (b.wins || 0) - (a.wins || 0) || (b.fpts || 0) - (a.fpts || 0));

  const matchups_by_week = {};
  const projections_by_week = {};
  const projection_scoring = {};
  let emptyStreak = 0;
  // Most fantasy leagues (including this one) play a 17-week season even
  // though the NFL itself now has 18 weeks -- Week 18 lineups are unreliable
  // (teams resting starters), so Sleeper leagues are typically configured
  // to finish by Week 17. If this league ever changes to an 18-week season,
  // bump this back up.
  for (let week = 1; week <= 17; week++) {
    let wk = [];
    try { wk = await getJson(`${base}/league/${leagueId}/matchups/${week}`); } catch (e) { wk = []; }
    if (!wk || wk.length === 0) {
      emptyStreak++;
      if (emptyStreak >= 3) break;
      continue;
    }
    emptyStreak = 0;
    matchups_by_week[String(week)] = wk;

    // Weekly player projections, used to compute Eberflus (biggest upset:
    // the projected favorite who ends up losing by the largest margin).
    // NOTE: this endpoint isn't part of Sleeper's officially documented v1
    // API surface -- if it changes shape or disappears, Eberflus just won't
    // compute for that week rather than breaking anything else.
    try {
      const positions = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];
      const projLists = await Promise.all(positions.map(pos =>
        fetch(`https://api.sleeper.app/projections/nfl/${league.season}/${week}?season_type=regular&position[]=${pos}`)
          .then(r => r.ok ? r.json() : [])
          .catch(() => [])
      ));
      const built = buildProjectionMap(projLists.flat(), league.scoring_settings);
      projections_by_week[String(week)] = built.map;
      projection_scoring[String(week)] = built.source;
    } catch (e) { /* projections are best-effort; Eberflus just skips this week */ }
  }

  // Sleeper's official winners bracket, for the Playoffs tab. Best-effort:
  // before Sleeper builds the bracket this is empty, and the tab shows a
  // projected bracket from current seeds instead.
  let winners_bracket = [];
  try { winners_bracket = await getJson(`${base}/league/${leagueId}/winners_bracket`) || []; } catch (e) { winners_bracket = []; }
  let losers_bracket = [];
  try { losers_bracket = await getJson(`${base}/league/${leagueId}/losers_bracket`) || []; } catch (e) { losers_bracket = []; }

  // Current NFL week/season type, so Power Rankings can tell which weeks are
  // actually FINAL (a week with games still in progress isn't final yet).
  let nflState = null;
  try { nflState = await getJson(`${base}/state/nfl`); } catch (e) { nflState = null; }

  // Draft + player names, for the "Best In Show" tab.
  let draft_picks = [];
  try {
    const drafts = await getJson(`${base}/league/${leagueId}/drafts`);
    if (drafts && drafts.length) {
      draft_picks = await getJson(`${base}/draft/${drafts[0].draft_id}/picks`) || [];
    }
  } catch (e) { draft_picks = []; }

  // Waiver claims, free agent pickups, and trades -- for the "Waivers & Trades"
  // tab. Sleeper's "round" here lines up with the week number.
  const transactions = [];
  for (let week = 1; week <= 17; week++) {
    try {
      const tx = await getJson(`${base}/league/${leagueId}/transactions/${week}`);
      (tx || []).forEach(t => { if (t.status === 'complete') transactions.push({ ...t, week }); });
    } catch (e) { /* best-effort */ }
  }

  const referencedIds = new Set();
  draft_picks.forEach(p => { if (p.player_id) referencedIds.add(String(p.player_id)); });
  Object.values(matchups_by_week).forEach(wk => {
    wk.forEach(m => Object.keys(m.players_points || {}).forEach(pid => referencedIds.add(String(pid))));
  });
  transactions.forEach(t => {
    Object.keys(t.adds || {}).forEach(pid => referencedIds.add(String(pid)));
    Object.keys(t.drops || {}).forEach(pid => referencedIds.add(String(pid)));
  });

  let players = {};
  if (referencedIds.size) {
    try {
      const allPlayers = await getJson(`${base}/players/nfl`);
      referencedIds.forEach(pid => {
        const p = allPlayers[pid];
        if (p) {
          players[pid] = { first_name: p.first_name, last_name: p.last_name, position: p.position, team: p.team };
        }
      });
    } catch (e) { players = {}; }
  }

  return {
    league_id: leagueId,
    name: league.name,
    season: league.season,
    status: league.status,
    teams,
    matchups_by_week,
    projections_by_week,
    projection_scoring,
    draft_picks,
    transactions,
    players,
    winners_bracket,
    losers_bracket,
    nfl_week: nflState ? nflState.week : null,
    nfl_season_type: nflState ? nflState.season_type : null,
    nfl_season: nflState ? nflState.season : null,
    fetched_at: new Date().toLocaleString(),
    fetched_ts: Date.now(),
  };
}

function setUpdateMsg(text, kind) {
  const el = document.getElementById('update-msg');
  if (!el) return;
  el.textContent = text;
  el.className = `update-msg mono${kind ? ' ' + kind : ''}`;
}

async function handleForceUpdate() {
  const btn = document.getElementById('force-update-btn');
  btn.disabled = true;
  btn.textContent = 'Updating…';
  setUpdateMsg('Pulling live data from Sleeper…');
  try {
    const data = await fetchSleeperLive(DEFAULT_LEAGUE_ID);
    state.current = data;
    writeCache(data);
    // Reset these so a fresh pull shows the newest week by default, instead
    // of silently staying on whatever week was last clicked before the
    // update (which would otherwise look like "nothing updated").
    selectedPowerWeek = null;
    selectedPreviewWeek = null;
    const autoLockMsg = autoLockCurrentWeek();
    renderHeader();
    renderCurrent();
    renderWeeklyPreview();
    renderArchive();
    renderBestInShow();
    renderAwards();
    renderBenchScores();
    renderWaiversTrades();
    renderPlayoffs();
    renderSetup();
    let note = autoLockMsg ? ` · ${autoLockMsg}` : '';
    setUpdateMsg(`Updated from Sleeper at ${data.fetched_at}.${note} · publishing…`, 'ok');
    const snapMsg = await autoPublishSnapshot(data);
    note += ` · ${snapMsg}`;
    if (autoLockMsg) {
      const pub = await autoPublish();
      if (pub) note += ` · locks ${pub}`;
    }
    setUpdateMsg(`Updated from Sleeper at ${data.fetched_at}.${note}`, snapMsg.includes('✓') ? 'ok' : 'error');
  } catch (err) {
    setUpdateMsg(
      "Couldn't reach Sleeper directly from this browser (likely blocked). " +
      "Run the import script instead — see the instructions below.",
      'error'
    );
    btn.disabled = false;
    btn.textContent = 'Force Update';
  }
}

function renderHeader() {
  const nameEl = document.getElementById('league-name');
  const subEl = document.getElementById('league-sub');
  const pillEl = document.getElementById('status-pill');

  if (state.current) {
    nameEl.textContent = state.current.name || 'DA B.E.A.R.S.';
    subEl.textContent = `${state.current.season} season · updated ${state.current.fetched_at || '?'}`;
    pillEl.textContent = (state.current.status || 'unknown').toUpperCase();
  } else if (state.history) {
    const years = state.history.seasons.map(s => s.year).filter(Boolean);
    nameEl.textContent = 'DA B.E.A.R.S.';
    subEl.textContent = `Archive covers ${Math.min(...years)}–${Math.max(...years)} · no live season data yet`;
    pillEl.textContent = 'ARCHIVE ONLY';
  } else {
    nameEl.textContent = 'DA B.E.A.R.S.';
    subEl.textContent = 'No data loaded yet';
    pillEl.textContent = '--';
  }
}

/* ---------------- Name helpers ----------------
   Every table on the site shows the owner's nickname plus their real first
   name, e.g. "Moss (Bobby)", so it's always clear who's who even though
   team names have changed year to year. */

function firstName(realName) {
  if (!realName) return null;
  return realName.trim().split(/\s+/)[0];
}

function lastName(realName) {
  if (!realName) return null;
  const parts = realName.trim().split(/\s+/);
  return parts[parts.length - 1];
}

// A couple of owners prefer to be shown by last name instead of first name
// in the "(Name)" tag that appears next to team names and nicknames
// site-wide. Add a nickname here to switch that owner to last name.
const USE_LAST_NAME = new Set(['Cronk', 'Moss']);

function ownerDisplayName(owner) {
  const reg = state.history?.owner_registry?.[owner];
  if (!reg) return null;
  return USE_LAST_NAME.has(owner) ? lastName(reg.real_name) : firstName(reg.real_name);
}

function ownerFirstName(owner) {
  return ownerDisplayName(owner);
}

// ESPN-era seasons (2012-2021) only have season totals -- no weekly
// matchups, awards or bench scores -- so tabs built on weekly data skip them.
function weeklyDataSeasons() {
  return (state.history?.seasons || []).filter(s => !s.summary_only);
}

function ownerLabel(owner) {
  const reg = state.history?.owner_registry?.[owner];
  if (!reg) return owner;
  const dn = ownerDisplayName(owner);
  // If the display name would just repeat the nickname itself (e.g. Cronk's
  // last name IS "Cronk"), showing "Cronk (Cronk)" is redundant -- just
  // show the nickname alone.
  if (!dn || dn.toLowerCase() === owner.toLowerCase()) return owner;
  return `${owner} (${dn})`;
}

function ownerTeamLabel(owner) {
  const reg = state.history?.owner_registry?.[owner];
  if (!reg) return owner;
  const dn = ownerDisplayName(owner);
  return `${reg.team}${dn ? ` (${dn})` : ''}`;
}

/* Live-season (Sleeper) usernames mapped to the same canonical owner keys
   used everywhere else, since Sleeper team names change every year and
   don't otherwise tie back to a real person. Confirmed against the league's
   actual 2026 rosters -- update this if anyone's Sleeper username changes
   or a new owner joins. */
const SLEEPER_USERNAME_TO_OWNER = {
  jminner: 'Jason',
  Lskywalker77: 'Luke',
  asutin56: 'Austin',
  '20Alex': 'Alex',
  Cronk45: 'Cronk',
  Rand01TJ: 'Randy',
  tizzzzod: 'Todd',
  GrizzlyGregoire: 'Josh',
  rabidstitch: 'Moss',
  MicahGentry: 'Micah',
};

function liveTeamOwner(team) {
  return SLEEPER_USERNAME_TO_OWNER[team.owner_display_name] || null;
}

function liveTeamLabel(team) {
  const owner = liveTeamOwner(team);
  const fn = owner ? ownerFirstName(owner) : null;
  return fn ? `${team.team_name} (${fn})` : team.team_name;
}

/* ---------------- Sortable tables ----------------
   Generic click-to-sort for any <table class="sortable">. Reads the
   data-sort-key / data-sort-type ("num" or "text") off each <th>, then
   reorders <tbody> rows by matching data-* attributes on each <td>
   (data-sort-value, falling back to the cell's text content). */

function makeSortable(table) {
  if (!table || table.dataset.sortableBound) return;
  table.dataset.sortableBound = 'true';
  const headRow = table.querySelector('thead tr');
  if (!headRow) return;

  headRow.querySelectorAll('th[data-sort-key]').forEach((th, colIndex) => {
    th.classList.add('sortable-th');
    th.addEventListener('click', () => {
      const key = th.dataset.sortKey;
      const type = th.dataset.sortType || 'text';
      const current = th.dataset.sortDir === 'asc' ? 'asc' : (th.dataset.sortDir === 'desc' ? 'desc' : null);
      const nextDir = current === 'desc' ? 'asc' : 'desc';

      headRow.querySelectorAll('th').forEach(h => { delete h.dataset.sortDir; h.classList.remove('sort-asc', 'sort-desc'); });
      th.dataset.sortDir = nextDir;
      th.classList.add(nextDir === 'asc' ? 'sort-asc' : 'sort-desc');

      const tbody = table.querySelector('tbody');
      const rows = Array.from(tbody.querySelectorAll('tr'));
      rows.sort((rowA, rowB) => {
        const cellA = rowA.children[colIndex];
        const cellB = rowB.children[colIndex];
        const rawA = cellA?.dataset.sortValue ?? cellA?.textContent ?? '';
        const rawB = cellB?.dataset.sortValue ?? cellB?.textContent ?? '';
        let cmp;
        if (type === 'num') {
          const numA = parseFloat(rawA); const numB = parseFloat(rawB);
          const a = isNaN(numA) ? -Infinity : numA;
          const b = isNaN(numB) ? -Infinity : numB;
          cmp = a - b;
        } else {
          cmp = String(rawA).localeCompare(String(rawB));
        }
        return nextDir === 'asc' ? cmp : -cmp;
      });
      rows.forEach(r => tbody.appendChild(r));
    });
  });
}

function bindSortables(root) {
  root.querySelectorAll('table.sortable').forEach(makeSortable);
}

/* ---------------- Current season ---------------- */

function renderCurrent() {
  const el = document.getElementById('panel-current');
  if (!state.current) {
    el.innerHTML = `
      <div class="empty-state">
        <div class="display">No live season pulled yet</div>
        <p>The commissioner hasn't published this season's data yet. Check back soon.</p>
      </div>`;
    return;
  }

  const rows = state.current.teams.map((t, i) => `
    <tr class="${i === 0 ? 'rank-1' : ''}${i === 5 ? ' playoff-cutoff' : ''}">
      <td data-sort-value="${i + 1}">${i + 1}</td>
      <td class="name-cell">${liveTeamLabel(t)}${playoffIcon(t.roster_id)}</td>
      <td data-sort-value="${t.wins ?? 0}">${t.wins ?? 0}-${t.losses ?? 0}${t.ties ? `-${t.ties}` : ''}</td>
      <td data-sort-value="${t.fpts ?? 0}">${(t.fpts ?? 0).toFixed(1)}</td>
      <td data-sort-value="${t.fpts_against ?? 0}">${(t.fpts_against ?? 0).toFixed(1)}</td>
    </tr>`).join('');

  const weeks = Object.keys(state.current.matchups_by_week || {}).map(Number).sort((a, b) => a - b);
  // Sleeper often pre-generates the whole season's matchup pairings up front
  // (with 0 points) before any games are played, so "last week we have data
  // for" isn't the same as "last week that's actually happened." Use the
  // last week where someone actually scored points instead.
  const playedWeeks = weeks.filter(w =>
    (state.current.matchups_by_week[String(w)] || []).some(m => (m.points || 0) > 0)
  );
  const lastWeek = playedWeeks.length ? playedWeeks[playedWeeks.length - 1] : null;

  let matchupsHtml = '';
  if (lastWeek) {
    const wk = state.current.matchups_by_week[String(lastWeek)];
    const byMatchupId = {};
    wk.forEach(m => {
      if (m.matchup_id == null) return;
      if (!byMatchupId[m.matchup_id]) byMatchupId[m.matchup_id] = [];
      byMatchupId[m.matchup_id].push(m);
    });
    const teamByRoster = {};
    state.current.teams.forEach(t => { teamByRoster[t.roster_id] = liveTeamLabel(t); });
    const gowPair = computeGameOfWeekPair(lastWeek);

    // Mark any score that's actually in the merged all-time top 10 (see
    // computeTop10Scores / the Season Archive & Records tab) with a * so a
    // record-setting week is obvious right on the scoreboard, not just
    // buried in the records table.
    const top10ThisWeek = new Set(
      computeTop10Scores()
        .filter(r => r.live && r.week === lastWeek)
        .map(r => r.roster_id)
    );

    const cards = Object.values(byMatchupId).map(pair => {
      if (pair.length < 2) return '';
      const [a, b] = pair;
      const scoreA = a.points ?? 0, scoreB = b.points ?? 0;
      const resultA = scoreA > scoreB ? 'W' : (scoreA < scoreB ? 'L' : 'T');
      const resultB = scoreB > scoreA ? 'W' : (scoreB < scoreA ? 'L' : 'T');
      const isGow = gowPair && gowPair.has(a.roster_id) && gowPair.has(b.roster_id);
      const aStar = top10ThisWeek.has(a.roster_id) ? ' *' : '';
      const bStar = top10ThisWeek.has(b.roster_id) ? ' *' : '';
      const gameLabel = playoffLabelForPair(lastWeek, a.roster_id, b.roster_id);
      return `<div class="card matchup-card${isGow ? ' game-of-week' : ''}">
        ${isGow ? `<div class="gow-badge">🔥 Game of the Week</div>` : ''}
        ${gameLabel ? `<div class="card-label">${gameLabel}</div>` : ''}
        <div class="matchup-row"><span class="name">${teamByRoster[a.roster_id] || a.roster_id}</span><span class="stat">${resultA} ${scoreA.toFixed(1)}${aStar}</span></div>
        <div class="matchup-row"><span class="name">${teamByRoster[b.roster_id] || b.roster_id}</span><span class="stat">${resultB} ${scoreB.toFixed(1)}${bStar}</span></div>
      </div>`;
    }).join('');

    const hasTop10Star = top10ThisWeek.size > 0;

    matchupsHtml = `
      <h2 class="section-title">Week ${lastWeek} Matchups</h2>
      <div class="preview-grid">${cards}</div>
      ${hasTop10Star ? `<p class="card-note" style="margin-top:8px;">* top-10 all-time single-week score — see Season Archive &amp; Records.</p>` : ''}
    `;
  }

  el.innerHTML = `
    <h2 class="section-title">Current Standings</h2>
    <p class="card-note" style="margin-bottom:12px;">Orange line marks the playoff cutoff (top 6).${playoffLegend()}</p>
    <table class="sortable">
      <thead><tr>
        <th data-sort-key="rank" data-sort-type="num">#</th>
        <th data-sort-key="team">Team</th>
        <th data-sort-key="record" data-sort-type="num">Record</th>
        <th data-sort-key="pf" data-sort-type="num">PF</th>
        <th data-sort-key="pa" data-sort-type="num">PA</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${matchupsHtml}
  `;
  bindSortables(el);
}

function renderWeeklyPreview() {
  const el = document.getElementById('panel-preview');
  if (!state.current) {
    el.innerHTML = `
      <div class="empty-state">
        <div class="display">No live season pulled yet</div>
        <p>The commissioner hasn't published this season's data yet. Check back soon.</p>
      </div>`;
    return;
  }
  el.innerHTML = `
    <div id="power-rankings-section"></div>
    <div id="preview-section"></div>
  `;
  renderPowerRankingsSection();
  renderPreviewSection();
}

/* ---------------- Power Rankings ----------------
   A blended rank combining season record, season-long scoring average, and
   recent form (last 3 played weeks), the standard formula fantasy sites use
   for "power rankings" as distinct from plain win-loss standings. Each of
   the three factors is scored by relative rank among the league (best team
   in a factor scores 100, worst scores 0), then combined 40% record / 30%
   season average / 30% recent form, since recent form gives lower-ranked
   but hot teams a boost the raw standings can't show.

   Everything here is computed directly from matchups_by_week rather than
   trusting Sleeper's cumulative win/loss field, specifically so the same
   function can reconstruct "as of last week" for the week-over-week
   movement column -- no separate history/snapshot storage needed. */

function playedWeeksList() {
  return Object.keys(state.current.matchups_by_week || {})
    .map(Number)
    .filter(w => (state.current.matchups_by_week[String(w)] || []).some(m => (m.points || 0) > 0))
    .sort((a, b) => a - b);
}

/* A week is only "complete" once its games are final. Sleeper's NFL state
   gives the current week, so every week BEFORE it is final. (If that info
   isn't available -- e.g. an older cached pull -- fall back to treating any
   week with scores as complete, which is the old behavior.) Power Rankings
   are built only from completed weeks, so a ranking never shifts because of
   partial scores from games still in progress. */
function completedWeeksList() {
  const played = playedWeeksList();
  const c = state.current;
  const sameSeason = c.nfl_season == null || String(c.nfl_season) === String(c.season);
  if (c.nfl_week != null && sameSeason) {
    if (c.nfl_season_type === 'regular') return played.filter(w => w < c.nfl_week);
    if (c.nfl_season_type === 'pre') return [];
  }
  return played;
}

function computeStandingsThroughWeek(maxWeek) {
  const byRoster = {};
  state.current.teams.forEach(t => { byRoster[t.roster_id] = { wins: 0, losses: 0, ties: 0, scores: [] }; });

  completedWeeksList().filter(w => w <= maxWeek).forEach(w => {
    const wk = state.current.matchups_by_week[String(w)];
    const byMatchup = {};
    wk.forEach(m => { if (m.matchup_id == null) return; (byMatchup[m.matchup_id] = byMatchup[m.matchup_id] || []).push(m); });
    Object.values(byMatchup).forEach(pair => {
      if (pair.length < 2) return;
      const [a, b] = pair;
      const aScore = a.points || 0, bScore = b.points || 0;
      if (byRoster[a.roster_id]) byRoster[a.roster_id].scores.push(aScore);
      if (byRoster[b.roster_id]) byRoster[b.roster_id].scores.push(bScore);
      if (aScore > bScore) { byRoster[a.roster_id].wins++; byRoster[b.roster_id].losses++; }
      else if (bScore > aScore) { byRoster[b.roster_id].wins++; byRoster[a.roster_id].losses++; }
      else { byRoster[a.roster_id].ties++; byRoster[b.roster_id].ties++; }
    });
  });
  return byRoster;
}

function computePowerRankings(maxWeek) {
  const standings = computeStandingsThroughWeek(maxWeek);
  const list = state.current.teams.map(t => {
    const s = standings[t.roster_id] || { wins: 0, losses: 0, ties: 0, scores: [] };
    const gamesPlayed = s.scores.length;
    const winPct = s.wins / Math.max(1, s.wins + s.losses + s.ties);
    const seasonAvg = gamesPlayed ? s.scores.reduce((a, b) => a + b, 0) / gamesPlayed : 0;
    const recent = s.scores.slice(-3);
    const recentAvg = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : seasonAvg;
    return { team: t, wins: s.wins, losses: s.losses, ties: s.ties, gamesPlayed, winPct, seasonAvg, recentAvg };
  });

  if (!list.some(s => s.gamesPlayed > 0)) return null;

  const n = list.length;
  const rankScore = (key) => {
    const sorted = [...list].sort((a, b) => b[key] - a[key]);
    const scoreByRoster = new Map();
    sorted.forEach((s, i) => scoreByRoster.set(s.team.roster_id, n > 1 ? (n - 1 - i) / (n - 1) * 100 : 100));
    return scoreByRoster;
  };
  const winScores = rankScore('winPct');
  const pfScores = rankScore('seasonAvg');
  const recentScores = rankScore('recentAvg');

  return list.map(s => {
    const rid = s.team.roster_id;
    const powerScore = 0.4 * winScores.get(rid) + 0.3 * pfScores.get(rid) + 0.3 * recentScores.get(rid);
    return { ...s, powerScore };
  }).sort((a, b) => b.powerScore - a.powerScore);
}

/* Same algorithm as the live-season functions above, but for an archived
   year, keyed by owner nickname instead of roster_id since past seasons
   have no live roster data -- just the week-by-week head-to-head results
   parsed from that year's Excel file (season.matchups). */
function historicalPlayedWeeks(season) {
  return Object.keys(season.matchups || {}).map(Number).sort((a, b) => a - b);
}

function computeHistoricalStandingsThroughWeek(season, maxWeek) {
  const byOwner = {};
  Object.keys(state.history.owner_registry || {}).forEach(o => { byOwner[o] = { wins: 0, losses: 0, ties: 0, scores: [] }; });

  historicalPlayedWeeks(season).filter(w => w <= maxWeek).forEach(w => {
    (season.matchups[String(w)] || []).forEach(m => {
      const a = m.owner_a, b = m.owner_b;
      if (!byOwner[a] || !byOwner[b]) return;
      byOwner[a].scores.push(m.score_a);
      byOwner[b].scores.push(m.score_b);
      if (m.score_a > m.score_b) { byOwner[a].wins++; byOwner[b].losses++; }
      else if (m.score_b > m.score_a) { byOwner[b].wins++; byOwner[a].losses++; }
      else { byOwner[a].ties++; byOwner[b].ties++; }
    });
  });
  return byOwner;
}

function computeHistoricalPowerRankings(season, maxWeek) {
  const standings = computeHistoricalStandingsThroughWeek(season, maxWeek);
  const list = Object.keys(state.history.owner_registry || {}).map(owner => {
    const s = standings[owner] || { wins: 0, losses: 0, ties: 0, scores: [] };
    const gamesPlayed = s.scores.length;
    const winPct = s.wins / Math.max(1, s.wins + s.losses + s.ties);
    const seasonAvg = gamesPlayed ? s.scores.reduce((a, b) => a + b, 0) / gamesPlayed : 0;
    const recent = s.scores.slice(-3);
    const recentAvg = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : seasonAvg;
    return { owner, wins: s.wins, losses: s.losses, ties: s.ties, gamesPlayed, winPct, seasonAvg, recentAvg };
  });

  if (!list.some(s => s.gamesPlayed > 0)) return null;

  const n = list.length;
  const rankScore = (key) => {
    const sorted = [...list].sort((a, b) => b[key] - a[key]);
    const scoreByOwner = new Map();
    sorted.forEach((s, i) => scoreByOwner.set(s.owner, n > 1 ? (n - 1 - i) / (n - 1) * 100 : 100));
    return scoreByOwner;
  };
  const winScores = rankScore('winPct');
  const pfScores = rankScore('seasonAvg');
  const recentScores = rankScore('recentAvg');

  return list.map(s => {
    const powerScore = 0.4 * winScores.get(s.owner) + 0.3 * pfScores.get(s.owner) + 0.3 * recentScores.get(s.owner);
    return { ...s, powerScore };
  }).sort((a, b) => b.powerScore - a.powerScore);
}

let selectedPowerYear = null;
let selectedPowerWeek = null;

function renderPowerRankingsSection() {
  const el = document.getElementById('power-rankings-section');
  if (!el) return;

  const histYears = weeklyDataSeasons().map(s => s.year).filter(Boolean);
  const liveYear = state.current ? Number(state.current.season) : null;
  const years = Array.from(new Set([...histYears, ...(liveYear ? [liveYear] : [])])).sort((a, b) => a - b);
  if (!years.length) { el.innerHTML = ''; return; }

  if (!selectedPowerYear || !years.includes(selectedPowerYear)) {
    selectedPowerYear = liveYear || Math.max(...years);
  }
  const isLive = selectedPowerYear === liveYear;
  const season = isLive ? null : state.history.seasons.find(s => s.year === selectedPowerYear);

  // "Week N" = the ranking at the START of Week N, built from the completed
  // results through Week N-1. Because completed weeks never change, a week's
  // ranking is effectively locked once that week begins; it only gets set
  // when the prior week's results become final.
  const completed = isLive ? completedWeeksList() : historicalPlayedWeeks(season);
  const maxWeekShown = isLive ? 17 : Math.max(0, ...completed);
  const displayWeeks = completed.map(w => w + 1).filter(w => w <= maxWeekShown);
  if (!displayWeeks.length) {
    el.innerHTML = `
      <h2 class="section-title">Power Rankings</h2>
      <p class="card-note">Power rankings are set at the start of each week from the completed results before it, so the first ranking appears once Week 1 is final.</p>`;
    return;
  }

  if (!selectedPowerWeek || !displayWeeks.includes(selectedPowerWeek)) {
    selectedPowerWeek = displayWeeks[displayWeeks.length - 1];
  }
  const currentWeek = selectedPowerWeek;
  const dataWeek = currentWeek - 1;                       // results used
  const previousWeek = displayWeeks.includes(currentWeek - 1) ? currentWeek - 1 : null;

  const lockedPow = isLive ? getLockedPower(currentWeek) : null;
  const rankings = lockedPow
    ? lockedPow.rankings.map(r => ({
        ...r,
        team: state.current.teams.find(t => t.roster_id === r.roster_id) || { roster_id: r.roster_id, team_name: `Roster ${r.roster_id}` },
      }))
    : (isLive ? computePowerRankings(dataWeek) : computeHistoricalPowerRankings(season, dataWeek));
  if (!rankings) { el.innerHTML = ''; return; }

  const prevRankings = (previousWeek && !lockedPow)
    ? (isLive ? computePowerRankings(previousWeek - 1) : computeHistoricalPowerRankings(season, previousWeek - 1))
    : null;
  const idOf = (r) => isLive ? r.team.roster_id : r.owner;
  const prevRankById = new Map();
  if (lockedPow) Object.entries(lockedPow.prevRanks || {}).forEach(([k, v]) => prevRankById.set(Number(k), v));
  else if (prevRankings) prevRankings.forEach((r, i) => prevRankById.set(idOf(r), i + 1));
  // If last week's ranking was locked or hand-corrected, movement is measured
  // against THAT ranking, so corrections carry forward.
  const prevLockedPow = isLive ? getLockedPower(currentWeek - 1) : null;
  if (prevLockedPow) {
    prevRankById.clear();
    prevLockedPow.rankings.forEach((r, i) => prevRankById.set(r.roster_id, i + 1));
  }

  const movementCell = (id, currentRank) => {
    if (!prevRankById.has(id)) return `<span class="card-note">New</span>`;
    const prevRank = prevRankById.get(id);
    const delta = prevRank - currentRank; // positive = moved up
    if (delta === 0) return `<span class="card-note">–</span>`;
    const cls = delta > 0 ? 'move-up' : 'move-down';
    const arrow = delta > 0 ? '▲' : '▼';
    return `<span class="${cls}">${arrow} ${Math.abs(delta)}</span>`;
  };

  const rows = rankings.map((r, i) => {
    const id = idOf(r);
    const rank = i + 1;
    const label = isLive ? liveTeamLabel(r.team) : ownerTeamLabel(r.owner);
    return `<tr class="${i === 0 ? 'rank-1' : ''}">
      <td data-sort-value="${rank}">${rank}</td>
      <td data-sort-value="${prevRankById.has(id) ? (prevRankById.get(id) - rank) : 999}">${movementCell(id, rank)}</td>
      <td class="name-cell">${label}${isLive ? playoffIcon(r.team.roster_id) : ''}</td>
      <td data-sort-value="${r.wins ?? 0}">${r.wins ?? 0}-${r.losses ?? 0}${r.ties ? `-${r.ties}` : ''}</td>
      <td data-sort-value="${r.seasonAvg}">${r.seasonAvg.toFixed(1)}</td>
      <td data-sort-value="${r.recentAvg}">${r.recentAvg.toFixed(1)}</td>
      <td data-sort-value="${r.powerScore}"><strong>${r.powerScore.toFixed(0)}</strong></td>
    </tr>`;
  }).join('');


  el.innerHTML = `
    <h2 class="section-title">Power Rankings</h2>
    <div class="year-select">
      ${years.map(y => `<button data-year="${y}" class="${y === selectedPowerYear ? 'active' : ''}">${y}${y === liveYear ? ' (live)' : ''}</button>`).join('')}
    </div>
    <div class="year-select">
      ${displayWeeks.map(w => `<button data-week="${w}" class="${w === currentWeek ? 'active' : ''}">Wk ${w}</button>`).join('')}
    </div>
    <p class="card-note" style="margin:8px 0 12px;">${selectedPowerYear} Week ${currentWeek} rankings — set at the start of the week from completed results through Week ${dataWeek}, so they stay put while the week's games are played. Blends record (40%), season scoring average (30%), and last-3-week form (30%) into one score out of 100. Movement compares to the Week ${previousWeek ?? '–'} ranking.${lockedPow ? (lockedPow.edited ? ' 🔒 Locked (hand-corrected) — these won\'t change.' : ' 🔒 Locked — these won\'t change.') : ''}</p>
    <table class="sortable">
      <thead><tr>
        <th data-sort-key="rank" data-sort-type="num">#</th>
        <th data-sort-key="move" data-sort-type="num">Move</th>
        <th data-sort-key="team">Team</th>
        <th data-sort-key="record" data-sort-type="num">Record</th>
        <th data-sort-key="avg" data-sort-type="num">Season Avg</th>
        <th data-sort-key="last3" data-sort-type="num">Last 3 Avg</th>
        <th data-sort-key="power" data-sort-type="num">Power Score</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
  `;
  bindSortables(el);

  el.querySelectorAll('.year-select')[0].addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-year]');
    if (!btn) return;
    selectedPowerYear = Number(btn.dataset.year);
    selectedPowerWeek = null;
    renderPowerRankingsSection();
  });
  el.querySelectorAll('.year-select')[1].addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-week]');
    if (!btn) return;
    selectedPowerWeek = Number(btn.dataset.week);
    renderPowerRankingsSection();
  });
}


/* ---------------- Matchup Previews ----------------
   Projected scores + win probability for a chosen week, computed from each
   team's starters' Sleeper projections. Defaults to the next week that
   hasn't been played yet (nobody's scored any points). Win probability is a
   principled estimate, not a real one: Sleeper doesn't publish a variance/
   confidence figure per player, so we assume each starter's actual score
   varies from their projection by roughly 40% of that projection (floor of
   4 points, so low-projection players like kickers/DEF still carry some
   uncertainty), combine those in quadrature per team, and use a normal
   approximation for the win probability. Treat the percentages as a
   reasonable estimate, not gospel. */

let selectedPreviewWeek = null;

function erf(x) {
  // Abramowitz-Stegun approximation.
  const sign = x < 0 ? -1 : 1;
  x = Math.abs(x);
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const t = 1 / (1 + p * x);
  const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return sign * y;
}

function normCdf(z) {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

function getTeamLastResult(rosterId, beforeWeek) {
  const played = playedWeeksList().filter(w => beforeWeek === undefined || w < beforeWeek);
  for (let i = played.length - 1; i >= 0; i--) {
    const w = played[i];
    const wk = state.current.matchups_by_week[String(w)];
    const entry = wk.find(m => m.roster_id === rosterId);
    if (!entry) continue;
    const opp = entry.matchup_id == null ? null : wk.find(m => m.matchup_id === entry.matchup_id && m.roster_id !== rosterId);
    if (!opp) continue;
    const score = entry.points || 0, oppScore = opp.points || 0;
    const result = score > oppScore ? 'W' : (score < oppScore ? 'L' : 'T');
    return { week: w, score, oppScore, result, margin: Math.abs(score - oppScore) };
  }
  return null;
}

function lastResultLine(last) {
  if (!last) return 'First game of the season';
  const sign = last.result === 'L' ? '−' : '+';
  return `Wk${last.week}: ${last.result} ${last.score.toFixed(1)}–${last.oppScore.toFixed(1)} (${sign}${last.margin.toFixed(1)})`;
}

/* The closest projected matchup for a given week, used to flag Game of the
   Week -- computed once and shared between the Preview cards and the
   actual-results cards so both agree on the same game. Regular season only
   (weeks 1-14; playoffs run 15-17 for this league). */
/* ---- Locked weekly previews ----
   Once a week is locked on the Administration tab, its matchup projections,
   win %s, and Game of the Week are frozen from a saved snapshot instead of
   being recomputed from Sleeper's live (and constantly shifting) data. */
const LOCKED_PREVIEWS_KEY = 'ff_locked_previews';

function loadLockedPreviews() {
  const fromFile = state.lockedPreviewsFile || {};
  let fromLocal = {};
  try { fromLocal = JSON.parse(localStorage.getItem(LOCKED_PREVIEWS_KEY) || '{}'); } catch (e) { /* ignore */ }
  return { ...fromFile, ...fromLocal };   // a null in local = "unlocked here"
}

function saveLockedPreview(week, value) {
  let local = {};
  try { local = JSON.parse(localStorage.getItem(LOCKED_PREVIEWS_KEY) || '{}'); } catch (e) { local = {}; }
  local[`${state.current.season}:${week}`] = value;
  try { localStorage.setItem(LOCKED_PREVIEWS_KEY, JSON.stringify(local)); } catch (e) { /* ignore */ }
  clearLiveAwardsCache();   // Eberflus reads the lock
}

function saveLockedKey(key, value) {
  let local = {};
  try { local = JSON.parse(localStorage.getItem(LOCKED_PREVIEWS_KEY) || '{}'); } catch (e) { local = {}; }
  local[key] = value;
  try { localStorage.setItem(LOCKED_PREVIEWS_KEY, JSON.stringify(local)); } catch (e) { /* ignore */ }
  clearLiveAwardsCache();
}

// Power rankings can be hand-corrected for a week. A correction is stored
// under its own "<season>:<week>:power" key and wins over the snapshot taken
// when the week was locked (and over the live calculation).
function getLockedPower(week) {
  if (!state.current) return null;
  const all = loadLockedPreviews();
  const season = state.current.season;
  return all[`${season}:${week}:power`] || (all[`${season}:${week}`] || {}).power || null;
}
function saveLockedPower(week, value) { saveLockedKey(`${state.current.season}:${week}:power`, value); }

// Eberflus override for a week, stored beside the locks under
// "<season>:<week>:eberflus" so it publishes to GitHub with them.
//   { mode: 'none' }               -> nobody gets Eberflus that week
//   { mode: 'team', roster_id: N } -> that team gets it
//   no key / null                  -> Auto (computed)
function getEberflusOverride(week) {
  if (!state.current) return null;
  return loadLockedPreviews()[`${state.current.season}:${week}:eberflus`] || null;
}
function saveEberflusOverride(week, value) { saveLockedKey(`${state.current.season}:${week}:eberflus`, value); }

// Game of the Week override for any week, playoffs included. Stored under
// "<season>:<week>:gow" so re-locking or unlocking a week can't undo it.
//   { mode: 'none' }              -> no Game of the Week
//   { mode: 'game', pair: [A,B] } -> the game between those two roster ids
//   no key / null                 -> Auto (closest projected; none in playoffs)
function getGowOverride(week) {
  if (!state.current) return null;
  return loadLockedPreviews()[`${state.current.season}:${week}:gow`] || null;
}
function saveGowOverride(week, value) { saveLockedKey(`${state.current.season}:${week}:gow`, value); }

function getLockedPreview(week) {
  if (!state.current) return null;
  const lock = loadLockedPreviews()[`${state.current.season}:${week}`] || null;
  // A playoff-week lock taken before Sleeper set the bracket (Sleeper shows
  // placeholder pairings until then) doesn't match the real games: ignore it,
  // and the next Force Update re-locks the week with the right ones.
  if (lock && Number(week) >= PLAYOFF_FIRST_WEEK && Array.isArray(lock.previews) && !lockMatchesBracket(lock, Number(week))) return null;
  return lock;
}

/* Frozen copy of the Week N power rankings (built from completed results
   through Week N-1) plus the previous week's ranks for the Move column.
   Returns null if that week's ranking isn't available yet. */
function snapshotPowerRankings(week) {
  if (!state.current) return null;
  const completed = completedWeeksList();
  if (!completed.includes(week - 1)) return null;
  const rankings = computePowerRankings(week - 1);
  if (!rankings) return null;
  const strip = r => ({
    roster_id: r.team.roster_id, wins: r.wins, losses: r.losses, ties: r.ties,
    seasonAvg: r.seasonAvg, recentAvg: r.recentAvg, powerScore: r.powerScore,
  });
  const prevRanks = {};
  if (completed.includes(week - 2)) {
    const prev = computePowerRankings(week - 2);
    if (prev) prev.forEach((r, i) => { prevRanks[r.team.roster_id] = i + 1; });
  }
  return { rankings: rankings.map(strip), prevRanks, dataWeek: week - 1 };
}

/* ---- Auto-lock ----
   On Force Update, lock the CURRENT NFL week's previews + power rankings if
   they aren't locked yet (so you don't have to click Lock). Skips weeks you
   unlocked on purpose, and tops up an existing lock with power rankings once
   they become available. */
function autoLockCurrentWeek() {
  const c = state.current;
  if (!c || c.nfl_season_type !== 'regular' || c.nfl_week == null) return null;
  if (c.nfl_season != null && String(c.nfl_season) !== String(c.season)) return null;
  const week = Number(c.nfl_week);
  if (week < 1 || week > 17) return null;
  const wk = (c.matchups_by_week || {})[String(week)];
  if (!wk || !wk.length) return null;

  let local = {};
  try { local = JSON.parse(localStorage.getItem(LOCKED_PREVIEWS_KEY) || '{}'); } catch (e) { local = {}; }
  if (`${c.season}:${week}` in local && local[`${c.season}:${week}`] === null) return null;  // unlocked on purpose

  const existing = getLockedPreview(week);
  if (existing) {
    if (!existing.power && week >= 2) {
      const power = snapshotPowerRankings(week);
      if (power) { saveLockedPreview(week, { ...existing, power }); return `Week ${week} power rankings locked`; }
    }
    return null;
  }

  // No projections published yet -> the preview would just be season-average
  // guesses, and locking it would freeze that instead of the real thing.
  // Wait for a later Force Update that has them.
  if (!Object.keys((c.projections_by_week || {})[String(week)] || {}).length) return null;
  const previews = computeMatchupPreviews(week, true);
  if (!previews.length) return null;
  const started = wk.some(m => (m.points || 0) > 0);
  saveLockedPreview(week, {
    lockedAt: `${new Date().toLocaleString()} (auto${started ? ', after games had started' : ''})`,
    previews,
    gow: pickGameOfWeek(previews, week),
    power: snapshotPowerRankings(week),
  });
  return `Week ${week} auto-locked${started ? ' (games had already started — double-check the scores)' : ''}`;
}

/* ---- One-click publish to GitHub ----
   Saves data/locked_previews.json straight into the repo through GitHub's
   API, so nobody has to download and upload the file. The token lives only
   in this browser. */
const GH_SETTINGS_KEY = 'ff_gh_publish';
function ghSettings() { try { return JSON.parse(localStorage.getItem(GH_SETTINGS_KEY) || '{}'); } catch (e) { return {}; } }
function saveGhSettings(o) { try { localStorage.setItem(GH_SETTINGS_KEY, JSON.stringify(o)); } catch (e) { /* ignore */ } }

function guessRepo() {
  if (!location.hostname.endsWith('.github.io')) return '';
  const owner = location.hostname.split('.')[0];
  const seg = location.pathname.split('/').filter(Boolean)[0];
  return seg && !seg.includes('.') ? `${owner}/${seg}` : `${owner}/${owner}.github.io`;
}

async function publishLocks() {
  const st = ghSettings();
  if (!st.token || !st.repo) throw new Error('add your repo and token first');
  const path = st.path || 'data/locked_previews.json';
  const api = `https://api.github.com/repos/${st.repo}/contents/${path}`;
  const headers = { Authorization: `Bearer ${st.token}`, Accept: 'application/vnd.github+json' };

  // Read what's already in the repo so we merge into it instead of overwriting
  // locks made from another browser.
  let sha, existing = {};
  const got = await fetch(api, { headers, cache: 'no-store' });
  if (got.ok) {
    const info = await got.json();
    sha = info.sha;
    try { existing = JSON.parse(decodeURIComponent(escape(atob((info.content || '').replace(/\n/g, ''))))) || {}; } catch (e) { existing = {}; }
  } else if (got.status !== 404) {
    throw new Error(`GitHub answered ${got.status} — check the repo name and token`);
  }

  let local = {};
  try { local = JSON.parse(localStorage.getItem(LOCKED_PREVIEWS_KEY) || '{}'); } catch (e) { local = {}; }
  const merged = Object.fromEntries(Object.entries({ ...existing, ...local }).filter(([, v]) => v));

  const body = {
    message: 'Update locked weekly previews',
    content: btoa(unescape(encodeURIComponent(JSON.stringify(merged, null, 2)))),
    ...(sha ? { sha } : {}),
  };
  const put = await fetch(api, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!put.ok) throw new Error(`GitHub answered ${put.status}: ${(await put.text()).slice(0, 140)}`);
}

// The file's current sha, read from its folder listing (works at any file
// size, unlike reading the file itself). undefined = file doesn't exist yet.
async function ghShaOf(st, path, headers) {
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  const name = path.split('/').pop();
  const res = await fetch(`https://api.github.com/repos/${st.repo}/contents/${dir}`, { headers, cache: 'no-store' });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`GitHub answered ${res.status} — check the repo name and token`);
  const list = await res.json();
  const hit = Array.isArray(list) ? list.find(f => f.name === name) : null;
  return hit ? hit.sha : undefined;
}

// Saves the live-season pull as data/current_season.json in the repo, so
// everyone visiting the site sees it -- not just the browser that pulled it.
async function publishSnapshot(data) {
  const st = ghSettings();
  if (!st.token || !st.repo) throw new Error('add your repo and token first');
  if (!data) throw new Error('no season data to publish — run Force Update first');
  const path = st.snapshotPath || 'data/current_season.json';
  const headers = { Authorization: `Bearer ${st.token}`, Accept: 'application/vnd.github+json' };
  const sha = await ghShaOf(st, path, headers);
  const json = JSON.stringify(data);
  const body = {
    message: `Update season data (${data.fetched_at || 'Force Update'})`,
    content: btoa(unescape(encodeURIComponent(json))),
    ...(sha ? { sha } : {}),
  };
  const put = await fetch(`https://api.github.com/repos/${st.repo}/contents/${path}`, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!put.ok) throw new Error(`GitHub answered ${put.status}: ${(await put.text()).slice(0, 140)}`);
  return Math.round(json.length / 1024);
}

async function autoPublishSnapshot(data) {
  const st = ghSettings();
  if (!st.token || !st.repo) return 'not published — GitHub publish isn\'t set up, so only this browser has it';
  if (st.autoPublish === false) return 'not published — auto-publish is off (use "Publish season data now")';
  try { const kb = await publishSnapshot(data); return `season data published ✓ (${kb} KB, live for everyone in about a minute)`; }
  catch (e) { return `season data NOT published: ${e.message}`; }
}

async function autoPublish() {
  const st = ghSettings();
  if (!st.token || !st.repo || st.autoPublish === false) return null;
  try { await publishLocks(); return 'published to GitHub ✓ (live in about a minute)'; }
  catch (e) { return `couldn't publish to GitHub: ${e.message}`; }
}

// The closest projected matchup, regular season only (weeks 1-14).
function pickGameOfWeek(previews, week) {
  if (week > 14 || !previews.length) return null;
  let best = null;
  previews.forEach(p => { if (!best || p.margin < best.margin) best = p; });
  return best ? [best.rosterA, best.rosterB] : null;
}

function computeGameOfWeekPair(week) {
  const ov = getGowOverride(week);
  if (ov && ov.mode === 'none') return null;
  if (ov && ov.mode === 'game' && Array.isArray(ov.pair)) return new Set(ov.pair);
  return autoGameOfWeekPair(week);
}

// What Auto gives: the locked pick, else the closest projected matchup.
function autoGameOfWeekPair(week) {
  if (week > 14) return null;
  const locked = getLockedPreview(week);
  if (locked && locked.gow) return new Set(locked.gow);
  const pair = pickGameOfWeek(computeMatchupPreviews(week), week);
  return pair ? new Set(pair) : null;
}

/* The last time these two specific teams played each other, within the
   current live season (historical archive years don't store per-week
   opponent pairings, only weekly awards/bench data, so this can't reach
   back further than the current season). */
function getHeadToHead(rosterA, rosterB, beforeWeek) {
  const played = playedWeeksList().filter(w => beforeWeek === undefined || w < beforeWeek);
  for (let i = played.length - 1; i >= 0; i--) {
    const w = played[i];
    const wk = state.current.matchups_by_week[String(w)];
    const entryA = wk.find(m => m.roster_id === rosterA);
    if (!entryA) continue;
    const entryB = entryA.matchup_id == null ? null : wk.find(m => m.matchup_id === entryA.matchup_id && m.roster_id === rosterB);
    if (!entryB) continue;
    return { week: w, scoreA: entryA.points || 0, scoreB: entryB.points || 0, year: Number(state.current.season) };
  }

  // Not met yet this season -- check past seasons. Historical years get
  // their matchup pairings straight from each Week tab's Winner/Loser
  // columns in the Excel files (parse_history.py), so this works for every
  // archived year (2022-2025), not just ones pulled from Sleeper. Most
  // recent year first, so a rematch from last year takes priority over one
  // from further back.
  const teamA = state.current.teams.find(t => t.roster_id === rosterA);
  const teamB = state.current.teams.find(t => t.roster_id === rosterB);
  const ownerA = teamA ? liveTeamOwner(teamA) : null;
  const ownerB = teamB ? liveTeamOwner(teamB) : null;
  if (!ownerA || !ownerB) return null;

  const histSeasons = [...(state.history?.seasons || [])].sort((a, b) => b.year - a.year);
  for (const season of histSeasons) {
    const weeks = Object.keys(season.matchups || {}).map(Number).sort((a, b) => b - a);
    for (const w of weeks) {
      const entries = season.matchups[String(w)] || [];
      const match = entries.find(e =>
        (e.owner_a === ownerA && e.owner_b === ownerB) || (e.owner_a === ownerB && e.owner_b === ownerA)
      );
      if (!match) continue;
      const scoreA = match.owner_a === ownerA ? match.score_a : match.score_b;
      const scoreB = match.owner_a === ownerA ? match.score_b : match.score_a;
      return { week: w, scoreA, scoreB, year: season.year };
    }
  }
  return null;
}

function teamActualAverageSoFar(rosterId, beforeWeek) {
  const played = playedWeeksList().filter(w => beforeWeek === undefined || w < beforeWeek);
  const scores = [];
  played.forEach(w => {
    const wk = state.current.matchups_by_week[String(w)];
    const entry = wk && wk.find(m => m.roster_id === rosterId);
    if (entry) scores.push(entry.points || 0);
  });
  return scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
}

function computeMatchupPreviews(week, ignoreLock = false) {
  if (!ignoreLock) {
    const locked = getLockedPreview(week);
    if (locked && Array.isArray(locked.previews)) return locked.previews;
  }
  const c = state.current;
  const wk = c && (c.matchups_by_week || {})[String(week)];
  if (!wk || !wk.length) return [];
  const proj = (c.projections_by_week || {})[String(week)] || {};
  const teamByRoster = {};
  c.teams.forEach(t => { teamByRoster[t.roster_id] = liveTeamLabel(t); });

  // Playoff weeks: pairings come from the winners + toilet bowl brackets,
  // not Sleeper's matchup ids (byes and not-yet-set games have none).
  let pairs;
  if (week >= PLAYOFF_FIRST_WEEK) {
    const sched = playoffSchedule();
    if (!sched) return [];
    const entry = (id) => wk.find(m => m.roster_id === id) || { roster_id: id, starters: [] };
    pairs = sched.games.filter(g => g.week === week && g.t1 != null && g.t2 != null)
      .map(g => Object.assign([entry(g.t1), entry(g.t2)], { label: g.label }));
  } else {
    const byMatchup = {};
    wk.forEach(m => { if (m.matchup_id == null) return; (byMatchup[m.matchup_id] = byMatchup[m.matchup_id] || []).push(m); });
    pairs = Object.values(byMatchup).filter(pair => pair.length >= 2);
  }

  // A starter contributes to the projection only if it's a real player with
  // a published projection that week -- an unfilled roster slot (Sleeper
  // uses "0" as a placeholder) or a player missing from that week's
  // projections feed is skipped rather than silently counted as 0 points.
  // If a team ends up with NO valid projected starters at all (lineup not
  // set yet, projections feed incomplete, etc.), fall back to that team's
  // own scoring average so far rather than showing a false 0.0 projection
  // that would otherwise make the matchup look like a 100%-0% lock.
  const teamProjection = (m) => {
    let total = 0, variance = 0, validCount = 0;
    (m.starters || []).forEach(pid => {
      if (!pid || pid === '0') return;
      const p = proj[String(pid)];
      if (typeof p !== 'number') return;
      const sd = Math.max(4, p * 0.4);
      total += p;
      variance += sd * sd;
      validCount++;
    });
    let usedFallback = false;
    if (validCount === 0) {
      const avg = teamActualAverageSoFar(m.roster_id, week);
      if (avg !== null) {
        total = avg;
        variance = Math.pow(Math.max(15, avg * 0.2), 2);
        usedFallback = true;
      }
    }
    return { total, variance, usedFallback };
  };

  return pairs
    .map((pair) => {
      const [a, b] = pair;
      const pa = teamProjection(a);
      const pb = teamProjection(b);
      const diff = pa.total - pb.total;
      const sd = PREVIEW_DIFF_SD;
      const probA = normCdf(diff / sd);
      return {
        teamA: teamByRoster[a.roster_id] || a.roster_id,
        teamB: teamByRoster[b.roster_id] || b.roster_id,
        rosterA: a.roster_id,
        rosterB: b.roster_id,
        projA: pa.total,
        projB: pb.total,
        probA: probA * 100,
        probB: (1 - probA) * 100,
        margin: Math.abs(diff),
        fallbackA: pa.usedFallback,
        fallbackB: pb.usedFallback,
        sd,
        label: pair.label || null,
      };
    });
}

function renderPreviewSection() {
  const el = document.getElementById('preview-section');
  if (!el || !state.current) { if (el) el.innerHTML = ''; return; }

  const weeks = Object.keys(state.current.matchups_by_week || {}).map(Number).sort((a, b) => a - b);
  if (!weeks.length) { el.innerHTML = ''; return; }

  if (!selectedPreviewWeek || !weeks.includes(selectedPreviewWeek)) {
    const unplayed = weeks.find(w => {
      const wk = state.current.matchups_by_week[String(w)];
      return wk.every(m => !m.points);
    });
    selectedPreviewWeek = unplayed ?? weeks[weeks.length - 1];
  }

  const previews = computeMatchupPreviews(selectedPreviewWeek);
  const gowPair = computeGameOfWeekPair(selectedPreviewWeek);
  const lockedInfo = getLockedPreview(selectedPreviewWeek);
  const scoringSrc = (state.current.projection_scoring || {})[String(selectedPreviewWeek)];
  const scoringNote = scoringSrc === 'league' ? ' Projected scores use your league\'s scoring settings.'
    : scoringSrc === 'generic' ? ' Projected scores use Sleeper\'s generic PPR points (league scoring couldn\'t be applied).' : '';
  const lockNote = lockedInfo ? ` 🔒 Locked ${lockedInfo.lockedAt} — projections and Game of the Week won't change.` : '';

  const cards = previews.map((p) => {
    const aFav = p.probA >= p.probB;
    const isGow = gowPair && gowPair.has(p.rosterA) && gowPair.has(p.rosterB);
    const lastA = getTeamLastResult(p.rosterA, selectedPreviewWeek);
    const lastB = getTeamLastResult(p.rosterB, selectedPreviewWeek);
    const h2h = getHeadToHead(p.rosterA, p.rosterB, selectedPreviewWeek);

    const gameLabel = p.label || playoffLabelForPair(selectedPreviewWeek, p.rosterA, p.rosterB);
    const projectionsCard = `<div class="card matchup-card${isGow ? ' game-of-week' : ''}">
      ${isGow ? `<div class="gow-badge">🔥 Game of the Week</div>` : ''}
      ${gameLabel ? `<div class="card-label">${gameLabel}</div>` : ''}
      <div class="matchup-row"><span class="name">${p.teamA}</span><span class="stat">${p.projA.toFixed(1)} — ${aFav ? `<strong>${p.probA.toFixed(0)}%</strong>` : `${p.probA.toFixed(0)}%`}</span></div>
      ${p.fallbackA ? `<div class="matchup-last">Lineup/projections unavailable — using season avg</div>` : ''}
      <div class="matchup-last">${lastResultLine(lastA)}</div>
      <div class="matchup-row"><span class="name">${p.teamB}</span><span class="stat">${p.projB.toFixed(1)} — ${!aFav ? `<strong>${p.probB.toFixed(0)}%</strong>` : `${p.probB.toFixed(0)}%`}</span></div>
      ${p.fallbackB ? `<div class="matchup-last">Lineup/projections unavailable — using season avg</div>` : ''}
      <div class="matchup-last">${lastResultLine(lastB)}</div>
      <p class="card-note" style="margin-top:6px;">Projected margin: ${p.margin.toFixed(1)} pts</p>
    </div>`;

    const liveYearNum = Number(state.current.season);
    const h2hWhen = h2h ? (h2h.year === liveYearNum ? `Week ${h2h.week}` : `${h2h.year}, Week ${h2h.week}`) : null;
    let h2hBody = `<p class="card-note">Haven't played each other before.</p>`;
    if (h2h) {
      const aWon = h2h.scoreA > h2h.scoreB;
      const winnerLabel = aWon ? p.teamA : p.teamB;
      const loserLabel = aWon ? p.teamB : p.teamA;
      const margin = Math.abs(h2h.scoreA - h2h.scoreB);
      h2hBody = `
        <div class="matchup-row"><span class="name">${winnerLabel}</span><span class="stat">W ${(aWon ? h2h.scoreA : h2h.scoreB).toFixed(1)}</span></div>
        <div class="matchup-row"><span class="name">${loserLabel}</span><span class="stat">L ${(aWon ? h2h.scoreB : h2h.scoreA).toFixed(1)}</span></div>
        <p class="card-note" style="margin-top:4px;">${h2hWhen} — won by ${margin.toFixed(1)}</p>
      `;
    }
    const h2hCard = `<div class="card matchup-card">
      <div class="card-label">Last Meeting</div>
      ${h2hBody}
    </div>`;

    return `<div class="matchup-pair">${projectionsCard}${h2hCard}</div>`;
  }).join('');

  el.innerHTML = `
    <h2 class="section-title">Matchup Previews</h2>
    <div class="year-select">
      ${weeks.map(w => `<button data-week="${w}" class="${w === selectedPreviewWeek ? 'active' : ''}">Wk ${w}</button>`).join('')}
    </div>
    <p class="card-note" style="margin:8px 0 16px;">Win % and margins are estimates from Sleeper's player projections, not guarantees — treat close ones as coin flips. "Last Meeting" checks this season first, then past seasons where available.${scoringNote}${lockNote}</p>
    ${playoffPreviewExtras(selectedPreviewWeek, cards)}
  `;

  el.querySelectorAll('.year-select button').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedPreviewWeek = Number(btn.dataset.week);
      renderPreviewSection();
    });
  });
}

/* ---------------- Season Archive & Records (merged, side by side) ---------------- */

function renderArchive() {
  const el = document.getElementById('panel-archive');
  const histYears = (state.history?.seasons || []).map(s => s.year).filter(Boolean);
  const liveYear = state.current ? Number(state.current.season) : null;
  const years = Array.from(new Set([...histYears, ...(liveYear ? [liveYear] : [])])).sort((a, b) => a - b);

  if (!years.length) {
    el.innerHTML = `<div class="empty-state"><div class="display">No archive data</div></div>`;
    return;
  }
  if (!selectedYear) selectedYear = liveYear || Math.max(...years);

  el.innerHTML = `
    <div class="year-select">
      ${years.map(y => {
        const hs = (state.history?.seasons || []).find(s => s.year === y);
        return `<button data-year="${y}" class="${y === selectedYear ? 'active' : ''}">${y}${hs && hs.note ? '*' : ''}${y === liveYear ? ' (live)' : ''}</button>`;
      }).join('')}
    </div>
    <div class="two-col">
      <div id="archive-body"></div>
      <div id="top10-body"></div>
    </div>
    <div id="career-body"></div>
  `;

  el.querySelectorAll('.year-select button').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedYear = Number(btn.dataset.year);
      el.querySelectorAll('.year-select button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      renderArchiveBody(liveYear);
    });
  });

  renderArchiveBody(liveYear);
  renderTop10Body();
  renderCareerBody();
}

function renderArchiveBody(liveYear) {
  const body = document.getElementById('archive-body');

  if (liveYear && selectedYear === liveYear) {
    renderLiveArchiveBody(body);
    return;
  }

  const season = state.history.seasons.find(s => s.year === selectedYear);
  if (!season) { body.innerHTML = ''; return; }

  let warn = '';
  if (season.standings_suspect_stale) {
    warn = `<div class="warn">Heads up: this season's PF/PA/waiver numbers look like a copy-paste of the prior year in the source spreadsheet. Win-loss records below are correct — the PF/PA columns may not be.</div>`;
  }

  // The sheet's "Final Standings" column is frozen at 2022's results in
  // most years and never updated, so by default we don't use it to rank or
  // crown a winner -- EXCEPT for years explicitly verified trustworthy
  // (see TRUSTED_FINAL_STANDINGS_YEARS in parse_history.py), where it's the
  // real final result and we sort by it and crown the champion.
  const trusted = !!season.final_standings_trusted;
  const legacy = !!season.summary_only;   // ESPN era: totals only, no playoff W
  const wl = [...season.win_loss_records].sort((a, b) => {
    if (trusted) {
      const sa = a.final_standing ?? 999, sb = b.final_standing ?? 999;
      if (sa !== sb) return sa - sb;
    }
    const wDiff = (b.wins ?? 0) - (a.wins ?? 0);
    if (wDiff !== 0) return wDiff;
    return (a.losses ?? 0) - (b.losses ?? 0);
  });
  const standingsByOwner = {};
  (season.standings || []).forEach(s => { if (s.owner) standingsByOwner[s.owner] = s; });

  const rows = wl.map((t, i) => {
    const extra = standingsByOwner[t.owner];
    const pf = extra?.pf ?? extra?.fp;
    const pa = extra?.pa;
    const isChamp = season.champion === t.owner;
    const isRunnerUp = season.runner_up === t.owner;
    const isLast = season.last_place === t.owner;
    return `<tr>
      ${trusted ? `<td data-sort-value="${t.final_standing ?? 999}">${t.final_standing ?? '-'}</td>` : ''}
      <td class="name-cell">${legacy ? ownerLabel(t.owner) : ownerTeamLabel(t.owner)}${isChamp ? ' 🏆' : ''}${isRunnerUp ? ' 🥈' : ''}${isLast ? ' 🚽' : ''}</td>
      <td data-sort-value="${t.wins ?? 0}">${t.wins}-${t.losses}${t.ties ? `-${t.ties}` : ''}</td>
      ${legacy ? '' : `<td data-sort-value="${t.playoff_wins ?? 0}">${t.playoff_wins ?? 0}</td>`}
      <td data-sort-value="${pf ?? -1}">${pf ?? '-'}</td>
      <td data-sort-value="${pa ?? -1}">${pa ?? '-'}</td>
    </tr>`;
  }).join('');

  // ESPN-era years have no team names on record, so show the owner only
  // (the registry's team names are from 2022 and would be wrong there).
  const lbl = o => legacy ? ownerLabel(o) : ownerTeamLabel(o);
  const champLine = season.champion
    ? `<strong>${lbl(season.champion)}</strong> won the league${season.runner_up ? `, beating <strong>${lbl(season.runner_up)}</strong> in the final` : ''}.${season.last_place ? ` <strong>${lbl(season.last_place)}</strong> finished last 🚽.` : ''}`
    : `This league's actual champion isn't tracked reliably in the source data for this year.`;

  body.innerHTML = `
    ${warn}
    <h2 class="section-title">${selectedYear} Win-Loss Records</h2>
    <p class="card-note" style="margin-bottom:12px;">${trusted
      ? `Sorted by final standing. ${champLine} Click any column header to re-sort.`
      : `Sorted by regular-season record by default (the full 1st-10th standings aren't reliable in the source data for this year — see "Administration" tab) — but the champion/runner-up shown below are verified. ${champLine} Click any column header to re-sort.`}</p>
    <table class="sortable">
      <thead><tr>
        ${trusted ? `<th data-sort-key="standing" data-sort-type="num">Standing</th>` : ''}
        <th data-sort-key="team">Team</th>
        <th data-sort-key="record" data-sort-type="num">Record</th>
        ${legacy ? '' : `<th data-sort-key="playoff" data-sort-type="num">Playoff W</th>`}
        <th data-sort-key="pf" data-sort-type="num">PF</th>
        <th data-sort-key="pa" data-sort-type="num">PA</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${legacy ? `<p class="card-note" style="margin-top:10px;">ESPN era (2012–2021): season totals only, from the commissioner's records. No weekly scores, awards, or playoff records for these years.</p>` : ''}
    ${season.note ? `<p class="card-note" style="margin-top:6px;">* ${season.note}</p>` : ''}
  `;
  bindSortables(body);
}

function renderLiveArchiveBody(body) {
  const teams = [...state.current.teams].sort((a, b) => {
    const wDiff = (b.wins ?? 0) - (a.wins ?? 0);
    if (wDiff !== 0) return wDiff;
    return (a.losses ?? 0) - (b.losses ?? 0);
  });

  const rows = teams.map(t => `<tr>
    <td class="name-cell">${liveTeamLabel(t)}</td>
    <td data-sort-value="${t.wins ?? 0}">${t.wins ?? 0}-${t.losses ?? 0}${t.ties ? `-${t.ties}` : ''}</td>
    <td data-sort-value="${t.fpts ?? 0}">${(t.fpts ?? 0).toFixed(1)}</td>
    <td data-sort-value="${t.fpts_against ?? 0}">${(t.fpts_against ?? 0).toFixed(1)}</td>
  </tr>`).join('');

  body.innerHTML = `
    <h2 class="section-title">${state.current.season} Win-Loss Records (live)</h2>
    <p class="card-note" style="margin-bottom:12px;">Pulled straight from Sleeper — updates every time you run Force Update. Team names shown are this year's Sleeper names, with each owner's real first name alongside them.</p>
    <table class="sortable">
      <thead><tr>
        <th data-sort-key="team">Team</th>
        <th data-sort-key="record" data-sort-type="num">Record</th>
        <th data-sort-key="pf" data-sort-type="num">PF</th>
        <th data-sort-key="pa" data-sort-type="num">PA</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
  `;
  bindSortables(body);
}

function computeTop10Scores() {
  // Top 10 single-week scores: historical scores come pre-computed from
  // parse_history.py's "Past history" tab parsing, but that only covers
  // archived years -- the live season's weekly scores are merged in here
  // from Sleeper data so a big week right now shows up immediately instead
  // of waiting for the season to be archived. Anything from the live season
  // that's actually in the top 10 gets a * since it's provisional (the
  // season isn't finalized yet, so it could still be bumped by a bigger
  // week before the year is archived).
  const historicalScores = (state.history?.all_time_top_scores || []).map(r => ({ ...r, live: false }));
  const liveScores = [];
  if (state.current) {
    const liveYearNum = Number(state.current.season);
    Object.entries(state.current.matchups_by_week || {}).forEach(([week, wk]) => {
      wk.forEach(m => {
        if (!m.points) return;
        const team = state.current.teams.find(t => t.roster_id === m.roster_id);
        const owner = team ? liveTeamOwner(team) : null;
        if (!owner) return;
        liveScores.push({ owner, points: m.points, year: liveYearNum, week: Number(week), roster_id: m.roster_id, live: true });
      });
    });
  }
  return [...historicalScores, ...liveScores].sort((a, b) => (b.points || 0) - (a.points || 0)).slice(0, 10);
}

function renderTop10Body() {
  const body = document.getElementById('top10-body');
  if (!body) return;

  const topScores = computeTop10Scores();
  const scoreRows = topScores.map((r, i) => `
    <tr class="${i === 0 ? 'rank-1' : ''}">
      <td data-sort-value="${i + 1}">${i + 1}</td>
      <td class="name-cell">${ownerLabel(r.owner)}</td>
      <td data-sort-value="${r.points ?? 0}">${r.points}${r.live ? ' *' : ''}</td>
      <td data-sort-value="${r.year ?? 0}">${r.year}, wk ${r.week}</td>
    </tr>`).join('');
  const hasLiveEntry = topScores.some(r => r.live);

  body.innerHTML = `
    <h2 class="section-title">Top 10 Single-Week Scores</h2>
    <table class="sortable">
      <thead><tr>
        <th data-sort-key="rank" data-sort-type="num">#</th>
        <th data-sort-key="owner">Owner</th>
        <th data-sort-key="points" data-sort-type="num">Points</th>
        <th data-sort-key="when" data-sort-type="num">When</th>
      </tr></thead>
      <tbody>${scoreRows}</tbody>
    </table>
    ${hasLiveEntry ? `<p class="card-note" style="margin-top:8px;">* from the season in progress — provisional, since the year isn't archived yet.</p>` : ''}
  `;
  bindSortables(body);
}

let selectedCareerEra = 'all';   // 'all' = 2012-present, 'sleeper' = 2022-present

function renderCareerBody() {
  const body = document.getElementById('career-body');
  if (!body) return;
  const hasSleeperSplit = !!state.history?.career_totals_sleeper;
  if (!hasSleeperSplit) selectedCareerEra = 'all';
  const careerSource = selectedCareerEra === 'sleeper' ? state.history.career_totals_sleeper : state.history.career_totals;
  const seasonYears = (state.history?.seasons || [])
    .filter(s => selectedCareerEra === 'all' || s.era !== 'espn').map(s => s.year);
  const firstYear = seasonYears.length ? Math.min(...seasonYears) : null;

  // Career totals (win-loss + PF/PA) come pre-computed from parse_history.py
  // for the archived (2022-2025) seasons, which already skips the flagged-
  // stale 2024 standings tab. The live season is merged in on top of that
  // using the Sleeper-username-to-owner mapping -- PF/PA come from Sleeper's
  // own cumulative roster totals, so this is a genuine running total that's
  // current as of whenever Force Update was last run, not a snapshot.
  const career = {};
  Object.entries(careerSource || {}).forEach(([owner, c]) => {
    career[owner] = { ...c };
  });
  if (state.current) {
    state.current.teams.forEach(t => {
      const owner = liveTeamOwner(t);
      if (!owner) return;
      const c = career[owner] = career[owner] || { wins: 0, losses: 0, ties: 0, playoff_wins: 0, pf: 0, pa: 0, championships: 0, runner_ups: 0, last_places: 0 };
      c.wins += t.wins || 0;
      c.losses += t.losses || 0;
      c.ties += t.ties || 0;
      c.pf += t.fpts || 0;
      c.pa += t.fpts_against || 0;
    });
  }
  const careerRows = Object.entries(career)
    .sort((a, b) => (b[1].championships || 0) - (a[1].championships || 0) || b[1].wins - a[1].wins)
    .map(([owner, c]) => {
      const pct = c.wins / Math.max(1, c.wins + c.losses + c.ties) * 100;
      return `
      <tr class="${(c.championships || 0) > 0 ? 'rank-1' : ''}">
        <td class="name-cell">${ownerLabel(owner)}</td>
        <td data-sort-value="${c.championships || 0}">${c.championships || 0}</td>
        <td data-sort-value="${c.runner_ups || 0}">${c.runner_ups || 0}</td>
        <td data-sort-value="${c.last_places || 0}">${c.last_places || 0}</td>
        <td data-sort-value="${c.wins}">${c.wins}-${c.losses}${c.ties ? `-${c.ties}` : ''}</td>
        <td data-sort-value="${pct}">${pct.toFixed(1)}%</td>
        <td data-sort-value="${c.pf ?? 0}">${(c.pf ?? 0).toFixed(1)}</td>
        <td data-sort-value="${c.pa ?? 0}">${(c.pa ?? 0).toFixed(1)}</td>
      </tr>`;
    }).join('');

  body.innerHTML = `
    <h2 class="section-title">All-Time (Career)</h2>
    ${hasSleeperSplit ? `<div class="year-select" id="career-era">
      <button data-era="all" class="${selectedCareerEra === 'all' ? 'active' : ''}">All-time (2012–)</button>
      <button data-era="sleeper" class="${selectedCareerEra === 'sleeper' ? 'active' : ''}">Sleeper era (2022–)</button>
    </div>` : ''}
    <p class="card-note" style="margin-bottom:12px;">Running totals ${firstYear ? `from ${firstYear}` : 'across every archived season'} plus the live season in progress — PF/PA update automatically each time Force Update runs. Championships, runner-ups, and last-place finishes are commissioner-verified for every year.${selectedCareerEra === 'all' && hasSleeperSplit ? ' Playoff records aren\'t included for 2012–2021, and 2012\'s records carry a known discrepancy (see that season).' : ''}</p>
    <table class="sortable">
      <thead><tr>
        <th data-sort-key="owner">Owner</th>
        <th data-sort-key="championships" data-sort-type="num">🏆</th>
        <th data-sort-key="runnerups" data-sort-type="num">🥈</th>
        <th data-sort-key="lastplace" data-sort-type="num">🚽</th>
        <th data-sort-key="record" data-sort-type="num">Record</th>
        <th data-sort-key="pct" data-sort-type="num">Win %</th>
        <th data-sort-key="pf" data-sort-type="num">PF</th>
        <th data-sort-key="pa" data-sort-type="num">PA</th>
      </tr></thead>
      <tbody>${careerRows}</tbody>
    </table>
  `;
  bindSortables(body);
  body.querySelectorAll('#career-era button').forEach(btn => {
    btn.addEventListener('click', () => { selectedCareerEra = btn.dataset.era; renderCareerBody(); });
  });
}

/* ---------------- Awards ----------------
   Card grid, one card per award (like the original design). Year buttons on
   top; Week buttons underneath. "All Weeks" shows season/all-time totals;
   picking a specific week shows just that week's winner(s) for each award,
   sourced from the Week-tab data parse_history.py now pulls in. Picking a
   week while "All-Time" is selected shows that week's winner in every year. */

let selectedAwardsWeek = 'All Weeks';
let selectedAdminWeek = null;

const MANUAL_AWARDS_KEY = 'ff_manual_awards';

function loadManualAwards() {
  const fromFile = state.manualAwardsFile || {};
  let fromLocal = {};
  try { fromLocal = JSON.parse(localStorage.getItem(MANUAL_AWARDS_KEY) || '{}'); } catch (e) { /* ignore */ }
  return { ...fromFile, ...fromLocal };
}

function saveManualAward(year, week, award, data) {
  let all = {};
  try { all = JSON.parse(localStorage.getItem(MANUAL_AWARDS_KEY) || '{}'); } catch (e) { all = {}; }
  const key = `${year}:${week}:${award}`;
  all[key] = data;
  try { localStorage.setItem(MANUAL_AWARDS_KEY, JSON.stringify(all)); } catch (e) { /* ignore */ }
}

function getManualAward(year, week, award) {
  return loadManualAwards()[`${year}:${week}:${award}`] || null;
}

/* Computes the 6 auto-derivable weekly awards for the live/current season
   directly from Sleeper matchup + projections data. Cached per week since
   it's re-derived from raw data each render. */
const _liveAwardsCache = {};
function clearLiveAwardsCache() { Object.keys(_liveAwardsCache).forEach(k => delete _liveAwardsCache[k]); }

function computeLiveWeeklyAwards(week) {
  if (_liveAwardsCache[week] !== undefined) return _liveAwardsCache[week];
  const c = state.current;
  const wk = c && (c.matchups_by_week || {})[String(week)];
  if (!wk || !wk.length) return (_liveAwardsCache[week] = null);

  const proj = (c.projections_by_week || {})[String(week)] || {};
  const teamByRoster = {};
  c.teams.forEach(t => { teamByRoster[t.roster_id] = liveTeamLabel(t); });

  let kbz = null, instagib = null, gameover = null, pine = null, horseshoe = null, eberflus = null;
  const lockedPrev = getLockedPreview(week);
  let eberflusSource = null;
  const lossMargin = {};
  const byMatchup = {};
  wk.forEach(m => { if (m.matchup_id == null) return; (byMatchup[m.matchup_id] = byMatchup[m.matchup_id] || []).push(m); });

  wk.forEach(m => {
    const score = m.points || 0;
    const rosterTotal = Object.values(m.players_points || {}).reduce((a, b) => a + (b || 0), 0);
    const bench = rosterTotal - score;
    if (!instagib || score > instagib.value) instagib = { roster_id: m.roster_id, value: score };
    if (!gameover || score < gameover.value) gameover = { roster_id: m.roster_id, value: score };
    if (!pine || bench > pine.value) pine = { roster_id: m.roster_id, value: bench };
  });

  Object.values(byMatchup).forEach(pair => {
    if (pair.length < 2) return;
    const [a, b] = pair;
    const aScore = a.points || 0, bScore = b.points || 0;
    const winner = aScore >= bScore ? a : b;
    const loser = aScore >= bScore ? b : a;
    const margin = Math.abs(aScore - bScore);
    if (!kbz || margin > kbz.value) kbz = { roster_id: winner.roster_id, value: margin };
    if (!horseshoe || margin < horseshoe.value) horseshoe = { roster_id: loser.roster_id, value: margin };

    // Eberflus: the projected favorite who lost, by the biggest margin.
    // A locked week uses the locked preview (what the league saw); an
    // unlocked week falls back to Sleeper's live projections. An exact
    // projection tie has no favorite, so it can't be an upset.
    let favId = null;
    const lp = lockedPrev && (lockedPrev.previews || []).find(x =>
      (x.rosterA === a.roster_id && x.rosterB === b.roster_id) ||
      (x.rosterA === b.roster_id && x.rosterB === a.roster_id));
    if (lp) {
      eberflusSource = 'locked';
      if (lp.projA !== lp.projB) favId = lp.projA > lp.projB ? lp.rosterA : lp.rosterB;
    } else {
      if (eberflusSource !== 'locked') eberflusSource = 'live';
      const projScore = (m2) => (m2.starters || []).reduce((sum, pid) => sum + (proj[String(pid)] || 0), 0);
      const pa = projScore(a), pb = projScore(b);
      if (pa !== pb) favId = pa > pb ? a.roster_id : b.roster_id;
    }
    if (favId !== null && favId !== winner.roster_id) {
      if (!eberflus || margin > eberflus.value) eberflus = { roster_id: favId, value: margin };
    }
    if (aScore !== bScore) lossMargin[loser.roster_id] = margin;
  });

  const label = (x) => x ? { team_name: teamByRoster[x.roster_id], value: x.value } : null;

  // Commissioner override wins over the computed result.
  const auto = label(eberflus);
  const ov = getEberflusOverride(week);
  let eberResult = auto;
  if (ov && ov.mode === 'none') eberResult = null;
  else if (ov && ov.mode === 'team' && teamByRoster[ov.roster_id]) {
    eberResult = { team_name: teamByRoster[ov.roster_id], value: lossMargin[ov.roster_id] ?? null, override: true };
  }

  return (_liveAwardsCache[week] = {
    _eberflusAuto: auto,
    _eberflusSource: eberflusSource,
    _eberflusOverride: ov && (ov.mode === 'none' || ov.mode === 'team') ? ov : null,
    KBZ: label(kbz),
    Instagib: label(instagib),
    GameOver: label(gameover),
    'Riding the Pine': label(pine),
    Horseshoe: label(horseshoe),
    Eberbluis: eberResult,
  });
}

function renderAwards() {
  const el = document.getElementById('panel-awards');
  const histYears = weeklyDataSeasons().map(s => s.year).filter(Boolean);
  const liveYear = state.current ? Number(state.current.season) : null;
  const years = Array.from(new Set([...histYears, ...(liveYear ? [liveYear] : [])])).sort((a, b) => a - b);

  if (!years.length) {
    el.innerHTML = `<div class="empty-state"><div class="display">No awards data</div></div>`;
    return;
  }

  const yearOptions = ['All-Time', ...years];

  // Union of week numbers actually present anywhere (historical Excel data
  // or the live season's matchups), so the button row works for both a
  // single year and All-Time.
  const weekSet = new Set();
  (state.history?.seasons || []).forEach(s => Object.keys(s.weekly_awards || {}).forEach(w => weekSet.add(Number(w))));
  if (state.current) Object.keys(state.current.matchups_by_week || {}).forEach(w => weekSet.add(Number(w)));
  const weekOptions = ['All Weeks', ...Array.from(weekSet).sort((a, b) => a - b)];

  el.innerHTML = `
    <h2 class="section-title">Awards</h2>
    <div class="year-select">
      ${yearOptions.map(y => `<button data-year="${y}" class="${String(y) === String(selectedAwardsYear) ? 'active' : ''}">${y}</button>`).join('')}
    </div>
    <div class="year-select">
      ${weekOptions.map(w => `<button data-week="${w}" class="${String(w) === String(selectedAwardsWeek) ? 'active' : ''}">${typeof w === 'number' ? `Wk ${w}` : w}</button>`).join('')}
    </div>
    <div id="awards-body"></div>
  `;

  el.querySelector('.year-select').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-year]');
    if (!btn) return;
    selectedAwardsYear = isNaN(Number(btn.dataset.year)) ? btn.dataset.year : Number(btn.dataset.year);
    renderAwards();
  });
  el.querySelectorAll('.year-select')[1].addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-week]');
    if (!btn) return;
    selectedAwardsWeek = isNaN(Number(btn.dataset.week)) ? btn.dataset.week : Number(btn.dataset.week);
    renderAwards();
  });

  renderAwardsBody(years, liveYear);
}

function renderAwardsBody(years, liveYear) {
  const body = document.getElementById('awards-body');
  const histSeasonsInScope = selectedAwardsYear === 'All-Time'
    ? (state.history?.seasons || [])
    : (state.history?.seasons || []).filter(s => s.year === selectedAwardsYear);
  const includeLive = liveYear && (selectedAwardsYear === 'All-Time' || selectedAwardsYear === liveYear);

  if (selectedAwardsWeek === 'All Weeks') {
    renderAwardsBodySeasonTotals(body, histSeasonsInScope);
  } else {
    renderAwardsBodyWeekly(body, histSeasonsInScope, selectedAwardsWeek, includeLive ? liveYear : null);
  }
}

function renderAwardsBodySeasonTotals(body, seasonsInScope) {
  const awardOrder = [];
  const totals = {}; // award -> owner -> n

  seasonsInScope.forEach(season => {
    (season.achievements || []).forEach(a => {
      if (!awardOrder.includes(a.award)) awardOrder.push(a.award);
      totals[a.award] = totals[a.award] || {};
      Object.entries(a.counts).forEach(([owner, n]) => {
        totals[a.award][owner] = (totals[a.award][owner] || 0) + (Number(n) || 0);
      });
    });
  });

  const cards = awardOrder.map(award => {
    const counts = totals[award] || {};
    const ranked = Object.entries(counts)
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1]);
    const items = ranked.length
      ? ranked.map(([owner, n]) => `<li>${ownerLabel(owner)}<span class="n">${n}</span></li>`).join('')
      : `<li class="card-note">No wins recorded</li>`;
    return `<div class="award-card card">
      <h3>${award}</h3>
      <ul class="award-list">${items}</ul>
    </div>`;
  }).join('');

  const scopeNote = selectedAwardsYear === 'All-Time'
    ? `Historical totals from the archive${seasonsInScope.length ? ` (${seasonsInScope.map(s => s.year).join(', ')})` : ''}. The live season's season-long totals aren't tallied yet — check week-by-week for this year.`
    : (seasonsInScope.length ? `${selectedAwardsYear} season totals.` : `No archived season totals for ${selectedAwardsYear} yet — check week-by-week instead.`);

  body.innerHTML = `
    <p class="card-note" style="margin-bottom:16px;">${scopeNote}</p>
    <div class="award-grid">${cards || '<p class="card-note">Nothing to show yet.</p>'}</div>
  `;
}

function renderAwardsBodyWeekly(body, seasonsInScope, week, liveYear) {
  const awardOrder = ['KBZ', 'Instagib', 'GameOver', 'Riding the Pine', 'Horseshoe', 'Eberbluis', 'Rocky'];
  const liveComputed = liveYear ? computeLiveWeeklyAwards(week) : null;

  const cards = awardOrder.map(award => {
    const items = [];

    seasonsInScope.forEach(season => {
      const weekEntries = (season.weekly_awards || {})[String(week)] || [];
      const entry = weekEntries.find(e => e.award === award);
      if (!entry) return;
      const who = entry.winners.length ? entry.winners.map(ownerLabel).join(', ') : 'No winner recorded';
      const pts = (typeof entry.points === 'number') ? entry.points.toFixed(1) : '';
      const yearPrefix = selectedAwardsYear === 'All-Time' ? `${season.year}: ` : '';
      items.push(`<li>${yearPrefix}${who}${pts ? `<span class="n">${pts}</span>` : ''}</li>`);
    });

    if (liveYear && award !== 'Rocky') {
      const c = liveComputed && liveComputed[award];
      const overridden = award === 'Eberbluis' && liveComputed && liveComputed._eberflusOverride;
      if (c) {
        const yearPrefix = selectedAwardsYear === 'All-Time' ? `${liveYear}: ` : '';
        const num = typeof c.value === 'number' ? `<span class="n">${c.value.toFixed(1)}</span>` : '';
        items.push(`<li>${yearPrefix}${c.team_name}${num}</li>`);
        if (overridden && selectedAwardsYear === liveYear) items.push(`<li class="card-note">Set by commissioner</li>`);
      } else if (selectedAwardsYear === liveYear) {
        items.push(`<li class="card-note">${award === 'Eberbluis' ? `No upset this week${overridden ? ' (set by commissioner)' : ''}` : 'No data yet'}</li>`);
      }
    }

    if (liveYear && award === 'Rocky') {
      const manual = getManualAward(liveYear, week, 'Rocky');
      if (manual) {
        const yearPrefix = selectedAwardsYear === 'All-Time' ? `${liveYear}: ` : '';
        const manualTeam = (state.current?.teams || []).find(t => t.team_name === manual.winner);
        const manualLabel = manualTeam ? liveTeamLabel(manualTeam) : manual.winner;
        items.push(`<li>${yearPrefix}${manualLabel}<span class="n">${manual.probability}% win prob</span></li>`);
      } else if (selectedAwardsYear === liveYear) {
        items.push(`<li class="card-note">Not entered yet — set it on the Admin tab</li>`);
      }
    }

    if (!items.length) return '';
    return `<div class="award-card card">
      <h3>${award}</h3>
      <ul class="award-list">${items.join('')}</ul>
    </div>`;
  }).filter(Boolean).join('');

  const scopeNote = selectedAwardsYear === 'All-Time'
    ? `Week ${week} winners across every year on record.`
    : `${selectedAwardsYear}, Week ${week}.`;

  body.innerHTML = `
    <p class="card-note" style="margin-bottom:16px;">${scopeNote}</p>
    <div class="award-grid">${cards || '<p class="card-note">No weekly award data for this selection.</p>'}</div>
  `;
}


/* ---------------- Best In Show ----------------
   Per-team cards for the live/current season only: 1st round pick + their
   running point total, the team's best scorer + running total, and whether
   that best scorer was drafted, picked up off waivers, or acquired by trade.
   Only shown once the draft has happened and Week 1 is in the books, since
   before that there's no "best scorer" or running total yet. */

/* ---------------- Bench Scores ----------------
   Points left on the bench each week -- pulled from the Excel "Bench"
   column for archived seasons (2022-2025), computed live from Sleeper's
   roster-vs-starter point totals for the current season. Same Year/Week
   button pattern as the Awards tab. */

let selectedBenchYear = 'All-Time';
let selectedBenchWeek = 'All Weeks';

function computeLiveBenchForWeek(week) {
  const c = state.current;
  const wk = c && (c.matchups_by_week || {})[String(week)];
  if (!wk || !wk.length) return null;
  return wk.map(m => {
    const score = m.points || 0;
    const rosterTotal = Object.values(m.players_points || {}).reduce((a, b) => a + (b || 0), 0);
    const team = c.teams.find(t => t.roster_id === m.roster_id);
    return { owner: team ? liveTeamOwner(team) : null, label: team ? liveTeamLabel(team) : `Roster ${m.roster_id}`, bench: rosterTotal - score };
  });
}

function renderBenchScores() {
  const el = document.getElementById('panel-bench');
  const histYears = weeklyDataSeasons().map(s => s.year).filter(Boolean);
  const liveYear = state.current ? Number(state.current.season) : null;
  const years = Array.from(new Set([...histYears, ...(liveYear ? [liveYear] : [])])).sort((a, b) => a - b);

  if (!years.length) {
    el.innerHTML = `<div class="empty-state"><div class="display">No bench score data</div></div>`;
    return;
  }

  const yearOptions = ['All-Time', ...years];
  const weekSet = new Set();
  (state.history?.seasons || []).forEach(s => Object.keys(s.bench_scores || {}).forEach(w => weekSet.add(Number(w))));
  if (state.current) Object.keys(state.current.matchups_by_week || {}).forEach(w => weekSet.add(Number(w)));
  const weekOptions = ['All Weeks', ...Array.from(weekSet).sort((a, b) => a - b)];

  el.innerHTML = `
    <h2 class="section-title">Bench Scores</h2>
    <p class="card-note" style="margin-bottom:12px;">Points left on the bench each week — the higher the number, the more you left on the table.</p>
    <div class="year-select">
      ${yearOptions.map(y => `<button data-year="${y}" class="${String(y) === String(selectedBenchYear) ? 'active' : ''}">${y}${y === liveYear ? ' (live)' : ''}</button>`).join('')}
    </div>
    <div class="year-select">
      ${weekOptions.map(w => `<button data-week="${w}" class="${String(w) === String(selectedBenchWeek) ? 'active' : ''}">${typeof w === 'number' ? `Wk ${w}` : w}</button>`).join('')}
    </div>
    <div id="bench-body"></div>
  `;

  el.querySelector('.year-select').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-year]');
    if (!btn) return;
    selectedBenchYear = isNaN(Number(btn.dataset.year)) ? btn.dataset.year : Number(btn.dataset.year);
    renderBenchScores();
  });
  el.querySelectorAll('.year-select')[1].addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-week]');
    if (!btn) return;
    selectedBenchWeek = isNaN(Number(btn.dataset.week)) ? btn.dataset.week : Number(btn.dataset.week);
    renderBenchScores();
  });

  renderBenchBody(years, liveYear);
}

function renderBenchBody(years, liveYear) {
  const body = document.getElementById('bench-body');
  const histSeasonsInScope = selectedBenchYear === 'All-Time'
    ? (state.history?.seasons || [])
    : (state.history?.seasons || []).filter(s => s.year === selectedBenchYear);
  const includeLive = liveYear && (selectedBenchYear === 'All-Time' || selectedBenchYear === liveYear);

  if (selectedBenchWeek === 'All Weeks') {
    renderBenchSeasonAverages(body, histSeasonsInScope, includeLive ? liveYear : null);
  } else {
    renderBenchWeekly(body, histSeasonsInScope, selectedBenchWeek, includeLive ? liveYear : null);
  }
}

function renderBenchSeasonAverages(body, histSeasonsInScope, liveYear) {
  const totals = {}; // owner -> {sum, count}
  histSeasonsInScope.forEach(season => {
    Object.values(season.bench_scores || {}).forEach(weekEntries => {
      weekEntries.forEach(e => {
        const t = totals[e.owner] = totals[e.owner] || { sum: 0, count: 0 };
        t.sum += e.bench_points;
        t.count += 1;
      });
    });
  });

  if (liveYear) {
    playedWeeksList().forEach(w => {
      (computeLiveBenchForWeek(w) || []).forEach(e => {
        if (!e.owner) return;
        const t = totals[e.owner] = totals[e.owner] || { sum: 0, count: 0 };
        t.sum += e.bench;
        t.count += 1;
      });
    });
  }

  const rows = Object.entries(totals)
    .map(([owner, t]) => ({ owner, avg: t.sum / t.count, total: t.sum, count: t.count }))
    .sort((a, b) => b.avg - a.avg)
    .map(r => `<tr>
      <td class="name-cell">${ownerLabel(r.owner)}</td>
      <td data-sort-value="${r.avg}">${r.avg.toFixed(1)}</td>
      <td data-sort-value="${r.total}">${r.total.toFixed(1)}</td>
      <td data-sort-value="${r.count}">${r.count}</td>
    </tr>`).join('');

  const scopeNote = selectedBenchYear === 'All-Time'
    ? 'Average bench points per week, across every season on record.'
    : `${selectedBenchYear} season average.`;

  body.innerHTML = `
    <p class="card-note" style="margin-bottom:16px;">${scopeNote}</p>
    <table class="sortable">
      <thead><tr>
        <th data-sort-key="owner">Owner</th>
        <th data-sort-key="avg" data-sort-type="num">Avg Bench / Wk</th>
        <th data-sort-key="total" data-sort-type="num">Total Bench</th>
        <th data-sort-key="weeks" data-sort-type="num">Weeks</th>
      </tr></thead>
      <tbody>${rows || '<tr><td colspan="4" class="card-note">No data for this selection.</td></tr>'}</tbody>
    </table>
  `;
  bindSortables(body);
}

function renderBenchWeekly(body, histSeasonsInScope, week, liveYear) {
  const rows = [];

  histSeasonsInScope.forEach(season => {
    const entries = (season.bench_scores || {})[String(week)] || [];
    entries.forEach(e => {
      rows.push({ label: ownerLabel(e.owner), value: e.bench_points, year: season.year });
    });
  });

  if (liveYear) {
    (computeLiveBenchForWeek(week) || []).forEach(e => {
      rows.push({ label: e.label, value: e.bench, year: liveYear });
    });
  }

  rows.sort((a, b) => b.value - a.value);

  const tableRows = rows.map((r, i) => `<tr class="${i === 0 ? 'rank-1' : ''}">
    <td data-sort-value="${i + 1}">${i + 1}</td>
    <td class="name-cell">${selectedBenchYear === 'All-Time' ? `${r.year}: ` : ''}${r.label}</td>
    <td data-sort-value="${r.value}">${r.value.toFixed(1)}</td>
  </tr>`).join('');

  const scopeNote = selectedBenchYear === 'All-Time'
    ? `Week ${week} bench scores across every year on record.`
    : `${selectedBenchYear}, Week ${week}.`;

  body.innerHTML = `
    <p class="card-note" style="margin-bottom:16px;">${scopeNote}</p>
    <table class="sortable">
      <thead><tr>
        <th data-sort-key="rank" data-sort-type="num">#</th>
        <th data-sort-key="owner">Owner</th>
        <th data-sort-key="bench" data-sort-type="num">Bench Points</th>
      </tr></thead>
      <tbody>${tableRows || '<tr><td colspan="3" class="card-note">No data for this selection.</td></tr>'}</tbody>
    </table>
  `;
  bindSortables(body);
}

function renderBestInShow() {
  const el = document.getElementById('panel-bestinshow');
  const c = state.current;

  const hasDraft = c && Array.isArray(c.draft_picks) && c.draft_picks.length > 0;
  const hasWeek1 = c && c.matchups_by_week && c.matchups_by_week['1'] && c.matchups_by_week['1'].length > 0;

  if (!c || !hasDraft || !hasWeek1) {
    el.innerHTML = `
      <div class="empty-state">
        <div class="display">Not ready yet</div>
        <p>This tab lights up once the draft is done and Week 1 is final — need${!hasDraft ? " draft data" : ""}${!hasDraft && !hasWeek1 ? " and" : ""}${!hasWeek1 ? " Week 1 results" : ""} first.</p>
      </div>`;
    return;
  }

  const players = c.players || {};
  const playerName = (pid) => {
    const p = players[pid];
    return p ? `${p.first_name || ''} ${p.last_name || ''}`.trim() + (p.position ? ` (${p.position}${p.team ? ` - ${p.team}` : ''})` : '') : `Player ${pid}`;
  };

  // Running point totals per player, per roster, across every week we have.
  const weeks = Object.keys(c.matchups_by_week || {});
  const pointsByRosterPlayer = {}; // roster_id -> { player_id: total }
  weeks.forEach(wk => {
    (c.matchups_by_week[wk] || []).forEach(m => {
      const rid = m.roster_id;
      pointsByRosterPlayer[rid] = pointsByRosterPlayer[rid] || {};
      Object.entries(m.players_points || {}).forEach(([pid, pts]) => {
        pointsByRosterPlayer[rid][pid] = (pointsByRosterPlayer[rid][pid] || 0) + (Number(pts) || 0);
      });
    });
  });

  const draftedByRosterPlayer = new Set(); // "roster_id:player_id"
  c.draft_picks.forEach(p => draftedByRosterPlayer.add(`${p.roster_id}:${p.player_id}`));

  const round1ByRoster = {};
  c.draft_picks.forEach(p => { if (p.round === 1) round1ByRoster[p.roster_id] = p; });

  const acquisitionTag = (rosterId, playerId) => {
    if (draftedByRosterPlayer.has(`${rosterId}:${playerId}`)) {
      return `<span class="tag tag-drafted">Drafted</span>`;
    }
    const tx = (c.transactions || []).find(t =>
      (t.adds && Object.keys(t.adds).includes(String(playerId)) && Object.values(t.adds)[Object.keys(t.adds).indexOf(String(playerId))] == rosterId)
    );
    if (tx) {
      return tx.type === 'trade' ? `<span class="tag tag-trade">Trade</span>` : `<span class="tag tag-waiver">Waiver</span>`;
    }
    return `<span class="tag tag-waiver">Waiver</span>`;
  };

  // Did this roster's 1st-round pick leave the team (dropped or traded) and
  // never come back? Walks the completed transactions in order, so a player
  // dropped and later re-added counts as still on the roster.
  const pickDeparture = (rosterId, playerId) => {
    const pid = String(playerId);
    let left = null;
    [...(c.transactions || [])]
      .sort((a, b) => (a.week - b.week) || ((a.status_updated || a.created || 0) - (b.status_updated || b.created || 0)))
      .forEach(t => {
        if (t.drops && t.drops[pid] == rosterId) left = { type: t.type, week: t.week };
        if (t.adds && t.adds[pid] == rosterId) left = null;
      });
    return left;
  };

  const cards = c.teams.map(t => {
    const rid = t.roster_id;
    const pick = round1ByRoster[rid];
    const gone = pick ? pickDeparture(rid, pick.player_id) : null;
    const goneTag = gone
      ? (gone.type === 'trade'
          ? `<span class="tag tag-trade">Traded Wk ${gone.week}</span>`
          : `<span class="tag tag-waiver">Dropped Wk ${gone.week}</span>`)
      : '';
    const totals = pointsByRosterPlayer[rid] || {};
    let bestPid = null, bestPts = -Infinity;
    Object.entries(totals).forEach(([pid, pts]) => { if (pts > bestPts) { bestPts = pts; bestPid = pid; } });

    const pickRow = pick
      ? `<div class="bis-row"><span class="label">1st Rd Pick</span><span class="val">${playerName(pick.player_id)} — ${(totals[pick.player_id] || 0).toFixed(1)} pts${gone ? ' while on roster' : ''}${goneTag}</span></div>`
      : `<div class="bis-row"><span class="label">1st Rd Pick</span><span class="val">—</span></div>`;

    const bestRow = bestPid
      ? `<div class="bis-row"><span class="label">Best Scorer</span><span class="val">${playerName(bestPid)} — ${bestPts.toFixed(1)} pts${acquisitionTag(rid, bestPid)}</span></div>`
      : `<div class="bis-row"><span class="label">Best Scorer</span><span class="val">—</span></div>`;

    return `<div class="bis-card card">
      <h3>${liveTeamLabel(t)}</h3>
      ${pickRow}
      ${bestRow}
    </div>`;
  }).join('');

  el.innerHTML = `
    <h2 class="section-title">Best In Show — ${c.season}</h2>
    <p class="card-note" style="margin-bottom:16px;">Each team's 1st round draft pick and top-scoring player so far, with running point totals. A 1st-rounder who was dropped or traded is tagged with the week he left, and his total only counts points scored while on that roster.</p>
    <div class="bis-grid">${cards}</div>
  `;
}


/* ---------------- Setup / how to update ---------------- */

/* ---------------- Waivers & Trades ----------------
   Live season only (transaction history isn't something the Excel archives
   have). Shows a running waiver-spend leaderboard (Sleeper already tracks
   this cumulatively per roster) plus a week-by-week log of every completed
   waiver claim, free agent pickup, and trade. */

let selectedWaiverWeek = 'All Weeks';

function playerLabel(pid) {
  const p = state.current.players?.[pid];
  if (!p) return `Player ${pid}`;
  const name = `${p.first_name || ''} ${p.last_name || ''}`.trim();
  return p.position ? `${name} (${p.position}${p.team ? ` - ${p.team}` : ''})` : name;
}

function describeTransaction(t, teamByRoster) {
  const rosterIds = t.roster_ids || [];

  if (t.type === 'trade') {
    const parts = rosterIds.map(rid => {
      const gained = Object.entries(t.adds || {}).filter(([, r]) => r === rid).map(([pid]) => playerLabel(pid));
      const gainedPicks = (t.draft_picks || []).filter(p => p.owner_id === rid)
        .map(p => `${p.season} Round ${p.round} pick`);
      const all = [...gained, ...gainedPicks];
      return `<strong>${teamByRoster[rid] || `Roster ${rid}`}</strong> got ${all.length ? all.join(', ') : 'nothing (pick-only side)'}`;
    });
    return { type: 'Trade', body: parts.join('<br>'), amount: null };
  }

  const rid = rosterIds[0];
  const added = Object.entries(t.adds || {}).filter(([, r]) => r === rid).map(([pid]) => playerLabel(pid));
  const dropped = Object.entries(t.drops || {}).filter(([, r]) => r === rid).map(([pid]) => playerLabel(pid));
  const bid = t.type === 'waiver' ? (t.settings && t.settings.waiver_bid) : null;

  let body = `<strong>${teamByRoster[rid] || `Roster ${rid}`}</strong>`;
  if (added.length) body += ` added ${added.join(', ')}`;
  if (dropped.length) body += `${added.length ? ',' : ''} dropped ${dropped.join(', ')}`;

  return { type: t.type === 'waiver' ? 'Waiver' : 'Free Agent', body, amount: bid };
}

function renderWaiversTrades() {
  const el = document.getElementById('panel-waivers');
  const c = state.current;

  if (!c || !Array.isArray(c.transactions)) {
    el.innerHTML = `
      <div class="empty-state">
        <div class="display">Not ready yet</div>
        <p>Run Force Update (or the import script) to pull this season's waiver and trade history from Sleeper.</p>
      </div>`;
    return;
  }

  const teamByRoster = {};
  c.teams.forEach(t => { teamByRoster[t.roster_id] = liveTeamLabel(t); });

  const spendRows = [...c.teams]
    .sort((a, b) => (b.waiver_budget_used || 0) - (a.waiver_budget_used || 0))
    .map(t => `<tr>
      <td class="name-cell">${liveTeamLabel(t)}</td>
      <td data-sort-value="${t.waiver_budget_used || 0}">$${t.waiver_budget_used || 0}</td>
    </tr>`).join('');

  const weeks = Array.from(new Set(c.transactions.map(t => t.week))).sort((a, b) => a - b);
  const weekOptions = ['All Weeks', ...weeks];

  el.innerHTML = `
    <h2 class="section-title">Waiver Spend (running total)</h2>
    <table class="sortable">
      <thead><tr>
        <th data-sort-key="team">Team</th>
        <th data-sort-key="spend" data-sort-type="num">$ Spent</th>
      </tr></thead>
      <tbody>${spendRows}</tbody>
    </table>

    <h2 class="section-title">Transaction Log</h2>
    <div class="year-select">
      ${weekOptions.map(w => `<button data-week="${w}" class="${String(w) === String(selectedWaiverWeek) ? 'active' : ''}">${typeof w === 'number' ? `Wk ${w}` : w}</button>`).join('')}
    </div>
    <div id="waivers-body"></div>
  `;
  bindSortables(el);

  el.querySelector('.year-select').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-week]');
    if (!btn) return;
    selectedWaiverWeek = isNaN(Number(btn.dataset.week)) ? btn.dataset.week : Number(btn.dataset.week);
    el.querySelectorAll('.year-select button').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    renderWaiversBody(teamByRoster);
  });

  renderWaiversBody(teamByRoster);
}

function renderWaiversBody(teamByRoster) {
  const body = document.getElementById('waivers-body');
  const c = state.current;
  const inScope = selectedWaiverWeek === 'All Weeks'
    ? c.transactions
    : c.transactions.filter(t => t.week === selectedWaiverWeek);

  const sorted = [...inScope].sort((a, b) => b.week - a.week || (b.created || 0) - (a.created || 0));

  const rows = sorted.map(t => {
    const d = describeTransaction(t, teamByRoster);
    return `<div class="card">
      <div class="bis-row"><span class="label">Wk ${t.week} — ${d.type}</span>${d.amount ? `<span class="val">$${d.amount}</span>` : ''}</div>
      <p class="card-note" style="margin-top:4px;">${d.body}</p>
    </div>`;
  }).join('');

  body.innerHTML = `<div class="preview-grid">${rows || '<p class="card-note">No transactions for this selection.</p>'}</div>`;
}

function renderSetup() {
  const el = document.getElementById('panel-setup');
  const liveYear = state.current ? Number(state.current.season) : null;
  const weeks = state.current ? Object.keys(state.current.matchups_by_week || {}).map(Number).sort((a, b) => a - b) : [];

  el.innerHTML = `
    <h2 class="section-title">Administration</h2>

    <div class="card">
      <strong>Pull live data from Sleeper</strong>
      <p class="card-note">Saved in this browser, then published to the site for everyone when GitHub publish (below) is set up. If blocked, run <span class="mono">python3 import_sleeper.py YOUR_LEAGUE_ID</span> from <span class="mono">scripts/</span> instead.</p>
      <button id="force-update-btn" class="update-btn mono">Force Update</button>
      <div id="update-msg" class="update-msg mono" style="padding:8px 0 0;"></div>
    </div>

    <div class="card">
      <strong>Rocky — weekly entry</strong>
      <p class="card-note">Sleeper doesn't expose real win probability, so this one's entered by hand: the team that was trailing (lowest win odds) going into Monday night and still won. Saving here updates the Awards tab automatically.</p>
      ${liveYear && weeks.length ? `
        <div id="rocky-admin-body"></div>
      ` : `<p class="card-note">No live season data yet — pull a season above before entering Rocky.</p>`}
    </div>

    <div class="card">
      <strong>Eberflus — weekly override</strong>
      <p class="card-note">Auto uses the week's locked preview (or live projections if the week was never locked). Override it when the auto result is wrong. Overrides publish to GitHub along with the locks.</p>
      ${liveYear && weeks.length ? `<div id="eberflus-admin-body"></div>` : `<p class="card-note">No live season data yet — pull a season above first.</p>`}
    </div>

    <div class="card">
      <strong>Game of the Week — weekly override</strong>
      <p class="card-note">Auto picks the closest projected matchup in Weeks 1–14 and nothing in the playoffs. Override it to feature any game, in any week. Overrides publish to GitHub along with the locks.</p>
      ${liveYear && weeks.length ? `<div id="gow-admin-body"></div>` : `<p class="card-note">No live season data yet — pull a season above first.</p>`}
    </div>

    <div class="card">
      <strong>Lock weekly projections</strong>
      <p class="card-note">Freezes a week's matchup projections, win %, and Game of the Week so they stop changing once games start. Lock before kickoff. To change the Game of the Week, use the override above.</p>
      ${liveYear && weeks.length ? `<div id="lock-admin-body"></div>` : `<p class="card-note">No live season data yet — pull a season above first.</p>`}
    </div>

    <div class="card">
      <strong>Edit power rankings</strong>
      <p class="card-note">Overwrite a week's power rankings (rank order and score) if they've moved from what they should be. Saving locks that week's rankings as you set them, and later weeks' Move arrows compare against your corrected ranking.</p>
      <div id="power-edit-admin-body"></div>
    </div>

    <div class="card">
      <strong>Publish to GitHub</strong>
      <div id="publish-admin-body"></div>
    </div>

    <div class="card">
      <strong>Other maintenance</strong>
      <p class="card-note">Re-parse Excel files: <span class="mono">python3 parse_history.py FF_2022.xlsx FF_2023.xlsx FF_2024.xlsx FF_2025.xlsx</span></p>
      <p class="card-note">Run locally: <span class="mono">cd site && python3 -m http.server 8000</span> then open <span class="mono">http://localhost:8000</span></p>
      <p class="card-note">Save Rocky entries permanently: download and save as <span class="mono">site/data/manual_awards.json</span>.</p>
      <button id="export-manual-awards-btn" class="update-btn">Download manual_awards.json</button>
      <p class="card-note" style="margin-top:12px;">Make weekly locks permanent and visible to everyone: download and save as <span class="mono">data/locked_previews.json</span>.</p>
      <button id="export-locked-previews-btn" class="update-btn">Download locked_previews.json</button>
    </div>
  `;

  document.getElementById('force-update-btn').addEventListener('click', handleForceUpdate);

  if (liveYear && weeks.length) {
    if (!selectedAdminWeek || !weeks.includes(selectedAdminWeek)) {
      const playedWeeks = weeks.filter(w =>
        (state.current.matchups_by_week[String(w)] || []).some(m => (m.points || 0) > 0)
      );
      selectedAdminWeek = playedWeeks.length ? playedWeeks[playedWeeks.length - 1] : weeks[0];
    }
    renderRockyAdmin(liveYear, weeks);
    renderEberflusAdmin(weeks);
    renderGowAdmin(weeks);
    renderLockAdmin(weeks);
  }

  renderPublishAdmin();
  renderPowerEditAdmin();

  document.getElementById('export-locked-previews-btn').addEventListener('click', () => {
    const data = Object.fromEntries(Object.entries(loadLockedPreviews()).filter(([, v]) => v));
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'locked_previews.json';
    a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById('export-manual-awards-btn').addEventListener('click', () => {
    const data = loadManualAwards();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'manual_awards.json';
    a.click();
    URL.revokeObjectURL(url);
  });
}

function renderPublishAdmin(message) {
  const body = document.getElementById('publish-admin-body');
  if (!body) return;
  const st = ghSettings();
  const repo = (st.repo || guessRepo()).replace(/"/g, '');
  const inputStyle = "background:var(--felt); border:1px solid var(--felt-line); color:var(--chalk); border-radius:6px; padding:6px 10px; font-family:'IBM Plex Mono',monospace;";
  body.innerHTML = `
    <p class="card-note">Saves your season data (<span class="mono">current_season.json</span>), locks and Eberflus overrides (<span class="mono">locked_previews.json</span>) straight into the repo, so everyone sees them. The token stays in this browser only.</p>
    <div style="display:flex; gap:8px; flex-wrap:wrap;">
      <input id="gh-repo" type="text" placeholder="owner/repo" value="${repo}" style="flex:1; min-width:200px; ${inputStyle}">
      <input id="gh-token" type="password" autocomplete="off" placeholder="${st.token ? 'token saved — type to replace' : 'GitHub access token'}" style="flex:1; min-width:220px; ${inputStyle}">
    </div>
    <label class="card-note" style="display:block; margin-top:8px;"><input type="checkbox" id="gh-auto" ${st.autoPublish !== false ? 'checked' : ''}> publish automatically (after every Force Update, lock, and override)</label>
    <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px; align-items:center;">
      <button id="gh-save" class="update-btn">Save settings</button>
      <button id="gh-publish" class="update-btn">Publish locks now</button>
      <button id="gh-publish-season" class="update-btn">Publish season data now</button>
      <span id="gh-msg" class="card-note">${message || ''}</span>
    </div>
    <details class="card-note" style="margin-top:10px;">
      <summary>How to create the token (one time)</summary>
      <ol style="margin:8px 0 0 18px; padding:0;">
        <li>On GitHub: your profile picture → Settings → Developer settings → Personal access tokens → <strong>Fine-grained tokens</strong> → Generate new token.</li>
        <li>Repository access: <strong>Only select repositories</strong> → pick just this site's repo.</li>
        <li>Permissions → Repository permissions → <strong>Contents: Read and write</strong> (nothing else).</li>
        <li>Set an expiration, generate, copy the token, and paste it above.</li>
      </ol>
    </details>
  `;
  const read = () => ({
    ...ghSettings(),
    repo: document.getElementById('gh-repo').value.trim(),
    token: document.getElementById('gh-token').value.trim() || ghSettings().token || '',
    autoPublish: document.getElementById('gh-auto').checked,
  });
  document.getElementById('gh-save').addEventListener('click', () => {
    saveGhSettings(read());
    renderPublishAdmin('✓ Saved');
  });
  document.getElementById('gh-publish').addEventListener('click', async () => {
    saveGhSettings(read());
    const msg = document.getElementById('gh-msg');
    msg.textContent = 'Publishing…';
    try { await publishLocks(); renderPublishAdmin('✓ Published — live in about a minute'); }
    catch (e) { renderPublishAdmin(`Couldn't publish: ${e.message}`); }
  });
  document.getElementById('gh-publish-season').addEventListener('click', async () => {
    saveGhSettings(read());
    if (!state.current || !state.current.fetched_ts) {
      renderPublishAdmin('Run Force Update first — this pull is from before season publishing existed and has no timestamp.');
      return;
    }
    document.getElementById('gh-msg').textContent = 'Publishing season data…';
    try { const kb = await publishSnapshot(state.current); renderPublishAdmin(`✓ Season data published (${kb} KB) — live in about a minute`); }
    catch (e) { renderPublishAdmin(`Couldn't publish season data: ${e.message}`); }
  });
}

let selectedPowerEditWeek = null;

function renderPowerEditAdmin(message) {
  const body = document.getElementById('power-edit-admin-body');
  if (!body) return;
  if (!state.current) { body.innerHTML = `<p class="card-note">No live season data yet — pull a season above first.</p>`; return; }

  const weeks = completedWeeksList().map(w => w + 1).filter(w => w <= 17);
  if (!weeks.length) { body.innerHTML = `<p class="card-note">The first power ranking appears once Week 1 is final.</p>`; return; }
  if (!selectedPowerEditWeek || !weeks.includes(selectedPowerEditWeek)) selectedPowerEditWeek = weeks[weeks.length - 1];
  const week = selectedPowerEditWeek;

  const power = getLockedPower(week) || snapshotPowerRankings(week);
  if (!power) { body.innerHTML = `<p class="card-note">No ranking available for Week ${week} yet.</p>`; return; }
  const isLocked = !!getLockedPower(week);
  const teamOf = (rid) => state.current.teams.find(t => t.roster_id === rid) || { roster_id: rid, team_name: `Roster ${rid}` };
  const inStyle = "width:80px; background:var(--felt); border:1px solid var(--felt-line); color:var(--chalk); border-radius:6px; padding:6px 8px; font-family:'IBM Plex Mono',monospace;";

  body.innerHTML = `
    <div class="year-select">
      ${weeks.map(w => `<button data-pweek="${w}" class="${w === week ? 'active' : ''}">${getLockedPower(w) ? '🔒 ' : ''}Wk ${w}</button>`).join('')}
    </div>
    <p class="card-note" style="margin:10px 0;">${isLocked ? `🔒 Week ${week} rankings are locked${power.edited ? ' (hand-corrected)' : ''}.` : `Week ${week} rankings are calculated live from results — saving will lock them.`}</p>
    ${power.rankings.map((r, i) => `
      <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:6px;">
        <input type="number" min="1" max="${power.rankings.length}" step="1" data-prank="${r.roster_id}" value="${i + 1}" style="${inStyle} width:64px;" title="rank">
        <span style="flex:1; min-width:200px;">${liveTeamLabel(teamOf(r.roster_id))}</span>
        <span class="card-note">score</span>
        <input type="number" step="0.1" data-pscore="${r.roster_id}" value="${Number(r.powerScore).toFixed(1)}" style="${inStyle}">
      </div>`).join('')}
    <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:12px; align-items:center;">
      <button id="pe-save" class="update-btn">Save &amp; lock rankings</button>
      <button id="pe-reset" class="update-btn">Re-calculate from results</button>
      <span id="pe-msg" class="card-note">${message || ''}</span>
    </div>
  `;

  const done = async (msg) => {
    renderWeeklyPreview();
    renderPowerEditAdmin(msg);
    const pub = await autoPublish();
    const el = document.getElementById('pe-msg');
    if (pub && el) el.textContent = `${msg} · ${pub}`;
  };

  body.querySelectorAll('button[data-pweek]').forEach(btn => {
    btn.addEventListener('click', () => { selectedPowerEditWeek = Number(btn.dataset.pweek); renderPowerEditAdmin(); });
  });
  document.getElementById('pe-save').addEventListener('click', () => {
    const n = power.rankings.length;
    const entered = power.rankings.map(r => ({
      r,
      rank: parseInt(body.querySelector(`[data-prank="${r.roster_id}"]`).value, 10),
      score: parseFloat(body.querySelector(`[data-pscore="${r.roster_id}"]`).value),
    }));
    const ranks = entered.map(e => e.rank).sort((a, b) => a - b);
    if (ranks.some((v, i) => v !== i + 1)) { renderPowerEditAdmin(`Ranks must use each number 1–${n} exactly once.`); return; }
    const rankings = entered.sort((a, b) => a.rank - b.rank)
      .map(e => ({ ...e.r, powerScore: isNaN(e.score) ? e.r.powerScore : e.score }));
    saveLockedPower(week, { ...power, rankings, edited: true });
    done(`✓ Week ${week} power rankings saved and locked`);
  });
  document.getElementById('pe-reset').addEventListener('click', () => {
    const fresh = snapshotPowerRankings(week);
    if (!fresh) { renderPowerEditAdmin(`Couldn't recalculate Week ${week} yet.`); return; }
    saveLockedPower(week, fresh);
    done(`✓ Week ${week} re-calculated from results and locked`);
  });
}

let selectedLockWeek = null;

function renderLockAdmin(weeks, message) {
  const body = document.getElementById('lock-admin-body');
  if (!body) return;
  if (!selectedLockWeek || !weeks.includes(selectedLockWeek)) {
    const upcoming = weeks.find(w => (state.current.matchups_by_week[String(w)] || []).every(m => !m.points));
    selectedLockWeek = upcoming ?? weeks[weeks.length - 1];
  }
  const week = selectedLockWeek;
  const locked = getLockedPreview(week);
  const live = computeMatchupPreviews(week, true);
  const gow = locked && locked.gow ? locked.gow : pickGameOfWeek(live, week);

  body.innerHTML = `
    <div class="year-select">
      ${weeks.map(w => `<button data-lockweek="${w}" class="${w === week ? 'active' : ''}">${getLockedPreview(w) ? '🔒 ' : ''}Wk ${w}</button>`).join('')}
    </div>
    <p class="card-note" style="margin:10px 0;">${locked ? `🔒 Week ${week} locked ${locked.lockedAt} — power rankings ${locked.power ? 'locked too.' : 'NOT locked yet.'}` : `Week ${week} is not locked — its preview still updates with Sleeper's data.`}</p>
    ${locked ? `
      <div class="card-note" style="margin-top:14px;"><strong>Projected scores</strong> — edit any that have drifted from what you locked. Win % and margin recalculate when you save.</div>
      ${locked.previews.map((p, i) => `
        <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:6px;">
          <span style="flex:1; min-width:180px;">${p.teamA}</span>
          <input type="number" step="0.1" data-lockproj="${i}A" value="${Number(p.projA).toFixed(1)}" style="width:90px; background:var(--felt); border:1px solid var(--felt-line); color:var(--chalk); border-radius:6px; padding:6px 8px; font-family:'IBM Plex Mono',monospace;">
          <span class="card-note">vs</span>
          <input type="number" step="0.1" data-lockproj="${i}B" value="${Number(p.projB).toFixed(1)}" style="width:90px; background:var(--felt); border:1px solid var(--felt-line); color:var(--chalk); border-radius:6px; padding:6px 8px; font-family:'IBM Plex Mono',monospace;">
          <span style="flex:1; min-width:180px;">${p.teamB}</span>
          <span class="card-note">${p.probA.toFixed(0)}% / ${p.probB.toFixed(0)}%</span>
        </div>`).join('')}
      <div style="display:flex; gap:12px; flex-wrap:wrap; align-items:center; margin-top:10px;">
        <button id="lock-save-scores" class="update-btn">Save scores</button>
        ${week <= 14 ? `<label class="card-note"><input type="checkbox" id="lock-repick-gow"> also re-pick Game of the Week as the closest matchup</label>` : ''}
      </div>` : ''}
    <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px; align-items:center;">
      ${locked
        ? `${!locked.power && week >= 2 ? `<button id="lock-power" class="update-btn">Lock power rankings too</button>` : ''}
           <button id="lock-relock" class="update-btn">Re-lock with current data</button>
           <button id="lock-unlock" class="update-btn">Unlock</button>`
        : `<button id="lock-lock" class="update-btn">🔒 Lock Week ${week}</button>`}
      <span id="lock-msg" class="card-note">${message || ''}</span>
    </div>
  `;

  const refreshAll = async (msg) => {
    renderWeeklyPreview();
    renderCurrent();
    renderGowAdmin(weeks);
    renderLockAdmin(weeks, msg);
    const pub = await autoPublish();
    const el = document.getElementById('lock-msg');
    if (pub && el) el.textContent = `${msg} · ${pub}`;
  };

  body.querySelectorAll('button[data-lockweek]').forEach(btn => {
    btn.addEventListener('click', () => { selectedLockWeek = Number(btn.dataset.lockweek); renderLockAdmin(weeks); });
  });
  const doLock = () => {
    const power = snapshotPowerRankings(week);
    saveLockedPreview(week, { lockedAt: new Date().toLocaleString(), previews: live, gow, power });
    refreshAll(week < 2 ? `✓ Week ${week} locked`
      : power ? `✓ Week ${week} locked, including power rankings`
      : `✓ Week ${week} locked — but Week ${week}'s power rankings aren't final yet (Week ${week - 1} still in progress). Use "Lock power rankings too" once Force Update shows them.`);
  };
  document.getElementById('lock-power')?.addEventListener('click', () => {
    const power = snapshotPowerRankings(week);
    if (!power) { renderLockAdmin(weeks, `Week ${week}'s power rankings aren't final yet — run Force Update after Week ${week - 1} finishes, then try again.`); return; }
    saveLockedPreview(week, { ...locked, power });
    refreshAll(`✓ Power rankings locked for Week ${week}`);
  });
  document.getElementById('lock-lock')?.addEventListener('click', doLock);
  document.getElementById('lock-relock')?.addEventListener('click', doLock);
  document.getElementById('lock-save-scores')?.addEventListener('click', () => {
    const previews = locked.previews.map((p, i) => {
      const a = parseFloat(body.querySelector(`[data-lockproj="${i}A"]`).value);
      const b = parseFloat(body.querySelector(`[data-lockproj="${i}B"]`).value);
      if (isNaN(a) || isNaN(b)) return p;
      const sd = PREVIEW_DIFF_SD;
      const probA = normCdf((a - b) / sd) * 100;
      return { ...p, projA: a, projB: b, margin: Math.abs(a - b), probA, probB: 100 - probA, sd };
    });
    const repick = document.getElementById('lock-repick-gow')?.checked;
    const gowNow = repick ? pickGameOfWeek(previews, week) : (locked.gow || null);
    saveLockedPreview(week, { ...locked, previews, gow: gowNow });
    refreshAll(`✓ Scores updated${repick ? ' and Game of the Week re-picked' : ''}`);
  });
  document.getElementById('lock-unlock')?.addEventListener('click', () => {
    saveLockedPreview(week, null);
    refreshAll(`Week ${week} unlocked`);
  });
}

let selectedGowWeek = null;
function renderGowAdmin(weeks, message) {
  const body = document.getElementById('gow-admin-body');
  if (!body) return;
  if (!selectedGowWeek || !weeks.includes(selectedGowWeek)) {
    const upcoming = weeks.find(w => (state.current.matchups_by_week[String(w)] || []).every(m => !m.points));
    selectedGowWeek = upcoming ?? weeks[weeks.length - 1];
  }
  const week = selectedGowWeek;
  const games = computeMatchupPreviews(week);
  const ov = getGowOverride(week);
  const isPair = (p, ids) => ids.has(p.rosterA) && ids.has(p.rosterB);
  const gameText = (p) => {
    const label = p.label || playoffLabelForPair(week, p.rosterA, p.rosterB);
    return `${label ? `${label}: ` : ''}${p.teamA} vs ${p.teamB}`;
  };
  const autoPair = autoGameOfWeekPair(week);
  const autoGame = autoPair && games.find(p => isPair(p, autoPair));
  const chosen = ov && ov.mode === 'game' ? new Set(ov.pair) : null;
  const sel = "flex:1; min-width:200px; background:var(--felt); border:1px solid var(--felt-line); color:var(--chalk); border-radius:6px; padding:6px 10px; font-family:'IBM Plex Mono',monospace;";

  body.innerHTML = `
    <div class="year-select">
      ${weeks.map(w => `<button data-week="${w}" class="${w === week ? 'active' : ''}">Wk ${w}</button>`).join('')}
    </div>
    <p class="card-note" style="margin-top:10px;">Auto result for Wk ${week}: ${autoGame ? gameText(autoGame) : 'none'}${games.length ? '' : ' — this week\'s matchups aren\'t set yet, so there are no games to pick. Run Force Update once they are.'}</p>
    <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:6px; align-items:center;">
      <select id="gow-choice" style="${sel}">
        <option value="auto">Auto</option>
        <option value="none" ${ov && ov.mode === 'none' ? 'selected' : ''}>No Game of the Week</option>
        ${games.map(p => `<option value="${p.rosterA}-${p.rosterB}" ${chosen && isPair(p, chosen) ? 'selected' : ''}>${gameText(p)}</option>`).join('')}
      </select>
      <button id="gow-save" class="update-btn">Save</button>
      <span id="gow-msg" class="card-note">${message || ''}</span>
    </div>
  `;

  body.querySelectorAll('.year-select button').forEach(btn => {
    btn.addEventListener('click', () => { selectedGowWeek = Number(btn.dataset.week); renderGowAdmin(weeks); });
  });
  body.querySelector('#gow-save').addEventListener('click', async () => {
    const v = body.querySelector('#gow-choice').value;
    saveGowOverride(week, v === 'auto' ? null : v === 'none' ? { mode: 'none' } : { mode: 'game', pair: v.split('-').map(Number) });
    renderWeeklyPreview();
    renderCurrent();
    renderGowAdmin(weeks, '✓ Saved — publishing…');
    const pub = await autoPublish();
    renderGowAdmin(weeks, `✓ Saved${pub ? ` — ${pub}` : ' in this browser (GitHub publish not set up or turned off)'}`);
  });
}

let selectedEberflusWeek = null;
function renderEberflusAdmin(weeks, message) {
  const body = document.getElementById('eberflus-admin-body');
  if (!body) return;
  if (!selectedEberflusWeek || !weeks.includes(selectedEberflusWeek)) selectedEberflusWeek = selectedAdminWeek || weeks[0];
  const week = selectedEberflusWeek;
  const teams = (state.current?.teams || []).map(t => ({ id: t.roster_id, label: liveTeamLabel(t) })).sort((a, b) => a.label.localeCompare(b.label));
  const ov = getEberflusOverride(week);
  const current = !ov ? 'auto' : ov.mode === 'none' ? 'none' : `team:${ov.roster_id}`;
  const res = computeLiveWeeklyAwards(week);
  const auto = res && res._eberflusAuto;
  const src = res && res._eberflusSource;
  const autoText = !res ? 'no results yet'
    : `${auto ? `${auto.team_name} (${auto.value.toFixed(1)})` : 'no one'} — from ${src === 'locked' ? 'the locked preview' : 'live projections (week not locked)'}`;
  const sel = "flex:1; min-width:200px; background:var(--felt); border:1px solid var(--felt-line); color:var(--chalk); border-radius:6px; padding:6px 10px; font-family:'IBM Plex Mono',monospace;";

  body.innerHTML = `
    <div class="year-select">
      ${weeks.map(w => `<button data-week="${w}" class="${w === week ? 'active' : ''}">Wk ${w}</button>`).join('')}
    </div>
    <p class="card-note" style="margin-top:10px;">Auto result for Wk ${week}: ${autoText}</p>
    <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:6px; align-items:center;">
      <select id="eberflus-choice" style="${sel}">
        <option value="auto" ${current === 'auto' ? 'selected' : ''}>Auto</option>
        <option value="none" ${current === 'none' ? 'selected' : ''}>No one</option>
        ${teams.map(t => `<option value="team:${t.id}" ${current === `team:${t.id}` ? 'selected' : ''}>${t.label}</option>`).join('')}
      </select>
      <button id="eberflus-save" class="update-btn">Save</button>
      <span id="eberflus-msg" class="card-note">${message || ''}</span>
    </div>
  `;

  body.querySelectorAll('.year-select button').forEach(btn => {
    btn.addEventListener('click', () => { selectedEberflusWeek = Number(btn.dataset.week); renderEberflusAdmin(weeks); });
  });
  body.querySelector('#eberflus-save').addEventListener('click', async () => {
    const v = body.querySelector('#eberflus-choice').value;
    const value = v === 'auto' ? null : v === 'none' ? { mode: 'none' } : { mode: 'team', roster_id: Number(v.slice(5)) };
    saveEberflusOverride(week, value);
    clearLiveAwardsCache();
    renderAwards();
    renderEberflusAdmin(weeks, '✓ Saved — publishing…');
    const pub = await autoPublish();
    renderEberflusAdmin(weeks, `✓ Saved${pub ? ` — ${pub}` : ' in this browser (GitHub publish not set up or turned off)'}`);
  });
}

function renderRockyAdmin(year, weeks) {
  const body = document.getElementById('rocky-admin-body');
  if (!body) return;
  const teams = (state.current?.teams || []).map(t => ({ value: t.team_name, label: liveTeamLabel(t) })).sort((a, b) => a.label.localeCompare(b.label));
  const existing = getManualAward(year, selectedAdminWeek, 'Rocky');

  body.innerHTML = `
    <div class="year-select">
      ${weeks.map(w => `<button data-week="${w}" class="${w === selectedAdminWeek ? 'active' : ''}">Wk ${w}</button>`).join('')}
    </div>
    <form id="rocky-form" style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px;">
      <select name="winner" style="flex:1; min-width:160px; background:var(--felt); border:1px solid var(--felt-line); color:var(--chalk); border-radius:6px; padding:6px 10px; font-family:'IBM Plex Mono',monospace;">
        <option value="">Select team…</option>
        ${teams.map(t => `<option value="${t.value}" ${existing?.winner === t.value ? 'selected' : ''}>${t.label}</option>`).join('')}
      </select>
      <input name="probability" type="number" step="0.1" min="0" max="100" placeholder="Win % at the time"
        value="${existing?.probability ?? ''}"
        style="width:150px; background:var(--felt); border:1px solid var(--felt-line); color:var(--chalk); border-radius:6px; padding:6px 10px; font-family:'IBM Plex Mono',monospace;">
      <button type="submit" class="update-btn">Save</button>
      <span id="rocky-save-msg" class="card-note" style="align-self:center;"></span>
    </form>
  `;

  body.querySelectorAll('.year-select button').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedAdminWeek = Number(btn.dataset.week);
      renderRockyAdmin(year, weeks);
    });
  });

  body.querySelector('#rocky-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const winner = e.target.querySelector('[name=winner]').value;
    const probability = e.target.querySelector('[name=probability]').value.trim();
    if (!winner || probability === '') return;
    saveManualAward(year, selectedAdminWeek, 'Rocky', { winner, probability: Number(probability) });
    renderAwards();
    const msg = document.getElementById('rocky-save-msg');
    if (msg) {
      msg.textContent = '✓ Saved';
      msg.style.color = 'var(--win)';
      setTimeout(() => { if (msg.textContent === '✓ Saved') msg.textContent = ''; }, 3000);
    }
  });
}

/* ---------------- Playoffs ----------------
   League format (confirmed by the commissioner): 6 teams make the playoffs,
   the top 2 seeds get a first-round bye, Week 14 is the last regular-season
   week. Ties in the standings go to points for, then points against.

   Clinch math: with 15 or fewer regular-season games left (the last 3
   weeks), every possible win/loss combination is checked. Future points-for
   can't be known, so a team is only "clinched" if it's in even when it LOSES
   every tiebreaker, and only "eliminated" if it's out even when it WINS every
   tiebreaker. With more games left than that, a quicker best/worst-case
   check is used instead -- it can only call a clinch or elimination that's
   genuinely locked, never a wrong one. Once the regular season is over, the
   real points-for / points-against tiebreakers set the final seeds. */

const REG_SEASON_LAST_WEEK = 14;
const PLAYOFF_TEAMS = 6;
const PLAYOFF_BYES = 2;
const PLAYOFF_FIRST_WEEK = REG_SEASON_LAST_WEEK + 1;
// Secondary tiebreaker is points against: FEWER points against wins the tie
// (confirmed league rule).
const PA_TIEBREAK_HIGHER_WINS = false;
const MAX_EXACT_GAMES = 15;   // 2^15 = 32,768 scenarios -- instant in a browser

let _playoffCache = { key: null, value: null };

function playoffSeedCompare(a, b) {
  return (b.pts2 - a.pts2) || (b.pf - a.pf) || (PA_TIEBREAK_HIGHER_WINS ? b.pa - a.pa : a.pa - b.pa);
}

function computePlayoffPicture() {
  const c = state.current;
  if (!c || !Array.isArray(c.teams) || !c.matchups_by_week) return null;
  const key = String(c.fetched_ts || c.fetched_at || '');
  if (key && _playoffCache.key === key) return _playoffCache.value;

  const ids = c.teams.map(t => t.roster_id);
  const rec = {};
  ids.forEach(id => { rec[id] = { roster_id: id, wins: 0, losses: 0, ties: 0, pts2: 0, pf: 0, pa: 0 }; });

  const pairsOf = (wk) => {
    const byMatchup = {};
    (wk || []).forEach(m => { if (m.matchup_id == null) return; (byMatchup[m.matchup_id] = byMatchup[m.matchup_id] || []).push(m); });
    return Object.values(byMatchup).filter(p => p.length === 2);
  };

  // Records from COMPLETED regular-season weeks only (same rule Power
  // Rankings uses), so a week still being played never counts yet.
  const completed = completedWeeksList().filter(w => w <= REG_SEASON_LAST_WEEK);
  completed.forEach(w => {
    pairsOf(c.matchups_by_week[String(w)]).forEach(([a, b]) => {
      const ra = rec[a.roster_id], rb = rec[b.roster_id];
      if (!ra || !rb) return;
      const as = a.points || 0, bs = b.points || 0;
      ra.pf += as; ra.pa += bs; rb.pf += bs; rb.pa += as;
      if (as > bs) { ra.wins++; rb.losses++; ra.pts2 += 2; }
      else if (bs > as) { rb.wins++; ra.losses++; rb.pts2 += 2; }
      else { ra.ties++; rb.ties++; ra.pts2++; rb.pts2++; }
    });
  });

  // Every regular-season game not yet final is still up for grabs.
  const games = [], remainingWeeks = [], missingWeeks = [];
  for (let w = 1; w <= REG_SEASON_LAST_WEEK; w++) {
    if (completed.includes(w)) continue;
    const pairs = pairsOf(c.matchups_by_week[String(w)]);
    if (pairs.length * 2 < ids.length) { missingWeeks.push(w); continue; }
    remainingWeeks.push(w);
    pairs.forEach(([a, b]) => games.push([a.roster_id, b.roster_id]));
  }

  const seeds = Object.values(rec).sort(playoffSeedCompare).map(r => r.roster_id);
  const status = {};
  let method;

  if (missingWeeks.length) {
    method = 'unknown';
  } else if (!games.length) {
    method = 'final';
    seeds.forEach((id, i) => { status[id] = i < PLAYOFF_BYES ? 'bye' : (i < PLAYOFF_TEAMS ? 'clinched' : 'out'); });
  } else {
    const n = ids.length;
    const idx = new Map(ids.map((id, i) => [id, i]));
    const base = ids.map(id => rec[id].pts2);
    const g = games.map(([a, b]) => [idx.get(a), idx.get(b)]);
    const worstRank = new Array(n).fill(1);       // worst finish seen (tiebreaks lost)
    const bestRank = new Array(n).fill(Infinity); // best finish seen (tiebreaks won)

    const score = (pts) => {
      for (let i = 0; i < n; i++) {
        let ge = 0, gt = 0;
        for (let j = 0; j < n; j++) {
          if (j === i) continue;
          if (pts[j] >= pts[i]) ge++;
          if (pts[j] > pts[i]) gt++;
        }
        if (ge + 1 > worstRank[i]) worstRank[i] = ge + 1;
        if (gt + 1 < bestRank[i]) bestRank[i] = gt + 1;
      }
    };

    if (g.length <= MAX_EXACT_GAMES) {
      method = 'exact';
      const pts = base.slice();
      const total = 1 << g.length;
      for (let mask = 0; mask < total; mask++) {
        for (let i = 0; i < n; i++) pts[i] = base[i];
        for (let k = 0; k < g.length; k++) pts[(mask >> k) & 1 ? g[k][0] : g[k][1]] += 2;
        score(pts);
      }
    } else {
      method = 'bounds';
      const left = new Array(n).fill(0);
      g.forEach(([a, b]) => { left[a]++; left[b]++; });
      for (let i = 0; i < n; i++) {
        const myMin = base[i], myMax = base[i] + 2 * left[i];
        let couldPass = 0, alreadyAhead = 0;
        for (let j = 0; j < n; j++) {
          if (j === i) continue;
          if (base[j] + 2 * left[j] >= myMin) couldPass++;
          if (base[j] > myMax) alreadyAhead++;
        }
        worstRank[i] = couldPass + 1;
        bestRank[i] = alreadyAhead + 1;
      }
    }

    ids.forEach((id, i) => {
      if (worstRank[i] <= PLAYOFF_BYES) status[id] = 'bye';
      else if (worstRank[i] <= PLAYOFF_TEAMS) status[id] = 'clinched';
      else if (bestRank[i] > PLAYOFF_TEAMS) status[id] = 'out';
      else status[id] = 'hunt';
    });
  }

  const value = { method, status, seeds, rec, games: games.length, remainingWeeks, missingWeeks };
  _playoffCache = { key, value };
  return value;
}

function playoffIcon(rosterId) {
  const pp = computePlayoffPicture();
  if (!pp || pp.method === 'unknown') return '';
  const s = pp.status[rosterId];
  if (s === 'bye') return ` <span title="Clinched a playoff spot and a first-round bye">✅👑</span>`;
  if (s === 'clinched') return ` <span title="Clinched a playoff spot">✅</span>`;
  return '';
}

function playoffLegend() {
  const pp = computePlayoffPicture();
  if (!pp || pp.method === 'unknown') return '';
  const any = Object.values(pp.status).some(s => s === 'bye' || s === 'clinched');
  return any ? ' ✅ clinched a playoff spot · 👑 clinched a first-round bye. Full picture on the Playoffs tab.' : '';
}

function teamByRosterId(id) {
  return (state.current?.teams || []).find(t => t.roster_id === id) || null;
}

function playoffRecordText(r) {
  return `${r.wins}-${r.losses}${r.ties ? `-${r.ties}` : ''}`;
}

function renderPlayoffs() {
  const el = document.getElementById('panel-playoffs');
  if (!el) return;
  if (!state.current) {
    el.innerHTML = `
      <div class="empty-state">
        <div class="display">No live season pulled yet</div>
        <p>The commissioner hasn't published this season's data yet. Check back soon.</p>
      </div>`;
    return;
  }

  const pp = computePlayoffPicture();
  if (!pp) { el.innerHTML = ''; return; }

  const seedOf = new Map(pp.seeds.map((id, i) => [id, i + 1]));
  const lineFor = (id) => {
    const t = teamByRosterId(id);
    const r = pp.rec[id];
    return `<div class="matchup-row"><span class="name">#${seedOf.get(id)} ${t ? liveTeamLabel(t) : `Roster ${id}`}${playoffIcon(id)}</span><span class="stat">${playoffRecordText(r)} · ${r.pf.toFixed(1)}</span></div>`;
  };

  let pictureHtml;
  if (pp.method === 'unknown') {
    pictureHtml = `<p class="card-note">Can't work out the playoff picture yet: Sleeper hasn't supplied matchups for Week ${pp.missingWeeks.join(', ')}.</p>`;
  } else {
    const group = (title, keys) => {
      const list = pp.seeds.filter(id => keys.includes(pp.status[id]));
      return `<div class="card">
        <div class="section-title" style="margin-top:0;">${title}</div>
        ${list.length ? list.map(lineFor).join('') : `<p class="card-note">Nobody yet.</p>`}
      </div>`;
    };
    const weeksLeft = pp.remainingWeeks.length
      ? `Week${pp.remainingWeeks.length > 1 ? 's' : ''} ${pp.remainingWeeks.join(', ')}`
      : '';
    const methodNote = {
      final: `The regular season is complete, so these seeds are final (ties broken by points for, then points against).`,
      exact: `Checked every possible result of the ${pp.games} regular-season games left (${weeksLeft}): ${(2 ** pp.games).toLocaleString()} scenarios. A team counts as clinched only if it gets in even when it loses every points-for tiebreaker, and as eliminated only if it misses even when it wins every one.`,
      bounds: `${pp.games} regular-season games are left (${weeksLeft}), so this uses a quick best/worst-case check. It only calls a clinch or an elimination that's already locked; a full scenario check takes over in the last 3 weeks.`,
    }[pp.method];
    pictureHtml = `
      <p class="card-note" style="margin-bottom:12px;">${methodNote} Seeds shown are "if the season ended today." Records count completed weeks only.</p>
      <div class="po-stack">
        ${group('Clinched', ['bye', 'clinched'])}
        ${group('In the Hunt', ['hunt'])}
        ${group('Eliminated', ['out'])}
      </div>
      <p class="card-note" style="margin-top:8px;">✅ clinched a playoff spot · 👑 clinched a first-round bye (top ${PLAYOFF_BYES}) · stat shows record and points for.</p>`;
  }

  ensureBracketStyles();
  el.innerHTML = `
    <div class="po-layout">
      <div class="po-left">
        <h2 class="section-title">Playoff Picture</h2>
        ${pictureHtml}
      </div>
      <div class="po-right">
        <h2 class="section-title">Playoff Bracket</h2>
        ${pp.method === 'unknown' ? '<p class="card-note">The bracket appears once the playoff picture can be worked out.</p>' : renderBracketHtml(pp, seedOf)}
        <h2 class="section-title" style="margin-top:28px;">🚽 Toilet Bowl</h2>
        ${pp.method === 'unknown' ? '<p class="card-note">The toilet bowl appears once the playoff picture can be worked out.</p>' : renderToiletBowlHtml(pp, seedOf)}
      </div>
    </div>
  `;
}

function ensureBracketStyles() {
  if (document.getElementById('bracket-styles')) return;
  const st = document.createElement('style');
  st.id = 'bracket-styles';
  st.textContent = `
    .po-layout { display: grid; grid-template-columns: 360px minmax(0, 1fr); gap: 28px; align-items: start; }
    .po-stack { display: flex; flex-direction: column; gap: 12px; }
    .po-stack .card { margin: 0; }
    .po-stack .matchup-row { font-size: 15px; white-space: normal; align-items: center; }
    .po-stack .matchup-row .name { white-space: normal; overflow: visible; }
    .po-stack .matchup-row .stat { font-size: 13px; }
    @media (max-width: 1000px) { .po-layout { grid-template-columns: 1fr; } }
    .bk-wrap { overflow-x: auto; padding-bottom: 8px; }
    .bk-inner { display: inline-flex; flex-direction: column; gap: 10px; min-width: max-content; }
    .bk-row { display: flex; align-items: flex-start; }
    .bk-col-head { flex: 0 0 290px; width: 290px; text-align: center; font-size: 0.8rem; opacity: 0.8; }
    .bk-gap { width: 30px; flex: 0 0 30px; }
    .bk-node { display: flex; align-items: center; }
    .bk-kids { display: flex; flex-direction: column; }
    .bk-kid { padding: 7px 0; }
    .bk-link { position: relative; width: 30px; flex: 0 0 30px; align-self: stretch; }
    .bk-link::before { content: ''; position: absolute; left: 0; width: 15px; top: 25%; bottom: 25%; border: 1px solid var(--felt-line); border-left: none; }
    .bk-link::after { content: ''; position: absolute; left: 15px; right: 0; top: 50%; border-top: 1px solid var(--felt-line); }
    .bk-card { flex: 0 0 auto; width: 290px; min-width: 290px; max-width: 290px; box-sizing: border-box; min-height: 104px; margin: 0; display: flex; flex-direction: column; justify-content: center; gap: 8px; }
    .bk-title { font-size: 0.75rem; text-align: center; opacity: 0.8; }
    .bk-final .bk-title { font-size: 0.85rem; opacity: 1; font-weight: 600; }
    .bk-team { display: flex; align-items: center; gap: 6px; min-height: 28px; }
    .bk-av { width: 26px; height: 26px; border-radius: 50%; flex: 0 0 26px; object-fit: cover; }
    .bk-av-blank { display: inline-flex; align-items: center; justify-content: center; background: var(--felt); border: 1px solid var(--felt-line); font-size: 0.75rem; }
    .bk-name { flex: 1; min-width: 0; overflow: hidden; font-size: 0.85rem; line-height: 1.25; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow-wrap: break-word; }
    .bk-seed { opacity: 0.6; font-size: 0.72rem; flex: 0 0 18px; text-align: right; }
    .bk-sub { display: block; -webkit-line-clamp: 1; font-size: 0.72rem; opacity: 0.65; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .bk-score { font-family: 'IBM Plex Mono', monospace; font-size: 0.85rem; }
    .bk-proj { opacity: 0.6; font-style: italic; }
    .bk-won .bk-name { font-weight: 700; }
    .bk-won .bk-score { color: var(--win); font-weight: 700; }
    .bk-lost { opacity: 0.5; }
    .bk-bye { text-align: center; font-size: 0.75rem; letter-spacing: 0.08em; opacity: 0.7; }
    .bk-champ { font-size: 1rem; margin: 0 0 12px; }
  `;
  document.head.appendChild(st);
}

// A team's score for a bracket week: the real score once that week's points
// are on the board; until then, the team's regular-season scoring average
// (completed weeks) as a placeholder.
function bracketScore(rosterId, week, pp) {
  const c = state.current;
  const m = ((c.matchups_by_week || {})[String(week)] || []).find(x => x.roster_id === rosterId);
  if (m && (m.points || 0) > 0) return { value: m.points, actual: true };
  const r = pp && pp.rec[rosterId];
  const games = r ? r.wins + r.losses + r.ties : 0;
  return games ? { value: r.pf / games, actual: false } : null;
}

function bracketAvatar(team) {
  const id = team && team.avatar;
  return id
    ? `<img class="bk-av" src="https://sleepercdn.com/avatars/thumbs/${id}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`
    : `<span class="bk-av bk-av-blank">?</span>`;
}

/* ---- Playoff schedule (Weeks 15-17) ----
   Winners bracket (seeds 1-6): Week 15 quarterfinals (1 and 2 on bye),
   Week 16 semifinals + 5th/6th, Week 17 Championship + 3rd/4th.
   Toilet bowl (seeds 7-10, commissioner's rules): Week 15 7v10 and 8v9;
   Week 16 the two WINNERS play for 7th/8th and the two LOSERS play the
   Toilet Bowl (its loser finishes last). No toilet games in Week 17.
   Teams for later rounds are filled in from Sleeper when it has them, or
   from the final scores once a week is complete. */

function playoffWeekScore(rosterId, week) {
  const m = ((state.current.matchups_by_week || {})[String(week)] || []).find(x => x.roster_id === rosterId);
  return m ? (m.points || 0) : null;
}

// Fill each game's empty slots from its feeder games, and decide finished
// games from the scores. trustSleeperResult: use Sleeper's w/l when present
// (winners bracket); the toilet bowl always decides from the scores.
function resolveBracket(matches, trustSleeperResult) {
  const out = matches.map(m => ({ ...m }));
  const byM = new Map(out.map(m => [m.m, m]));
  const done = completedWeeksList();
  out.sort((a, b) => a.r - b.r || a.m - b.m).forEach(m => {
    ['t1', 't2'].forEach(k => {
      const from = m[`${k}_from`];
      if (m[k] != null || !from) return;
      const src = byM.get(from.w != null ? from.w : from.l);
      if (!src) return;
      const v = from.w != null ? src.w : src.l;
      if (v != null) m[k] = v;
    });
    if (!trustSleeperResult) { m.w = null; m.l = null; }
    if ((m.w == null || m.l == null) && m.t1 != null && m.t2 != null) {
      const week = PLAYOFF_FIRST_WEEK + m.r - 1;
      if (done.includes(week)) {
        const a = playoffWeekScore(m.t1, week), b = playoffWeekScore(m.t2, week);
        if (a != null && b != null && a !== b) { m.w = a > b ? m.t1 : m.t2; m.l = a > b ? m.t2 : m.t1; }
      }
    }
  });
  return out.sort((a, b) => a.r - b.r || a.m - b.m);
}

function winnersBracketMatches(pp) {
  const c = state.current;
  const sb = Array.isArray(c.winners_bracket) ? c.winners_bracket : [];
  const sleeperReady = sb.some(m => m.r === 1 && m.t1 != null);
  const s = pp.seeds;
  // Projected layout matches Sleeper's (confirmed against this league's
  // Sleeper bracket): no re-seeding, 1 seed gets the 4/5 winner, plus 5th-
  // and 3rd-place games.
  const raw = sleeperReady ? sb : [
    { r: 1, m: 1, t1: s[3], t2: s[4] },
    { r: 1, m: 2, t1: s[2], t2: s[5] },
    { r: 2, m: 3, t1: s[0], t2: null, t2_from: { w: 1 } },
    { r: 2, m: 4, t1: s[1], t2: null, t2_from: { w: 2 } },
    { r: 2, m: 5, t1: null, t2: null, t1_from: { l: 1 }, t2_from: { l: 2 }, p: 5 },
    { r: 3, m: 6, t1: null, t2: null, t1_from: { w: 3 }, t2_from: { w: 4 }, p: 1 },
    { r: 3, m: 7, t1: null, t2: null, t1_from: { l: 3 }, t2_from: { l: 4 }, p: 3 },
  ];
  return { matches: resolveBracket(raw, true), official: sleeperReady };
}

function toiletBracketMatches(pp) {
  const c = state.current;
  const lb = Array.isArray(c.losers_bracket) ? c.losers_bracket : [];
  const r1 = lb.filter(m => m.r === 1 && m.t1 != null && m.t2 != null).sort((a, b) => a.m - b.m);
  const s = pp.seeds;
  let first;
  if (r1.length === 2) first = r1.map(m => [m.t1, m.t2]);
  else if (s.length >= PLAYOFF_TEAMS + 4) first = [[s[6], s[9]], [s[7], s[8]]];
  else return null;
  const raw = [
    { r: 1, m: 1, t1: first[0][0], t2: first[0][1] },
    { r: 1, m: 2, t1: first[1][0], t2: first[1][1] },
    { r: 2, m: 3, t1: null, t2: null, t1_from: { w: 1 }, t2_from: { w: 2 }, p: 7 },
    { r: 2, m: 4, t1: null, t2: null, t1_from: { l: 1 }, t2_from: { l: 2 }, p: 9 },
  ];
  return { matches: resolveBracket(raw, false), official: r1.length === 2 };
}

function winnersGameTitle(m) {
  return m.p === 1 ? '🏆 Championship' : m.p === 3 ? '3rd / 4th Place' : m.p === 5 ? '5th / 6th Place'
    : m.r === 1 ? `Quarterfinal · Game ${m.m}` : `Semifinal · Game ${m.m}`;
}
function toiletGameTitle(m) {
  return m.p === 9 ? '🚽 Toilet Bowl (9th / 10th)' : m.p === 7 ? '7th / 8th Place' : `Toilet Bowl Rd 1 · Game ${m.m}`;
}

function playoffSchedule() {
  const pp = computePlayoffPicture();
  if (!pp || pp.method === 'unknown') return null;
  const W = winnersBracketMatches(pp);
  const T = toiletBracketMatches(pp);
  const games = [];
  const add = (list, bracket, titleFn) => {
    const byM = new Map(list.map(m => [m.m, m]));
    list.forEach(m => games.push({
      week: PLAYOFF_FIRST_WEEK + m.r - 1, bracket, label: titleFn(m), m, byM, titleFn,
      t1: m.t1, t2: m.t2,
    }));
  };
  add(W.matches, 'winners', winnersGameTitle);
  if (T) add(T.matches, 'toilet', toiletGameTitle);
  const byes = { [PLAYOFF_FIRST_WEEK]: pp.seeds.slice(0, PLAYOFF_BYES) };
  return { pp, games, byes, winners: W, toilet: T };
}

function playoffLabelForPair(week, a, b) {
  if (Number(week) < PLAYOFF_FIRST_WEEK) return null;
  const sched = playoffSchedule();
  if (!sched) return null;
  const g = sched.games.find(x => x.week === Number(week) && ((x.t1 === a && x.t2 === b) || (x.t1 === b && x.t2 === a)));
  return g ? g.label : null;
}

function lockMatchesBracket(lock, week) {
  const sched = playoffSchedule();
  if (!sched) return true;
  const key = (a, b) => [a, b].sort((x, y) => x - y).join('-');
  const want = new Set(sched.games.filter(g => g.week === week && g.t1 != null && g.t2 != null).map(g => key(g.t1, g.t2)));
  const have = new Set((lock.previews || []).map(p => key(p.rosterA, p.rosterB)));
  return want.size === have.size && [...want].every(k => have.has(k));
}

function shortTeamName(id) { return (teamByRosterId(id) || {}).team_name || `Roster ${id}`; }

// "Winner of Game 1: A / B" for a slot whose team isn't known yet.
function feederText(from, byM, titleFn) {
  if (!from) return '';
  const src = byM.get(from.w != null ? from.w : from.l);
  if (!src) return '';
  const kind = from.w != null ? 'Winner' : 'Loser';
  const names = src.t1 != null && src.t2 != null ? `: ${shortTeamName(src.t1)} / ${shortTeamName(src.t2)}` : '';
  return `${kind} of ${titleFn(src).replace(/^.*· /, '')}${names}`;
}

// Weekly Preview additions for playoff weeks: games whose teams aren't set
// yet, and the teams on bye.
function playoffPreviewExtras(week, cards) {
  const grid = (inner) => `<div class="preview-grid">${inner || '<p class="card-note">No matchup data for this week yet.</p>'}</div>`;
  if (week < PLAYOFF_FIRST_WEEK) return grid(cards);
  const sched = playoffSchedule();
  if (!sched) return grid(cards);
  const label = (id) => { const t = teamByRosterId(id); return t ? liveTeamLabel(t) : `Roster ${id}`; };
  const seedOf = new Map(sched.pp.seeds.map((id, i) => [id, i + 1]));
  const tbd = sched.games.filter(g => g.week === week && (g.t1 == null || g.t2 == null)).map(g => {
    const side = (k) => g.m[k] != null
      ? `<div class="matchup-row"><span class="name">#${seedOf.get(g.m[k])} ${label(g.m[k])}</span><span class="stat"></span></div>`
      : `<div class="matchup-row"><span class="name">TBD</span><span class="stat"></span></div><div class="matchup-last">${feederText(g.m[`${k}_from`], g.byM, g.titleFn)}</div>`;
    return `<div class="matchup-pair"><div class="card matchup-card">
      <div class="card-label">${g.label}</div>
      ${side('t1')}${side('t2')}
      <p class="card-note" style="margin-top:6px;">Projections appear once both teams are set.</p>
    </div></div>`;
  }).join('');
  const byes = (sched.byes[week] || []);
  const byeNote = byes.length ? `<p class="card-note" style="margin-top:12px;">👑 On bye this week: ${byes.map(id => `#${seedOf.get(id)} ${label(id)}`).join(' · ')}</p>` : '';
  const out = week === PLAYOFF_FIRST_WEEK + 2 ? `<p class="card-note" style="margin-top:4px;">Week ${week} has only the Championship and 3rd/4th place games; everyone else is done.</p>` : '';
  return grid(cards + tbd) + byeNote + out;
}

function bracketKit(pp, seedOf, byM, titleFn) {
  const weekOf = (r) => PLAYOFF_FIRST_WEEK + r - 1;
  const teamLine = (id, week, match) => {
    const t = teamByRosterId(id);
    const label = t ? liveTeamLabel(t) : `Roster ${id}`;
    const sc = bracketScore(id, week, pp);
    const won = match && match.w != null && match.w === id;
    const lost = match && match.w != null && match.w !== id;
    const seed = seedOf.get(id);
    return `<div class="bk-team${won ? ' bk-won' : ''}${lost ? ' bk-lost' : ''}">
      <span class="bk-seed">${seed ? `#${seed}` : ''}</span>
      ${bracketAvatar(t)}
      <span class="bk-name" title="${label.replace(/"/g, '&quot;')}">${label}</span>
      <span class="bk-score${sc && !sc.actual ? ' bk-proj' : ''}" title="${sc && !sc.actual ? 'Regular-season average' : ''}">${sc ? (sc.actual ? sc.value.toFixed(2) : sc.value.toFixed(1)) : ''}</span>
    </div>`;
  };
  const tbdLine = (from) => {
    const sub = feederText(from, byM, titleFn);
    return `<div class="bk-team"><span class="bk-seed"></span><span class="bk-av bk-av-blank">?</span><span class="bk-name">TBD${sub ? `<span class="bk-sub" title="${sub.replace(/"/g, '&quot;')}">${sub}</span>` : ''}</span><span class="bk-score"></span></div>`;
  };
  const card = (m, extraClass = '') => `<div class="card bk-card${m.p === 1 ? ' bk-final' : ''}${extraClass}">
      <div class="bk-title">${titleFn(m)}</div>
      ${['t1', 't2'].map(k => m[k] != null ? teamLine(m[k], weekOf(m.r), m) : tbdLine(m[`${k}_from`])).join('')}
    </div>`;
  const byeCard = (id, week) => `<div class="card bk-card">
      ${teamLine(id, week, null)}
      <div class="bk-bye">BYE</div>
    </div>`;
  return { weekOf, card, byeCard };
}

function renderBracketHtml(pp, seedOf) {
  ensureBracketStyles();
  const { matches, official: sleeperReady } = winnersBracketMatches(pp);
  const byM = new Map(matches.map(m => [m.m, m]));
  const { weekOf, card, byeCard } = bracketKit(pp, seedOf, byM, winnersGameTitle);

  // Draw the winners' path as a tree from the championship back to Round 1,
  // so each game sits between the two games (or bye) that feed it.
  const node = (m) => {
    const kids = [];
    ['t1', 't2'].forEach(k => {
      const from = m[`${k}_from`];
      if (from && from.w != null && byM.get(from.w)) kids.push(node(byM.get(from.w)));
      else if (m[k] != null && m.r > 1) kids.push(byeCard(m[k], weekOf(m.r - 1)));
    });
    if (!kids.length) return card(m);
    return `<div class="bk-node"><div class="bk-kids">${kids.map(k => `<div class="bk-kid">${k}</div>`).join('')}</div><div class="bk-link"></div>${card(m)}</div>`;
  };

  const rounds = Array.from(new Set(matches.map(m => m.r))).sort((a, b) => a - b);
  const maxR = Math.max(...rounds);
  const final = matches.find(m => m.p === 1) || matches.find(m => m.r === maxR);
  const placement = matches.filter(m => m.p && m.p !== 1);

  const header = rounds.map((r, i) => `${i ? '<div class="bk-gap"></div>' : ''}<div class="bk-col-head">Week ${weekOf(r)}${r === maxR ? ' · Final' : r === maxR - 1 ? ' · Semis' : ' · Round 1'}</div>`).join('');
  const placementRow = placement.length ? `<div class="bk-row">${rounds.map((r, i) => {
      const games = placement.filter(m => m.r === r);
      return `${i ? '<div class="bk-gap"></div>' : ''}<div style="flex:0 0 290px; width:290px; display:flex; flex-direction:column; gap:14px;">${games.map(m => card(m)).join('')}</div>`;
    }).join('')}</div>` : '';

  const champ = final && final.w != null ? `<p class="bk-champ">🏆 Champion: <strong>${liveTeamLabel(teamByRosterId(final.w) || { team_name: `Roster ${final.w}` })}</strong></p>` : '';
  const note = sleeperReady
    ? (pp.method === 'final'
        ? `Official bracket from Sleeper.`
        : `Sleeper's bracket if the season ended today. It keeps changing until Week ${REG_SEASON_LAST_WEEK} is final.`)
    : `If the season ended today; Sleeper's official bracket replaces this once it's set.`;

  return `${champ}<p class="card-note" style="margin-bottom:12px;">${note} Grey italic numbers are each team's regular-season scoring average, shown as a placeholder; they turn into real scores once that week's games start.</p>
    <div class="bk-wrap"><div class="bk-inner">
      <div class="bk-row">${header}</div>
      ${final ? node(final) : ''}
      ${placementRow}
    </div></div>`;
}

function renderToiletBowlHtml(pp, seedOf) {
  ensureBracketStyles();
  const T = toiletBracketMatches(pp);
  if (!T) return '<p class="card-note">The toilet bowl appears once seeds 7–10 are known.</p>';
  const byM = new Map(T.matches.map(m => [m.m, m]));
  const { weekOf, card } = bracketKit(pp, seedOf, byM, toiletGameTitle);
  const col = (r) => `<div style="flex:0 0 290px; width:290px; display:flex; flex-direction:column; gap:14px;">${T.matches.filter(m => m.r === r).map(m => card(m)).join('')}</div>`;
  const tb = T.matches.find(m => m.p === 9);
  const last = tb && tb.l != null ? `<p class="bk-champ">🚽 Last place: <strong>${liveTeamLabel(teamByRosterId(tb.l) || { team_name: `Roster ${tb.l}` })}</strong></p>` : '';
  return `${last}<p class="card-note" style="margin-bottom:12px;">Seeds 7–10. Week ${weekOf(1)} winners play for 7th/8th; losers drop into the Toilet Bowl, and its loser finishes last. ${T.official ? 'Round 1 pairings from Sleeper.' : 'If the season ended today.'}</p>
    <div class="bk-wrap"><div class="bk-inner">
      <div class="bk-row"><div class="bk-col-head">Week ${weekOf(1)} · Round 1</div><div class="bk-gap"></div><div class="bk-col-head">Week ${weekOf(2)} · Final</div></div>
      <div class="bk-row">${col(1)}<div class="bk-gap"></div>${col(2)}</div>
    </div></div>`;
}

document.getElementById('tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-tab]');
  if (!btn) return;
  document.querySelectorAll('#tabs button').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
  document.getElementById(`panel-${btn.dataset.tab}`).classList.add('active');
});

loadData();