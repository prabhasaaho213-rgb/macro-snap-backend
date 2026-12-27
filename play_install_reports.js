'use strict';

const { createSign } = require('node:crypto');

const packageName = 'com.macrosnap.macro_snap';
const filePrefix = 'stats/installs/installs_' + packageName + '_';
const overviewFile = /^(\d{6})(?:_overview)?\.csv$/;
const dayMs = 86_400_000;
const pacificDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' });
const reportMonths = { '1m': 1, '3m': 3, '6m': 6 };
const reportPeriods = [...Object.keys(reportMonths), 'lifetime'];
const empty = { asOf: null, totals: {} };

function nonnegativeInteger(value) {
  if (!/^\d+$/.test(value || '')) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function csvFields(line) {
  return (line.match(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/g) || []).map((field, index) => {
    const value = (index ? field.slice(1) : field).trim();
    return value.startsWith('"') ? value.slice(1, -1).replaceAll('""', '"') : value;
  });
}

function reportRows(bytes, month) {
  const buf = Buffer.from(bytes);
  const utf16 = (buf[0] === 255 && buf[1] === 254) || buf[1] === 0;
  const [header, ...lines] = buf.toString(utf16 ? 'utf16le' : 'utf8')
    .replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/);
  const fields = csvFields(header).map((field) => field.toLowerCase());
  const dateIndex = fields.indexOf('date');
  const packageIndex = fields.indexOf('package name');
  const dailyIndex = fields.indexOf('daily user installs');
  const totalIndex = fields.indexOf('total user installs');
  if (dateIndex < 0 || packageIndex < 0 || (dailyIndex < 0 && totalIndex < 0)) return [];
  const rows = new Map();
  for (const line of lines) {
    const values = csvFields(line);
    const date = values[dateIndex];
    if (values[packageIndex] !== packageName || !/^\d{4}-\d{2}-\d{2}$/.test(date || '') ||
        date.slice(0, 7).replace('-', '') !== month) continue;
    const time = Date.parse(date);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) continue;
    if (rows.has(date)) throw new Error('play_report_duplicate_days');
    rows.set(date, { date, daily: nonnegativeInteger(values[dailyIndex]), total: nonnegativeInteger(values[totalIndex]) });
  }
  return [...rows.values()];
}

function lastMonthDay(year, month) {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

function sinceMonths(date, months) {
  const [year, month, day] = date.split('-').map(Number);
  const start = new Date(Date.UTC(year, month - 1 - months, 1));
  start.setUTCDate(Math.min(day, lastMonthDay(start.getUTCFullYear(), start.getUTCMonth())));
  return start.toISOString().slice(0, 10);
}

function sumDaily(rows, from, through) {
  const count = (Date.parse(through) - Date.parse(from)) / dayMs + 1;
  if (count <= 0) return 0;
  const selection = rows.filter((row) => row.date >= from && row.date <= through && row.daily !== null);
  if (selection.length !== count) return null;
  const total = selection.reduce((sum, row) => sum + row.daily, 0);
  return Number.isSafeInteger(total) ? total : null;
}

function summarizeReports(reports, now, completeHistory = true) {
  const today = pacificDate.format(new Date(now));
  const rows = reports.flat().filter(({ date }) => date <= today)
    .sort((left, right) => left.date.localeCompare(right.date));
  const latest = rows.findLast(({ daily, total }) => daily !== null || total !== null);
  if (!latest) return empty;
  const totals = {};
  // The current overview export can put zeros in its legacy lifetime column
  // even on days with positive user installs. Only a positive cumulative
  // value establishes a baseline when the earlier history is unavailable.
  const anchor = rows.findLast(({ total }) => total > 0);
  const afterAnchor = anchor
    ? new Date(Date.parse(anchor.date) + dayMs).toISOString().slice(0, 10)
    : rows[0].date;
  const additions = sumDaily(rows, afterAnchor, latest.date);
  const lifetime = additions === null ? null : (anchor?.total ?? 0) + additions;
  if ((anchor || completeHistory) && Number.isSafeInteger(lifetime)) totals.lifetime = lifetime;
  for (const [period, months] of Object.entries(reportMonths)) {
    const start = sinceMonths(today, months);
    if (start > latest.date || (!completeHistory && start < rows[0].date)) continue;
    const amount = sumDaily(rows, start < rows[0].date ? rows[0].date : start, latest.date);
    if (amount !== null) totals[period] = amount;
  }
  return { asOf: latest.date, totals };
}

async function readToken(credentials, signal) {
  const { client_email: email, private_key: key } = JSON.parse(credentials);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const audience = 'https://oauth2.googleapis.com/token';
  const claim = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({
    iss: email, scope: 'https://www.googleapis.com/auth/devstorage.read_only',
    aud: audience, iat: now, exp: now + 300,
  });
  const signature = createSign('RSA-SHA256').update(claim).sign(key, 'base64url');
  const response = await fetch(audience, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: claim + '.' + signature,
    }),
    signal,
  });
  if (!response.ok) throw new Error('play_oauth_' + response.status);
  const { access_token: token } = await response.json();
  if (!token) throw new Error('play_oauth_missing_token');
  return token;
}

async function readStorageReports(bucket, token, now, signal, request = fetch) {
  const headers = { authorization: 'Bearer ' + token };
  const endpoint = 'https://storage.googleapis.com/storage/v1/b/' + bucket + '/o';
  const files = new Map();
  let completeHistory = true;
  let pageToken;
  do {
    const query = new URLSearchParams({ prefix: filePrefix, fields: 'items(name),nextPageToken' });
    if (pageToken) query.set('pageToken', pageToken);
    const response = await request(endpoint + '?' + query, { headers, signal });
    if (response.status === 403) {
      // Downloads can be allowed even when Google blocks bucket enumeration.
      // Only the rolling report windows are known when listing is unavailable.
      completeHistory = false;
      files.clear();
      const today = pacificDate.format(new Date(now));
      for (let months = 0; months <= reportMonths['6m']; months++) {
        const month = sinceMonths(today, months).slice(0, 7).replace('-', '');
        files.set(month, filePrefix + month + '_overview.csv');
      }
      break;
    }
    if (!response.ok) throw new Error('play_report_list_' + response.status);
    const page = await response.json();
    for (const { name } of page.items || []) {
      if (!name.startsWith(filePrefix)) continue;
      const [, month] = overviewFile.exec(name.slice(filePrefix.length)) || [];
      if (month && (!files.has(month) || name.endsWith('_overview.csv'))) files.set(month, name);
    }
    pageToken = page.nextPageToken;
  } while (pageToken);

  const reports = [];
  let deniedRead = false;
  const entries = [...files.entries()];
  for (let i = 0; i < entries.length; i += 8) {
    const group = await Promise.all(entries.slice(i, i + 8).map(async ([month, name]) => {
      const response = await request(endpoint + '/' + encodeURIComponent(name) + '?alt=media', { headers, signal });
      if (!completeHistory && (response.status === 403 || response.status === 404)) {
        deniedRead ||= response.status === 403;
        return [];
      }
      if (!response.ok) throw new Error('play_report_read_' + response.status);
      return reportRows(await response.arrayBuffer(), month);
    }));
    reports.push(...group);
  }
  const summary = summarizeReports(reports, now, completeHistory);
  if (!summary.asOf && deniedRead) throw new Error('play_report_read_403');
  return summary;
}

async function loadReports(bucket, credentials, now) {
  const signal = AbortSignal.timeout(6000);
  return readStorageReports(bucket, await readToken(credentials, signal), now, signal);
}

function readReportSnapshot(value) {
  if (!value) return empty;
  try {
    const report = JSON.parse(value);
    if (typeof report?.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(report.asOf) ||
        new Date(report.asOf).toISOString().slice(0, 10) !== report.asOf) return empty;
    const totals = {};
    for (const period of reportPeriods) {
      const total = report.totals?.[period];
      if (Number.isSafeInteger(total) && total >= 0) totals[period] = total;
    }
    return Object.keys(totals).length ? { asOf: report.asOf, totals } : empty;
  } catch (_) {
    return empty;
  }
}

function preferPlayReport(fresh, lastAvailable) {
  if (!fresh.asOf || !Object.keys(fresh.totals).length) return lastAvailable;
  if (!lastAvailable.asOf || fresh.asOf > lastAvailable.asOf) return fresh;
  if (fresh.asOf < lastAvailable.asOf) return lastAvailable;
  return { asOf: fresh.asOf, totals: { ...lastAvailable.totals, ...fresh.totals } };
}

let cached;
let pending;
async function playInstallTotals(now = Date.now()) {
  const uri = process.env.GOOGLE_PLAY_INSTALL_REPORT_URI || '';
  const bucket = /^gs:\/\/(pubsite_prod(?:_rev)?_\d+)\/stats\/installs\/?$/.exec(uri)?.[1];
  const credentials = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const snapshot = readReportSnapshot(process.env.GOOGLE_PLAY_INSTALL_REPORT_SNAPSHOT);
  if (!bucket || !credentials) return snapshot;
  if (cached?.expires > now) return cached.value;
  const lastAvailable = preferPlayReport(cached?.value ?? empty, snapshot);
  pending ??= loadReports(bucket, credentials, now).then((value) => {
    cached = {
      value: preferPlayReport(value, lastAvailable),
      expires: now + (Object.keys(value.totals).length ? 60 : 5) * 60_000,
    };
    return cached.value;
  }).catch((error) => {
    const code = /^play_[a-z_]+(?:\d+)?$/.test(error.message) ? error.message : 'play_report_unavailable';
    console.warn('Play reports:', code);
    cached = { value: lastAvailable, expires: now + 5 * 60_000 };
    return cached.value;
  }).finally(() => { pending = null; });
  return pending;
}

// Play reports are optional for the dashboard. A slow Storage download must
// not hold up revenue and subscriber metrics. The underlying request continues
// to populate the normal cache when it finishes.
async function withPlayReportDeadline(report, fallback, budgetMs) {
  let timer;
  try {
    return await Promise.race([
      report.catch(() => fallback),
      new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), budgetMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function playInstallTotalsQuick(now = Date.now()) {
  const fallback = preferPlayReport(cached?.value ?? empty, readReportSnapshot(process.env.GOOGLE_PLAY_INSTALL_REPORT_SNAPSHOT));
  return withPlayReportDeadline(playInstallTotals(now), fallback, 2000);
}

module.exports = { playInstallTotals, playInstallTotalsQuick, withPlayReportDeadline, preferPlayReport, readStorageReports, reportRows, summarizeReports };
