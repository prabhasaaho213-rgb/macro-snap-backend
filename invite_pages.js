'use strict';
const crypto = require('node:crypto');

// The page an invitee sees when the link is opened anywhere but Android: the
// store link is useless on an iPhone or a laptop, so show the code itself and
// let them type it into the app (or send it to an Android phone).
function joinLandingPage(code, nonce, PLAY_STORE_URL) {
  const codeLine = code
    ? `<p class="code" id="code">${code}</p>
       <button id="copy-code">Copy code</button>`
    : `<p class="muted">This invite link is incomplete. Ask your friend to share it again.</p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Join a MacroSnap league</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#000000;color:#fff;font-family:-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:380px;padding:32px 24px;text-align:center}
h1{font-size:20px;margin:0 0 8px}
p{font-size:14px;line-height:1.5;color:#FFFFFF;margin:0 0 18px}
.code{font-size:34px;letter-spacing:8px;font-weight:800;color:#FFFFFF;margin:18px 0}
button{background:#FFFFFF;color:#000000;border:0;border-radius:12px;padding:12px 22px;
font-size:15px;font-weight:700}
a{display:block;margin-top:22px;color:#FFFFFF;font-size:13px}
</style></head><body><main>
<h1>You have a MacroSnap league invite</h1>
${codeLine}
<p>Open MacroSnap and enter this code under Friends league to join.</p>
<a href="${PLAY_STORE_URL}">Get MacroSnap for Android</a>
<script nonce="${nonce}">
var copy = document.getElementById('copy-code');
if (copy) copy.addEventListener('click', function() {
  var code = document.getElementById('code');
  if (code && navigator.clipboard) navigator.clipboard.writeText(code.textContent).then(function() {
    copy.textContent = 'Copied';
  });
});
</script>
</main></body></html>`;
}

// Android visitors need the app, not the store. This page asks Android to start
// MacroSnap through an `intent://` URL that names the package, which starts the
// app WITHOUT Digital Asset Links verification — the case that matters while a
// build is signed by a key assetlinks.json does not list. With no app installed
// Chrome follows `browser_fallback_url` to the store, still carrying the invite
// as the install referrer, so nothing is lost.
//
// This used to be a bare 302 to the Play Store, which is what made a tapped
// invite "open in the browser, then jump to Play" even for someone who already
// had the app installed.
function androidJoinPage(code, storeUrl, nonce) {
  const intentUrl =
    `intent://join/${code}#Intent;scheme=macrosnap;` +
    `package=com.macrosnap.macro_snap;` +
    `S.browser_fallback_url=${encodeURIComponent(storeUrl)};end`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Join a MacroSnap league</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#000000;color:#fff;font-family:-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:380px;padding:32px 24px;text-align:center}
h1{font-size:20px;margin:0 0 8px}
p{font-size:14px;line-height:1.5;color:#FFFFFF;margin:0 0 18px}
.code{font-size:34px;letter-spacing:8px;font-weight:800;color:#FFFFFF;margin:18px 0}
.btn{display:block;box-sizing:border-box;background:#FFFFFF;color:#000000;border:0;
border-radius:12px;padding:14px 22px;font-size:15px;font-weight:700;text-align:center;
text-decoration:none}
.btn.alt{background:transparent;color:#FFFFFF;border:1px solid #FFFFFF;margin-top:10px}
</style></head><body><main>
<h1>You have a MacroSnap league invite</h1>
<p class="code">${code}</p>
<p id="hint">Opening MacroSnap…</p>
<a class="btn" href="${intentUrl}">Open MacroSnap</a>
<a class="btn alt" href="${storeUrl}">Get it on Google Play</a>
<script nonce="${nonce}">
// One automatic attempt, then the buttons stay for anyone Chrome would not
// launch into the app (a blocked intent, or no app installed).
setTimeout(function(){ window.location.href = '${intentUrl}'; }, 60);
setTimeout(function(){
  var hint = document.getElementById('hint');
  if (hint) hint.textContent = 'Tap to open MacroSnap, or install it below.';
}, 1500);
</script>
</main></body></html>`;
}

function registerInvitePages(app, PLAY_STORE_URL) {
app.get('/join/:code', (req, res) => {
  const raw = String(req.params.code || '').trim();
  const code = /^[A-Za-z0-9]{6}$/.test(raw) ? raw.toUpperCase() : null;
  const nonce = crypto.randomBytes(16).toString('base64');
  res.set('Cache-Control', 'no-store');
  res.set('Content-Security-Policy',
    `default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; ` +
    `style-src 'unsafe-inline'; script-src 'nonce-${nonce}'`);
  // A link without a usable code cannot open anything: show the page that
  // explains that, on every platform.
  if (!code) {
    res.type('html').send(joinLandingPage(null, nonce, PLAY_STORE_URL));
    return;
  }
  // The store link carries the invite as the install referrer, so an install
  // from here still joins the league on first launch.
  const storeUrl = `${PLAY_STORE_URL}&referrer=${encodeURIComponent(`join_code=${code}`)}`;
  const isAndroid = /android/i.test(String(req.headers['user-agent'] || ''));
  res.type('html').send(
    isAndroid ? androidJoinPage(code, storeUrl, nonce) : joinLandingPage(code, nonce, PLAY_STORE_URL)
  );
});
}

module.exports = { registerInvitePages };
