/**
 * "Your own sparkly Alia" sign-ups -> Google Sheet + emails
 *
 * Paste this into Extensions -> Apps Script of the Google Sheet that should
 * collect sign-ups, fill in CONTACT_* below, then deploy it as a web app
 * (see docs/SETUP.md).
 *
 * What it does:
 *   - Each sign-up from the page adds a row to the "Signups" tab
 *   - Emails the buyer a confirmation: order, total, pickup info, your
 *     contact details, and a Venmo button + QR code ("pay now or when your
 *     Alia is delivered")
 *   - Emails you (the sheet owner) about each sign-up
 *   - Tells the page if an email/phone has already ordered, so it can ask
 *     "did you mean to order again?"
 *   - Sells up to CAP Alias. After that the page says "Sold out, we're
 *     ordering more" and sign-ups go on the "Waitlist" tab instead
 *   - When you tick "Paid?" on a row, emails that buyer a payment
 *     confirmation (once - the time it was sent goes in "Paid email sent")
 */

// ===== FILL THESE IN =====
const CONTACT_NAME = 'John Cohn';
const CONTACT_EMAIL = 'you@example.com';      // Shown in emails; replies go here
const CONTACT_PHONE = '555-555-5555';
const VENMO_USER = 'johncohnvt';
const PAGE_URL = 'https://johncohn.github.io/alia_blinky/';  // Venmo QR image is loaded from here
const PRICE = 30;
const PICKUP_TEXT = 'We\'ll bring it to your Beta building the week of December 14.';
const ADMIN_KEY = '';                       // Secret key for trusted tools to read/update the sheet (blank = off; never publish it)
const NOTIFY_OWNER = true;                   // Email you about every sign-up
// This script's own web app address (Deploy -> Manage deployments -> Web app URL), for emailed links
const WEB_APP_URL = 'https://script.google.com/macros/s/AKfycbyxQpMxWPl3k1uMgrpfdXuI3RQ2JaVBlzeGvemjemgUBTGbVx1P4tDox5qe29wr2Hd1Sg/exec';

// How many Alias are for sale. When the Quantity column adds up to this, the page switches
// to "Sold out, join the wait list". Got more? Raise it, save, and redeploy (New version).
const CAP = 65;

// Beta buildings for "where should we bring it?" (keep in step with BUILDINGS in docs/index.html)
const BUILDINGS = [
  'NH: North Hangar (South Burlington)',
  'S40: Production Facility, South 40 (South Burlington)',
  'MxT: Maintenance & Training Center (South Burlington)',
  'D1: Charge System Manufacturing, Ave D (Williston)',
  'D2: Production Development Center, Ave D (Williston)',
  'TP: Tech Park',
  'KIM: Kimball Health Clinic',
  'STA: Battery Development & Test Center (St. Albans)',
  'PBG ND3: Paint Facility (Plattsburgh)',
  'PBG ND6: Flight Test Center (Plattsburgh)',
  'RDU: Flight Control Engineering Center (Raleigh)',
  'YUL: Montreal Office',
  'DC: Flight Simulation & Military Sales (Washington)',
  'OH: Flight Simulation Center (Ohio)',
];
const MAIL_IT = "I don't work in a Beta building: please mail it";

// ===== SHEET LAYOUT =====
const SHEET_NAME = 'Signups';
// New columns go at the end so sheets made by older versions keep working.
const HEADERS = ['Timestamp', 'Name', 'Email', 'Phone', 'Quantity', 'Total ($)', 'Message', 'Paid?', 'Paid email sent', 'Diffusers', 'Pays by', 'Venmo $', 'Diffuser asked', 'Building', 'Mail to'];
const WAIT_SHEET = 'Waitlist';
const WAIT_HEADERS = ['Timestamp', 'Name', 'Email', 'Phone', 'How many', 'Message', 'Contacted'];
const COL = { time: 1, name: 2, email: 3, phone: 4, qty: 5, total: 6, msg: 7, paid: 8, paidSent: 9, diff: 10, pays: 11, venmo: 12, asked: 13, building: 14, mailTo: 15 };

// ---------------------------------------------------------------------------
// Form submissions from the page
// ---------------------------------------------------------------------------
function doPost(e) {
  const p = (e && e.parameter) || {};
  if (p.admin) return isAdmin_(p) && p.act === 'set' ? adminSet_(p) : json_({ ok: false, error: 'denied' });
  if (p.website) return reply_();  // Honeypot field filled in -> a bot, ignore
  if (p.waitlist === '1') return addToWaitlist_(p);
  if (p.act === 'details') {  // An answer from docs/finish.html (the "Finish my order" page)
    try { saveOrderDetails(p.id, p.t, p.d, p.b, p.m); } catch (err) { console.error('details: ' + err); }
    return reply_();
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  let row;
  try {
    const sheet = getSheet_();
    const qty = Math.max(0, Math.min(5, parseInt(p.quantity, 10) || 0));
    const diff = Math.max(0, Math.min(qty, parseInt(p.diffusers, 10) || 0));
    const pays = qty === 0 ? '' : p.pay === 'venmo' ? 'Venmo (now)' : 'At pickup';
    const building = qty === 0 ? '' : BUILDINGS.indexOf(p.building) >= 0 || p.building === MAIL_IT ? p.building : '';
    row = [new Date(), clean_(p.name), clean_(p.email), clean_(p.phone),
           qty, qty * PRICE, clean_(p.message), false, '', diff, pays, '', '',
           building, building === MAIL_IT ? clean_(p.message) : ''];
    sheet.appendRow(row);
    const r = sheet.getLastRow();
    if (qty > 0) sheet.getRange(r, COL.paid).insertCheckboxes();
  } finally {
    lock.releaseLock();
  }

  const [, name, email, phone, qty, total, message, , , diff, pays, , , building] = row;
  try {
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) sendConfirmation_(name, email, qty, total, diff, pays, building);
  } catch (err) {
    console.error('Confirmation email failed: ' + err);
  }
  if (NOTIFY_OWNER) {
    const subject = qty > 0 ? `Sparkly Alia: ${qty} for ${name} ($${total})` : `Sparkly Alia question from ${name}`;
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(), subject,
      `Name: ${name}\nEmail: ${email}\nPhone: ${phone}\nQuantity: ${qty}\nWith diffuser: ${diff} of ${qty}\nTotal: $${total}\nPays by: ${pays}\nBuilding: ${building || '(none)'}\n\nMessage:\n${message || '(none)'}`);
  }
  return reply_();
}

// ---------------------------------------------------------------------------
// Repeat-order check: the page asks "has this email or phone ordered already?"
// Answers only with how many they've ordered, nothing else from the sheet.
// ---------------------------------------------------------------------------
function doGet(e) {
  const p = (e && e.parameter) || {};
  if (p.admin) return isAdmin_(p) ? adminRead_(p) : json_({ ok: false, error: 'denied' });
  if (p.act === 'diff') return diffuserPage_(p.id, p.t);
  if (p.status === '1') {  // How many are left? (the page asks when it loads)
    const sold = totalSold_();
    return json_({ ok: true, cap: CAP, sold, left: Math.max(0, CAP - sold) });
  }
  if (p.check !== '1') return reply_();
  const email = String(p.email || '').trim().toLowerCase();
  const phone = digits_(p.phone);
  let ordered = 0;
  const sheet = getSheet_();
  const n = sheet.getLastRow() - 1;
  if (n > 0 && (email || phone.length >= 7)) {
    sheet.getRange(2, 1, n, COL.qty).getValues().forEach(v => {
      const sameEmail = email && String(v[COL.email - 1]).trim().toLowerCase() === email;
      const samePhone = phone.length >= 7 && digits_(v[COL.phone - 1]) === phone;
      if (sameEmail || samePhone) ordered += Number(v[COL.qty - 1]) || 0;
    });
  }
  return json_({ ok: true, ordered });
}

// Adds up the Quantity column, counting only real order rows (ones with a Timestamp),
// so a total row or notes at the bottom of the sheet don't count as orders
function totalSold_() {
  const sheet = getSheet_();
  const n = sheet.getLastRow() - 1;
  if (n < 1) return 0;
  return sheet.getRange(2, 1, n, COL.qty).getValues()
    .filter(v => v[COL.time - 1] instanceof Date)
    .reduce((t, v) => t + (Number(v[COL.qty - 1]) || 0), 0);
}

// ---------------------------------------------------------------------------
// Wait list (once sold out). Goes on its own tab so it never counts as an order.
// ---------------------------------------------------------------------------
function addToWaitlist_(p) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  let row;
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(WAIT_SHEET) || ss.insertSheet(WAIT_SHEET);
    if (sheet.getLastRow() === 0) {
      sheet.appendRow(WAIT_HEADERS);
      sheet.setFrozenRows(1);
      sheet.getRange(1, 1, 1, WAIT_HEADERS.length).setFontWeight('bold');
    }
    const qty = Math.max(1, Math.min(5, parseInt(p.quantity, 10) || 1));
    row = [new Date(), clean_(p.name), clean_(p.email), clean_(p.phone), qty, clean_(p.message), false];
    sheet.appendRow(row);
    sheet.getRange(sheet.getLastRow(), WAIT_HEADERS.length).insertCheckboxes();
  } finally {
    lock.releaseLock();
  }
  const [, name, email, phone, qty, message] = row;
  try {
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      const first = esc_(String(name).split(' ')[0] || 'there');
      send_(email, "Sold out, but you're on the wait list! ✨", `
        <p>Hi ${first},</p>
        <p>The first batch of sparkly Alias sold out, but more are on the way! You're on the wait list for
           <b>${qty} sparkly Alia${qty > 1 ? 's' : ''}</b>.</p>
        <p>We'll email you as soon as they arrive. Nothing to pay until then.</p>
        <p>🍎 Every dollar goes to the Feeding Champlain Valley food bank, and it's matched. Thank you!</p>
        ${contactBlock_()}`);
    }
  } catch (err) {
    console.error('Wait list email failed: ' + err);
  }
  if (NOTIFY_OWNER) {
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(), `Sparkly Alia WAIT LIST: ${qty} for ${name}`,
      `Name: ${name}\nEmail: ${email}\nPhone: ${phone}\nWould like: ${qty}\n\nMessage:\n${message || '(none)'}`);
  }
  return reply_();
}

// ---------------------------------------------------------------------------
// Catch-up: one email per buyer covering whatever they're missing:
//   - "payment received" (ticked Paid, no payment email yet)
//   - "one quick thing": a link to a short form (diffuser? which building? and, for anyone
//     not ticked Paid, "Save & pay with Venmo" or "Save, I'll pay when I get it")
// The email links to a small page with their order; their answers fill in the sheet.
// (Opening the link alone changes nothing, so email link scanners can't answer for them.)
// ---------------------------------------------------------------------------
function catchUpNeeds_(v) {
  const email = String(v[COL.email - 1]).trim(), qty = Number(v[COL.qty - 1]) || 0;
  if (!qty || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { pay: false, ask: false };
  return {
    pay: v[COL.paid - 1] === true && !v[COL.paidSent - 1],
    ask: (v[COL.diff - 1] === '' || v[COL.building - 1] === '') && !v[COL.asked - 1] && v[COL.time - 1] instanceof Date,
  };
}

function sendCatchUpForRow_(sheet, r, v) {
  const need = catchUpNeeds_(v);
  if (!need.pay && !need.ask) return false;
  const name = v[COL.name - 1], email = String(v[COL.email - 1]).trim();
  const qty = Number(v[COL.qty - 1]) || 0, total = Number(v[COL.total - 1]) || qty * PRICE;
  if (need.ask) {
    sendQuestions_(name, email, qty, total, v[COL.time - 1].getTime(), {
      paidNow: need.pay, paid: v[COL.paid - 1] === true, mailAsked: looksLikeAddress_(v[COL.msg - 1]) });
  } else {
    sendPaymentConfirmation_(name, email, qty, total, v[COL.building - 1]);
  }
  if (need.pay) sheet.getRange(r, COL.paidSent).setValue(new Date());
  if (need.ask) sheet.getRange(r, COL.asked).setValue(new Date());
  return true;
}

function sendCatchUpEmails() {
  const ui = SpreadsheetApp.getUi();
  const sheet = getSheet_();
  const n = sheet.getLastRow() - 1;
  if (n < 1) return ui.alert('No orders yet.');
  const vals = sheet.getRange(2, 1, n, HEADERS.length).getValues();
  const todo = [];
  let both = 0, payOnly = 0, askOnly = 0, unpaid = 0, mail = 0;
  vals.forEach((v, i) => {
    const need = catchUpNeeds_(v);
    if (!need.pay && !need.ask) return;
    todo.push(i + 2);
    if (need.pay && need.ask) both++; else if (need.pay) payOnly++; else askOnly++;
    if (need.ask && v[COL.paid - 1] !== true) unpaid++;
    if (need.ask && looksLikeAddress_(v[COL.msg - 1])) mail++;
  });
  if (!todo.length) return ui.alert('Nothing to send: everyone is caught up.');
  const room = Math.max(0, MailApp.getRemainingDailyQuota() - 10);  // keep a few for new orders
  const now = Math.min(room, todo.length);
  if (!now) return ui.alert(`${todo.length} emails to send, but today's Gmail sending limit is used up. Try again tomorrow.`);
  if (ui.alert('Send catch-up emails',
      `One email per person:\n` +
      `  ${both} payment received + questions (diffuser, building)\n` +
      `  ${askOnly} questions only (${unpaid} not paid yet: their form offers Venmo)\n` +
      `  ${payOnly} payment received only\n` +
      `  (${mail} asked for mailing and will be asked if you can bring it to their building instead)\n\n` +
      `Send ${now} of ${todo.length} now?` +
      (now < todo.length ? `\n\n(Gmail's daily limit allows ${now} today. Run this again tomorrow for the rest.)` : ''),
      ui.ButtonSet.YES_NO) !== ui.Button.YES) return;
  let sent = 0;
  for (const r of todo.slice(0, now)) {
    try { if (sendCatchUpForRow_(sheet, r, vals[r - 2])) sent++; } catch (err) { console.error(`Row ${r}: ${err}`); }
  }
  ui.alert(`Sent ${sent}. ${todo.length - sent} still to send.` + (todo.length > sent ? ' Run this again tomorrow.' : ''));
}

// Try it on yourself first
function catchUpSelectedRow() {
  const ui = SpreadsheetApp.getUi();
  const sheet = SpreadsheetApp.getActiveSheet();
  const r = sheet.getActiveRange().getRow();
  if (sheet.getName() !== SHEET_NAME || r < 2) return ui.alert('Click a cell in an order row on the Signups tab first.');
  const v = sheet.getRange(r, 1, 1, HEADERS.length).getValues()[0];
  const need = catchUpNeeds_(v);
  const what = need.pay && need.ask ? '"payment received + one quick thing"'
    : need.ask ? '"one quick thing"'
    : need.pay ? '"payment received"' : '';
  if (!what) return ui.alert('Nothing to send for that row. (To test again, clear its "Diffuser asked" cell, or untick and clear "Paid email sent".)');
  if (ui.alert(`Send the ${what} email to ${v[COL.name - 1]} (${String(v[COL.email - 1]).trim()})?`, ui.ButtonSet.YES_NO) !== ui.Button.YES) return;
  sendCatchUpForRow_(sheet, r, v);
  ui.alert('Sent.');
}

// Did their message ask us to mail it? (an address, a zip code, or the word "mail")
function looksLikeAddress_(msg) {
  const s = String(msg || '');
  // A Beta address (like 1150 Airport Dr) means "bring it to work", not "mail it"
  if (/1150\s+airport|airport\s+d(r|rive)\b|\bave(nue|\.)?\s+d\b|swanton\s+r(oa)?d|\bbeta\b|hangar/i.test(s) && !/\bmail/i.test(s)) return false;
  return /\bmail/i.test(s) || /\b\d{5}(-\d{4})?\b/.test(s) ||
    /\b\d+\s+[A-Za-z0-9.' ]+\b(st|street|rd|road|ave|avenue|dr|drive|ln|lane|way|ct|court|blvd|hwy|highway|cir|circle|pl|place|ter|terrace|pkwy)\b/i.test(s);
}

function sendQuestions_(name, email, qty, total, id, o) {
  const first = esc_(String(name).split(' ')[0] || 'there');
  // The form lives on GitHub Pages (docs/finish.html): some work networks block Apps Script pages
  const link = `${PAGE_URL}finish.html?` + [
    ['id', id], ['t', token_(id, email)], ['n', String(name).split(' ')[0] || ''], ['q', qty],
    ['p', o.paid ? 1 : 0], ['m', o.mailAsked ? 1 : 0]].map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
  send_(email, o.paidNow ? 'Payment received + one quick thing ✨' : 'One quick thing about your sparkly Alia ✨', `
    <p>Hi ${first},</p>
    ${o.paidNow ? `<p>✅ <b>Payment received ($${total}). Thank you!</b></p>` : ''}
    <p>Our order form missed a couple of details (diffuser and where to deliver). Sorry! It takes 10 seconds${o.paid ? '' : ', and you can pay there too if you like'}:</p>
    <p><a href="${link}" style="display:inline-block;background:#e8a21a;color:#fff;padding:14px 26px;border-radius:10px;text-decoration:none;font-weight:bold;font-size:17px">Finish my order →</a></p>
    <p>🍎 Thanks for helping Feeding Champlain Valley!</p>
    ${contactBlock_()}`);
}

// The page the email links to: their order, with the diffuser and building questions
function diffuserPage_(id, t) {
  const row = findOrder_(id, t);
  const style = `<style>body{font-family:-apple-system,system-ui,Arial,sans-serif;background:#1d1230;color:#fff;margin:0;padding:24px 16px;text-align:center}
    .card{max-width:440px;margin:0 auto;background:#2a1a40;border-radius:20px;padding:24px 20px}
    h1{font-size:26px;margin:0 0 6px}h2{font-size:19px;margin:22px 0 6px;text-align:left}p{line-height:1.45}img{width:100%;border-radius:14px;margin:6px 0}
    button{display:block;width:100%;margin:18px 0 6px;padding:15px;font-size:18px;font-weight:700;border:0;border-radius:12px;cursor:pointer;background:#f0a400;color:#1d1230}
    button.venmo{background:#3d95ce;color:#fff}button.later{background:transparent;color:#fff;border:1.5px solid #6b5a85;margin-top:8px}
    select,textarea{font:inherit;font-size:17px;padding:10px;border-radius:10px;width:100%;box-sizing:border-box;margin:4px 0;border:0}
    textarea{min-height:84px}.muted{color:#c9bcd9;font-size:14px}.err{color:#ffb0b0}
    .note{background:#3d2a12;border-left:4px solid #f0a400;padding:10px 12px;border-radius:8px;text-align:left;font-size:15px}
    .pay{display:inline-block;background:#3d95ce;color:#fff;padding:13px 22px;border-radius:10px;text-decoration:none;font-weight:bold;font-size:17px}
    .saved{margin:16px 0 4px;padding:10px;border-radius:10px;background:#1f3a2c;color:#bff2d2;font-size:15px;line-height:1.45}.saved.err{background:#4a1f26;color:#ffc7cf}
    .paybox{margin-top:22px;padding-top:16px;border-top:1px solid #4a3866}[hidden]{display:none}.qr{display:block;width:150px;margin:14px auto 0;background:#fff;padding:8px;border-radius:12px}</style>`;
  const page = (html, title) => HtmlService.createHtmlOutput(style + html).setTitle(title || 'Sparkly Alia')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
  if (!row) return page(`<div class="card"><h1>Hmm, that link didn't work</h1>
      <p>Please reply to the email instead with your answers. Thanks!</p></div>`);
  const { name, qty, diff, building, mailTo, msg, paid } = row;
  const first = esc_(String(name).split(' ')[0] || 'there');
  const it = qty > 1 ? 'them' : 'it';
  const diffOpts = qty === 1
    ? [[1, '✨ With diffuser'], [0, '🌈 Without diffuser']]
    : Array.from({ length: qty + 1 }, (_, n) => [qty - n, n === 0 ? `All ${qty} with diffusers` : n === qty ? `All ${qty} without` : `${qty - n} with, ${n} without`]);
  const opt = (val, label, sel) => `<option value="${esc_(val)}"${sel ? ' selected' : ''}>${esc_(label)}</option>`;
  const mailing = looksLikeAddress_(msg);
  const venmo = venmoLink_(qty * PRICE);
  const html = `<div class="card" id="card">
    <h1>Hi ${first}! ✨</h1>
    <p>Your order: <b>${qty} sparkly Alia${qty > 1 ? 's' : ''}</b>. Just two quick picks:</p>
    <img src="${PAGE_URL}alia-poster.jpg" alt="Left: with diffuser. Right: without">
    <p class="muted" style="margin-top:0">Left: with diffuser · Right: without</p>
    <h2>Do you want diffusers?</h2>
    <select id="d" onchange="autosave()"><option value="" disabled${diff === '' ? ' selected' : ''}>Choose…</option>
      ${diffOpts.map(([v, l]) => opt(v, l, diff !== '' && Number(diff) === v)).join('')}</select>
    <h2>Deliver to?</h2>
    ${mailing ? `<p class="note">📦 If you're in a Beta building, we'd love to bring ${it} to you instead of mailing. Thanks!</p>` : ''}
    <select id="b" onchange="mailBox(); autosave()"><option value="" disabled${building === '' ? ' selected' : ''}>Your Beta building…</option>
      ${BUILDINGS.map(b => opt(b, b, building === b)).join('')}
      ${opt(MAIL_IT, '📦 ' + MAIL_IT, building === MAIL_IT)}</select>
    <div id="mailRow" hidden><p class="muted" style="text-align:left;margin:8px 0 0">Mailing address:</p>
      <textarea id="m" placeholder="Name, street, town, state, zip" oninput="autosaveSoon()" onchange="autosave()">${esc_(mailTo || (mailing ? msg : ''))}</textarea></div>
    <p class="saved" id="msg">Your answers save automatically as you pick them.</p>
    ${paid ? '' : `<div class="paybox">
      <p style="margin:0 0 10px">💙 You can pay now with Venmo, or pay later when you get your Alia.</p>
      <a class="pay" id="payBtn" href="${venmo}" target="_blank" hidden>Pay $${qty * PRICE} with Venmo</a>
      <div id="payQr" hidden><img class="qr" src="${PAGE_URL}venmo-qr.png" alt="Venmo QR code">
        <p class="muted" style="margin:6px 0 0">Scan with your phone to pay $${qty * PRICE}</p></div></div>`}
    </div>
    <script>
      const MAIL = ${JSON.stringify(MAIL_IT)}, ID = ${JSON.stringify(String(id))}, T = ${JSON.stringify(String(t))};
      const $ = (x) => document.getElementById(x);
      function mailBox() { $('mailRow').hidden = $('b').value !== MAIL; }
      mailBox();
      // One way to pay: phones get a button that opens the Venmo app; computers get a QR code to scan
      if ($('payBtn')) {
        const phone = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
        $('payBtn').hidden = !phone;
        $('payQr').hidden = phone;
      }
      // Every pick is saved straight away, so nobody has to remember a Save button
      let timer, pending = 0;
      function autosaveSoon() { clearTimeout(timer); timer = setTimeout(autosave, 900); }
      function autosave() {
        clearTimeout(timer);
        const d = $('d').value, b = $('b').value, m = $('m').value.trim();
        if (d === '' && !b) return;
        const msg = $('msg');
        msg.className = 'saved'; msg.textContent = 'Saving…'; pending++;
        google.script.run
          .withSuccessHandler(r => {
            if (--pending) return;
            msg.innerHTML = d === '' ? '✓ Saved. Now: do you want diffusers?'
              : !b ? '✓ Saved. Now: where should we deliver it?'
              : b === MAIL && m.length < 10 ? '✓ Saved. Please add your mailing address.'
              : '✓ <b>All set, thank you! 🎉</b><br>' + r;
          })
          .withFailureHandler(() => { pending = 0; msg.className = 'saved err'; msg.textContent = 'Sorry, that didn’t save. Please reply to the email with your answers.'; })
          .saveOrderDetails(ID, T, d === '' ? '' : +d, b, m);
      }
    </script>`;
  return page(html, 'Sparkly Alia: your order');
}

// Called from the page each time they pick something. Only fills in what they've answered.
function saveOrderDetails(id, t, n, building, mail) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const row = findOrder_(id, t);
    if (!row) throw new Error('Order not found');
    const sheet = getSheet_();
    const hasD = n !== '' && n !== null && n !== undefined;
    const d = Math.max(0, Math.min(row.qty, parseInt(n, 10) || 0));
    const b = BUILDINGS.indexOf(building) >= 0 || building === MAIL_IT ? building : '';
    if (hasD) sheet.getRange(row.r, COL.diff).setValue(d);
    if (b) {
      sheet.getRange(row.r, COL.building).setValue(b);
      sheet.getRange(row.r, COL.mailTo).setValue(b === MAIL_IT ? clean_(mail) : '');
    }
    const where = b === MAIL_IT ? 'We’ll mail it to the address you gave.' : b ? `We’ll bring it to <b>${esc_(b)}</b> the week of December 14.` : '';
    return `Your ${row.qty > 1 ? row.qty + ' sparkly Alias' : 'sparkly Alia'}: ${hasD ? diffWords_(row.qty, d) : '?'}.<br>${where}`;
  } finally {
    lock.releaseLock();
  }
}

// Where it's going, for emails
function deliveryText_(building) {
  if (building === MAIL_IT) return "We'll mail it to the address you gave us.";
  if (building) return `We'll bring it to you at ${building} the week of December 14.`;
  return PICKUP_TEXT;
}

function diffWords_(qty, d) {
  if (qty === 1) return d ? 'with diffuser' : 'without diffuser';
  if (d === 0) return 'all without diffusers';
  if (d >= qty) return 'all with diffusers';
  return `${d} with diffuser${d > 1 ? 's' : ''}, ${qty - d} without`;
}

// Finds the order an emailed link points to. id = the order's timestamp; t proves the link was ours.
function findOrder_(id, t) {
  id = Number(id);
  if (!id || !t) return null;
  const sheet = getSheet_();
  const n = sheet.getLastRow() - 1;
  if (n < 1) return null;
  const vals = sheet.getRange(2, 1, n, HEADERS.length).getValues();
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (v[COL.time - 1] instanceof Date && v[COL.time - 1].getTime() === id) {
      const email = String(v[COL.email - 1]).trim();
      if (token_(id, email) !== t) return null;
      return { r: i + 2, name: v[COL.name - 1], qty: Number(v[COL.qty - 1]) || 0, diff: v[COL.diff - 1],
               building: String(v[COL.building - 1] || ''), mailTo: String(v[COL.mailTo - 1] || ''),
               msg: String(v[COL.msg - 1] || ''), paid: v[COL.paid - 1] === true };
    }
  }
  return null;
}

// A short code for each order's link, made with a secret only this script knows
function token_(id, email) {
  const props = PropertiesService.getScriptProperties();
  let secret = props.getProperty('LINK_SECRET');
  if (!secret) { secret = Utilities.getUuid() + Utilities.getUuid(); props.setProperty('LINK_SECRET', secret); }
  const sig = Utilities.computeHmacSha256Signature(`${id}|${String(email).toLowerCase()}`, secret);
  return Utilities.base64EncodeWebSafe(sig).replace(/=+$/, '').slice(0, 22);
}

// Last 10 digits of a phone number, so 1-802-555-1234 and (802) 555 1234 match
function digits_(v) {
  return String(v || '').replace(/\D/g, '').slice(-10);
}

// ---------------------------------------------------------------------------
// Emails
// ---------------------------------------------------------------------------
function sendConfirmation_(name, email, qty, total, diff, pays, building) {
  const first = esc_(String(name).split(' ')[0] || 'there');
  let subject, body;
  if (qty > 0) {
    const venmo = venmoLink_(total);
    subject = `You're on the list for ${qty} sparkly Alia${qty > 1 ? 's' : ''}! ✨`;
    body = `
      <p>Hi ${first},</p>
      <p>Thanks for signing up! Here's your order:</p>
      <p style="font-size:18px"><b>${qty} × sparkly Alia${diffText_(qty, diff)} · $${total}</b></p>
      <p>📍 ${esc_(deliveryText_(building))}</p>
      <h3 style="margin-bottom:4px">Paying</h3>
      ${pays === 'Venmo (now)'
        ? `<p style="margin-top:0">💙 <b>Thanks for paying with Venmo!</b> We'll send you a note once your payment comes through. If it didn't go through, you can use the button below.</p>`
        : `<p style="margin-top:0">✅ You'll <b>pay when you get it</b>. If you'd rather pay now, you can use Venmo anytime:</p>`}
      <p><a href="${venmo}" style="display:inline-block;background:#3d95ce;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">Pay $${total} with Venmo</a></p>
      <p>Or scan this with your phone (Venmo @${esc_(VENMO_USER)}):<br>
        <img src="${PAGE_URL}venmo-qr.png" alt="Venmo QR code" width="180" height="180" style="margin-top:8px"></p>
      <p style="font-size:17px">🍎 <b>Every dollar goes to the Feeding Champlain Valley food bank!</b> Every purchase is matched, so your $${total} becomes <b>$${total * 2} to feed local families</b>. Thank you!</p>
      ${contactBlock_()}`;
  } else {
    subject = 'Thanks for your message about the sparkly Alia ✨';
    body = `
      <p>Hi ${first},</p>
      <p>Thanks for your message! We'll get back to you soon.</p>
      ${contactBlock_()}`;
  }
  send_(email, subject, body);
}

function sendPaymentConfirmation_(name, email, qty, total, building) {
  const first = esc_(String(name).split(' ')[0] || 'there');
  send_(email, 'Payment received, thank you! 🎉', `
    <p>Hi ${first},</p>
    <p>We've received your payment of <b>$${total}</b> for <b>${qty} sparkly Alia${qty > 1 ? 's' : ''}</b>. Thank you!</p>
    <p>📍 ${esc_(deliveryText_(building))}</p>
    <p>🍎 Your purchase is matched, so <b>$${total * 2}</b> goes to the Feeding Champlain Valley food bank.</p>
    ${contactBlock_()}`);
}

function diffText_(qty, diff) {
  if (!diff) return '';
  if (diff >= qty) return qty === 1 ? ' with diffuser' : ' (all with diffusers)';
  return ` (${diff} with diffuser${diff > 1 ? 's' : ''})`;
}

function contactBlock_() {
  return `<p style="color:#555;border-top:1px solid #ddd;padding-top:10px;margin-top:20px">
    Questions? Contact ${esc_(CONTACT_NAME)}<br>
    ✉️ <a href="mailto:${CONTACT_EMAIL}">${esc_(CONTACT_EMAIL)}</a> · 📞 ${esc_(CONTACT_PHONE)}</p>`;
}

function send_(to, subject, htmlBody) {
  MailApp.sendEmail({
    to: to, subject: subject, name: 'Sparkly Alia', replyTo: CONTACT_EMAIL,
    htmlBody: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#222;max-width:520px">${htmlBody}</div>`,
  });
}

function venmoLink_(amount) {
  // Venmo's payment page with you as the recipient and the amount filled in
  return 'https://account.venmo.com/pay?txn=pay&recipients=' + encodeURIComponent(VENMO_USER) +
         '&amount=' + amount + '&note=' + encodeURIComponent('Sparkly Alia');
}

// ---------------------------------------------------------------------------
// "Paid?" checkbox -> payment confirmation email
// ---------------------------------------------------------------------------
// Adds a "Sparkly Alia" menu to the sheet. Use it once to turn on payment emails.
function onOpen() {
  SpreadsheetApp.getUi().createMenu('Sparkly Alia')
    .addItem('Check email setup', 'checkEmailSetup')
    .addItem('Send catch-up emails (payment + diffuser)', 'sendCatchUpEmails')
    .addItem('Send catch-up email to the selected row (test)', 'catchUpSelectedRow')
    .addItem('Turn on payment emails', 'installPaidTrigger')
    .addToUi();
}

// Run once (from the menu). Ticking "Paid?" then sends the payment email.
function installPaidTrigger() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'onPaidEdit')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('onPaidEdit').forSpreadsheet(ss).onEdit().create();
  getSheet_();
  SpreadsheetApp.getUi().alert('Payment emails are on. Tick "Paid?" on a row to email that person a payment confirmation.');
}

function onPaidEdit(e) {
  const range = e.range;
  const sheet = range.getSheet();
  if (sheet.getName() !== SHEET_NAME) return;
  // Handles one box or many at once (pasting, or filling a column down)
  const c0 = range.getColumn(), c1 = c0 + range.getNumColumns() - 1;
  if (COL.paid < c0 || COL.paid > c1) return;
  const r0 = Math.max(2, range.getRow()), r1 = range.getRow() + range.getNumRows() - 1;
  for (let r = r0; r <= r1; r++) sendPaidEmailForRow_(sheet, r);
}

// Sends the payment email for one row if it's ticked Paid and hasn't had one yet. Returns true if sent.
function sendPaidEmailForRow_(sheet, r) {
  const vals = sheet.getRange(r, 1, 1, HEADERS.length).getValues()[0];
  if (vals[COL.paid - 1] !== true || vals[COL.paidSent - 1]) return false;
  const name = vals[COL.name - 1], email = String(vals[COL.email - 1]).trim();
  const qty = Number(vals[COL.qty - 1]) || 0, total = Number(vals[COL.total - 1]) || qty * PRICE;
  if (!qty || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return false;
  sendPaymentConfirmation_(name, email, qty, total, vals[COL.building - 1]);
  sheet.getRange(r, COL.paidSent).setValue(new Date());
  return true;
}

// Menu: shows why emails might not be going out
function checkEmailSetup() {
  const me = Session.getEffectiveUser().getEmail();
  const quota = MailApp.getRemainingDailyQuota();
  const on = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'onPaidEdit');
  SpreadsheetApp.getUi().alert('Email setup',
    `Emails are sent from: ${me}\n` +
    `Emails left today: ${quota}${quota < 15 ? '  (nearly used up! Gmail allows about 100 a day)' : ''}\n` +
    `Payment emails: ${on ? 'ON' : 'OFF. Use "Turn on payment emails" (as ' + me + ')'}\n\n` +
    `Not arriving? Check Spam, and Apps Script > Executions for errors.`,
    SpreadsheetApp.getUi().ButtonSet.OK);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// ===== Admin access (for trusted tools, with ADMIN_KEY) =====
// GET  ?admin=KEY[&sheet=Waitlist]          -> all rows as JSON (row numbers included)
// POST admin=KEY&act=set&updates=[{"row":5,"col":"Building","value":"NH: ..."}]
//      col can be a header name or a column number. Ticking "Paid?" this way also
//      sends the payment email, just like ticking the box by hand.
function isAdmin_(p) {
  return ADMIN_KEY.length >= 20 && String(p.admin || '') === ADMIN_KEY;
}

function adminSheet_(p) {
  const name = p.sheet || SHEET_NAME;
  return name === SHEET_NAME ? getSheet_() : SpreadsheetApp.getActive().getSheetByName(name);
}

function adminRead_(p) {
  const sheet = adminSheet_(p);
  if (!sheet) return json_({ ok: false, error: 'no such sheet' });
  const values = sheet.getDataRange().getValues();
  const tz = Session.getScriptTimeZone();
  const fmt = v => v instanceof Date ? Utilities.formatDate(v, tz, "yyyy-MM-dd'T'HH:mm:ss") : v;
  return json_({ ok: true, sheet: sheet.getName(), headers: values[0],
                 rows: values.slice(1).map((r, i) => ({ row: i + 2, values: r.map(fmt) })) });
}

function adminSet_(p) {
  let updates;
  try { updates = JSON.parse(p.updates || '[]'); } catch (err) { return json_({ ok: false, error: 'bad updates JSON' }); }
  const sheet = adminSheet_(p);
  if (!sheet) return json_({ ok: false, error: 'no such sheet' });
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
  const done = [];
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    updates.forEach(u => {
      const c = typeof u.col === 'number' ? u.col : headers.indexOf(String(u.col)) + 1;
      const r = Number(u.row);
      if (c < 1 || c > headers.length || !(r >= 2 && r <= sheet.getLastRow())) {
        done.push({ row: u.row, col: u.col, ok: false, error: 'bad row or column' });
        return;
      }
      const cell = sheet.getRange(r, c);
      const old = cell.getValue();
      cell.setValue(u.value);
      const item = { row: r, col: headers[c - 1], old: old instanceof Date ? String(old) : old, value: u.value, ok: true };
      if (sheet.getName() === SHEET_NAME && c === COL.paid && u.value === true) {
        try { item.paidEmailSent = sendPaidEmailForRow_(sheet, r); } catch (err) { item.paidEmailError = String(err); }
      }
      done.push(item);
    });
  } finally {
    lock.releaseLock();
  }
  return json_({ ok: true, done });
}

function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
  }
  // Adds any new header (like "Diffusers") to a sheet made by an older version
  if (sheet.getRange(1, HEADERS.length).getValue() !== HEADERS[HEADERS.length - 1]) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
  }
  sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
  return sheet;
}

// Trim, cap the length, and stop text being treated as a spreadsheet formula
function clean_(v) {
  let s = String(v || '').trim().slice(0, 2000);
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return s;
}

function esc_(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function reply_() {
  return json_({ ok: true });
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
