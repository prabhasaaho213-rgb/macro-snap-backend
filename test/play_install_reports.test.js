'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { playInstallTotals, withPlayReportDeadline, preferPlayReport, readStorageReports, reportRows, summarizeReports } = require('../play_install_reports');

const now = Date.parse('2026-11-30T17:00:00Z');
const header = '"Date","Package name","Daily User Installs","Total User Installs","Daily Device Installs"';

test('Play parses only user rows for MacroSnap and keeps a reported zero', () => {
  const csv = '\uFEFF' + [
    header,
    '"2026-11-23","com.macrosnap.macro_snap","0",,44',
    '"2026-11-24","com.macrosnap.macro_snap","4",,22',
    '"2026-11-25","com.other",12,15,19',
  ].join('\r\n');
  const rows = reportRows(Buffer.from(csv, 'utf16le'), '202611');
  assert.deepEqual(rows, [
    { date: '2026-11-23', daily: 0, total: null },
    { date: '2026-11-24', daily: 4, total: null },
  ]);
  assert.deepEqual(summarizeReports([rows], now), {
    asOf: '2026-11-24', totals: { '1m': 4, '3m': 4, '6m': 4, lifetime: 4 },
  });
});

test('Play reports never guess a total from incomplete days or device installs', () => {
  const reports = reportRows(Buffer.from([
    header,
    '2026-11-23,com.macrosnap.macro_snap,,0,190',
    '2026-11-24,com.macrosnap.macro_snap,,,1000',
    '2026-11-25,com.macrosnap.macro_snap,9,,4000',
  ].join('\n')), '202611');
  assert.deepEqual(summarizeReports([reports], now), { asOf: '2026-11-25', totals: {} });
  assert.deepEqual(summarizeReports([[]], now), { asOf: null, totals: {} });
});

test('Play rolls up its cumulative baseline and newer daily counts once', () => {
  const reports = [[
    { date: '2026-11-23', daily: 1, total: 100 },
    { date: '2026-11-24', daily: 2, total: null },
    { date: '2026-11-25', daily: 3, total: null },
  ]];
  assert.deepEqual(summarizeReports(reports, now), {
    asOf: '2026-11-25', totals: { '1m': 6, '3m': 6, '6m': 6, lifetime: 105 },
  });
});

test('a zero legacy lifetime column does not override positive daily user installs', () => {
  const reports = [[
    { date: '2026-11-23', daily: 5, total: 0 },
    { date: '2026-11-24', daily: 2, total: 0 },
  ]];
  assert.equal(summarizeReports(reports, now).totals.lifetime, 7);
  assert.equal(summarizeReports(reports, now, false).totals.lifetime, undefined);
});

test('when listing is forbidden Play uses direct monthly files without guessing lifetime', async () => {
  const requests = [];
  const through = Date.parse('2026-11-25');
  const csv = (from, to) => [
    header,
    ...Array.from({ length: (to - from) / 86_400_000 + 1 }, (_, index) => {
      const date = new Date(from + index * 86_400_000).toISOString().slice(0, 10);
      return date + ',com.macrosnap.macro_snap,1,,99';
    }),
  ].join('\n');
  const request = async (input, options) => {
    const url = new URL(input);
    assert.equal(options.headers.authorization, 'Bearer test-token');
    if (!url.searchParams.has('alt')) return new Response(null, { status: 403 });
    const file = decodeURIComponent(url.pathname.split('/').at(-1));
    requests.push(file);
    if (file.endsWith('_202611_overview.csv')) return new Response(csv(Date.parse('2026-11-01'), through));
    if (file.endsWith('_202610_overview.csv')) return new Response(csv(Date.parse('2026-10-30'), Date.parse('2026-10-31')));
    return new Response(null, { status: 404 });
  };
  const result = await readStorageReports('pubsite_prod_1', 'test-token', now, undefined, request);
  assert.equal(requests.length, 7);
  assert.deepEqual(result, { asOf: '2026-11-25', totals: { '1m': 27 } });
});

test('a denied direct download preserves unavailable as an error', async () => {
  const request = async () => new Response(null, { status: 403 });
  await assert.rejects(readStorageReports('pubsite_prod_1', 'test-token', now, undefined, request), {
    message: 'play_report_read_403',
  });
});

test('the official snapshot is available without Storage credentials', async (t) => {
  const previous = process.env.GOOGLE_PLAY_INSTALL_REPORT_SNAPSHOT;
  const previousUri = process.env.GOOGLE_PLAY_INSTALL_REPORT_URI;
  t.after(() => {
    if (previous === undefined) delete process.env.GOOGLE_PLAY_INSTALL_REPORT_SNAPSHOT;
    else process.env.GOOGLE_PLAY_INSTALL_REPORT_SNAPSHOT = previous;
    if (previousUri === undefined) delete process.env.GOOGLE_PLAY_INSTALL_REPORT_URI;
    else process.env.GOOGLE_PLAY_INSTALL_REPORT_URI = previousUri;
  });
  delete process.env.GOOGLE_PLAY_INSTALL_REPORT_URI;
  process.env.GOOGLE_PLAY_INSTALL_REPORT_SNAPSHOT = JSON.stringify({
    asOf: '2026-11-25',
    totals: { '1m': 0, lifetime: 73, '3m': -1, '6m': '73', unexpected: 100 },
  });
  assert.deepEqual(await playInstallTotals(now), {
    asOf: '2026-11-25', totals: { '1m': 0, lifetime: 73 },
  });
  process.env.GOOGLE_PLAY_INSTALL_REPORT_SNAPSHOT = '{"asOf":"invalid"}';
  assert.deepEqual(await playInstallTotals(now), { asOf: null, totals: {} });
});

test('a newer live report replaces the snapshot and unavailable reads preserve it', () => {
  const snapshot = { asOf: '2026-11-25', totals: { '1m': 39, lifetime: 74 } };
  const newer = { asOf: '2026-11-26', totals: { '1m': 42, lifetime: 77 } };
  assert.deepEqual(preferPlayReport(newer, snapshot), newer);
  assert.deepEqual(preferPlayReport({ asOf: null, totals: {} }, snapshot), snapshot);
  assert.deepEqual(preferPlayReport({ asOf: '2026-11-22', totals: { '1m': 30 } }, snapshot), snapshot);
  assert.deepEqual(preferPlayReport({ asOf: snapshot.asOf, totals: { '1m': 40 } }, snapshot), {
    asOf: snapshot.asOf, totals: { '1m': 40, lifetime: 74 },
  });
});


test('slow or failed Play reports cannot block the dashboard', async () => {
  const fallback = { asOf: '2026-11-01', totals: { lifetime: 75 } };
  assert.deepEqual(await withPlayReportDeadline(new Promise(() => {}), fallback, 5), fallback);
  assert.deepEqual(await withPlayReportDeadline(Promise.reject(new Error('offline')), fallback, 50), fallback);
  const fresh = { asOf: '2026-11-02', totals: { lifetime: 76 } };
  assert.deepEqual(await withPlayReportDeadline(Promise.resolve(fresh), fallback, 50), fresh);
});
