const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT) || 3000;
const TIMEZONE = process.env.TZ || 'Asia/Jakarta';
const CACHE_TTL_MS = Math.max(60, Number(process.env.CACHE_TTL_SECONDS) || 900) * 1000;
const LOOKAHEAD_DAYS = Math.min(30, Math.max(1, Number(process.env.LOOKAHEAD_DAYS) || 14));
const HISTORY_DAYS = Math.min(120, Math.max(30, Number(process.env.HISTORY_DAYS) || 60));
const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard';
const REQUEST_TIMEOUT_MS = Math.max(5000, Number(process.env.REQUEST_TIMEOUT_MS) || 20000);

let cache = { time: 0, data: null };
let loadingPromise = null;
let lastProviderError = null;

function send(res, status, data, type = 'application/json') {
  res.writeHead(status, {
    'Content-Type': `${type}; charset=utf-8`,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': type.includes('json') ? 'no-store' : 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff'
  });

  res.end(type.includes('json') ? JSON.stringify(data) : data);
}

function dateParam(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function datesBetween(start, end) {
  const days = [];

  const cursor = new Date(Date.UTC(
    start.getUTCFullYear(),
    start.getUTCMonth(),
    start.getUTCDate()
  ));

  const last = new Date(Date.UTC(
    end.getUTCFullYear(),
    end.getUTCMonth(),
    end.getUTCDate()
  ));

  while (cursor <= last) {
    days.push(new Date(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  return days;
}

async function fetchScoreboardDate(day) {
  // ESPN menerima tanggal tunggal YYYYMMDD.
  // Tidak menggunakan rentang tanggal atau YYYYMM.

  const url = `${ESPN_BASE}?dates=${dateParam(day)}&limit=500`;

  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'PrediksiBolaDunia/2.1'
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  if (!response.ok) {
    const detail = (await response.text())
      .slice(0, 240)
      .replace(/\s+/g, ' ');

    throw new Error(
      `ESPN HTTP ${response.status} untuk ${dateParam(day)}${detail ? `: ${detail}` : ''}`
    );
  }

  const json = await response.json();

  return Array.isArray(json.events) ? json.events : [];
}

async function fetchScoreboard(start, end) {
  const days = datesBetween(start, end);
  const all = [];

  // Maksimal 6 permintaan bersamaan.
  for (let i = 0; i < days.length; i += 6) {
    const batch = await Promise.all(
      days.slice(i, i + 6).map(fetchScoreboardDate)
    );

    all.push(...batch.flat());
  }

  const from = start.getTime();
  const to = end.getTime();
  const seen = new Set();

  return all.filter(event => {
    const kickoff = Date.parse(event.date);

    if (
      !Number.isFinite(kickoff) ||
      kickoff < from ||
      kickoff > to
    ) {
      return false;
    }

    const id = String(
      event.id || `${event.date}-${event.name || ''}`
    );

    if (seen.has(id)) return false;

    seen.add(id);
    return true;
  });
}

function teamName(competitor) {
  return (
    competitor?.team?.displayName ||
    competitor?.team?.name ||
    competitor?.displayName ||
    ''
  );
}

function normalizeEvent(event) {
  const competition = event.competitions?.[0] || {};
  const competitors = competition.competitors || [];

  const home =
    competitors.find(x => x.homeAway === 'home') ||
    competitors[0];

  const away =
    competitors.find(x => x.homeAway === 'away') ||
    competitors[1];

  const league =
    event.season?.name ||
    event.league?.name ||
    competition.series?.name ||
    competition.notes?.[0]?.headline ||
    'Sepak Bola';

  const status = event.status?.type || {};

  const homeScore =
    home?.score == null ? null : Number(home.score);

  const awayScore =
    away?.score == null ? null : Number(away.score);

  return {
    id: String(event.id || ''),
    league,
    kickoff: event.date || null,
    home: teamName(home),
    away: teamName(away),
    completed: Boolean(status.completed),
    status: status.description || status.detail || 'Jadwal',
    homeScore: Number.isFinite(homeScore) ? homeScore : null,
    awayScore: Number.isFinite(awayScore) ? awayScore : null
  };
}

function poisson(k, lambda) {
  let fact = 1;

  for (let i = 2; i <= k; i++) {
    fact *= i;
  }

  return Math.exp(-lambda) * Math.pow(lambda, k) / fact;
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function avg(values, fallback) {
  return values.length
    ? values.reduce((a, b) => a + b, 0) / values.length
    : fallback;
}

function buildTeamStats(history) {
  const stats = new Map();

  function ensure(name) {
    if (!stats.has(name)) {
      stats.set(name, {
        gf: [],
        ga: [],
        homeGF: [],
        homeGA: [],
        awayGF: [],
        awayGA: [],
        matches: 0
      });
    }

    return stats.get(name);
  }

  for (const m of history) {
    if (
      !m.completed ||
      m.homeScore == null ||
      m.awayScore == null ||
      !m.home ||
      !m.away
    ) {
      continue;
    }

    const h = ensure(m.home);
    const a = ensure(m.away);

    h.gf.push(m.homeScore);
    h.ga.push(m.awayScore);
    h.homeGF.push(m.homeScore);
    h.homeGA.push(m.awayScore);
    h.matches++;

    a.gf.push(m.awayScore);
    a.ga.push(m.homeScore);
    a.awayGF.push(m.awayScore);
    a.awayGA.push(m.homeScore);
    a.matches++;
  }

  for (const s of stats.values()) {
    for (const key of [
      'gf',
      'ga',
      'homeGF',
      'homeGA',
      'awayGF',
      'awayGA'
    ]) {
      s[key] = s[key].slice(-10);
    }
  }

  return stats;
}

function estimateMatch(match, stats) {
  const home = stats.get(match.home) || {
    gf: [],
    ga: [],
    homeGF: [],
    homeGA: [],
    matches: 0
  };

  const away = stats.get(match.away) || {
    gf: [],
    ga: [],
    awayGF: [],
    awayGA: [],
    matches: 0
  };

  const homeAttack = avg(
    home.homeGF.length ? home.homeGF : home.gf,
    1.45
  );

  const homeDefense = avg(
    home.homeGA.length ? home.homeGA : home.ga,
    1.15
  );

  const awayAttack = avg(
    away.awayGF.length ? away.awayGF : away.gf,
    1.15
  );

  const awayDefense = avg(
    away.awayGA.length ? away.awayGA : away.ga,
    1.35
  );

  const lambdaHome = clamp(
    (homeAttack * 0.55 + awayDefense * 0.45) * 0.92,
    0.2,
    3.8
  );

  const lambdaAway = clamp(
    (awayAttack * 0.55 + homeDefense * 0.45) * 0.88,
    0.2,
    3.8
  );

  const ph = [];
  const pa = [];

  for (let i = 0; i <= 7; i++) {
    ph[i] = poisson(i, lambdaHome);
    pa[i] = poisson(i, lambdaAway);
  }

  let win = 0;
  let draw = 0;
  let lose = 0;
  let over15 = 0;
  let over25 = 0;
  let over35 = 0;
  let btts = 0;

  let best = {
    score: '1:1',
    probability: -1
  };

  for (let h = 0; h <= 7; h++) {
    for (let a = 0; a <= 7; a++) {
      const p = ph[h] * pa[a];

      if (h > a) win += p;
      else if (h === a) draw += p;
      else lose += p;

      if (h + a >= 2) over15 += p;
      if (h + a >= 3) over25 += p;
      if (h + a >= 4) over35 += p;

      if (h > 0 && a > 0) btts += p;

      if (p > best.probability) {
        best = {
          score: `${h}:${a}`,
          probability: p
        };
      }
    }
  }

  const total = win + draw + lose;

  const pct = n =>
    Number((n / total * 100).toFixed(1));

  const htHome = clamp(lambdaHome * 0.45, 0.05, 2.2);
  const htAway = clamp(lambdaAway * 0.45, 0.05, 2.2);

  let htBest = {
    score: '0:0',
    probability: -1
  };

  for (let h = 0; h <= 4; h++) {
    for (let a = 0; a <= 4; a++) {
      const p = poisson(h, htHome) * poisson(a, htAway);

      if (p > htBest.probability) {
        htBest = {
          score: `${h}:${a}`,
          probability: p
        };
      }
    }
  }

  const sample =
    (home.matches || 0) + (away.matches || 0);

  const confidence =
    sample >= 12 ? 'Sedang' : 'Rendah';

  return {
    odds1: null,
    oddsX: null,
    odds2: null,

    probabilities: {
      home: pct(win),
      draw: pct(draw),
      away: pct(lose)
    },

    overUnderLines: {
      '1.5': {
        over: pct(over15),
        under: pct(total - over15)
      },
      '2.5': {
        over: pct(over25),
        under: pct(total - over25)
      },
      '3.5': {
        over: pct(over35),
        under: pct(total - over35)
      }
    },

    overUnder25: {
      over: pct(over25),
      under: pct(total - over25)
    },

    btts: {
      yes: pct(btts),
      no: pct(total - btts)
    },

    prediction: {
      score: best.score,
      method: 'Model Poisson dari performa gol historis dan estimasi dasar'
    },

    halfTimePrediction: {
      score: htBest.score,
      method: 'Estimasi Poisson babak pertama'
    },

    expectedGoals: {
      home: Number(lambdaHome.toFixed(2)),
      away: Number(lambdaAway.toFixed(2))
    },

    confidence,

    dataQuality: `${Math.min(4, Math.floor(sample / 3))}/4`,

    oddsSource: 'Model statistik Poisson (tanpa odds bandar)',

    marketNote:
      confidence === 'Rendah'
        ? 'Sampel hasil historis terbatas; gunakan prediksi sebagai estimasi awal.'
        : 'Probabilitas dihitung dari data hasil historis yang tersedia, bukan jaminan hasil.'
  };
}

async function getFootballData(force = false) {
  if (
    !force &&
    cache.data &&
    Date.now() - cache.time < CACHE_TTL_MS
  ) {
    return {
      ...cache.data,
      stale: false,
      cacheAgeSeconds: Math.floor(
        (Date.now() - cache.time) / 1000
      )
    };
  }

  try {
    const now = new Date();

    const historyStart = new Date(
      now.getTime() - HISTORY_DAYS * 86400000
    );

    const futureEnd = new Date(
      now.getTime() + LOOKAHEAD_DAYS * 86400000
    );

    const [historyRaw, upcomingRaw] = await Promise.all([
      fetchScoreboard(
        historyStart,
        new Date(now.getTime() - 86400000)
      ),

      fetchScoreboard(now, futureEnd)
    ]);

    const history = historyRaw
      .map(normalizeEvent)
      .filter(
        x =>
          x.completed &&
          x.homeScore != null &&
          x.awayScore != null
      );

    const stats = buildTeamStats(history);

    const seen = new Set();

    const matches = upcomingRaw
      .map(normalizeEvent)
      .filter(m => {
        if (
          !m.id ||
          !m.home ||
          !m.away ||
          m.completed
        ) {
          return false;
        }

        const t = Date.parse(m.kickoff);

        if (
          !Number.isFinite(t) ||
          t < now.getTime() - 3600000 ||
          t > futureEnd.getTime()
        ) {
          return false;
        }

        if (seen.has(m.id)) return false;

        seen.add(m.id);
        return true;
      })
      .map(m => ({
        ...m,
        ...estimateMatch(m, stats)
      }))
      .sort(
        (a, b) =>
          Date.parse(a.kickoff) - Date.parse(b.kickoff)
      );

    const result = {
      success: true,
      provider: 'ESPN public scoreboard + model Poisson',
      updatedAt: new Date().toISOString(),
      count: matches.length,
      analyzedCount: matches.length,
      historyMatchesUsed: history.length,
      stale: false,
      timezone: TIMEZONE,
      matches
    };

    cache = {
      time: Date.now(),
      data: result
    };

    lastProviderError = null;

    return result;

  } catch (error) {
    lastProviderError = error.message;

    if (cache.data) {
      return {
        ...cache.data,
        stale: true,
        cacheAgeSeconds: Math.floor(
          (Date.now() - cache.time) / 1000
        ),
        notice: `Pembaruan gagal: ${error.message}`
      };
    }

    throw error;
  }
}

const publicDir = path.resolve(__dirname, 'public');

const server = http.createServer(async (req, res) => {
  let url;

  try {
    url = new URL(
      req.url,
      `http://${req.headers.host || 'localhost'}`
    );
  } catch {
    return send(res, 400, {
      success: false,
      error: 'URL tidak valid.'
    });
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });

    return res.end();
  }

  if (req.method !== 'GET') {
    return send(res, 405, {
      success: false,
      error: 'Method tidak diizinkan.'
    });
  }

  if (url.pathname === '/api/health') {
    return send(res, 200, {
      ok: true,
      providerConfigured: true,
      provider: 'ESPN public scoreboard',
      model: 'Poisson',
      timezone: TIMEZONE,
      lookaheadDays: LOOKAHEAD_DAYS,
      historyDays: HISTORY_DAYS,
      refreshIntervalSeconds: Math.floor(
        CACHE_TTL_MS / 1000
      ),
      cacheAgeSeconds: cache.data
        ? Math.floor((Date.now() - cache.time) / 1000)
        : null,
      hasCachedData: Boolean(cache.data),
      historyMatchesUsed:
        cache.data?.historyMatchesUsed || 0,
      lastProviderError
    });
  }

  if (
    url.pathname === '/api/football/1xbet' ||
    url.pathname === '/api/football'
  ) {
    try {
      if (!loadingPromise) {
        loadingPromise = getFootballData(
          url.searchParams.get('refresh') === '1'
        ).finally(() => {
          loadingPromise = null;
        });
      }

      return send(res, 200, await loadingPromise);

    } catch (error) {
      console.error('Football API error:', error.message);

      return send(res, 503, {
        success: false,
        error: error.message,
        cachedAvailable: Boolean(cache.data),
        message:
          'Sumber data gratis belum dapat dihubungi. Coba muat ulang beberapa saat lagi.'
      });
    }
  }

  let requested;

  try {
    requested =
      url.pathname === '/'
        ? 'index.html'
        : decodeURIComponent(url.pathname).replace(/^\/+/, '');
  } catch {
    return send(res, 400, {
      error: 'Path tidak valid.'
    });
  }

  const filePath = path.resolve(publicDir, requested);

  if (
    filePath !== publicDir &&
    !filePath.startsWith(publicDir + path.sep)
  ) {
    return send(res, 403, {
      error: 'Forbidden'
    });
  }

  fs.readFile(filePath, (error, content) => {
    if (error) {
      return send(
        res,
        404,
        'File tidak ditemukan',
        'text/plain'
      );
    }

    const ext = path.extname(filePath).toLowerCase();

    const types = {
      '.html': 'text/html',
      '.css': 'text/css',
      '.js': 'application/javascript',
      '.json': 'application/json',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon'
    };

    return send(
      res,
      200,
      content.toString(),
      types[ext] || 'application/octet-stream'
    );
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(
    `Prediksi Bola Dunia aktif pada port ${PORT}; ESPN + Poisson; tanpa API key.`
  );
});

process.on('unhandledRejection', error => {
  console.error(
    'Unhandled rejection:',
    error?.message || error
  );
});
