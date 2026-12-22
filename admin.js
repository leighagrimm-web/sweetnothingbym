/*
 * Owner admin page. Runs inside the Apps Script admin web app (apps-script/Admin.html loads this file from the
 * website) and talks to the Sheet through google.script.run. Every server function checks the caller is the
 * Sheet's owner.
 */
(function () {
  const app = document.getElementById('admin-app');
  const siteUrl = (window.SN_ADMIN && window.SN_ADMIN.siteUrl) || '';
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const esc = SN.esc;
  const money = SN.money;

  let cfg = null;          // settings being edited
  let stamp = '';          // fingerprint of the Sheet's settings when loaded (to notice when someone else saves)
  let base = null;         // the settings as last loaded or saved (cleaned), so Save sends only what changed here
  const NEEDS_CODE = '2026-12-21';   // the Code.gs (CODE_VERSION) this page needs
  let orders = [];
  let messages = [];
  let codes = [];
  let weekCounts = {};     // { monday: { custom: { approved, pending }, artisan: { approved, pending } } }
  let sheetUrl = '';
  let dirty = false;
  let busy = false;
  let ordersView = 'active';  // which tab inside Orders: 'active' or 'past' (completed, cancelled, declined, expired)
  let orderSearch = '';
  let shownOrders = [];   // the orders the Orders page is showing now (for Print list)
  let toastTimer = null;

  // google.script.run as a promise.
  function server(name) {
    const args = Array.prototype.slice.call(arguments, 1);
    return new Promise((resolve, reject) => {
      google.script.run.withSuccessHandler(resolve).withFailureHandler(reject)[name].apply(null, args);
    });
  }
  function failed(err) {
    busy = false;
    // Errors stay up long enough to read (or screenshot); clicking the message closes it.
    toast('Something went wrong: ' + (err && err.message ? err.message : err) + '. Nothing was lost; please try again.', 20000);
  }

  /* ---------- Page shell (same layout as the prototype admin) ---------- */
  function shell() {
    const isProd = String(cfg.environment || '').toUpperCase() === 'PROD';
    app.innerHTML =
      (isProd ? '' : '<div class="proto-banner">Test admin: connected to the test Sheet. Emails go out with [TEST] in the subject.</div>') +
      // The Sheet's Apps Script is older than this page needs: say so, or saving can go wrong in confusing ways.
      (String(cfg.codeVersion || '') < NEEDS_CODE ? '<div class="proto-banner code-old" role="alert">The Sheet’s Apps Script is out of date for this admin. ' +
        'Paste the newest Code.gs into the Sheet’s Apps Script, then Deploy → Manage deployments → Edit → New version → Deploy, and reload this page.</div>' : '') +
      '<header class="admin-header"><div class="wrap">' +
        '<span class="brand"><img src="' + esc(siteUrl) + 'logo.png" alt=""><span>Sweet Nothings · Admin</span></span>' +
        '<div class="row-gap" style="gap:8px">' +
          (sheetUrl ? '<a class="btn ghost small" href="' + esc(sheetUrl) + '" target="_blank" rel="noopener">Open the Sheet</a>' : '') +
          '<button type="button" class="btn ghost small" id="refresh-site" title="After editing the Sheet directly, show those changes on the website right away">Refresh website</button>' +
          '<a class="btn ghost small" href="' + esc(siteUrl) + 'index.html" target="_blank" rel="noopener">View site</a>' +
        '</div>' +
      '</div></header>' +
      '<div class="wrap admin-layout">' +
        '<nav class="admin-nav" aria-label="Admin sections">' +
          TAB_GROUPS.map(([group, tabs]) => '<span class="admin-nav-group">' + group + '</span>' +
            tabs.map(([id, label]) => '<a href="#' + id + '" target="_self" data-tab="' + id + '">' + label + '<span class="nav-count" id="nav-count-' + id + '" hidden></span></a>').join('')).join('') +
        '</nav>' +
        '<main class="admin-main"><div id="health-banner"></div>' +
          '<div class="admin-title" id="settings-title"><div><h1>Shop settings</h1>' +
            '<p>Use <strong>Preview changes</strong> to see the site with your edits before anything goes live. Customers only see changes after you save.</p></div>' +
            '<div class="row-gap" style="gap:10px"><button type="button" class="btn ghost" data-preview>Preview changes</button><button type="button" class="btn" data-save>Save changes</button></div>' +
          '</div>' +
          sectionDashboard() + sectionOrders() + sectionMessages() + sectionCodes() + sectionPayments() + sectionCustom() + sectionArtisan() + sectionRules() + sectionZones() + sectionFaq() +
          sectionPages() + sectionEvents() + sectionGallery() + sectionSettings() + sectionHelp() + sectionWhatsNew() + sectionPerformance() +
        '</main>' +
      '</div>' +
      '<div class="scrim" id="scrim"></div>' +
      '<aside class="panel review-panel" id="review" role="dialog" aria-modal="true" aria-labelledby="review-title" tabindex="-1"></aside>' +
      '<div class="save-bar" id="save-bar" role="region" aria-label="Unsaved changes"><div class="wrap"><span id="save-bar-text">You have unsaved changes.</span>' +
        '<div class="row-gap"><button type="button" class="btn ghost small" id="discard">Discard</button>' +
        '<button type="button" class="btn ghost small" data-preview>Preview changes</button>' +
        '<button type="button" class="btn small" data-save>Save changes</button></div></div></div>' +
      '<div class="toast" id="toast" role="status" aria-live="polite"><span id="toast-text"></span></div>' +
      // Phones: the menu is a bar at the bottom (where thumbs are) and "More" opens everything else.
      '<nav class="admin-tabbar" aria-label="Admin sections">' +
        [['dashboard', 'Dashboard'], ['orders', 'Orders'], ['messages', 'Messages']].map(([id, label]) =>
          '<a href="#' + id + '" target="_self" data-tabbar="' + id + '">' + TABBAR_ICONS[id] + '<span>' + label + '</span><b class="tabbar-count" id="tabbar-count-' + id + '" hidden></b></a>').join('') +
        '<button type="button" data-tabbar="more" aria-expanded="false" aria-controls="more-sheet">' + TABBAR_ICONS.more + '<span>More</span><b class="tabbar-count" id="tabbar-count-more" hidden></b></button>' +
      '</nav>' +
      '<div class="more-sheet" id="more-sheet" role="dialog" aria-modal="true" aria-label="More" hidden>' +
        '<div class="more-head"><strong>Menu</strong><button type="button" class="icon-del" data-more-close aria-label="Close">' + SN_ICONS.close + '</button></div>' +
        TAB_GROUPS.map(([group, tabs]) => '<p class="admin-nav-group">' + group + '</p>' +
          tabs.filter(([id]) => ['dashboard', 'orders', 'messages'].indexOf(id) === -1)
            .map(([id, label]) => '<a href="#' + id + '" target="_self" data-more-link="' + id + '">' + label + '<span class="nav-count" id="more-count-' + id + '" hidden></span></a>').join('')).join('') +
        '<p class="admin-nav-group">Website</p>' +
        '<button type="button" class="more-item" data-more-refresh>Refresh website</button>' +
        (sheetUrl ? '<a href="' + esc(sheetUrl) + '" target="_blank" rel="noopener">Open the Sheet</a>' : '') +
        '<a href="' + esc(siteUrl) + 'index.html" target="_blank" rel="noopener">View site</a>' +
      '</div>';
    wire();
    if (releaseSeen() < RELEASES[0].id) navCount('whatsnew', 'New');
  }

  const TABBAR_ICONS = {"dashboard":"<svg width=\"22\" height=\"22\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><rect x=\"3\" y=\"4\" width=\"18\" height=\"17\" rx=\"2\"/><path d=\"M3 9h18M8 2v4M16 2v4\"/></svg>","orders":"<svg width=\"22\" height=\"22\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M6 3h12v18l-3-2-3 2-3-2-3 2z\"/><path d=\"M9 8h6M9 12h6\"/></svg>","messages":"<svg width=\"22\" height=\"22\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M4 5h16v11H8l-4 4z\"/></svg>","more":"<svg width=\"22\" height=\"22\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M4 7h16M4 12h16M4 17h16\"/></svg>"};

  // Each tab shows one section. Orders and Messages are day-to-day; the rest are shop settings (saved together).
  const TAB_GROUPS = [
    ['Orders &amp; messages', [['dashboard', 'Dashboard'], ['orders', 'Orders'], ['messages', 'Messages'], ['codes', 'Promo &amp; gift codes'], ['payments', 'Payments']]],
    ['Shop settings', [['custom', 'Custom pricing'], ['artisan', 'Artisan &amp; flavors'], ['rules', 'Ordering rules'], ['zones', 'Drop-off zones'],
      ['faq', 'FAQ'], ['pages', 'Website pages'], ['events', 'Events'], ['gallery', 'Gallery'], ['settings', 'Contact &amp; pickup']]],
    ['Help', [['help', 'How things work'], ['whatsnew', 'What’s new']]],
    ['Behind the scenes', [['performance', 'Performance']]]
  ];
  const TAB_IDS = TAB_GROUPS.reduce((a, g) => a.concat(g[1].map((t) => t[0])), []);

  function showTab() {
    if (location.hash === '#past') { ordersView = 'past'; history.replaceState(null, '', '#orders'); renderOrders(); }
    const id = TAB_IDS.indexOf(location.hash.slice(1)) !== -1 ? location.hash.slice(1) : 'dashboard';
    $$('.admin-main > .panel-card').forEach((s) => { s.hidden = s.id !== id; });
    $('#settings-title').hidden = ['dashboard', 'orders', 'messages', 'codes', 'payments', 'help', 'whatsnew', 'performance'].indexOf(id) !== -1;
    if (id === 'whatsnew') markReleasesSeen();
    if (id === 'payments' && !payInfo) loadPayments();
    if (id === 'performance') loadPerformance();
    $$('.admin-nav a').forEach((a) => { if (a.dataset.tab === id) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    $$('[data-tabbar]').forEach((a) => {
      const on = a.dataset.tabbar === id || (a.dataset.tabbar === 'more' && ['dashboard', 'orders', 'messages'].indexOf(id) === -1);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    $$('[data-more-link]').forEach((a) => { if (a.dataset.moreLink === id) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    if ($('#more-sheet') && !$('#more-sheet').hidden) openMore(false);
    window.scrollTo(0, 0);
    growAll();
  }
  // Badge on a tab, e.g. "2 to review".
  function navCount(id, text) {
    const el = $('#nav-count-' + id);
    if (!el) return;
    el.textContent = text || '';
    el.hidden = !text;
    const more = $('#more-count-' + id);
    if (more) { more.textContent = text || ''; more.hidden = !text; }
    const bar = $('#tabbar-count-' + id);
    if (bar) { bar.textContent = (String(text || '').match(/^\d+/) || [text || ''])[0]; bar.hidden = !text; }
    const anyMore = $$('[id^="more-count-"]').some((x) => !x.hidden);
    const dot = $('#tabbar-count-more');
    if (dot) { dot.hidden = !anyMore; dot.textContent = ''; }
  }
  function openMore(open) {
    const sh = $('#more-sheet');
    sh.hidden = !open;
    $('[data-tabbar="more"]').setAttribute('aria-expanded', String(open));
    document.body.classList.toggle('more-open', open);
    if (open) $('[data-more-close]').focus();
  }

  const field = (id, label, input, hint) => '<div class="field"><label class="label" for="' + id + '">' + label + '</label>' + input + (hint ? '<p class="hint">' + hint + '</p>' : '') + '</div>';
  const numInput = (path, attrs, before, after, type) => '<div class="input-wrap">' + (before ? '<span>' + before + '</span>' : '') +
    '<input id="' + path + '" type="number" ' + attrs + ' data-path="' + path + '" data-type="' + (type || 'num') + '">' + (after ? '<span>' + after + '</span>' : '') + '</div>';
  const card = (id, title, sub, body) => '<section class="panel-card" id="' + id + '" aria-labelledby="' + id + '-h"><h2 id="' + id + '-h">' + title + '</h2>' + (sub ? '<p class="sub">' + sub + '</p>' : '') + body + '</section>';
  /* ---------- How things work: the help guide ---------- */
  // Each answer is a list: a string is a paragraph, an array is a bullet list; **word** is bold. "go" links to that page.
  // Keep it in step with the admin when things change (the AI help chat will answer from this too).
  const HELP = [
    {
      "id": "daily",
      "title": "Your day-to-day",
      "items": [
        {
          "q": "Where should I start each day?",
          "go": "dashboard",
          "a": [
            "Open the **Dashboard**. It shows the week by the date orders are needed:",
            [
              "How many orders and cookies are confirmed, next to your weekly limits.",
              "Each day’s orders, with one card per class (tap a class to see who’s booked).",
              "The **bake list**: custom orders one by one, artisan cookies added up by size and flavor.",
              "**Data checks**: anything that looks off, like an order past its date that’s still open."
            ],
            "A yellow note at the top means orders are waiting for your review. A red box at the top of any page means something on the website needs fixing (see “When something goes wrong”)."
          ]
        },
        {
          "q": "Using the admin on your phone",
          "a": [
            "The bar at the bottom has **Dashboard**, **Orders** and **Messages**, with their counts. **More** opens every other page, plus Refresh website, Open the Sheet and View site.",
            "While you have unsaved changes, **Discard** and **Save changes** take the bar’s place until you save or discard."
          ]
        },
        {
          "q": "Finding an order",
          "go": "orders",
          "a": [
            "In Orders, type in the search box: a name, an email, part of a phone number, an order number (with or without “SN-”), an occasion, a class or a ZIP code.",
            "**Active** has everything still in progress. **Past** has completed, cancelled, declined and expired orders. If what you searched for is on the other tab, there’s a link to it."
          ]
        }
      ]
    },
    {
      "id": "cookies",
      "title": "Cookie orders, start to finish",
      "items": [
        {
          "q": "The steps an order goes through",
          "go": "orders",
          "a": [
            [
              "**Pending review**: the customer sent a request and got a “request received” email. Nothing is confirmed or charged yet.",
              "**Invoice sent**: you approved it. They got a confirmation email with a Pay button for the QuickBooks invoice.",
              "**Paid**: set on its own within about 15 minutes of them paying (within the hour overnight). Waiting on one? **Check now** on Payments does it right away.",
              "**Baking** and **Ready**: optional, for your own tracking. Changing to these doesn’t email anyone.",
              "**Completed**: set on its own the night after the order’s date, once it’s paid."
            ],
            "Orders that never get paid stay open, so you notice them."
          ]
        },
        {
          "q": "Reviewing and approving a request",
          "go": "orders",
          "a": [
            "Tap **Review** on the order to see everything they asked for, including allergies and how full that week is. You can approve it as it is, or adjust the items and prices first and add a note the customer will see.",
            "Then tap **Approve & email confirmation**. The customer gets the final price and a Pay button, and the invoice is made in QuickBooks. Prices on the site are before tax; QuickBooks adds the sales tax."
          ]
        },
        {
          "q": "Declining a request",
          "go": "orders",
          "a": [
            "In the Review panel, tap **Can’t take this order? Decline it**. Add a short note if you like. The customer gets a kind email saying you can’t take it; nothing was charged."
          ]
        },
        {
          "q": "Changing the date, or messaging the customer",
          "go": "orders",
          "a": [
            "In the Review panel, **Change date** moves the order to another day. **Message the customer** emails them from the shop; their reply comes to your inbox, and the message is saved with the order."
          ]
        },
        {
          "q": "Setting the pickup or drop-off time",
          "go": "orders",
          "a": [
            "Once you’ve agreed on a time with the customer, open the order and tap **Set pickup time** (or drop-off time). They get an email with the time, the address and your cell number, and a reminder the morning before. Your cell number is in Contact & pickup."
          ]
        },
        {
          "q": "Payments and reminders",
          "go": "payments",
          "a": [
            "Cookie orders are paid a week before their date. Every 15 minutes from 7 AM to 10 PM (and once an hour overnight) the site checks QuickBooks and marks paid orders **Paid**. **Check now** on the Payments page checks right away.",
            "If an approved order is still unpaid 7 days before its date, the customer gets one friendly reminder with the Pay button (only one). The order turns light red in Orders with “Unpaid · X days to go”. After that, follow up yourself if you need to."
          ]
        },
        {
          "q": "Adding an order taken by phone",
          "go": "orders",
          "a": [
            "Orders → **+ Add phone order**. Fill in the customer and what they want. Any date works, even blocked or full weeks, and you can set the price per cookie, add a rush fee and a note.",
            "**Create & approve** emails the confirmation and invoice in one step; the customer never gets a “request received” email. **Save without approving** keeps it as Pending review.",
            "**+ Custom Order** is for anything with your own price, like a cookie party: what it is, the quantity (1 for a flat price, or the number of guests), the price each, and **No tax** or **Taxed (food rate)**. It doesn’t count toward your weekly cookie limits. Choose **At their place** for a party at their home: you enter their address and there’s no drop-off fee.",
            "QuickBooks uses two products for these: **Custom Order (no tax)** and **Custom Order (taxed)**. The site makes them the first time. Give **Custom Order (taxed)** the same sales tax category as Custom Cookies in QuickBooks, once, so it gets the food rate."
          ]
        },
        {
          "q": "Printing a pickup list or sign-in sheet",
          "go": "orders",
          "a": [
            "**Orders → Print list** prints exactly what the page is showing now. Pick **Active** or **Past** and type in the search box first, for example **Santa** for one kit, or a name, to print just those orders. Orders are listed by the date they’re needed.",
            "On the **Dashboard**, open a class or kit card and use **Print sign-in sheet** or **Print pickup list** for that one event. Each list has a box to tick, name, phone, what they ordered, **Paid?** (unpaid ones are in bold) and room for notes, with allergies filled in. The dashboard’s own **Print** button prints the whole week."
          ]
        },
        {
          "q": "Cancelling an order",
          "go": "orders",
          "a": [
            "Change its status to **Cancelled**. Before anything happens, the site tells you exactly what will:",
            [
              "Its cookies stop counting toward that week (or a class booking’s spots open up again).",
              "An unpaid QuickBooks invoice is voided so it can’t be paid.",
              "Any gift card amount goes back on the card."
            ],
            "If they already paid, refund it yourself in QuickBooks (cookies) or Square (classes); the website can’t do that part. Let the customer know with Message the customer. A cancelled cookie order can’t be reopened, so they’d need to order again."
          ]
        }
      ]
    },
    {
      "id": "classes",
      "title": "Classes and events",
      "items": [
        {
          "q": "How class bookings work",
          "go": "events",
          "a": [
            "Customers book and pay at checkout through Square. While they pay, the booking is **Awaiting payment** and their spot is held for the time set in Events → “Hold a class spot while they pay”.",
            [
              "Paid in time: it becomes **Paid**, and they get a “You’re booked!” email with the class details, the location, the flyer and Add to calendar buttons.",
              "Not paid in time: it becomes **Expired**, the spot opens up again, and they get a friendly email with a link to book again."
            ],
            "You get an email for each new booking."
          ]
        },
        {
          "q": "Seeing who’s coming",
          "go": "dashboard",
          "a": [
            "On the Dashboard, each class is one card on its day with the time and how many spots are booked out of the max. Tap it to see everyone, with their spots and whether they’ve paid. Each event on the Events page also shows booked and spots left."
          ]
        },
        {
          "q": "Adding or changing an event",
          "go": "events",
          "a": [
            "On the Events page: title, date, times, location name and address (customers tap it for directions), price, max attendees, a photo, an optional flyer, and the button customers see: **Add to bag** (book and pay for a class), **Pre-order** (pay ahead for a kit or other item), **Order now**, **Message me** or **None**. Hide an event with its Showing switch, then Save changes.",
            "**Pre-order** is for kits and other items people pay for ahead and pick up: set the **Pickup date** and time, **Price each**, **How many you can make** (leave blank for no limit) and how many days before pickup **Pre-orders close**. The card shows \"Order by\" that day and stops taking orders after it. Customers pay through Square at checkout, like a class, with no sales tax added. Their order shows as **Pre-order** in Orders and on the dashboard."
          ]
        },
        {
          "q": "Booking someone yourself, or cancelling a booking",
          "go": "orders",
          "a": [
            "Use **+ Add phone order** and pick the class. To cancel a booking, set it to **Cancelled** and its spots open up again. If they paid, refund them in Square."
          ]
        }
      ]
    },
    {
      "id": "rules",
      "title": "The ordering rules",
      "items": [
        {
          "q": "What the website checks before a customer can order",
          "go": "rules",
          "a": [
            [
              "**Minimum notice**: how many days ahead they must order (Ordering rules).",
              "**Blocked dates**: days you’re closed (Ordering rules). Past ones clear themselves.",
              "**Weekly limits**: custom and artisan cookies per week, Monday to Sunday (Ordering rules). Only approved orders count. Once a week is full, customers can’t pick days in it.",
              "**Minimum order** and **most designs** for custom cookies (Custom pricing).",
              "**Flavors**: how many per dozen, and more for bigger orders (Artisan & flavors).",
              "**Drop-off**: only to ZIP codes in Drop-off zones, each with its own fee. Outside them, customers are offered a meet-up spot inside your area."
            ],
            "Phone orders you add yourself skip all of these."
          ]
        },
        {
          "q": "Taking a break from orders",
          "go": "rules",
          "a": [
            "Ordering rules → **Accepting cookie orders**: switch it off and customers can’t send cookie requests (class bookings still work). For a few days off, block the dates instead. To close the whole website, use maintenance mode on Website pages."
          ]
        }
      ]
    },
    {
      "id": "site",
      "title": "Changing the website",
      "items": [
        {
          "q": "Editing, previewing and saving",
          "a": [
            "Change anything in the Shop settings pages, then tap **Preview changes** to see the website with your edits (only you see it), and **Save changes** to make them live. **Discard** puts everything back.",
            "Edited the Google Sheet directly? Tap **Refresh website** afterwards (on your phone: More → Refresh website) so the site shows it right away."
          ]
        },
        {
          "q": "Adding photos",
          "go": "gallery",
          "a": [
            "Photos come from Google Drive. In Drive, open the photo’s Share menu, set General access to **Anyone with the link**, copy the link, and paste it into the photo box. A small preview appears next to it.",
            "In the Gallery, the “What it shows” box is what Google and screen readers read, like “Baby shower”. A few words is plenty."
          ]
        },
        {
          "q": "Showing or hiding pages, and maintenance mode",
          "go": "pages",
          "a": [
            "On Website pages, switch About, Events & Parties, Gallery or FAQ off to hide them. **Maintenance mode** closes the whole site with a message; set a password so you can still get in to check it."
          ]
        },
        {
          "q": "Two people editing at once",
          "a": [
            "Save only saves what you changed, so you and a helper can edit different things. If someone else saves while you’re editing, the save bar turns red and says what they changed. If you both changed the same thing, Save asks which to keep."
          ]
        },
        {
          "q": "Promo and gift codes",
          "go": "codes",
          "a": [
            "**Percent off** codes come off before tax. A **gift card** is a dollar amount that keeps its balance until it’s used up. Codes save right away, with no Save button needed."
          ]
        }
      ]
    },
    {
      "id": "emails",
      "title": "Emails the website sends",
      "items": [
        {
          "q": "What customers get",
          "a": [
            [
              "Request received (cookie orders from the website).",
              "Order confirmed, with the Pay button (when you approve).",
              "Sorry, we can’t take it (when you decline).",
              "Pickup or drop-off time, and a reminder the morning before.",
              "A payment reminder, once, a week before the date if still unpaid.",
              "You’re booked! (classes), or a note if their booking expired unpaid.",
              "We got your message (Contact page and Message me; once an hour at most).",
              "Your messages from an order, and your replies to messages."
            ],
            "When customers reply to any of these, it comes to your inbox."
          ]
        },
        {
          "q": "What you get",
          "go": "settings",
          "a": [
            [
              "New order to review.",
              "New class booking.",
              "New message.",
              "Website problem alerts from the morning check, and an “All clear” once fixed."
            ],
            "They go to the email in Contact & pickup → “New-order alerts go to”. Problem alerts also go to anyone in “Also send website problem alerts to”."
          ]
        }
      ]
    },
    {
      "id": "problems",
      "title": "When something goes wrong",
      "items": [
        {
          "q": "A red box at the top, or an “Action needed” email",
          "go": "payments",
          "a": [
            "Every morning at 7 the site checks QuickBooks, Square, the payment checks and emails. If something needs fixing, you get an email saying what and how, and a red box shows at the top of the admin. Follow the steps, then tap **Check again**. You’ll get an “All clear” email once it’s fixed."
          ]
        },
        {
          "q": "A customer says they didn’t get an email",
          "a": [
            "Ask them to check their spam folder first. In the Google Sheet, the order’s email columns say Sent (with the time) or FAILED. You can always send them a note from the order with Message the customer."
          ]
        },
        {
          "q": "QuickBooks or Square isn’t connected",
          "go": "payments",
          "a": [
            "On the Payments page, QuickBooks shows **Connect QuickBooks** when it needs signing in again (Intuit asks every 5 years), and Square shows an error if its key stopped working. **Check now** runs the payment check right away."
          ]
        },
        {
          "q": "A red bar says the Apps Script is out of date",
          "a": [
            "The website was updated but the Sheet’s code wasn’t yet. Nothing is lost; let Leigha know."
          ]
        },
        {
          "q": "The admin feels slow",
          "a": [
            "**Performance** (under Behind the scenes) shows how long the admin took to open and which part took longest, how long the last payment check took, and how much of Google’s free daily time the checks used.",
            "The first open after an update is always slower. If it stays slow, take a screenshot of Performance and send it to Leigha."
          ],
          "go": "performance"
        }
      ]
    },
    {
      "id": "test",
      "title": "Test site and live site",
      "items": [
        {
          "q": "Which one am I in?",
          "a": [
            "The test admin has a dark strip at the top saying “Test admin: connected to the test Sheet”, its emails have [TEST] in the subject, and its payments use test money. The live admin has no strip. Only share www.sweetnothingsbym.com with customers."
          ]
        }
      ]
    }
  ];
  const helpText = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  function sectionHelp() {
    const tabName = (id) => { const t = TAB_GROUPS.reduce((a, g) => a.concat(g[1]), []).find((x) => x[0] === id); return t ? t[1] : ''; };
    return card('help', 'How things work', 'Plain answers about running the shop from here. Tap a question to open it.',
      '<div class="help-search"><label class="sr-only" for="help-search">Search the guide</label>' +
        '<input class="input" id="help-search" type="search" autocomplete="off" placeholder="Search, e.g. refund, photo, pickup time"></div>' +
      '<p class="hint" id="help-none" hidden>Nothing matches that. Try another word, or ask Leigha.</p>' +
      HELP.map((sec) => '<div class="help-sec" data-help-sec><h3 class="rv-h">' + esc(sec.title) + '</h3>' +
        sec.items.map((it) => '<details class="help-item" data-help-item><summary>' + esc(it.q) + '</summary><div class="help-a">' +
          it.a.map((p) => Array.isArray(p) ? '<ul>' + p.map((li) => '<li>' + helpText(li) + '</li>').join('') + '</ul>' : '<p>' + helpText(p) + '</p>').join('') +
          (it.go ? '<a class="link-btn" href="#' + it.go + '" target="_self">Go to ' + tabName(it.go) + ' →</a>' : '') +
        '</div></details>').join('') + '</div>').join(''));
  }
  // Search: show the questions whose wording matches every word typed, opened; hide the rest.
  function filterHelp(q) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    let any = false;
    $$('[data-help-sec]').forEach((sec) => {
      let shown = 0;
      $$('[data-help-item]', sec).forEach((d) => {
        const hit = words.every((w) => d.textContent.toLowerCase().indexOf(w) !== -1);
        d.hidden = !hit;
        d.open = !!words.length && hit;
        if (hit) shown++;
      });
      sec.hidden = !shown;
      any = any || shown > 0;
    });
    $('#help-none').hidden = any;
  }

  /* ---------- What's new: release notes for Melissa ---------- */
  // Newest first. Add an entry with each update (id = the date it went live, plus a letter for a second one that day);
  // "go" links to the admin tab it's about.
  const RELEASES = [
    { id: '2026-12-21', title: 'Sign-up deadlines and print lists', items: [
      { t: 'Sign-ups close', d: 'On a class card (button: Add to bag), a new “Sign-ups close” box sets how many days before the class sign-ups stop. The website then says “Sign up by …” and, after that day, “Sign-ups are closed”. Leave 0 to take sign-ups until the day of the class. Phone orders can still add a late sign-up.', go: 'events' },
      { t: 'Print a check-off list', d: 'Orders has a Print list button that prints exactly what the page is showing, so search first (for example “Santa”) to get one kit’s pickup list. On the dashboard, each class or kit card has Print sign-in sheet / Print pickup list. The page has a box to tick, name, phone, what, paid or unpaid, and room for notes.', go: 'orders' }
    ] },
    { id: '2026-11-30', title: 'Custom orders and parties', items: [
      { t: 'A Custom Order line in phone orders', d: 'Add phone order now has + Custom Order: type what it is (a cookie party, a one-off item), the quantity and your price each, and choose No tax or Taxed (food rate). It goes through the usual approve → QuickBooks invoice → payment steps, with payment due a week before like cookies.', go: 'orders' },
      { t: 'At their place', d: 'Phone orders can now be Pickup, Drop-off or At their place, for a party at the customer’s home: their address, no drop-off fee. Emails say “At your place”.', go: 'orders' },
      { t: 'Custom lines on any invoice', d: 'When reviewing an order, + Add a custom order line adds a line with its own Taxed or No tax choice.', go: 'orders' }
    ] },
    { id: '2026-11-23', title: 'Pre-orders for kits', items: [
      { t: 'A Pre-order button', d: 'Events & Parties cards can now use a Pre-order button for kits (like the Santa cookie kit) and other items people pay for ahead. Customers pay through Square at checkout like a class, but the card says “$25 each” and “Order by …”, with no spots or calendar invites.', go: 'events' },
      { t: 'Pre-orders close on their own', d: 'Pick how many days before the pickup date pre-orders close; after that the card says pre-orders are closed. Set “How many you can make” to stop at a number.', go: 'events' },
      { t: 'Shorter card text', d: 'The short line on a card is now up to 100 characters, with a count as you type. Longer text goes in the full description, under “See details”.', go: 'events' }
    ] },
    { id: '2026-11-09', title: 'See what’s slow', items: [
      { t: 'Performance', d: 'A new Performance tab (under Behind the scenes) shows how long the admin took to open, broken down by part with the slowest in color, plus how long the last payment check took and how much of Google’s free daily time the checks used. If the admin ever feels slow, a screenshot of it tells Leigha why.', go: 'performance' }
    ] },
    { id: '2026-11-04', title: 'Payment checks, less often', items: [
      { t: 'Every 15 minutes by day', d: 'The site now checks QuickBooks and Square every 15 minutes from 7 AM to 10 PM, and once an hour overnight (it was every 5 minutes, all day and night). That keeps it well inside Google’s daily limit. Customers paying for a class are still confirmed the moment they finish checkout. Waiting on an invoice to show Paid? Tap Check now on Payments.', go: 'payments' },
      { t: 'How long each check takes', d: 'Payments shows how long the last check took and which part was slowest, and each check is quicker: an invoice is only saved again when QuickBooks shows a change.', go: 'payments' }
    ] },
    { id: '2026-11-01', title: 'A help guide', items: [
      { t: 'How things work', d: 'Help → How things work answers everyday questions in plain words: approving and declining, phone orders, payments and reminders, classes, the ordering rules, changing the website, the emails customers get, and what to do when something goes wrong. Search it, then tap “Go to …” to jump to the right page.', go: 'help' }
    ] },
    { id: '2026-10-31d', title: 'Easier on your phone', items: [
      { t: 'Menu at the bottom', d: 'On your phone, Dashboard, Orders and Messages are in a bar at the bottom of the screen, with their counts. More opens everything else, plus Refresh website, Open the Sheet and View site. While you have unsaved changes, Discard and Save take its place until you save.' },
      { t: 'Orders as cards', d: 'Each order is a card you can read without scrolling sideways: who, when, what, the total, and a big Review button. “How orders work” opens the explanation when you want it.', go: 'orders' },
      { t: 'Text boxes fit their text', d: 'Boxes with longer text (headings, the pricing and allergy notes, event details, FAQ questions) wrap and grow to show everything, so there’s no scrolling inside a small box. Discard is instant now too.' }
    ] },
    { id: '2026-10-31c', title: 'Past orders tidy themselves up', items: [
      { t: 'Active and Past orders', d: 'Orders now has two tabs at the top: Active (everything still in progress) and Past (completed, cancelled, declined and expired, newest date first).', go: 'orders' },
      { t: 'Search orders', d: 'Type a name, email, phone number or order number in the search box to find an order fast. If it’s on the other tab, there’s a link to it.', go: 'orders' },
      { t: 'Completed on their own', d: 'The night after an order’s date, paid cookie orders and booked classes move to Completed by themselves (a booking with more than one class waits for the last one). No email goes to the customer. Unpaid orders stay open so you still see them.', go: 'orders' }
    ] },
    { id: '2026-10-31b', title: 'Helping Google find you', items: [
      { t: 'Better search listings', d: 'Your pages now tell Google you’re a bakery in Rosemont, IL that delivers to the towns in your drop-off zones, with clearer titles and descriptions. Google takes a few days to a few weeks to notice. Links you text or post now show a proper preview too.' },
      { t: 'Photo descriptions', d: 'The box next to each gallery photo (“What it shows”) is what Google and screen readers read, e.g. “Baby shower” becomes “Baby shower custom cookies by Sweet Nothings by M”. A few words is plenty.', go: 'gallery' }
    ] },
    { id: '2026-10-31', title: 'A morning check-up for your website', items: [
      { t: 'Daily health check', d: 'Every morning at 7 the site checks that QuickBooks, Square, payment checks and emails are all working. If something needs fixing, you get an email saying what and how, and a red box shows at the top of your admin until it’s fixed, then an “all clear” email. Nothing’s wrong? You won’t hear from it.', go: 'payments' },
      { t: 'Run it yourself', d: 'Payments → “Run health check now” checks everything right away.', go: 'payments' }
    ] },
    { id: '2026-10-27b', title: 'Classes on the dashboard, message emails, safer saving', items: [
      { t: 'One card per class on your dashboard', d: 'A class now shows as one card on its day, with the time and how many spots are booked out of the max. Click it to see everyone booked, with their spots and whether they’ve paid.', go: 'dashboard' },
      { t: '“We got your message” email', d: 'When someone sends a message from the Contact page or “Message me”, they get a short email saying you got it and will reply within 1–2 days, with a copy of what they sent. Replies come to you.', go: 'messages' },
      { t: 'Two people editing at once', d: 'Saving now only saves what you changed, so you and a helper can edit different things without undoing each other. If someone else saves while you’re editing, the save bar tells you, and if you both changed the same thing you choose which to keep. An admin page with no unsaved edits picks up others’ changes on its own.' }
    ] },
    { id: '2026-10-27', title: 'Payment reminders and small fixes', items: [
      { t: 'This “What’s new” page', d: 'Every update to your site and admin gets a short note here. The tab shows “New” until you’ve read the latest one.' },
      { t: 'Payment reminders, a week before', d: 'Orders are paid a week before their date. If an approved order still isn’t paid with 7 days to go, the customer automatically gets one friendly reminder email with the Pay button, and the order turns light red in your Orders list with “Unpaid · X days to go”.', go: 'orders' },
      { t: '“Refresh website” button', d: 'Top of the admin, next to Open the Sheet. If you ever edit the Google Sheet directly, click it and the website shows those changes right away instead of within 10 minutes.' },
      { t: 'Email typo fix works on the first tap', d: 'When a customer’s email looks mistyped, tapping “Use it” now fixes it in one tap.' }
    ] },
    { id: '2026-10-25', title: 'Launch week: phone orders and class emails', items: [
      { t: 'Add phone orders yourself', d: 'Orders → “+ Add phone order” for orders you agree on by phone (great for rush orders). Any date works, you can set the price per cookie, add a rush fee and a note. “Create & approve” emails the confirmation and invoice in one step; the customer never gets a “request received” email.', go: 'orders' },
      { t: 'Class confirmations have everything', d: 'The “You’re booked!” email now has the class details, the location with a directions link, the flyer, and Add to Google / Apple / Outlook calendar buttons.', go: 'events' },
      { t: 'Smoother on your phone', d: 'Review closes after you approve, so you see the “Approved!” message. Messages now pop up over open panels. The phone order form gives you the whole screen.' },
      { t: 'Checkout tidy-ups for customers', d: 'Event time and pickup window are 15-minute dropdowns. Outside your drop-off area, customers are offered a meet-up spot inside it. Email typos like “gmial.com” or “.cm” get an “Are you sure?” with a one-tap fix.' }
    ] },
    { id: '2026-10-24', title: 'Pickup times, reminders and Special Events', items: [
      { t: 'Set the pickup or drop-off time', d: 'Open an order → “Set pickup time” once you’ve agreed it with the customer. They get an email with the time, the address and your cell, and a reminder the morning before. Add your cell in Contact & pickup.', go: 'orders' },
      { t: 'Customers give their best pickup window', d: 'Checkout asks for the time of their event (optional) and their best pickup or drop-off window, with a note explaining you’ll confirm a time.' },
      { t: 'Special Events: short cards + “See details”', d: 'Cards stay short; the full description, a tappable address and an optional flyer open in a details panel. New boxes: Location name, Short line on the card, Flyer.', go: 'events' },
      { t: 'Unpaid class bookings', d: 'If someone doesn’t finish paying for a class, their spot is released and they get a friendly email with a link to book again.' }
    ] },
    { id: '2026-10-23', title: 'Home page and emails', items: [
      { t: 'Edit “What I make” and the slideshow', d: 'Website pages → Home page: the intro line, the short list next to Custom Cookies, and the slideshow photos.', go: 'pages' },
      { t: 'Reply in Gmail', d: 'On a message, “Open in Gmail instead” opens a ready-made reply in a new tab.', go: 'messages' }
    ] }
  ];
  const SEEN_KEY = 'sn_admin_release_seen';
  const releaseSeen = () => { try { return localStorage.getItem(SEEN_KEY) || ''; } catch (e) { return ''; } };
  function markReleasesSeen() {
    try { localStorage.setItem(SEEN_KEY, RELEASES[0].id); } catch (e) { /* the badge just stays */ }
    navCount('whatsnew', '');
  }
  function sectionWhatsNew() {
    const tabName = (id) => { const t = TAB_GROUPS.reduce((a, g) => a.concat(g[1]), []).find((x) => x[0] === id); return t ? t[1] : ''; };
    return card('whatsnew', 'What’s new', 'Updates to your site and admin, newest first.',
      '<div class="stack" style="gap:26px">' + RELEASES.map((r) =>
        '<div><p class="eyebrow" style="margin:0 0 4px">' + esc(SN.prettyDate(r.id.slice(0, 10))) + '</p><h3 style="font-size:24px;margin:0 0 10px">' + esc(r.title) + '</h3>' +
          '<div class="stack" style="gap:10px">' + r.items.map((it) =>
            '<div style="background:var(--ground);border-radius:12px;padding:12px 14px"><strong>' + esc(it.t) + '</strong>' +
              '<p style="margin:4px 0 0;color:var(--muted);font-size:15px">' + esc(it.d) + '</p>' +
              (it.go ? '<a class="link-btn" href="#' + it.go + '" target="_self" style="display:inline-block;margin-top:4px">Go to ' + tabName(it.go) + ' →</a>' : '') + '</div>').join('') +
          '</div></div>').join('') + '</div>');
  }

  const PHOTO_HINT = 'Paste a Google Drive share link (in Drive: Share → General access → Anyone with the link → Copy link) or an image link. [Text in brackets] shows a placeholder box; blank shows no photo.';

  function sectionOrders() {
    return '<section class="panel-card" id="orders" aria-labelledby="orders-h">' +
      '<div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px;align-items:flex-start">' +
        '<div><h2 id="orders-h">Orders</h2><p class="sub" id="orders-sub"></p>' +
          '<button type="button" class="link-btn orders-how" data-orders-how aria-expanded="false">How orders work</button></div>' +
        '<div class="row-gap" style="gap:8px"><button type="button" class="btn ghost small" data-orders-print>Print list</button><button type="button" class="btn small" data-po="new">+ Add phone order</button></div>' +
      '</div>' +
      '<div class="order-tabs" role="tablist" aria-label="Which orders">' +
        '<button type="button" role="tab" data-orders-view="active"></button><button type="button" role="tab" data-orders-view="past"></button></div>' +
      '<div class="orders-search"><label class="sr-only" for="orders-search">Search orders</label>' +
        '<input class="input" id="orders-search" type="search" autocomplete="off" placeholder="Search by name, email, phone or order number">' +
        '<p class="hint" id="orders-search-note" aria-live="polite"></p></div>' +
      '<div class="table-wrap"><table class="orders-table"><thead><tr><th>Order &amp; order date</th><th>Customer</th><th>Date needed</th><th>Items</th><th>Total</th><th>Status</th></tr></thead>' +
      '<tbody id="orders-body"></tbody></table></div>' +
      '<div class="order-cards" id="orders-cards"></div></section>';
  }
  function sectionMessages() {
    return card('messages', 'Messages', 'From the Contact page and the "Message me" buttons. Each one also landed in your email inbox, so you can reply from there too.', '<div class="stack" id="msg-list"></div>');
  }
  function sectionCodes() {
    return card('codes', 'Promo &amp; gift codes', 'Customers enter these at checkout. <strong>Percent off</strong> comes off before tax. A <strong>gift card</strong> is a dollar amount that keeps its remaining balance until it\'s used up. Codes save right away.',
      '<div class="table-wrap"><table><thead><tr><th>Code</th><th>Type</th><th>Value</th><th>Used</th><th>Expires</th><th>Active</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody id="codes-body"></tbody></table></div>' +
      '<h3 style="font-size:22px;margin:26px 0 12px" id="code-form-h">Add a code</h3>' +
      '<form id="code-form" class="fields">' +
        field('cf-type', 'Type', '<select class="input" id="cf-type"><option>Percent off</option><option>Gift card</option></select>') +
        '<div class="field"><label class="label" for="cf-code">Code</label>' +
          '<input class="input" id="cf-code" type="text" autocomplete="off" placeholder="e.g. HOLIDAY10" style="text-transform:uppercase">' +
          '<p class="hint">Letters, numbers and dashes. <button type="button" class="link-btn" id="cf-generate" style="padding:0;font-size:inherit">Make one up for me</button></p></div>' +
        field('cf-amount', '<span id="cf-amount-label">Percent off</span>', '<div class="input-wrap"><span id="cf-amount-pre" hidden>$</span><input id="cf-amount" type="number" min="0" step="0.01"><span id="cf-amount-post">%</span></div>') +
        '<div class="field" id="cf-balance-wrap" hidden><label class="label" for="cf-balance">Balance left</label><div class="input-wrap"><span>$</span><input id="cf-balance" type="number" min="0" step="0.01"></div></div>' +
        field('cf-expires', 'Expires (optional)', '<input class="input" id="cf-expires" type="date">') +
        field('cf-max', 'Most uses (optional)', '<input class="input" id="cf-max" type="number" min="1" placeholder="No limit">') +
        '<div class="field" style="grid-column:1 / -1"><label class="label" for="cf-note">Note (just for you)</label><input class="input" id="cf-note" type="text" placeholder="e.g. Gift card for Jane, paid by cash"></div>' +
        '<div style="grid-column:1 / -1" class="row-gap"><button type="submit" class="btn" id="cf-save">Save code</button><button type="button" class="btn ghost" id="cf-cancel" hidden>Cancel</button>' +
          '<p class="err" id="cf-err" hidden></p></div>' +
      '</form>');
  }
  function sectionCustom() {
    return card('custom', 'Custom cookie pricing', 'Customers see a starting price and an estimate. You set the final price when you approve each order.',
      '<div class="fields">' +
        field('customBasePrice', 'Starting price', numInput('customBasePrice', 'min="0" step="0.25"', '$', '/ cookie')) +
        field('minQty', 'Minimum order', numInput('minQty', 'min="1"', '', 'cookies', 'int')) +
        field('maxDesigns', 'Most designs', numInput('maxDesigns', 'min="1" max="24"', '', 'designs', 'int'), 'The most a customer can pick') +
        '<div class="field" style="grid-column:1 / -1"><label class="label" for="customNote">Pricing note shown to customers</label><textarea class="input" id="customNote" rows="2" data-path="customNote"></textarea></div>' +
        '<div class="field" style="grid-column:1 / -1"><label class="label" for="allergyNote">Allergy note (shown with an * on custom cookies and at checkout)</label><textarea class="input" id="allergyNote" rows="2" data-path="allergyNote"></textarea></div>' +
      '</div>');
  }
  function sectionArtisan() {
    return card('artisan', 'Artisan cookies &amp; flavors', 'Set prices, add new flavors, hide ones you\'re not baking, and mark a special.',
      '<div class="fields">' +
        field('miniPerDozen', 'Mini, per dozen', numInput('miniPerDozen', 'min="0" step="0.5"', '$')) +
        field('largePerDozen', 'Large, per dozen', numInput('largePerDozen', 'min="0" step="0.5"', '$')) +
      '</div>' +
      // Flavor limit on its own row, short labels so the boxes line up, with a plain-English summary underneath.
      '<h3 style="font-size:22px;margin:26px 0 12px">Flavor limit</h3>' +
      '<div class="fields">' +
        field('flavorsPerDozen', 'Smaller orders', numInput('flavorsPerDozen', 'min="1" max="12"', '', 'flavors', 'int')) +
        field('flavorsMax', 'Bigger orders', numInput('flavorsMax', 'min="1" max="12"', '', 'flavors', 'int')) +
        field('flavorsMaxAt', 'Bigger orders start at', numInput('flavorsMaxAt', 'min="12" step="12"', '', 'cookies', 'int')) +
      '</div>' +
      '<p class="hint" id="flavor-rule" style="margin-top:8px"></p>' +
      '<h3 style="font-size:22px;margin:26px 0 6px">Flavors</h3><div id="flavor-list" style="border-top:1px solid var(--line)"></div>' +
      '<form id="add-flavor" style="display:flex;flex-wrap:wrap;gap:10px;margin-top:16px;align-items:flex-end">' +
        '<div class="field" style="flex:1 1 240px"><label class="label" for="new-flavor">Add a new flavor</label><input class="input" id="new-flavor" type="text" placeholder="e.g. Salted Caramel" autocomplete="off"></div>' +
        '<button type="submit" class="btn navy">+ Add flavor</button></form>' +
      '<p class="hint" style="margin-top:8px">New flavors show on both the Mini and Large Artisan menus. Hide a flavor to take it off the menu without deleting it.</p>' +
      '<h3 style="font-size:22px;margin:26px 0 12px">Special banner</h3>' +
      '<div class="fields">' +
        '<div class="field" style="grid-column:1 / -1"><label class="label" for="specialText">Banner text (leave blank to hide)</label><textarea class="input one-line" rows="1" id="specialText" data-path="specialText"></textarea></div>' +
        field('specialUntil', 'Show until', '<input class="input" id="specialUntil" type="date" data-path="specialUntil">') +
      '</div>');
  }
  function sectionRules() {
    return card('rules', 'Ordering rules', 'How far ahead customers must order, how many cookies you take each week (Monday to Sunday), and which days are closed.',
      '<div class="fields">' +
        field('leadDays', 'Minimum notice', numInput('leadDays', 'min="0" max="90"', '', 'days', 'int')) +
        field('capCustomPerWeek', 'Custom cookies per week', numInput('capCustomPerWeek', 'min="0"', '', 'cookies', 'int'), '0 = no limit.') +
        field('capArtisanPerWeek', 'Artisan cookies per week', numInput('capArtisanPerWeek', 'min="0"', '', 'cookies', 'int'), 'Mini and Large together. 0 = no limit.') +
        '<div class="field"><span class="label" id="accepting-label">Accepting cookie orders</span><button type="button" class="switch" role="switch" id="accepting" aria-labelledby="accepting-label" aria-checked="true"><span class="track" aria-hidden="true"></span><span id="accepting-text">Open</span></button></div>' +
      '</div>' +
      '<p class="hint" style="margin-top:10px">Approved orders count toward a week. Once a week is full, customers can\'t pick any day that week for that kind of cookie.</p>' +
      '<span class="label" style="display:block;margin-top:20px">Upcoming weeks</span><div id="busy-days" style="margin-top:8px"></div>' +
      '<span class="label" style="display:block;margin-top:20px">Blocked dates</span><div class="stack" id="blocked" style="margin-top:8px;gap:8px"></div>' +
      '<form id="add-block" style="display:flex;flex-wrap:wrap;gap:10px;margin-top:12px;align-items:flex-end">' +
        '<div class="field"><label class="label" for="new-block">From</label><input class="input" id="new-block" type="date"></div>' +
        '<div class="field"><label class="label" for="new-block-end">To <span class="muted" style="font-weight:400">(optional)</span></label><input class="input" id="new-block-end" type="date"></div>' +
        '<div class="field" style="flex:1 1 180px"><label class="label" for="new-block-note">Note <span class="muted" style="font-weight:400">(optional)</span></label><input class="input" id="new-block-note" type="text" placeholder="e.g. Vacation"></div>' +
        '<button type="submit" class="btn navy">+ Block</button></form>' +
      '<p class="hint" style="margin-top:6px">Leave "To" blank to block just one day. Ranges that have ended are removed automatically.</p>');
  }
  function sectionZones() {
    return card('zones', 'Drop-off zones', 'Drop-off is offered only to these ZIP codes. Everyone else sees pickup.',
      '<div class="table-wrap"><table><thead><tr><th>ZIP</th><th>Area name</th><th>Fee</th><th><span class="sr-only">Delete</span></th></tr></thead><tbody id="zones-body"></tbody></table></div>' +
      '<button type="button" class="btn dashed" data-act="add-zone" style="margin-top:14px">+ Add a ZIP code</button>');
  }
  function sectionFaq() {
    return card('faq', 'FAQ', 'These show on the FAQ page in this order. Replace anything in [brackets] with your own details.',
      '<div class="stack" id="faq-editor"></div><button type="button" class="btn dashed" data-act="add-faq" style="margin-top:14px">+ Add a question</button>');
  }

  // Website wording (Pages tab), grouped by page.
  const PAGE_FIELDS = [
    ['Home page', [['homeTitle', 'Big heading'], ['homeIntro', 'Text under the heading', 'area'], ['homeHeroPhoto', 'Main photo', 'photo'],
      ['homeMakeIntro', 'Line under "What I make"', 'area'], ['homeEventsLine', 'Classes, parties and pop-ups line (links to Events & Parties)', 'area']]],
    ['Menu photos (Home and Order pages)', [['photoCustom', 'Custom Cookies photo', 'photo'], ['photoMini', 'Mini Artisan photo', 'photo'], ['photoLarge', 'Large Artisan photo', 'photo']]],
    ['About page', [['aboutTitle', 'Big heading'], ['aboutIntro', 'Text under the heading', 'area'], ['aboutPhoto', 'Photo', 'photo'],
      ['aboutStoryHeading', 'First section heading'], ['aboutStory', 'First section text', 'long'], ['aboutGoodToKnowHeading', 'Second section heading'], ['aboutGoodToKnow', 'Second section text', 'long']]],
    ['Events & Parties page', [['eventsTitle', 'Big heading'], ['eventsIntro', 'Text under the heading', 'area'],
      ['nextClassTitle', '“Coming soon” card heading (shows after a class’s date, until the next class is added)'], ['nextClassText', '“Coming soon” card text', 'area']]],
    ['Gallery page', [['galleryTitle', 'Big heading'], ['galleryIntro', 'Text under the heading', 'area']]]
  ];
  // Pages that can be taken out of the website's menu (Settings: showAbout etc.).
  const PAGE_SWITCHES = [['showAbout', 'About'], ['showEvents', 'Events & Parties'], ['showGallery', 'Gallery'], ['showFaq', 'FAQ']];
  function sectionPages() {
    return card('pages', 'Website pages', 'Headings, text and photos on the Home, About, Events & Parties and Gallery pages. In longer text, leave a blank line to start a new paragraph.',
      '<div class="maint-admin">' +
        '<div class="row-gap" style="gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap">' +
          '<div><h3 style="font-size:22px;margin:0 0 4px" id="maint-label">Maintenance mode</h3>' +
            '<p class="hint" style="margin:0">Visitors see a “back soon” page instead of the site, and orders and messages are turned away. Anyone with the password sees the whole site and can test it.</p></div>' +
          '<button type="button" class="switch" role="switch" data-act="toggle-maint" aria-labelledby="maint-label"><span class="track" aria-hidden="true"></span><span id="maint-state"></span></button>' +
        '</div>' +
        '<div class="fields" style="margin-top:14px">' +
          field('maintenancePassword', 'Password to get in', '<input class="input" id="maintenancePassword" type="text" autocomplete="off" data-path="maintenancePassword" placeholder="e.g. sprinkles2026">',
            'On the “back soon” page, click <strong>Have a password?</strong> and enter this. That browser then sees the site until you click “Lock this browser”.') +
          field('maintenanceTitle', 'Heading', '<textarea class="input one-line" rows="1" id="maintenanceTitle" data-path="maintenanceTitle"></textarea>') +
          '<div class="field" style="grid-column:1 / -1"><label class="label" for="maintenanceMessage">Message</label><textarea class="input" id="maintenanceMessage" rows="2" data-path="maintenanceMessage"></textarea></div>' +
        '</div>' +
      '</div>' +
      '<h3 style="font-size:22px;margin:22px 0 6px">Pages in the menu</h3><p class="hint" style="margin:0 0 10px">A hidden page leaves the menu, and visiting it goes to the home page. Hide one while you work on it.</p>' +
      '<div class="row-gap" style="gap:18px;flex-wrap:wrap">' +
        PAGE_SWITCHES.map(([key, label]) => '<span class="row-gap" style="gap:8px;align-items:center"><strong>' + label + '</strong>' +
          '<button type="button" class="switch" role="switch" data-act="toggle-page" data-key="' + key + '" aria-label="Show ' + label + ' in the menu"><span class="track" aria-hidden="true"></span><span data-page-state="' + key + '"></span></button></span>').join('') +
      '</div>' +
      PAGE_FIELDS.map(([group, fields]) => '<h3 style="font-size:22px;margin:22px 0 12px">' + esc(group) + '</h3><div class="stack">' +
        fields.map(([key, label, kind]) => {
          const id = 'pg-' + key;
          if (kind === 'photo') return photoField(id, label, 'data-page="' + key + '"');
          if (kind === 'area' || kind === 'long') return field(id, label, '<textarea class="input" id="' + id + '" rows="' + (kind === 'long' ? 6 : 2) + '" data-page="' + key + '"></textarea>');
          return field(id, label, '<textarea class="input one-line" rows="1" id="' + id + '" data-page="' + key + '"></textarea>');
        }).join('') + '</div>' + (group === 'Home page' ? homeItemsEditor() : '')).join(''));
  }
  function homeItemsEditor() {
    return '<h3 style="font-size:19px;margin:20px 0 6px">"What I make": the short list</h3>' +
      '<p class="hint" style="margin:0 0 10px">Shown next to the big Custom Cookies photo, in this order. Leave the line blank on Mini or Large Artisan to show the price; leave the photo blank to use that item’s menu photo.</p>' +
      '<div id="home-items-editor" style="border-top:1px solid var(--line)"></div><button type="button" class="btn dashed" data-act="add-home-item" style="margin-top:14px">+ Add to the list</button>' +
      '<h3 style="font-size:19px;margin:24px 0 6px">"What I make": Custom Cookies slideshow</h3>' +
      '<p class="hint" style="margin:0 0 10px">The big Custom Cookies photo fades through these, in this order (4 or 5 works well). With none, it shows the Custom Cookies menu photo.</p>' +
      '<div id="home-slides-editor" style="border-top:1px solid var(--line)"></div><button type="button" class="btn dashed" data-act="add-home-slide" style="margin-top:14px">+ Add a photo</button>';
  }
  function photoField(id, label, dataAttrs) {
    return '<div class="field"><label class="label" for="' + id + '">' + label + '</label>' +
      '<div style="display:flex;gap:12px;align-items:center"><span class="photo-thumb" data-thumb-for="' + id + '"></span>' +
      '<input class="input" id="' + id + '" type="text" placeholder="Photo link" ' + dataAttrs + ' style="flex:1;min-width:0"></div>' +
      '<p class="hint">' + PHOTO_HINT + '</p></div>';
  }
  function sectionEvents() {
    return card('events', 'Events & Parties', 'One card per class, party or event on the Events & Parties page, in this order. Anything left blank doesn\'t show. For a class people book and pay for at checkout, set the button to <strong>Add to bag</strong> and fill in a price; add <strong>Max attendees</strong> to show spots left. Hide a card to take it off the page without deleting it.',
      '<div class="fields" style="margin-bottom:18px">' +
        field('classHoldMinutes', 'Hold a class spot while they pay', numInput('classHoldMinutes', 'min="10" max="240" step="5"', '', 'minutes', 'int'), 'With Square connected, unpaid bookings expire after this and the spot opens up again.') +
      '</div>' +
      '<div class="stack" id="events-editor"></div><button type="button" class="btn dashed" data-act="add-event" style="margin-top:14px">+ Add an event</button>');
  }
  function sectionGallery() {
    return card('gallery', 'Gallery', 'Photos on the Gallery page, in this order. The first 4 showing also appear under "Recent creations" on the home page.',
      '<div id="gallery-editor" style="border-top:1px solid var(--line)"></div><button type="button" class="btn dashed" data-act="add-photo" style="margin-top:14px">+ Add a photo</button>' +
      '<p class="hint" style="margin-top:8px">' + PHOTO_HINT + '</p>');
  }
  function sectionSettings() {
    return card('settings', 'Contact &amp; pickup', 'Who gets notified about new orders, and what customers see. Sales tax is worked out by QuickBooks on each invoice.',
      '<div class="fields">' +
        field('ownerEmail', 'New-order alerts go to', '<input class="input" id="ownerEmail" type="email" data-path="ownerEmail" placeholder="Blank = your Google account">') +
        field('replyToEmail', 'Customer replies go to', '<input class="input" id="replyToEmail" type="email" data-path="replyToEmail" placeholder="Blank = same as alerts">') +
        field('alertEmails', 'Also send website problem alerts to', '<input class="input" id="alertEmails" type="text" data-path="alertEmails" placeholder="e.g. someone@gmail.com (comma-separated)">', 'The morning health check emails you (and these) only when something needs fixing.') +
        field('pickupCity', 'Pickup area', '<input class="input" id="pickupCity" type="text" data-path="pickupCity">', 'Shown on the site') +
        field('pickupAddress', 'Pickup address', '<input class="input" id="pickupAddress" type="text" data-path="pickupAddress">', 'Only in the confirmation email') +
        field('pickupInstructions', 'Pickup instructions', '<textarea class="input one-line" rows="1" id="pickupInstructions" data-path="pickupInstructions"></textarea>', 'Only in the confirmation email') +
        field('ownerPhone', 'Your cell', '<input class="input" id="ownerPhone" type="tel" data-path="ownerPhone" placeholder="(847) 555-0100">', 'Only in pickup / drop-off time emails') +
        field('instagram', 'Instagram link', '<input class="input" id="instagram" type="url" data-path="instagram">') +
        field('instagramHandle', 'Instagram handle', '<input class="input" id="instagramHandle" type="text" data-path="instagramHandle">') +
        '<div class="field" style="grid-column:1 / -1"><label class="label" for="adminHelpers">Admin helpers (optional)</label>' +
          '<input class="input" id="adminHelpers" type="text" data-path="adminHelpers" placeholder="e.g. helper@gmail.com, another@gmail.com">' +
          '<p class="hint">Google emails of people who can also use this admin. Saving shares the Sheet and customer photos with them. Emails they send (approvals, messages) go out from your account within 15 minutes (within the hour overnight).</p></div>' +
      '</div><p class="hint" style="margin-top:16px">Technical settings (website address, email sender name, test or live) are on the Sheet\'s Settings tab.</p>');
  }

  /* ---------- Helpers ---------- */
  // On phones the save bar takes the bottom bar's place until the changes are saved or discarded (see styles.css).
  function markDirty() { dirty = true; $('#save-bar').classList.add('show'); document.body.classList.add('has-unsaved'); }
  function clearDirty() { dirty = false; $('#save-bar').classList.remove('show'); document.body.classList.remove('has-unsaved'); saveWarning(''); }
  // Shown in the save bar when someone else saved settings while this tab has unsaved edits.
  function saveWarning(text) {
    $('#save-bar-text').textContent = text || 'You have unsaved changes.';
    $('#save-bar').classList.toggle('warn', !!text);
  }
  // "Are you sure?" in the admin's own style (the browser's confirm() shows a scary technical address on top).
  // ask({ title, points: [...], note, yes, no, danger }) resolves true for yes, false for no / Esc / clicking outside.
  function ask(o) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'ask-wrap';
      wrap.innerHTML =
        '<div class="ask-box" role="alertdialog" aria-modal="true" aria-labelledby="ask-t" aria-describedby="ask-b">' +
          '<h2 id="ask-t">' + esc(o.title) + '</h2>' +
          '<div id="ask-b">' +
            (o.text ? '<p>' + esc(o.text) + '</p>' : '') +
            (o.points && o.points.length ? '<ul>' + o.points.map((p) => '<li>' + esc(p) + '</li>').join('') + '</ul>' : '') +
            (o.note ? '<p class="hint">' + esc(o.note) + '</p>' : '') +
          '</div>' +
          '<div class="ask-actions"><button type="button" class="btn ghost" data-ask="no">' + esc(o.no || 'Cancel') + '</button>' +
            (o.alt ? '<button type="button" class="btn ghost" data-ask="alt">' + esc(o.alt) + '</button>' : '') +
            '<button type="button" class="btn' + (o.danger ? ' danger' : '') + '" data-ask="yes">' + esc(o.yes || 'OK') + '</button></div>' +
        '</div>';
      const back = document.activeElement;
      const done = (v) => {
        wrap.remove();
        document.removeEventListener('keydown', onKey, true);
        if (back && document.body.contains(back)) back.focus();
        resolve(v);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); return; }
        if (e.key === 'Tab') {   // keep focus on the buttons
          e.preventDefault();
          const bs = $$('[data-ask]', wrap);
          bs[(bs.indexOf(document.activeElement) + 1) % bs.length].focus();
        }
      };
      wrap.addEventListener('click', (e) => {
        const b = e.target.closest('[data-ask]');
        if (b) done(b.dataset.ask === 'alt' ? 'alt' : b.dataset.ask === 'yes'); else if (e.target === wrap) done(false);
      });
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(wrap);
      $('[data-ask="' + (o.danger ? 'no' : 'yes') + '"]', wrap).focus();   // the safe choice has focus for anything destructive
    });
  }

  function toast(msg, ms) {
    const t = $('#toast');
    if (!t) { alert(msg); return; }
    $('#toast-text').textContent = msg;
    t.classList.add('show');
    t.onclick = () => { clearTimeout(toastTimer); t.classList.remove('show'); };
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms || 3200);
  }
  const shortDate = (iso) => SN.prettyDate(iso, { weekday: 'short', month: 'short', day: 'numeric' });
  const caps = () => ({ custom: Number(cfg.capCustomPerWeek) || 0, artisan: Number(cfg.capArtisanPerWeek) || 0 });
  const zeroWeek = () => ({ custom: { approved: 0, pending: 0 }, artisan: { approved: 0, pending: 0 } });
  // Cookies of each kind in an order: { custom, artisan }
  const orderQty = (o) => ({
    custom: o.items.filter((it) => it.kind === 'custom').reduce((a, it) => a + it.qty, 0),
    artisan: o.items.filter((it) => it.kind === 'mini' || it.kind === 'large').reduce((a, it) => a + it.qty, 0)
  });

  /* ---------- Simple fields (data-path) and page text (data-page) ---------- */
  function fillFields() {
    $$('[data-path]').forEach((el) => { const v = cfg[el.dataset.path]; el.value = v == null ? '' : v; });
    $$('[data-page]').forEach((el) => { el.value = (cfg.pages || {})[el.dataset.page] || ''; thumb(el); });
    renderFlavorRule();
    $('#accepting').setAttribute('aria-checked', String(!!cfg.acceptingOrders));
    $('#accepting-text').textContent = cfg.acceptingOrders ? 'Open' : 'Paused';
    PAGE_SWITCHES.forEach(([key]) => {
      const on = cfg[key] !== false;
      $('[data-act="toggle-page"][data-key="' + key + '"]').setAttribute('aria-checked', String(on));
      $('[data-page-state="' + key + '"]').textContent = on ? 'Showing' : 'Hidden';
    });
    const maint = cfg.maintenanceMode === true;
    $('[data-act="toggle-maint"]').setAttribute('aria-checked', String(maint));
    $('#maint-state').textContent = maint ? 'On: site closed' : 'Off';
    $('.maint-admin').classList.toggle('on', maint);
  }
  // "Customers can pick up to 4 flavors, or up to 6 once their order reaches 24 cookies (2 dozen)."
  function renderFlavorRule() {
    const at = Number(cfg.flavorsMaxAt) || 0;
    $('#flavor-rule').textContent = 'Customers can pick up to ' + (cfg.flavorsPerDozen || 0) + ' flavors, or up to ' + (cfg.flavorsMax || 0) +
      ' once their order reaches ' + at + ' cookies' + (at && at % 12 === 0 ? ' (' + at / 12 + ' dozen)' : '') + '.';
  }
  // Small preview next to a photo box.
  function thumb(input) {
    const t = $('[data-thumb-for="' + input.id + '"]');
    if (!t) return;
    const url = SN.photoUrl(input.value);
    t.innerHTML = url ? '<img src="' + esc(url) + '" alt="">' : '<span>' + (SN.photoPlaceholder(input.value) ? '[ ]' : '—') + '</span>';
  }

  function onInput(e) {
    const el = e.target;
    if (el.dataset.path) {
      let v = el.value;
      if (el.dataset.type === 'int') v = v === '' ? 0 : parseInt(v, 10);
      if (el.dataset.type === 'num') v = v === '' ? 0 : parseFloat(v);
      cfg[el.dataset.path] = v;
      if (/^flavors/.test(el.dataset.path)) renderFlavorRule();
      markDirty();
      return;
    }
    if (el.dataset.page) { cfg.pages[el.dataset.page] = el.value; thumb(el); markDirty(); return; }
    if (el.dataset.list) {
      const list = cfg[el.dataset.list];
      let v = el.value;
      if (el.dataset.type === 'num') v = v === '' ? 0 : parseFloat(v);
      if (el.dataset.key === 'zip') { v = v.replace(/\D/g, '').slice(0, 5); if (el.value !== v) el.value = v; }
      list[Number(el.dataset.i)][el.dataset.key] = v;
      if (el.dataset.key === 'photo' || el.dataset.key === 'flyer') thumb(el);
      if (el.dataset.list === 'events' && el.dataset.key === 'button') renderEvents();
      // A changed date can start or end the "Coming soon" card: redo the notes without redrawing the fields being typed in.
      if (el.dataset.list === 'events' && (el.dataset.key === 'summary' || el.dataset.key === 'desc')) { const h = $('[data-card-line="' + el.dataset.i + '"]'); if (h) h.textContent = cardLineHint(list[Number(el.dataset.i)]); }
      if (el.dataset.list === 'events' && (el.dataset.key === 'cutoff' || el.dataset.key === 'date')) { const h = document.querySelector('[data-cutoff-hint="' + el.dataset.i + '"]'); if (h) h.textContent = cutoffHint(list[Number(el.dataset.i)]); }
      if (el.dataset.list === 'events' && el.dataset.key === 'date') $$('[data-past-note]').forEach((d) => { d.innerHTML = pastClassNote(cfg.events[Number(d.dataset.pastNote)]); });
      if (el.dataset.list === 'homeItems' && el.dataset.key === 'link') { const l = $('#hl-' + el.dataset.i); if (l) l.placeholder = /^(mini|large|custom)$/.test(v) ? 'Blank = shows the price' : 'Short line'; }
      markDirty();
    }
  }

  /* ---------- Orders ---------- */
  const STATUS_STYLE = {
    'Pending review': 'background:#FDF0D5;color:#7A4B00', 'Invoice sent': 'background:#E4E9F3;color:#1F2A44', 'Paid': 'background:#DDEFE3;color:#1E5A35',
    'Baking': 'background:#F7E3DD;color:#8E3A2E', 'Ready': 'background:#DDEFE3;color:#1E5A35', 'Completed': 'background:#EDEDED;color:#3D4250',
    'Declined': 'background:#EDEDED;color:#3D4250', 'Booked': 'background:#E4E9F3;color:#1F2A44', 'Cancelled': 'background:#EDEDED;color:#3D4250',
    'Awaiting payment': 'background:#FDF0D5;color:#7A4B00', 'Expired': 'background:#EDEDED;color:#3D4250'
  };
  // Statuses Melissa can pick from the list: cookie orders after approval; class bookings any time.
  // "Awaiting payment" (paying in Square) and "Expired" (didn't pay in time) are set automatically, so they're only
  // in the list while a booking is in them. Picking Booked or Paid from there confirms it and sends the emails.
  const AFTER_INVOICE = ['Invoice sent', 'Paid', 'Baking', 'Ready', 'Completed', 'Cancelled'];
  const CLASS_STATUSES = ['Booked', 'Paid', 'Completed', 'Cancelled'];
  // Classes and pre-orders are paid at checkout and use the class statuses; o.type says which ("Class" / "Pre-order").
  const isClass = (o) => o.type === 'Class' || o.type === 'Pre-order';
  const pickable = (o) => (isClass(o) ? (CLASS_STATUSES.indexOf(o.status) === -1 ? [o.status] : []).concat(CLASS_STATUSES) : AFTER_INVOICE.indexOf(o.status) !== -1 ? AFTER_INVOICE : null);
  const badge = (st) => '<span class="status-badge" style="' + (STATUS_STYLE[st] || '') + '">' + esc(st) + '</span>';
  const isActive = (o) => ['Completed', 'Declined', 'Cancelled', 'Expired'].indexOf(o.status) === -1;
  // Cookie orders are paid a week before their date: approved but unpaid and under 8 days out = needs attention.
  const daysUntil = (iso) => Math.round((Date.parse(iso + 'T12:00:00Z') - Date.parse(SN.isoDate(new Date()) + 'T12:00:00Z')) / 864e5);
  const payOverdue = (o) => !isClass(o) && o.status === 'Invoice sent' && !!o.dateNeeded && daysUntil(o.dateNeeded) < 8;

  function renderOrders() {
    const pending = orders.filter((o) => o.status === 'Pending review').length;
    const past = ordersView === 'past';
    navCount('orders', pending ? pending + ' to review' : '');
    $('#orders-h').innerHTML = 'Orders' + (pending ? ' <span class="count-pill">' + pending + ' to review</span>' : '');
    const nActive = orders.filter(isActive).length;
    $$('[data-orders-view]').forEach((b) => {
      const v = b.dataset.ordersView;
      b.textContent = (v === 'past' ? 'Past' : 'Active') + ' (' + (v === 'past' ? orders.length - nActive : nActive) + ')';
      b.setAttribute('aria-selected', String(v === ordersView));
    });
    $('#orders-sub').innerHTML = past
      ? 'Completed, cancelled, declined and expired orders, newest date first. Paid orders and class bookings move here on their own the night after their date.'
      : 'Cookie requests come in as <strong>Pending review</strong>. Click <strong>Review</strong> to approve as-is or with changes, decline, message the customer, or change the date. Class bookings pay in Square at checkout: <strong>Awaiting payment</strong> while they pay, then <strong>Paid</strong> (or <strong>Expired</strong> if they don’t).';
    const inView = (o) => (past ? !isActive(o) : isActive(o));
    const found = orders.filter((o) => orderMatches(o, orderSearch));
    let list = found.filter(inView);
    shownOrders = list;
    if (past) list = list.slice().sort((a, b) => (b.dateNeeded || '').localeCompare(a.dateNeeded || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
    // Searching: say how many matched, and point to the other tab when the matches are there.
    const elsewhere = orderSearch ? found.length - list.length : 0;
    $('#orders-search-note').innerHTML = !orderSearch ? '' :
      list.length + ' match' + (list.length === 1 ? '' : 'es') + ' here' +
      (elsewhere ? ' · <button type="button" class="link-btn" data-orders-view="' + (past ? 'active' : 'past') + '" style="padding:0">' + elsewhere + ' in ' + (past ? 'Active' : 'Past') + '</button>' : '') +
      ' · <button type="button" class="link-btn" data-clear-search style="padding:0">Clear</button>';
    const body = $('#orders-body');
    if (!list.length) {
      const none = orderSearch ? 'No ' + (past ? 'past' : 'active') + ' orders match “' + esc(orderSearch) + '”.'
        : past ? 'No past orders yet.' : orders.length ? 'No open orders.' : 'No orders yet. They\'ll show up here as soon as a customer sends a request or books a class.';
      body.innerHTML = '<tr class="empty-row"><td colspan="6">' + none + '</td></tr>';
      $('#orders-cards').innerHTML = '<p class="muted" style="text-align:center;padding:20px 0">' + none + '</p>';
      return;
    }
    const cards = [];
    // Six columns with related details stacked, so the table fits a laptop screen without scrolling sideways.
    const small = (t) => '<br><span class="muted" style="font-size:13px">' + t + '</span>';
    body.innerHTML = list.map((o) => {
      const items = o.items.map((it) => esc(SN.paidNow(it) ? it.qty + ' × ' + it.title : it.kind === 'other' ? it.qty + ' × ' + it.desc : it.qty + ' ' + SN.itemLabel(it.kind))).join('<br>');
      const ful = isClass(o) ? o.type : o.fulfillment === 'delivery' && o.address ? 'Drop-off · ' + esc(o.address.zip) : o.fulfillment === 'home' ? 'At their place' : 'Pickup';
      const total = o.invoice
        ? '<strong>' + money(o.invoice.total) + '</strong>' + (o.invoice.changed ? small('was est. ' + money(o.total)) : '')
        : money(o.total) + small(isClass(o) ? '' : 'estimate');
      const opts = pickable(o);
      const status = opts
        ? '<label class="sr-only" for="st-' + esc(o.number) + '">Status for ' + esc(o.number) + '</label><select class="status" id="st-' + esc(o.number) + '" data-order="' + esc(o.number) + '">' +
            opts.map((s) => '<option' + (s === o.status ? ' selected' : '') + '>' + s + '</option>').join('') + '</select>'
        : badge(o.status);
      const action = '<button type="button" class="btn ' + (o.status === 'Pending review' ? '' : 'ghost ') + 'small" data-rv="open" data-n="' + esc(o.number) + '">' + (o.status === 'Pending review' ? 'Review' : 'View') + '</button>';
      const at = o.createdAt ? new Date(o.createdAt) : null;
      const received = at ? { date: at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }), time: at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) } : null;
      const tags = (o.allergies ? '<span class="status-badge" style="background:#FBEDEA;color:#B23A2B">Allergy</span>' : '') +
        (o.byPhone ? '<span class="status-badge" style="background:#E4E9F3;color:#1F2A44">Phone order</span>' : '');
      const unpaid = payOverdue(o) ? '<div class="unpaid-note">Unpaid · ' + (daysUntil(o.dateNeeded) < 0 ? 'date has passed' : daysUntil(o.dateNeeded) + ' day' + (daysUntil(o.dateNeeded) === 1 ? '' : 's') + ' to go') +
        (o.payReminderSent ? ' · Reminder sent' : '') + '</div>' : '';
      cards.push('<div class="order-card' + (o.status === 'Pending review' ? ' pending' : payOverdue(o) ? ' unpaid' : '') + '">' +
        '<div class="oc-top"><strong>' + esc(o.number) + '</strong>' + badge(o.status) + '</div>' +
        '<div class="oc-who">' + esc(o.customer.name || o.customer.email) + (isClass(o) ? '' : ' <span class="muted">· ' + esc(o.eventType || 'Occasion not given') + '</span>') + '</div>' +
        '<div class="oc-line">' + esc(o.dateNeeded ? SN.prettyDate(o.dateNeeded, { weekday: 'short', month: 'short', day: 'numeric' }) : 'No date') + ' · ' + ful + '</div>' +
        '<div class="oc-line">' + items + '</div>' +
        '<div class="oc-line">' + total.replace(/<br>/g, ' ') + (received ? ' <span class="muted" style="font-size:13px">· ordered ' + esc(received.date) + '</span>' : '') + '</div>' +
        (tags ? '<div class="oc-tags">' + tags + '</div>' : '') + unpaid +
        '<div class="oc-actions">' + (opts ? '<label class="sr-only" for="stc-' + esc(o.number) + '">Status for ' + esc(o.number) + '</label><select class="status" id="stc-' + esc(o.number) + '" data-order="' + esc(o.number) + '">' +
            opts.map((x) => '<option' + (x === o.status ? ' selected' : '') + '>' + x + '</option>').join('') + '</select>' : '') +
          action.replace('btn ' + (o.status === 'Pending review' ? '' : 'ghost ') + 'small', 'btn ' + (o.status === 'Pending review' ? '' : 'ghost ')) + '</div>' +
      '</div>');
      return '<tr' + (o.status === 'Pending review' ? ' class="row-pending"' : payOverdue(o) ? ' class="row-unpaid"' : '') + '>' +
        '<td><div class="order-cell">' + action + '<div><strong>' + esc(o.number) + '</strong>' + (received ? '<br><span style="font-size:13px;white-space:nowrap">Ordered ' + esc(received.date) + '</span>' + small(esc(received.time)) : '') +
          (o.allergies ? '<br><span class="status-badge" style="background:#FBEDEA;color:#B23A2B;margin-top:4px">Allergy</span>' : '') +
          (o.byPhone ? '<br><span class="status-badge" style="background:#E4E9F3;color:#1F2A44;margin-top:4px">Phone order</span>' : '') + '</div></div></td>' +
        '<td class="wrap-any">' + esc(o.customer.name) + small(esc(o.customer.email)) + small(esc(isClass(o) ? o.type : o.eventType || 'Occasion not given')) + '</td>' +
        '<td class="nowrap">' + esc(o.dateNeeded ? SN.prettyDate(o.dateNeeded, { weekday: 'short', month: 'short', day: 'numeric' }) : '—') + small(ful) + '</td>' +
        '<td>' + items + '</td>' +
        '<td class="nowrap">' + total + '</td>' +
        '<td>' + status + (payOverdue(o) ? '<div class="unpaid-note">Unpaid · ' + (daysUntil(o.dateNeeded) < 0 ? 'date has passed' : daysUntil(o.dateNeeded) + ' day' + (daysUntil(o.dateNeeded) === 1 ? '' : 's') + ' to go') +
          (o.payReminderSent ? '<br>Reminder sent' : '') + '</div>' : '') + '</td></tr>';
    }).join('');
    $('#orders-cards').innerHTML = cards.join('');
  }
  // Newest first, by when the customer sent it.
  // Search: each word typed must match the order somewhere. Phone numbers match by digits ("847555" finds (847) 555-…),
  // order numbers with or without "SN-".
  function orderMatches(o, q) {
    if (!q) return true;
    const c = o.customer || {};
    const hay = [o.number, c.name, c.email, c.phone, o.eventType, o.address && o.address.zip, o.address && o.address.city, o.status, o.type]
      .concat(o.items.map((it) => (it.title || '') + ' ' + (it.kind === 'other' ? it.desc || '' : ''))).join(' ').toLowerCase();
    const digits = hay.replace(/\D/g, ' ') + ' ' + String(c.phone || '').replace(/\D/g, '');
    return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => {
      const d = w.replace(/\D/g, '');
      return hay.indexOf(w) !== -1 || (d.length >= 3 && d.length === w.replace(/[\s().+-]/g, '').length && digits.indexOf(d) !== -1);
    });
  }
  function sortOrders() { orders.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '') || b.number.localeCompare(a.number, undefined, { numeric: true })); }
  async function onStatusChange(e) {
    const sel = e.target.closest('[data-order]');
    if (!sel) return;
    const o = orders.find((x) => x.number === sel.dataset.order);
    const prev = o.status;
    if (prev === 'Cancelled' && !isClass(o)) { sel.value = prev; toast('A cancelled cookie order can’t be reopened (its invoice and gift card were undone). Ask the customer to order again.', 6000); return; }
    if (sel.value === 'Cancelled') {
      const inv = o.invoice || {};
      const gift = isClass(o) ? o.giftCredit : inv.credit;
      const points = [];
      if (isClass(o)) {
        points.push('Its class spots open up again on the website.');
        if (prev === 'Awaiting payment') points.push('Its Square payment link is closed, so it can’t be paid for later.');
      } else {
        points.push('Its cookies stop counting toward that week’s limit.');
        if (inv.qb && inv.qb.id) points.push('If QuickBooks invoice #' + inv.qb.docNumber + ' is unpaid, it’s voided so it can’t be paid.');
      }
      if (gift > 0) points.push('The ' + money(gift) + ' gift card amount goes back on ' + o.promoCode + '.');
      if (prev !== 'Awaiting payment' && prev !== 'Invoice sent' && prev !== 'Booked') {
        points.push(isClass(o) ? 'If they paid by card, refund it in Square (Transactions → the payment → Refund). The website can’t do that part.'
          : 'If they paid, refund it in QuickBooks (the invoice → Refund). The website can’t do that part.');
      }
      const ok = await ask({
        title: 'Cancel ' + o.number + '?', points, danger: true, yes: 'Cancel order', no: 'Keep it',
        note: (isClass(o) ? '' : 'This can’t be undone. ') + 'Let the customer know: Review → Message the customer.'
      });
      if (!ok) { sel.value = prev; return; }
    }
    o.status = sel.value;
    server('adminSetStatus', o.number, sel.value).then((r) => {
      if (!r.ok) { o.status = prev; renderOrders(); toast(r.error); return; }
      if (r.order) Object.assign(o, r.order);
      toast(o.number + ' marked ' + o.status + (r.note ? '. ' + r.note : ''), r.note ? 9000 : 3600);
      if (r.weekCounts) { weekCounts = r.weekCounts; renderBusyDays(); }
      renderDashboard();
      renderOrders();
    }).catch((err) => { o.status = prev; renderOrders(); failed(err); });
  }

  // "Week of Nov 2 · custom 40 of 50, artisan 12 of 75"
  const weekCell = (n, cap) => n + (cap ? ' of ' + cap : '');
  function renderBusyDays() {
    const c = caps();
    const thisWeek = SN.mondayOf(SN.isoDate(new Date()));
    const weeks = Object.keys(weekCounts).filter((w) => w >= thisWeek && ['custom', 'artisan'].some((k) => weekCounts[w][k].approved || weekCounts[w][k].pending)).sort();
    $('#busy-days').innerHTML = weeks.length ? '<div class="stack" style="gap:6px">' + weeks.map((w) => {
      const wc = weekCounts[w];
      const full = ['custom', 'artisan'].filter((k) => c[k] && wc[k].approved >= c[k]);
      const pend = (k) => (wc[k].pending ? ' (+' + wc[k].pending + ' pending)' : '');
      return '<div style="font-size:14px"><strong>Week of ' + esc(SN.prettyDate(w, { month: 'short', day: 'numeric' })) + '</strong> · ' +
        'custom ' + weekCell(wc.custom.approved, c.custom) + pend('custom') + ' · artisan ' + weekCell(wc.artisan.approved, c.artisan) + pend('artisan') +
        full.map((k) => ' <span class="status-badge" style="background:#FBEDEA;color:#B23A2B">Full: ' + k + ' (Mon ' + esc(shortDate(w).replace(/^\w+, /, '')) + ' – Sun ' + esc(shortDate(SN.isoDate(new Date(new Date(w + 'T12:00').getTime() + 6 * 864e5))).replace(/^\w+, /, '')) + ')</span>').join('') +
      '</div>';
    }).join('') + '</div>' : '<span class="hint">No upcoming cookie orders yet.</span>';
  }

  /* ---------- Dashboard: plan the week (Mon-Sun, by the date orders are needed) ---------- */
  // Confirmed = approved cookie orders and booked classes. Pending requests are shown, but always separately.
  let dashWeek = '';          // Monday of the week shown
  let dashRefreshed = null;   // when orders were last loaded from the Sheet
  const COUNTED = ['Invoice sent', 'Paid', 'Baking', 'Ready', 'Completed'];
  const isConfirmed = (o) => (isClass(o) ? ['Booked', 'Paid', 'Completed'].indexOf(o.status) !== -1 : COUNTED.indexOf(o.status) !== -1);
  const isPending = (o) => o.status === 'Pending review';
  const addDays = (iso, n) => { const d = new Date(iso + 'T12:00'); d.setDate(d.getDate() + n); return SN.isoDate(d); };
  const dayLabel = (iso, opts) => SN.prettyDate(iso, opts || { weekday: 'short', month: 'short', day: 'numeric' });

  function sectionDashboard() {
    return '<section class="panel-card" id="dashboard" aria-labelledby="dashboard-h"><div id="dash"></div></section>';
  }

  // Cookies, class spots and money in a set of orders.
  function tally(list) {
    const t = { orders: list.length, custom: 0, mini: 0, large: 0, spots: 0, kits: 0, other: 0, money: 0 };
    list.forEach((o) => {
      o.items.forEach((it) => { if (it.kind === 'class') t.spots += it.qty; else if (it.kind === 'kit') t.kits += it.qty; else t[it.kind] += it.qty; });
      t.money += o.invoice ? Number(o.invoice.total) || 0 : Number(o.total) || 0;
    });
    return t;
  }

  // What to bake: artisan cookies added up by size and flavor; custom orders listed one by one.
  function bakeList(list) {
    const names = {};
    (cfg.flavors || []).forEach((f) => { names[f.id] = f.name; });
    const art = { mini: {}, large: {} };
    const custom = [], classes = {}, kits = {}, others = [];
    list.forEach((o) => o.items.forEach((it) => {
      if (it.kind === 'custom') custom.push({ o, it });
      else if (it.kind === 'other') others.push({ o, it });
      else if (it.kind === 'class') { const k = it.title; classes[k] = classes[k] || { title: it.title, spots: 0, date: o.dateNeeded }; classes[k].spots += it.qty; }
      else if (it.kind === 'kit') { const k = it.eventId || it.title; kits[k] = kits[k] || { title: it.title, qty: 0, date: o.dateNeeded }; kits[k].qty += it.qty; }
      else Object.keys(it.fq || {}).forEach((id) => { const n = names[id] || (it.flavorNames || {})[id] || id; art[it.kind][n] = (art[it.kind][n] || 0) + it.fq[id]; });
    }));
    return { art, custom, others, classes: Object.keys(classes).map((k) => classes[k]), kits: Object.keys(kits).map((k) => kits[k]) };
  }

  // Checks that the numbers on this page can be trusted. Each returns { ok, text, n } (n = order number to open).
  function dataChecks(week, weekConfirmed) {
    const out = [];
    const today = SN.isoDate(new Date());
    const open = orders.filter((o) => ['Declined', 'Cancelled', 'Completed'].indexOf(o.status) === -1);
    const live = orders.filter((o) => ['Declined', 'Cancelled'].indexOf(o.status) === -1);

    // 1. This week's approved cookie totals match the Sheet's own weekly count (worked out separately on the server).
    const mine = tally(weekConfirmed.filter((o) => !isClass(o)));
    const sheet = weekCounts[week] || zeroWeek();
    const same = mine.custom === sheet.custom.approved && mine.mini + mine.large === sheet.artisan.approved;
    out.push(same
      ? { ok: true, text: 'This week’s cookie totals match the Sheet’s weekly count (' + mine.custom + ' custom, ' + (mine.mini + mine.large) + ' artisan).' }
      : { ok: false, text: 'This week’s totals don’t match the Sheet’s weekly count (here: ' + mine.custom + ' custom, ' + (mine.mini + mine.large) + ' artisan; Sheet: ' + sheet.custom.approved + ' custom, ' + sheet.artisan.approved + ' artisan). Click Refresh; if it stays, check the OrderItems tab.' });

    // 2. Each order's items add up to its subtotal.
    const badSum = live.filter((o) => o.items.length && Math.abs(o.items.reduce((a, it) => a + (Number(it.lineTotal) || 0), 0) - (Number(o.subtotal) || 0)) > 0.01);
    out.push(badSum.length ? { ok: false, text: badSum.map((o) => o.number).join(', ') + ': items don’t add up to the order’s subtotal.', n: badSum[0].number } : { ok: true, text: 'Every order’s items add up to its subtotal.' });

    // 3. Orders missing a date or items.
    const missing = live.filter((o) => !o.items.length || (!isClass(o) && !o.dateNeeded));
    out.push(missing.length ? { ok: false, text: missing.map((o) => o.number).join(', ') + ': missing a date or items.', n: missing[0].number } : { ok: true, text: 'Every order has items and a date.' });

    // 4. Past their date but not marked Completed (or declined/cancelled).
    const pastDue = open.filter((o) => o.dateNeeded && o.dateNeeded < today);
    pastDue.forEach((o) => out.push({ ok: false, text: o.number + ' was needed ' + dayLabel(o.dateNeeded) + ' but is still ' + o.status + '.', n: o.number }));
    if (!pastDue.length) out.push({ ok: true, text: 'No past-due orders left open.' });

    // 5. Requests still waiting for review that are needed within 3 days.
    const soon = orders.filter((o) => isPending(o) && o.dateNeeded && o.dateNeeded >= today && o.dateNeeded <= addDays(today, 3));
    soon.forEach((o) => out.push({ ok: false, text: o.number + ' is needed ' + dayLabel(o.dateNeeded) + ' and still needs review.', n: o.number }));

    // 6. This week over the weekly caps.
    const c = caps();
    if (c.custom && mine.custom > c.custom) out.push({ ok: false, text: 'This week has ' + mine.custom + ' approved custom cookies, over your limit of ' + c.custom + '.' });
    if (c.artisan && mine.mini + mine.large > c.artisan) out.push({ ok: false, text: 'This week has ' + (mine.mini + mine.large) + ' approved artisan cookies, over your limit of ' + c.artisan + '.' });

    // 7. Orders on a blocked date.
    const blocked = (cfg.blockedRanges || []);
    const onBlocked = live.filter((o) => !isClass(o) && o.dateNeeded && blocked.some((r) => o.dateNeeded >= r.start && o.dateNeeded <= r.end));
    onBlocked.forEach((o) => out.push({ ok: false, text: o.number + ' is on a blocked date (' + dayLabel(o.dateNeeded) + ').', n: o.number }));

    // 8. Possible duplicates: same email, same date, same total.
    const seen = {}, dupes = [];
    live.forEach((o) => { const k = o.customer.email.toLowerCase() + '|' + o.dateNeeded + '|' + o.total; if (seen[k]) dupes.push([seen[k], o.number]); else seen[k] = o.number; });
    dupes.forEach(([a, b]) => out.push({ ok: false, text: a + ' and ' + b + ' look like the same order sent twice (same email, date and total).', n: b }));

    // 9. Classes booked past their max.
    (cfg.events || []).filter((e) => e.max !== '' && e.max != null && (e.booked || 0) > e.max)
      .forEach((e) => out.push({ ok: false, text: e.title + ' has ' + e.booked + ' spots booked but a max of ' + e.max + '.' }));

    if (!onBlocked.length && !dupes.length && !soon.length) out.push({ ok: true, text: 'No orders on blocked dates, no likely duplicates, nothing urgent waiting for review.' });
    return out;
  }

  // Class bookings and pre-orders on one day, grouped into one card per class or kit: its time, how many booked or
  // ordered of the max, and everyone (open the card to see them). Expired ones don't count, so they're left out.
  const dashOpenClasses = {};
  const dashGroups = {};   // the class / kit cards on the dashboard by key, for Print list
  function classCards(list, day) {
    const groups = {};
    list.filter((o) => o.status !== 'Expired').forEach((o) => o.items.filter(SN.paidNow).forEach((it) => {
      const k = it.eventId || it.title;
      const g = groups[k] = groups[k] || { key: day + '|' + k, ev: (cfg.events || []).find((e) => e.id === it.eventId), title: it.title, kit: it.kind === 'kit', spots: 0, people: [] };
      g.spots += it.qty;
      g.people.push({ o, qty: it.qty });
    }));
    Object.keys(groups).forEach((k) => { dashGroups[groups[k].key] = groups[k]; });
    return Object.keys(groups).map((k) => {
      const g = groups[k], ev = g.ev || {};
      const max = ev.max !== '' && ev.max != null ? Number(ev.max) : 0;
      const when = ev.start ? fmtTime(ev.start) + (ev.end ? '–' + fmtTime(ev.end) : '') : '';
      const waiting = g.people.filter((p) => !isConfirmed(p.o)).reduce((a, p) => a + p.qty, 0);
      return '<details class="dash-class" data-dash-class="' + esc(g.key) + '"' + (dashOpenClasses[g.key] ? ' open' : '') + '>' +
        '<summary><strong>' + esc(ev.title || g.title) + '</strong>' +
          '<span>' + (when ? esc(when) + ' · ' : '') + g.spots + (max ? ' of ' + max : '') + (g.kit ? ' ordered' : ' spot' + (g.spots === 1 && !max ? '' : 's') + ' booked') +
          (waiting ? ' · ' + waiting + ' awaiting payment' : '') + '</span>' +
          '<span class="dash-class-more">' + g.people.length + (g.kit ? ' order' : ' booking') + (g.people.length === 1 ? '' : 's') + '</span></summary>' +
        '<ul>' + g.people.map((p) => '<li><button type="button" class="link-btn" data-dash-open="' + esc(p.o.number) + '">' + esc(p.o.customer.name || p.o.number) + '</button>' +
          '<span>' + (g.kit ? '× ' + p.qty : p.qty + ' spot' + (p.qty === 1 ? '' : 's')) + ' · ' + esc(p.o.status) + '</span></li>').join('') + '</ul>' +
        '<div class="dash-class-print"><button type="button" class="btn ghost small" data-dash-printlist="' + esc(g.key) + '">Print ' + (g.kit ? 'pickup list' : 'sign-in sheet') + '</button></div>' +
        '</details>';
    }).join('');
  }

  function renderDashboard() {
    const box = $('#dash');
    if (!box) return;
    const today = SN.isoDate(new Date());
    if (!dashWeek) dashWeek = SN.mondayOf(today);
    const week = dashWeek, sunday = addDays(week, 6);
    const days = Array.from({ length: 7 }, (_, i) => addDays(week, i));
    const inWeek = orders.filter((o) => o.dateNeeded >= week && o.dateNeeded <= sunday && ['Declined', 'Cancelled'].indexOf(o.status) === -1);
    const conf = inWeek.filter(isConfirmed), pend = inWeek.filter(isPending);
    const tc = tally(conf), tp = tally(pend), c = caps();
    const waiting = orders.filter(isPending).length;
    const plus = (n) => (n ? '<span class="dash-pend">+' + n + ' pending</span>' : '');
    const tile = (label, value, sub) => '<div class="dash-tile"><div class="k">' + label + '</div><div class="v">' + value + '</div>' + (sub || '') + '</div>';
    const bake = bakeList(conf);
    const artRows = (size) => Object.keys(bake.art[size]).sort().map((n) => '<tr><td>' + esc(n) + '</td><td>' + bake.art[size][n] + '</td></tr>').join('');
    const sum = (obj) => Object.keys(obj).reduce((a, k) => a + obj[k], 0);
    const bakeTotals = { custom: bake.custom.reduce((a, x) => a + x.it.qty, 0), mini: sum(bake.art.mini), large: sum(bake.art.large) };
    bakeTotals.all = bakeTotals.custom + bakeTotals.mini + bakeTotals.large;
    const totalRow = (label, n) => '<tr class="dash-total"><td>' + esc(label) + '</td><td>' + n + '</td></tr>';
    const checks = dataChecks(week, conf);
    const problems = checks.filter((x) => !x.ok).length;

    box.innerHTML =
      '<div class="dash-head">' +
        '<div><h2 id="dashboard-h">Week of ' + esc(dayLabel(week, { month: 'long', day: 'numeric' })) + '</h2>' +
          '<p class="sub" style="margin:2px 0 0">' + esc(dayLabel(week)) + ' – ' + esc(dayLabel(sunday)) + ' · by the date orders are needed' +
          (dashRefreshed ? ' · updated ' + esc(dashRefreshed.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })) : '') + '</p></div>' +
        '<div class="row-gap dash-nav" style="gap:8px">' +
          '<button type="button" class="btn ghost small" data-dash="prev" aria-label="Previous week">‹ Previous</button>' +
          '<button type="button" class="btn ghost small" data-dash="today"' + (week === SN.mondayOf(today) ? ' aria-disabled="true"' : '') + '>This week</button>' +
          '<button type="button" class="btn ghost small" data-dash="next" aria-label="Next week">Next ›</button>' +
          '<button type="button" class="btn ghost small" data-dash="refresh">Refresh</button>' +
          '<button type="button" class="btn ghost small" data-dash="print">Print</button>' +
        '</div>' +
      '</div>' +
      (waiting ? '<div class="dash-alert">' + waiting + ' order' + (waiting > 1 ? 's are' : ' is') + ' waiting for review' +
        (tp.orders ? ' (' + tp.orders + ' this week)' : '') + '. Pending orders aren’t in the totals until you approve them. <a href="#orders" target="_self">Review them</a></div>' : '') +
      '<div class="dash-tiles">' +
        tile('Confirmed orders', tc.orders, plus(tp.orders)) +
        tile('Custom cookies', tc.custom + (c.custom ? '<span class="muted" style="font-size:16px"> / ' + c.custom + '</span>' : ''), plus(tp.custom)) +
        tile('Artisan cookies', (tc.mini + tc.large) + (c.artisan ? '<span class="muted" style="font-size:16px"> / ' + c.artisan + '</span>' : ''),
          '<div class="hint">' + tc.mini + ' mini · ' + tc.large + ' large</div>' + plus(tp.mini + tp.large)) +
        tile('Class spots', tc.spots, '') +
        (tc.kits ? tile('Pre-orders', tc.kits, '') : '') +
        tile('Confirmed sales', money(tc.money), tp.orders ? '<span class="dash-pend">+' + money(tp.money) + ' estimated pending</span>' : '') +
      '</div>' +
      '<div class="dash-cal">' + days.map((d) => {
        const all = inWeek.filter((o) => o.dateNeeded === d);
        const list = all.filter((o) => !isClass(o)).sort((a, b) => Number(isPending(a)) - Number(isPending(b)));
        const cards = classCards(all.filter(isClass), d);
        return '<div class="dash-day' + (d === today ? ' today' : '') + '"><div class="dash-day-h">' + esc(dayLabel(d)) + (d === today ? ' · today' : '') + '</div>' + cards +
          (list.length ? list.map((o) => {
            const what = o.items.map((it) => SN.paidNow(it) ? it.qty + ' × ' + it.title : it.kind === 'other' ? it.qty + ' × ' + it.desc : it.qty + ' ' + (it.kind === 'custom' ? 'custom' : it.kind)).join(', ');
            const how = isClass(o) ? o.type : o.fulfillment === 'delivery' ? 'Drop-off' : o.fulfillment === 'home' ? 'At their place' : 'Pickup';
            return '<button type="button" class="dash-order' + (isPending(o) ? ' pending' : '') + '" data-dash-open="' + esc(o.number) + '" style="border-left-color:' + ((STATUS_STYLE[o.status] || '').match(/color:([^;]+)/) || [, 'var(--navy)'])[1] + '">' +
              '<strong>' + esc(o.number) + '</strong> ' + esc((o.customer.name || '').split(' ')[0]) +
              '<span>' + esc(what) + '</span><span>' + esc(how) + ' · ' + esc(o.status) + (o.allergies ? ' · Allergy' : '') + '</span></button>';
          }).join('') : cards ? '' : '<p class="hint" style="margin:6px 0 0">Nothing due</p>') +
        '</div>';
      }).join('') + '</div>' +
      '<div class="dash-cols">' +
        '<div><h3 class="rv-h">Bake list <span class="muted" style="font-size:14px;font-family:var(--sans);font-weight:400">(confirmed orders)</span></h3>' +
          // Every section is a table with counts on the right and its own total, then a total for all cookies.
          (bake.custom.length ? '<h4 class="dash-h4">Custom cookies</h4><table class="dash-table"><tbody>' + bake.custom.map(({ o, it }) =>
            '<tr><td><button type="button" class="link-btn" data-dash-open="' + esc(o.number) + '" style="padding:0">' + esc(o.number) + '</button> · ' + esc(dayLabel(o.dateNeeded)) +
              ' · ' + it.designs + ' design' + (it.designs > 1 ? 's' : '') + (it.desc ? '<div class="hint">“' + esc(it.desc.length > 140 ? it.desc.slice(0, 140) + '…' : it.desc) + '”</div>' : '') + '</td>' +
              '<td>' + it.qty + '</td></tr>').join('') +
            totalRow('Total custom', bakeTotals.custom) + '</tbody></table>' : '') +
          ['mini', 'large'].map((size) => artRows(size)
            ? '<h4 class="dash-h4">' + (size === 'mini' ? 'Mini' : 'Large') + ' artisan</h4><table class="dash-table"><tbody>' + artRows(size) +
              totalRow('Total ' + size, bakeTotals[size]) + '</tbody></table>' : '').join('') +
          (bakeTotals.all ? '<table class="dash-table dash-grand"><tbody>' + totalRow('Total cookies to bake', bakeTotals.all) + '</tbody></table>' : '') +
          (bake.others.length ? '<h4 class="dash-h4">Custom orders</h4>' + bake.others.map((x) => '<div class="dash-line">' + esc(x.o.number) + ' · ' + esc(dayLabel(x.o.dateNeeded)) + ' · ' + esc(x.it.qty + ' × ' + x.it.desc) + '</div>').join('') : '') +
          (bake.kits.length ? '<h4 class="dash-h4">Pre-orders</h4>' + bake.kits.map((k) => '<div class="dash-line">' + esc(k.title) + ' · pickup ' + esc(dayLabel(k.date)) + ' · <strong>' + k.qty + '</strong> ordered</div>').join('') : '') +
          (bake.classes.length ? '<h4 class="dash-h4">Classes</h4>' + bake.classes.map((k) => '<div class="dash-line">' + esc(k.title) + ' · ' + esc(dayLabel(k.date)) + ' · <strong>' + k.spots + '</strong> spots</div>').join('') : '') +
          (!conf.length ? '<p class="hint">No confirmed orders this week yet.</p>' : '') +
        '</div>' +
        '<div><h3 class="rv-h">Data checks <span class="muted" style="font-size:14px;font-family:var(--sans);font-weight:400">' +
            (problems ? problems + ' to look at' : 'all good') + '</span></h3>' +
          '<ul class="dash-checks">' + checks.map((x) => '<li class="' + (x.ok ? 'ok' : 'warn') + '"><span aria-hidden="true">' + (x.ok ? '✓' : '!') + '</span><span>' + esc(x.text) +
            (x.n ? ' <button type="button" class="link-btn" data-dash-open="' + esc(x.n) + '" style="padding:0">Open</button>' : '') + '</span></li>').join('') + '</ul>' +
        '</div>' +
      '</div>';
  }

  // Reload orders (not settings, so unsaved setting edits stay) and redraw.
  function refreshOrders() {
    const t0 = Date.now();
    return server('adminLoad').then((d) => {
      const ms = Date.now() - t0;
      orders = d.orders;
      sortOrders();
      weekCounts = d.weekCounts || {};
      health = newerHealth(d.health);
      renderHealth();
      messages = d.messages;
      codes = d.codes || [];
      cfg.events = cfg.events.map((e) => { const fresh = (d.config.events || []).find((x) => x.id === e.id); return fresh ? Object.assign(e, { booked: fresh.booked, spotsLeft: fresh.spotsLeft }) : e; });
      dashRefreshed = new Date();
      if (d.stamp && d.stamp !== stamp) othersSaved(d);
      renderOrders(); renderMessages(); renderCodes(); renderBusyDays(); renderDashboard();
      // An open order panel shows the fresh status and QuickBooks balance too (its typed text lives in rv, so it's kept).
      if (rv && orders.some((x) => x.number === rv.number)) renderReview();
      loadTimes.latest = { at: new Date(), ms: ms, timing: d.timing, drawMs: Date.now() - t0 - ms };
      renderPerformance();
    });
  }

  // Someone else saved settings (another tab, a helper, or the Sheet itself). With nothing unsaved here, this tab just
  // shows the new settings. With unsaved edits, they stay, and the save bar says what changed; Save keeps both.
  function othersSaved(d) {
    const theirs = cleaned(d.config), mine = cleaned();
    const keys = Object.keys(theirs).filter((k) => !same(theirs[k], base[k]));
    if (!dirty) {
      cfg = d.config;
      base = theirs;
      stamp = d.stamp;
      renderSettings();
      if (keys.length) toast('Settings updated: someone else saved changes to ' + fieldList(keys) + '.', 6000);
      return;
    }
    const both = keys.filter((k) => !same(mine[k], base[k]) && !same(mine[k], theirs[k]));
    const others = keys.filter((k) => both.indexOf(k) === -1);
    saveWarning((others.length ? 'Someone else just saved changes to ' + fieldList(others) + '. ' : '') + (both.length
      ? (others.length ? 'They also changed ' : 'Someone else just saved a different version of ') + fieldList(both) + ': when you save, you’ll pick which to keep.'
      : 'Your edits are safe: saving keeps their changes too.'));
  }

  // Payments are marked Paid in the Sheet every 15 minutes (or on Check now), so an open admin reloads orders every 2 minutes, and when
  // Melissa comes back to the tab. Not while she's in an order panel or busy, so nothing she's typing moves.
  const AUTO_REFRESH_MS = 2 * 60000;
  // Coming back to the page (another tab, window or browser) checks within seconds, so others' saves show up then.
  function autoRefresh(e) {
    const gap = e && e.type ? 10000 : AUTO_REFRESH_MS - 5000;
    if (!dashRefreshed || document.hidden || busy || rv || Object.keys(replyOpen).length || Date.now() - (dashRefreshed ? dashRefreshed.getTime() : 0) < gap) return;
    refreshOrders().catch(() => { /* try again next time */ });
  }
  setInterval(autoRefresh, AUTO_REFRESH_MS);
  document.addEventListener('visibilitychange', autoRefresh);
  window.addEventListener('focus', autoRefresh);

  /* ---------- Printable check-off lists ---------- */
  // One clean page (not a copy of the screen): a box to tick, who, phone, what, paid or not, and room for notes.
  // opts: { title, sub, rows: [{ name, phone, what, when, num, pay, notes }], when: show the "When" column }
  const payLabel = (o) => {
    if (['Declined', 'Cancelled', 'Expired'].indexOf(o.status) !== -1) return o.status;
    if (o.status === 'Pending review') return 'Not approved yet';
    if (o.status === 'Awaiting payment' || o.status === 'Invoice sent') return 'Unpaid';
    if (o.status === 'Booked') return 'Booked';
    return 'Paid';
  };
  const lastName = (n) => { const p = String(n || '').trim().split(/\s+/); return p.length > 1 ? p[p.length - 1] : p[0] || ''; };
  const byLastName = (a, b) => lastName(a.name).localeCompare(lastName(b.name)) || String(a.name).localeCompare(String(b.name));
  function printList(opts) {
    const old = document.getElementById('print-sheet');
    if (old) old.remove();
    const cols = (opts.when ? 8 : 7);
    const row = (r) => '<tr><td><span class="ps-box"></span></td><td><strong>' + esc(r.name) + '</strong></td><td>' + esc(r.phone) + '</td><td>' + esc(r.what) + '</td>' +
      (opts.when ? '<td>' + esc(r.when) + '</td>' : '') + '<td>' + esc(r.num) + '</td><td class="' + (/unpaid|not approved/i.test(r.pay) ? 'ps-unpaid' : '') + '">' + esc(r.pay) + '</td><td>' + esc(r.notes) + '</td></tr>';
    const el = document.createElement('div');
    el.id = 'print-sheet';
    el.innerHTML = '<h1>' + esc(opts.title) + '</h1><p class="ps-sub">' + esc(opts.sub) + '</p>' +
      '<table class="ps-table"><thead><tr><th></th><th>Name</th><th>Phone</th><th>What</th>' + (opts.when ? '<th>When</th>' : '') + '<th>Order</th><th>Paid?</th><th class="ps-notes">Notes</th></tr></thead><tbody>' +
      (opts.rows.length ? opts.rows.map(row).join('') : '<tr><td colspan="' + cols + '">Nothing to list.</td></tr>') + '</tbody></table>' +
      '<p class="ps-foot">Sweet Nothings by M · printed ' + esc(new Date().toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })) + '</p>';
    document.body.appendChild(el);
    document.body.classList.add('printing-list');
    window.addEventListener('afterprint', () => document.body.classList.remove('printing-list'), { once: true });
    window.print();
  }
  const itemsLine = (o) => o.items.map((it) => (SN.paidNow(it) || it.kind === 'other' ? it.qty + ' × ' + (it.title || it.desc) : it.qty + ' ' + SN.itemLabel(it.kind))).join(', ');
  // The Orders page's list as it's showing now (Active or Past, plus whatever's typed in the search box).
  function printOrdersList() {
    if (!shownOrders.length) { toast('There are no orders showing to print.'); return; }
    const rows = shownOrders.slice().map((o) => {
      const how = isClass(o) ? o.type : o.fulfillment === 'delivery' ? 'Drop-off' : o.fulfillment === 'home' ? 'At their place' : 'Pickup';
      return { date: o.dateNeeded || '', name: o.customer.name || o.customer.email, phone: o.customer.phone, what: itemsLine(o), num: o.number, pay: payLabel(o),
        when: [o.dateNeeded ? dayLabel(o.dateNeeded) : '', how, o.handoff && o.handoff.time ? fmtTime(o.handoff.time) : ''].filter(Boolean).join(' · '),
        notes: o.allergies ? 'Allergy: ' + o.allergies : '' };
    }).sort((a, b) => a.date.localeCompare(b.date) || byLastName(a, b));
    const past = ordersView === 'past';
    printList({ title: 'Orders: ' + (past ? 'past' : 'active') + (orderSearch ? ' matching “' + orderSearch + '”' : ''),
      sub: rows.length + ' order' + (rows.length === 1 ? '' : 's') + ', by the date needed', rows, when: true });
  }
  // One class's sign-in sheet or one kit's pickup list from the dashboard.
  function printRoster(key) {
    const g = dashGroups[key];
    if (!g) return;
    const ev = g.ev || {};
    const people = g.people.filter((p) => ['Cancelled', 'Declined', 'Expired'].indexOf(p.o.status) === -1);
    const rows = people.map((p) => ({ name: p.o.customer.name || p.o.customer.email, phone: p.o.customer.phone, num: p.o.number, pay: payLabel(p.o),
      what: g.kit ? '× ' + p.qty : p.qty + ' spot' + (p.qty === 1 ? '' : 's'), notes: p.o.allergies ? 'Allergy: ' + p.o.allergies : '' })).sort(byLastName);
    const total = people.reduce((a, p) => a + p.qty, 0);
    const when = [ev.date ? dayLabel(ev.date, { weekday: 'long', month: 'long', day: 'numeric' }) : '', ev.start ? fmtTime(ev.start) + (ev.end ? '–' + fmtTime(ev.end) : '') : '', ev.venue || ''].filter(Boolean).join(' · ');
    printList({ title: (ev.title || g.title) + (g.kit ? ': pickup list' : ': sign-in sheet'),
      sub: [g.kit ? (g.kit && ev.date ? 'Pickup ' : '') + when : when, total + (g.kit ? ' ordered' : ' spot' + (total === 1 ? '' : 's') + ' booked') + ' · ' + people.length + (g.kit ? ' order' : ' booking') + (people.length === 1 ? '' : 's')].filter(Boolean).join(' · '),
      rows, when: false });
  }

  function onDashClick(b) {
    if (b.dataset.dashOpen) { openReview(b.dataset.dashOpen, b); return; }
    if (b.dataset.dashPrintlist) { printRoster(b.dataset.dashPrintlist); return; }
    const act = b.dataset.dash;
    if (act === 'prev') dashWeek = addDays(dashWeek, -7);
    if (act === 'next') dashWeek = addDays(dashWeek, 7);
    if (act === 'today') dashWeek = SN.mondayOf(SN.isoDate(new Date()));
    if (act === 'print') { document.body.classList.remove('printing-list'); window.print(); return; }
    if (act === 'refresh') { b.textContent = 'Refreshing…'; refreshOrders().then(() => toast('Orders refreshed from the Sheet')).catch(failed); return; }
    renderDashboard();
  }

  /* ---------- Review panel ---------- */
  let rv = null;        // { number, lines, fee, note, original, declining, declineNote, editingDate, editingHandoff }
  let rvOpener = null;

  function openReview(number, el) {
    const o = orders.find((x) => x.number === number);
    if (!o) return;
    const lines = o.invoice ? SN.clone(o.invoice.lines) : SN.linesFromOrder(cfg, o);
    const fee = o.invoice ? o.invoice.fee : (o.fulfillment === 'delivery' ? Number(o.deliveryFee) || 0 : 0);
    rv = { number, lines, fee, note: o.invoice ? o.invoice.note || '' : '', declining: false, declineNote: '', editingDate: false, message: greeting(o.customer.name) };
    rv.original = JSON.stringify({ lines: SN.linesFromOrder(cfg, o), fee: o.fulfillment === 'delivery' ? Number(o.deliveryFee) || 0 : 0 });
    rvOpener = el || document.activeElement;
    renderReview();
    $('#review').classList.add('open');
    $('#scrim').classList.add('open');
    document.body.classList.add('locked');
    setTimeout(() => { const c = $('[data-rv="close"]', $('#review')); (c || $('#review')).focus(); }, 60);
  }
  function closeReview() {
    po = null;
    $('#review').classList.remove('open');
    $('#scrim').classList.remove('open');
    document.body.classList.remove('locked');
    rv = null;
    if (rvOpener && document.body.contains(rvOpener)) rvOpener.focus();
  }
  function isChanged() {
    const clean = (ls) => ls.map((l) => ({ desc: l.desc, qty: Number(l.qty), unit: Math.round(Number(l.unit) * 100) / 100 }));
    const orig = JSON.parse(rv.original);
    return JSON.stringify(clean(rv.lines)) !== JSON.stringify(clean(orig.lines)) || Number(rv.fee) !== Number(orig.fee);
  }

  // How the order's week looks against the weekly caps, and whether approving it would go over.
  function weekInfo(o) {
    if (isClass(o) || !o.dateNeeded) return { text: '', over: false };
    const wc = weekCounts[SN.mondayOf(o.dateNeeded)] || zeroWeek();
    const q = orderQty(o), c = caps();
    const pending = o.status === 'Pending review';
    const parts = [], over = [];
    ['custom', 'artisan'].forEach((k) => {
      if (!q[k] && !wc[k].approved) return;
      const otherPending = wc[k].pending - (pending ? q[k] : 0);
      parts.push(k + ': ' + weekCell(wc[k].approved, c[k]) + ' approved' + (otherPending > 0 ? ' (+' + otherPending + ' in other pending orders)' : ''));
      if (pending && c[k] && q[k] && wc[k].approved + q[k] > c[k]) over.push(k + ' would be at ' + (wc[k].approved + q[k]) + ' of ' + c[k]);
    });
    return { text: 'Week of ' + SN.prettyDate(SN.mondayOf(o.dateNeeded), { month: 'short', day: 'numeric' }) + ' · ' + (parts.join(' · ') || 'nothing else yet'), over: over.join(', ') };
  }

  // A customer's photo (order item or message). Saved privately in Drive, so the image is fetched through the
  // server (adminPhoto) by loadPhotos() after it's on the page; clicking opens it full size in Drive.
  const photoCache = {};
  function customerPhoto(x, label) {
    const photos = x.photos || [], names = x.photoNames || [];
    const html = photos.length
      ? '<div class="cust-photo"><span class="hint">' + label + (photos.length > 1 ? 's (' + photos.length + ')' : '') + '</span><div class="cust-photo-row">' +
          photos.map((p, i) => '<a href="' + esc(p.url) + '" target="_blank" rel="noopener" title="Open full size in Google Drive">' +
            '<img data-photo-id="' + esc(p.id) + '" alt="' + esc(label) + ' ' + (i + 1) + '"' + (photoCache[p.id] ? ' src="' + photoCache[p.id] + '"' : '') + '></a>').join('') +
        '</div></div>'
      : '';
    // Just file names: sent before photo uploads were turned on, or saving them failed.
    return html + (names.length ? '<div class="hint" style="margin-top:4px">' + label + (names.length > 1 ? 's' : '') + ': <strong>' + esc(names.join(', ')) + '</strong> <span class="muted">(not saved; ask them to email ' + (names.length > 1 ? 'them' : 'it') + ')</span></div>' : '');
  }
  function loadPhotos(root) {
    $$('img[data-photo-id]:not([src])', root).forEach((img) => {
      const id = img.dataset.photoId;
      const show = (src) => { $$('img[data-photo-id="' + id + '"]').forEach((el) => { el.src = src; }); };
      if (photoCache[id]) { show(photoCache[id]); return; }
      photoCache[id] = '';   // loading
      server('adminPhoto', id).then((src) => { photoCache[id] = src; show(src); })
        .catch(() => { delete photoCache[id]; img.alt = 'Photo couldn’t load: click to open it in Drive'; });
    });
  }

  function requestHtml(o) {
    const it = o.items.map((x) =>
      '<div class="rv-item"><div style="display:flex;justify-content:space-between;gap:12px"><strong>' + esc(SN.itemHeading(x)) + '</strong><span class="muted">' + (isClass(o) ? '' : 'est. ') + money(x.lineTotal) + '</span></div>' +
      '<div class="hint">' + esc(x.kind === 'other' ? 'Custom Order · ' + (x.taxable === false ? 'no tax' : 'taxed at the food rate') : x.summary) + '</div>' +
      (x.desc && x.kind !== 'other' ? '<div class="rv-quote">“' + esc(x.desc) + '”</div>' : '') +
      customerPhoto(x, 'Inspiration photo') +
      '</div>').join('');
    const where = isClass(o) ? (o.type === 'Pre-order' ? 'Pre-order (picked up at the event)' : 'Class booking')
      : (o.fulfillment === 'delivery' || o.fulfillment === 'home') && o.address ? (o.fulfillment === 'home' ? 'At their place · ' : 'Drop-off · ') + esc(o.address.street) + ', ' + esc(o.address.city) + ' ' + esc(o.address.zip)
      : 'Pickup in ' + esc(cfg.pickupCity);
    const wk = weekInfo(o);
    const dateBlock = isClass(o) ? esc(o.dateNeeded ? SN.prettyDate(o.dateNeeded) : '—')
      : rv.editingDate
        ? '<div class="stack" style="gap:8px;margin-top:4px">' +
            '<label class="sr-only" for="rv-date">New date</label><input class="input" id="rv-date" type="date" value="' + esc(o.dateNeeded) + '">' +
            '<label class="row-gap" style="gap:8px;font-weight:400;font-size:14px"><input type="checkbox" id="rv-date-notify" checked> Email the customer about the new date</label>' +
            '<textarea class="input" id="rv-date-note" rows="2" placeholder="Optional note to include, e.g. Thanks for being flexible!"></textarea>' +
            '<div class="row-gap" style="gap:8px"><button type="button" class="btn small" data-rv="date-save">Save date</button><button type="button" class="btn ghost small" data-rv="date-cancel">Cancel</button></div></div>'
        : esc(SN.prettyDate(o.dateNeeded)) + ' <button type="button" class="link-btn" data-rv="date-edit" style="margin-left:6px">Change date</button>';
    return '<div class="rv-facts">' +
        '<div><div class="k">Customer</div><div class="v">' + esc(o.customer.name) + '</div><div class="hint">' + esc(o.customer.email) + '<br>' + esc(o.customer.phone) + '</div></div>' +
        '<div><div class="k">' + (isClass(o) ? (o.type === 'Pre-order' ? 'Pickup date' : 'Class date') : 'Needed by') + '</div><div class="v">' + dateBlock + '</div>' +
          (isClass(o) ? '' : '<div class="hint">' + esc(o.eventType || 'Occasion not specified') + (o.eventTime ? ' · event at ' + esc(o.eventTime) : '') + '</div>') + '</div>' +
        (wk.text ? '<div style="grid-column:1 / -1"><div class="k">That week so far</div><div class="v" style="font-weight:500' + (wk.over ? ';color:var(--error)' : '') + '">' +
          esc(wk.text) + (wk.over ? '. Approving puts it over your limit (' + esc(wk.over) + ').' : '') + '</div></div>' : '') +
        '<div style="grid-column:1 / -1"><div class="k">Pickup / drop-off</div><div class="v">' + where + '</div>' +
          (o.pickupWindow ? '<div class="hint">' + (o.fulfillment === 'delivery' ? 'Best drop-off window' : o.fulfillment === 'home' ? 'Time window' : 'Best pickup window') + ': ' + esc(o.pickupWindow) + '</div>' : '') +
          handoffBlock(o) + '</div>' +
        (o.allergies ? '<div style="grid-column:1 / -1"><div class="k" style="color:var(--error)">Allergies / dietary needs</div><div class="v">' + esc(o.allergies) + '</div></div>' : '') +
        (o.promoCode ? '<div style="grid-column:1 / -1"><div class="k">Code used</div><div class="v">' + esc(o.promoCode) +
          (o.giftCredit && !o.invoice ? ' <span class="hint">(gift card: about ' + money(o.giftCredit) + ' comes off when you approve, from its balance at that time)</span>' : '') + '</div></div>' : '') +
      '</div>' +
      '<h3 class="rv-h">' + (isClass(o) ? (o.type === 'Pre-order' ? 'Ordered' : 'Booked') : 'What they asked for') + '</h3>' + it +
      (isClass(o) ? '' : '<div class="hint" style="margin-top:8px">Estimate shown to customer: <strong>' + money(o.total) + '</strong></div>');
  }

  // Message the customer without approving or declining. Earlier messages are listed underneath.
  function messageHtml(o) {
    const log = o.messages || [];
    return '<h3 class="rv-h">Message the customer</h3>' +
      '<p class="hint" style="margin:-6px 0 8px">Emails ' + esc(o.customer.email) + ' with the subject "A message about your order ' + esc(o.number) + '" and a summary of the order. Replies come to your inbox.</p>' +
      '<label class="sr-only" for="rv-msg">Message</label><textarea class="input" id="rv-msg" rows="3" data-inv="message" placeholder="e.g. Quick question about the colors before I approve…">' + esc(rv.message) + '</textarea>' +
      '<div style="margin-top:8px"><button type="button" class="btn ghost small" data-rv="send-msg">Send message</button></div>' +
      (log.length ? '<div class="stack" style="gap:8px;margin-top:14px">' + log.slice().reverse().map((m) =>
        '<div class="rv-quote" style="white-space:pre-wrap">' + esc(m.text) + '<div class="hint" style="margin-top:4px;font-style:normal">' +
          esc(new Date(m.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })) + ' · ' + esc(m.emailStatus || '') + '</div></div>').join('') + '</div>' : '');
  }

  const qbTax = (inv) => Math.round((inv.qb.total - inv.subtotal - (inv.fee || 0) + (inv.credit || 0)) * 100) / 100;
  function invoiceSummary(o) {
    const inv = o.invoice;
    return '<h3 class="rv-h">' + (isClass(o) ? 'Invoice' : 'Confirmed invoice') + '</h3>' +
      inv.lines.map((l) => '<div class="rv-line"><span>' + esc(l.desc) + ' <span class="muted">(' + l.qty + ' × ' + money(Number(l.unit)) + ')</span></span><span>' + money(l.qty * l.unit) + '</span></div>').join('') +
      '<div class="totals" style="margin-top:10px">' +
        (isClass(o) ? '' : inv.tax > 0 ? '<div><span class="muted">Tax (' + o.taxRate + '%)</span><span>' + money(inv.tax) + '</span></div>'
          : '<div><span class="muted">Sales tax</span><span class="muted">' + (inv.qb && inv.qb.id ? money(qbTax(inv)) + ' (QuickBooks)' : 'Added by QuickBooks') + '</span></div>') +
        (o.fulfillment === 'delivery' ? '<div><span class="muted">Drop-off</span><span>' + money(inv.fee) + '</span></div>' : '') +
        (inv.credit ? '<div><span class="muted">Gift card ' + esc(o.promoCode) + '</span><span>−' + money(inv.credit) + '</span></div>' : '') +
        '<div><strong>' + (isClass(o) ? 'Total' : inv.qb && inv.qb.id ? 'Invoice total' : inv.tax > 0 ? 'Invoice total' : 'Invoice total (before tax)') + '</strong><strong>' + money(!isClass(o) && inv.qb && inv.qb.id ? inv.qb.total : inv.total) + '</strong></div>' +
      '</div>' +
      (inv.note ? '<div class="rv-quote" style="margin-top:12px">Your note: “' + esc(inv.note) + '”</div>' : '') +
      (isClass(o) ? '<p class="hint" style="margin-top:12px">Booked ' + esc(new Date(o.createdAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })) + '. Booking email: <strong>' + esc(o.emailStatus) + '</strong></p>'
        : '<p class="hint" style="margin-top:12px">Approved ' + esc(new Date(inv.sentAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })) +
          (inv.changed ? ' with changes' : ' as requested') + '. Confirmation email to ' + esc(o.customer.email) + ': <strong>' + esc(inv.emailStatus || '') + '</strong></p>') +
      paymentHtml(o);
  }

  // Where the money is: the QuickBooks invoice (cookies) or the Square checkout (classes).
  function paymentHtml(o) {
    const inv = o.invoice;
    if (isClass(o)) {
      if (!inv.square) return '';
      const sqMsg = {
        'Awaiting payment': 'Waiting for the customer to pay in Square. The spot is held ' + (Number(cfg.classHoldMinutes) || 30) + ' minutes from booking, then released.',
        'Expired': 'Not paid in time, so the spot was released. If they pay late, it’s confirmed automatically and you get a “late payment” email.',
        'Paid': 'Paid through Square.'
      }[o.status] || 'Square checkout for this booking: ' + o.status + '.';
      return '<h3 class="rv-h">Payment</h3><p class="hint">' + sqMsg + '</p>';
    }
    const qb = inv.qb;
    if (qb) {
      return '<h3 class="rv-h">QuickBooks</h3>' +
        '<p class="hint">Invoice <strong>#' + esc(qb.docNumber || qb.id) + '</strong>: ' + money(qb.total) + (qb.voided ? ', voided when the order was cancelled' : qb.balance > 0 ? ', ' + money(qb.balance) + ' still due' : ', paid in full') + '.' +
          (qb.env === 'sandbox' ? ' (Sandbox: test money.)' : '') + ' <a href="' + esc(qb.url) + '" target="_blank" rel="noopener">Open in QuickBooks</a>' +
          (qb.link ? ' · <a href="' + esc(qb.link) + '" target="_blank" rel="noopener">Customer pay page</a>' : '') + '</p>' +
        '<p class="hint">Includes ' + money(qbTax(inv)) + ' sales tax worked out by QuickBooks.</p>' +
        (!qb.link ? '<p class="hint">No online Pay button: QuickBooks Payments may not be turned on, so QuickBooks emailed the invoice' + (/^FAILED/.test(qb.sent || '') ? ' (that failed: ' + esc(qb.sent) + ')' : '') + '.</p>' : '');
    }
    if (inv.qbError) {
      return '<h3 class="rv-h">QuickBooks</h3><p class="err">The invoice wasn’t created: ' + esc(inv.qbError) + '</p>' +
        '<button type="button" class="btn ghost small" data-rv="retry-qb">Try QuickBooks again</button>';
    }
    return '';
  }

  // "17:00" for the time box, from a saved "5:00 PM" (the Sheet hands times back that way) or "17:00"
  const to24 = (t) => { const m = String(t || '').match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i); if (!m) return ''; let h = Number(m[1]) % 12; if (!m[3]) h = Number(m[1]); else if (/pm/i.test(m[3])) h += 12; return String(h).padStart(2, '0') + ':' + m[2]; };
  // "5:00 PM" from the time box's "17:00"
  const fmtTime = (t) => { const m = String(t || '').match(/^(\d{1,2}):(\d{2})$/); return m ? ((Number(m[1]) % 12) || 12) + ':' + m[2] + ' ' + (Number(m[1]) < 12 ? 'AM' : 'PM') : String(t || ''); };
  // The time Melissa agreed with the customer for pickup or drop-off. Saving can email it; a reminder goes the morning before.
  function handoffBlock(o) {
    if (isClass(o) || ['Declined', 'Cancelled'].indexOf(o.status) !== -1) return '';
    const what = o.fulfillment === 'delivery' ? 'drop-off' : o.fulfillment === 'home' ? 'visit' : 'pickup';
    if (rv.editingHandoff) {
      const h = o.handoff || {};
      return '<div class="stack" style="gap:8px;margin-top:10px;padding:12px;border:1px solid var(--line);border-radius:12px">' +
        '<div class="grid-2" style="gap:8px">' +
          '<div class="field"><label class="label" for="rv-ho-date">' + (what === 'pickup' ? 'Pickup' : what === 'visit' ? 'Visit' : 'Drop-off') + ' date</label><input class="input" id="rv-ho-date" type="date" value="' + esc(h.date || o.dateNeeded) + '"></div>' +
          '<div class="field"><label class="label" for="rv-ho-time">Time</label><input class="input" id="rv-ho-time" type="time" value="' + esc(to24(h.time)) + '"></div>' +
        '</div>' +
        '<label class="row-gap" style="gap:8px;font-weight:400;font-size:14px"><input type="checkbox" id="rv-ho-notify" checked> Email the customer this time (with your cell and the address)</label>' +
        '<textarea class="input" id="rv-ho-note" rows="2" placeholder="Optional note, e.g. Text me when you’re outside!"></textarea>' +
        '<div class="row-gap" style="gap:8px"><button type="button" class="btn small" data-rv="ho-save">Save time</button><button type="button" class="btn ghost small" data-rv="ho-cancel">Cancel</button></div></div>';
    }
    if (!o.handoff) {
      return '<div style="margin-top:8px"><button type="button" class="btn ghost small" data-rv="ho-edit">Set ' + what + ' time</button>' +
        '<span class="hint" style="margin-left:8px">Once you’ve agreed on it with the customer</span></div>';
    }
    const reminder = o.reminderSent ? (/^Not needed/.test(o.reminderSent) ? 'No reminder (set the day before)' : 'Reminder sent') : 'Reminder emails the morning before';
    return '<div style="margin-top:8px"><strong>Agreed ' + what + ': ' + esc(SN.prettyDate(o.handoff.date)) + ' at ' + esc(fmtTime(o.handoff.time)) + '</strong>' +
      ' <button type="button" class="link-btn" data-rv="ho-edit" style="margin-left:6px">Change</button>' +
      '<div class="hint">' + esc(reminder) + '</div></div>';
  }
  /* ---------- Add phone order ---------- */
  // Everything the website checkout asks for. Any date works (no lead time, blocked days or weekly limits); small
  // orders, extra flavors and out-of-area drop-off come back from the server as warnings to confirm. No emails go out; Review opens
  // next so Melissa can adjust the price (e.g. add a rush fee line) and approve.
  let po = null;
  const OCCASIONS = ['Birthday', 'Baby Shower', 'Wedding Shower', 'Anniversary', 'Party', 'Other'];
  const poBlank = () => ({ name: '', email: '', phone: '', items: [], eventType: '', eventOther: '', date: '', eventTime: '', allergies: '',
    fulfillment: 'pickup', street: '', city: '', zip: '', fee: '', winFrom: '', winTo: '', winNote: '', code: '', sendClassEmail: true, pickers: {},
    extraDesc: '', extraAmount: '', note: '' });
  function openPhoneOrder(el) {
    po = poBlank();
    rv = null;
    rvOpener = el || document.activeElement;
    renderPhoneOrder();
    $('#review').classList.add('open');
    $('#scrim').classList.add('open');
    document.body.classList.add('locked');
    setTimeout(() => { const f = $('#po-name'); (f || $('#review')).focus(); }, 60);
  }
  function poTimes(id, key, first, last, ph) {
    let opts = '<option value="">' + (ph || 'Choose a time') + '</option>';
    for (let h = first; h <= last; h++) for (let m = 0; m < 60 && !(h === last && m > 0); m += 15) {
      const v = String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
      opts += '<option value="' + v + '"' + (po[key] === v ? ' selected' : '') + '>' + SN.time12(v) + '</option>';
    }
    return '<select class="input" id="' + id + '" data-pof="' + key + '">' + opts + '</select>';
  }
  const poHasCookies = () => po.items.some((it) => it.kind !== 'class');
  function poItemHtml(it, i) {
    const head = (title) => '<div class="faq-edit-top"><strong>' + title + '</strong><button type="button" class="icon-del" data-po="del-item" data-i="' + i + '" aria-label="Remove ' + title + '">' + SN_ICONS.trash + '</button></div>';
    const attr = (k) => 'data-poi="' + i + '" data-key="' + k + '"';
    if (it.kind === 'custom') {
      return '<div class="faq-edit">' + head('Custom Cookies') +
        '<div class="grid-2">' +
          field('po-q-' + i, 'How many cookies', '<input class="input" id="po-q-' + i + '" type="number" min="1" ' + attr('qty') + ' value="' + esc(it.qty) + '">') +
          field('po-d-' + i, 'Different designs', '<input class="input" id="po-d-' + i + '" type="number" min="1" ' + attr('designs') + ' value="' + esc(it.designs) + '">') +
          field('po-u-' + i, 'Price per cookie', '<div class="input-wrap"><span>$</span><input id="po-u-' + i + '" type="number" min="0" step="0.25" ' + attr('unit') + ' value="' + esc(it.unit) + '"></div>', 'The price you agreed on the call.') +
        '</div>' +
        field('po-x-' + i, 'Describe the cookies', '<textarea class="input" id="po-x-' + i + '" rows="3" ' + attr('desc') + ' placeholder="Theme, colors, names, how many of each design…">' + esc(it.desc) + '</textarea>') +
        '<div class="field"><span class="label">Inspiration photos (optional)</span><div id="po-ph-' + i + '"></div></div></div>';
    }
    if (it.kind === 'other') {
      // Anything with her own price: a cookie party, a one-off item. Taxed at the food rate or not, her choice.
      return '<div class="faq-edit">' + head('Custom Order') +
        field('po-x-' + i, 'What it is', '<textarea class="input one-line" rows="1" maxlength="300" id="po-x-' + i + '" ' + attr('desc') + ' placeholder="e.g. Cookie decorating party: 12 guests, birthday theme">' + esc(it.desc) + '</textarea>', 'Shown on their invoice and emails.') +
        '<div class="grid-2">' +
          field('po-q-' + i, 'Quantity', '<input class="input" id="po-q-' + i + '" type="number" min="1" ' + attr('qty') + ' value="' + esc(it.qty) + '">', 'E.g. 1 for a flat price, or the number of guests.') +
          field('po-u-' + i, 'Price each', '<div class="input-wrap"><span>$</span><input id="po-u-' + i + '" type="number" min="0" step="0.25" ' + attr('unit') + ' value="' + esc(it.unit) + '"></div>') +
        '</div>' +
        field('po-t-' + i, 'Sales tax', '<select class="input" id="po-t-' + i + '" ' + attr('taxable') + '><option value="no"' + (it.taxable === 'no' ? ' selected' : '') + '>No tax</option>' +
          '<option value="yes"' + (it.taxable === 'yes' ? ' selected' : '') + '>Taxed (food rate)</option></select>', 'QuickBooks adds the tax on its invoice.') + '</div>';
    }
    if (it.kind === 'mini' || it.kind === 'large') {
      const flavors = (cfg.flavors || []).filter((f) => f.on);
      const total = flavors.reduce((a, f) => a + (Number(it.fq[f.id]) || 0), 0);
      return '<div class="faq-edit">' + head(it.kind === 'mini' ? 'Mini Artisan' : 'Large Artisan') +
        '<div class="stack" style="gap:6px">' + flavors.map((f) =>
          '<div class="row-gap" style="justify-content:space-between;gap:10px"><label for="po-f-' + i + '-' + esc(f.id) + '">' + esc(f.name) + (f.special ? ' <span class="badge">SPECIAL</span>' : '') + '</label>' +
          '<input class="input" style="width:90px;min-height:40px" id="po-f-' + i + '-' + esc(f.id) + '" type="number" min="0" data-poi="' + i + '" data-flavor="' + esc(f.id) + '" value="' + esc(it.fq[f.id] || '') + '" placeholder="0"></div>').join('') + '</div>' +
        '<p class="hint" id="po-tot-' + i + '" style="margin-top:8px">' + total + ' cookies · ' + money(total * ((it.kind === 'mini' ? cfg.miniPerDozen : cfg.largePerDozen) / 12)) + '</p></div>';
    }
    const classes = (cfg.events || []).filter((e) => e.button === 'Add to bag' && Number(e.price) > 0);
    return '<div class="faq-edit">' + head('Class booking') +
      '<div class="grid-2">' +
        field('po-e-' + i, 'Class', '<select class="input" id="po-e-' + i + '" ' + attr('eventId') + '><option value="">Choose a class</option>' +
          classes.map((e) => '<option value="' + esc(e.id) + '"' + (it.eventId === e.id ? ' selected' : '') + '>' + esc(e.title) + (e.date ? ' · ' + esc(SN.prettyDate(e.date, { month: 'short', day: 'numeric' })) : '') +
            (e.spotsLeft !== undefined ? ' (' + e.spotsLeft + ' left)' : '') + '</option>').join('') + '</select>') +
        field('po-s-' + i, 'Spots', '<input class="input" id="po-s-' + i + '" type="number" min="1" max="20" ' + attr('qty') + ' value="' + esc(it.qty) + '">') +
      '</div></div>';
  }
  function renderPhoneOrder() {
    const isDel = po.fulfillment === 'delivery', isHome = po.fulfillment === 'home';
    const cookies = poHasCookies();
    const zone = (cfg.zones || []).find((z) => z.zip === po.zip);
    const head = '<div class="panel-head"><div><h2 id="review-title">Add phone order</h2></div>' +
      '<button type="button" class="x-btn" data-po="close" aria-label="Close">' + SN_ICONS.close + '</button></div>';
    const body =
      '<h3 class="rv-h">Customer</h3><div class="stack">' +
        field('po-name', 'Name', '<input class="input" id="po-name" type="text" data-pof="name" value="' + esc(po.name) + '">') +
        '<div class="grid-2">' +
          field('po-email', 'Email', '<input class="input" id="po-email" type="email" data-pof="email" value="' + esc(po.email) + '">', 'Their invoice and confirmation go here.') +
          field('po-phone', 'Phone', '<input class="input" id="po-phone" type="tel" data-pof="phone" value="' + esc(po.phone) + '">') +
        '</div></div>' +
      '<h3 class="rv-h">What they’re ordering</h3><div class="stack" id="po-items">' + (po.items.map(poItemHtml).join('') || '<p class="hint">Add at least one item.</p>') + '</div>' +
      '<div class="row-gap" style="gap:8px;margin-top:10px">' +
        '<button type="button" class="btn dashed small" data-po="add" data-kind="custom">+ Custom Cookies</button>' +
        '<button type="button" class="btn dashed small" data-po="add" data-kind="mini">+ Mini Artisan</button>' +
        '<button type="button" class="btn dashed small" data-po="add" data-kind="large">+ Large Artisan</button>' +
        '<button type="button" class="btn dashed small" data-po="add" data-kind="class">+ Class</button>' +
        '<button type="button" class="btn dashed small" data-po="add" data-kind="other">+ Custom Order</button>' +
      '</div>' +
      (cookies ? '<h3 class="rv-h">Their event</h3><div class="stack">' +
        '<div class="grid-2">' +
          field('po-occ', 'Occasion', '<select class="input" id="po-occ" data-pof="eventType"><option value="">Choose one…</option>' + OCCASIONS.map((x) => '<option' + (po.eventType === x ? ' selected' : '') + '>' + x + '</option>').join('') + '</select>') +
          (po.eventType === 'Other' ? field('po-occ-o', 'What’s the occasion?', '<input class="input" id="po-occ-o" type="text" data-pof="eventOther" value="' + esc(po.eventOther) + '">') : '') +
          field('po-date', 'Date needed', '<input class="input" id="po-date" type="date" data-pof="date" value="' + esc(po.date) + '">', 'Any date works: rush orders, blocked days and full weeks included.') +
          field('po-time', 'Event time (optional)', poTimes('po-time', 'eventTime', 6, 23, 'No time given')) +
        '</div>' +
        field('po-all', 'Allergies or dietary needs (optional)', '<textarea class="input" id="po-all" rows="2" data-pof="allergies">' + esc(po.allergies) + '</textarea>') +
        '</div>' +
      '<h3 class="rv-h">Pickup, drop-off or at their place</h3>' +
        '<div class="row-gap" style="gap:8px"><button type="button" class="btn small' + (isDel || isHome ? ' ghost' : '') + '" data-po="pickup" aria-pressed="' + !(isDel || isHome) + '">Pickup</button>' +
        '<button type="button" class="btn small' + (isDel ? '' : ' ghost') + '" data-po="delivery" aria-pressed="' + isDel + '">Drop-off</button>' +
        '<button type="button" class="btn small' + (isHome ? '' : ' ghost') + '" data-po="home" aria-pressed="' + isHome + '">At their place</button></div>' +
        (isHome ? '<div class="stack" style="margin-top:12px">' +
          field('po-st', 'Their street address', '<input class="input" id="po-st" type="text" data-pof="street" value="' + esc(po.street) + '">', 'For a party at their home. QuickBooks works out the tax by this address.') +
          '<div class="grid-2">' +
            field('po-city', 'City', '<input class="input" id="po-city" type="text" data-pof="city" value="' + esc(po.city) + '">') +
            field('po-zip', 'ZIP', '<input class="input" id="po-zip" type="text" inputmode="numeric" maxlength="5" data-pof="zip" value="' + esc(po.zip) + '">') +
          '</div></div>' : '') +
        (isDel ? '<div class="stack" style="margin-top:12px">' +
          field('po-st', 'Street address', '<input class="input" id="po-st" type="text" data-pof="street" value="' + esc(po.street) + '">') +
          '<div class="grid-2">' +
            field('po-city', 'City', '<input class="input" id="po-city" type="text" data-pof="city" value="' + esc(po.city) + '">') +
            field('po-zip', 'ZIP', '<input class="input" id="po-zip" type="text" inputmode="numeric" maxlength="5" data-pof="zip" value="' + esc(po.zip) + '">',
              !isHome && po.zip.length === 5 ? (zone ? 'In your zones: ' + esc(zone.area) + ' · ' + money(zone.fee) : 'Not in your drop-off zones: enter your fee below.') : '') +
          '</div>' +
          field('po-fee', 'Drop-off fee', '<div class="input-wrap"><span>$</span><input id="po-fee" type="number" min="0" step="1" data-pof="fee" value="' + esc(po.fee) + '" placeholder="' + (zone ? esc(zone.fee) : '') + '"></div>',
            'Leave blank to use your zone’s fee.') +
        '</div>' : '') +
        '<div class="field" style="margin-top:12px"><span class="label">' + (isDel ? 'Drop-off window' : isHome ? 'Time window' : 'Pickup window') + '</span><div class="grid-2">' +
          poTimes('po-wf', 'winFrom', 7, 21, 'From') + poTimes('po-wt', 'winTo', 7, 21, 'To') + '</div>' +
          '<input class="input" type="text" data-pof="winNote" style="margin-top:8px" placeholder="Note (optional), e.g. Friday after 5 also works" value="' + esc(po.winNote) + '"></div>'
      : '') +
      (po.items.some((it) => it.kind === 'class')
        ? '<label class="row-gap" style="gap:8px;font-size:14px;margin-top:14px"><input type="checkbox" data-pof="sendClassEmail"' + (po.sendClassEmail ? ' checked' : '') + '> Email them the class confirmation now (details, flyer, add to calendar)</label>' : '') +
      (cookies ? '<h3 class="rv-h">Price and confirmation</h3><div class="stack">' +
        '<div class="grid-2">' +
          field('po-xd', 'Extra charge (optional)', '<input class="input" id="po-xd" type="text" data-pof="extraDesc" value="' + esc(po.extraDesc) + '" placeholder="e.g. Rush fee">') +
          field('po-xa', 'Amount', '<div class="input-wrap"><span>$</span><input id="po-xa" type="number" step="1" data-pof="extraAmount" value="' + esc(po.extraAmount) + '" placeholder="0"></div>', 'A negative amount works as a discount.') +
        '</div>' +
        field('po-note', 'Note to the customer (optional)', '<textarea class="input" id="po-note" rows="2" data-pof="note" placeholder="e.g. So glad we could fit you in!">' + esc(po.note) + '</textarea>', 'Shown in their confirmation email.') +
        '<p class="hint" id="po-est"></p>' +
      '</div>' : '') +
      '<h3 class="rv-h">Promo or gift code (optional)</h3>' +
        '<input class="input" type="text" data-pof="code" value="' + esc(po.code) + '" placeholder="e.g. HOLIDAY10">' +
      '<p class="err" id="po-err" hidden style="margin-top:14px"></p>';
    const foot = cookies
      ? '<p class="hint" style="margin:0 0 10px">Emails their confirmation and invoice (no “request received” email).</p>' +
        '<button type="button" class="btn block" data-po="create-approve">Create &amp; approve</button>' +
        '<div style="text-align:center;margin-top:8px"><button type="button" class="link-btn" data-po="create">Save without approving (review it first)</button></div>'
      : '<p class="hint" style="margin:0 0 10px">Class bookings are saved as Booked.</p><button type="button" class="btn block" data-po="create">Create booking</button>';
    // Redraws (pickup/drop-off, adding an item, the occasion) keep the scroll position; a new form starts at the top.
    const prev = $('#review .panel-body');
    const top = po.keepScroll && prev ? prev.scrollTop : 0;
    po.keepScroll = true;
    // The buttons sit at the end of the form (not a fixed bar), so phones keep their screen for the form.
    $('#review').innerHTML = head + '<div class="panel-body">' + body + '<div style="margin-top:22px;padding-top:16px;border-top:1px solid var(--line)">' + foot + '</div></div>';
    $('#review .panel-body').scrollTop = top;
    poEstimate();
    po.items.forEach((it, i) => {
      if (it.kind !== 'custom') return;
      po.pickers[i] = SN.photoPicker($('#po-ph-' + i), { id: 'po-photo-' + i, label: 'Add inspiration photos', photos: po.pickers[i] ? po.pickers[i].photos() : [] });
    });
  }
  function poEstimate() {
    const el = $('#po-est');
    if (!el) return;
    const per = (k) => (k === 'mini' ? cfg.miniPerDozen : cfg.largePerDozen) / 12;
    const items = po.items.reduce((a, it) => a + (it.kind === 'custom' || it.kind === 'other' ? (Number(it.qty) || 0) * (Number(it.unit) || 0)
      : it.kind === 'class' ? 0 : Object.keys(it.fq).reduce((x, id) => x + (Number(it.fq[id]) || 0), 0) * per(it.kind)), 0);
    const zone = (cfg.zones || []).find((z) => z.zip === po.zip);
    const fee = po.fulfillment === 'delivery' ? (po.fee !== '' ? Number(po.fee) || 0 : zone ? Number(zone.fee) || 0 : 0) : 0;
    const extra = po.extraDesc.trim() ? Number(po.extraAmount) || 0 : 0;
    el.textContent = 'Invoice before tax: ' + money(items + fee + extra) + (po.code.trim() ? ' (before the code)' : '') + '. QuickBooks adds sales tax.';
  }
  function onPhoneInput(e) {
    const t = e.target;
    if (t.dataset.pof) {
      const k = t.dataset.pof;
      po[k] = t.type === 'checkbox' ? t.checked : t.value;
      poEstimate();
      if (k === 'zip') { const v = t.value.replace(/\D/g, '').slice(0, 5); if (v !== t.value) t.value = v; po.zip = v; if (v.length === 5 || v.length === 0) renderPhoneKeepFocus(t.id); }
      if (k === 'eventType') renderPhoneKeepFocus(t.id);
      return;
    }
    if (t.dataset.poi !== undefined) {
      const it = po.items[Number(t.dataset.poi)];
      if (t.dataset.flavor) {
        it.fq[t.dataset.flavor] = Math.max(0, Math.floor(Number(t.value) || 0));
        const total = Object.keys(it.fq).reduce((a, id) => a + (Number(it.fq[id]) || 0), 0);
        const tot = $('#po-tot-' + t.dataset.poi);
        if (tot) tot.textContent = total + ' cookies · ' + money(total * ((it.kind === 'mini' ? cfg.miniPerDozen : cfg.largePerDozen) / 12));
      } else it[t.dataset.key] = t.value;
      poEstimate();
    }
  }
  function renderPhoneKeepFocus(id) {
    renderPhoneOrder();
    const el = $('#' + id);
    if (el) { el.focus(); if (el.setSelectionRange && el.type === 'text') el.setSelectionRange(el.value.length, el.value.length); }
  }
  async function onPhoneClick(b) {
    const act = b.dataset.po;
    if (act === 'new') { openPhoneOrder(b); return; }
    if (!po) return;
    if (act === 'close') { closeReview(); return; }
    if (act === 'add') {
      const k = b.dataset.kind;
      po.items.push(k === 'custom' ? { kind: k, qty: String(cfg.minQty || 12), designs: '1', desc: '', unit: String(cfg.customBasePrice || 0) }
        : k === 'class' ? { kind: k, eventId: '', qty: '1' } : k === 'other' ? { kind: k, desc: '', qty: '1', unit: '', taxable: 'no' } : { kind: k, fq: {} });
      renderPhoneOrder();
      return;
    }
    if (act === 'del-item') {
      const i = Number(b.dataset.i);
      po.items.splice(i, 1);
      const kept = {};
      Object.keys(po.pickers).forEach((k) => { const n = Number(k); if (n < i) kept[n] = po.pickers[k]; else if (n > i) kept[n - 1] = po.pickers[k]; });
      po.pickers = kept;
      renderPhoneOrder();
      return;
    }
    if (act === 'pickup' || act === 'delivery' || act === 'home') { po.fulfillment = act; renderPhoneOrder(); return; }
    if (act === 'create' || act === 'create-approve') createPhoneOrder(b, false, act === 'create-approve');
  }
  async function createPhoneOrder(b, confirmed, approve) {
    const err = $('#po-err');
    const showErr = (msg) => { err.hidden = false; err.innerHTML = msg; err.scrollIntoView({ block: 'nearest' }); };
    if (!po.items.length) { showErr('Add at least one item.'); return; }
    if (Object.keys(po.pickers).some((k) => po.pickers[k].busy())) { showErr('Photos are still being prepared. Try again in a moment.'); return; }
    const cookies = poHasCookies();
    if (cookies && po.winFrom && po.winTo && po.winTo <= po.winFrom) { showErr('The window has to end after it starts.'); return; }
    const body = {
      items: po.items.map((it, i) => (it.kind === 'custom'
        ? { kind: 'custom', qty: Number(it.qty), designs: Number(it.designs), desc: it.desc, unit: it.unit, photos: po.pickers[i] ? po.pickers[i].photos() : [] }
        : it.kind === 'class' ? { kind: 'class', eventId: it.eventId, qty: Number(it.qty) }
        : it.kind === 'other' ? { kind: 'other', desc: it.desc, qty: Number(it.qty), unit: it.unit, taxable: it.taxable === 'yes' } : { kind: it.kind, fq: it.fq })),
      eventType: po.eventType, eventOther: po.eventOther, dateNeeded: po.date, eventTime: po.eventTime ? SN.time12(po.eventTime) : '', allergies: po.allergies,
      fulfillment: po.fulfillment, address: { street: po.street, city: po.city, zip: po.zip }, deliveryFee: po.fee,
      pickupWindow: po.winFrom && po.winTo ? [SN.time12(po.winFrom) + ' – ' + SN.time12(po.winTo), po.winNote.trim()].filter(Boolean).join(' · ') : po.winNote.trim(),
      customer: { name: po.name, email: po.email, phone: po.phone }, code: po.code.trim(),
      confirmWarnings: confirmed, sendClassEmail: !!po.sendClassEmail,
      approve: !!approve, extraDesc: po.extraDesc.trim(), extraAmount: po.extraAmount, note: po.note.trim()
    };
    if (busy) return;
    const label = b.textContent;
    const working = (on, text) => { b.classList.toggle('is-busy', on); b.disabled = on; b.textContent = on ? text : label; };
    busy = true; working(true, approve ? 'Creating and approving…' : 'Creating…');
    let r;
    try { r = await server('adminCreateOrder', body); } catch (e) { busy = false; working(false); failed(e); return; }
    busy = false; working(false);
    if (r.code === 'warn') {
      const ok = await ask({ title: 'Just checking', text: 'This order is outside your usual rules:', points: r.warnings.map((w) => w.charAt(0).toUpperCase() + w.slice(1) + '.'), yes: 'Create it anyway', no: 'Go back' });
      if (ok) createPhoneOrder(b, true, approve);
      return;
    }
    if (!r.ok) { showErr(r.errors ? '<strong>Still needed:</strong> ' + esc(r.errors.join(', ')) : esc(r.error || 'That didn’t work.')); return; }
    if (r.weekCounts) { weekCounts = r.weekCounts; renderBusyDays(); }
    const first = r.order || r.orders[0];
    const email = po.email;
    if (approve && r.approved) {
      // Done in one go: close now with the toast in view; the orders list catches up in the background.
      const sent = /^Sent/.test(((r.approvedOrder || {}).invoice || {}).emailStatus || '');
      closeReview();
      toast(first.number + ' created and approved. ' + (sent ? 'Confirmation and invoice emailed to ' + email + '.' : 'The email didn’t send; open it to resend.'), sent ? 5000 : 9000);
      refreshOrders().catch(() => {});
      return;
    }
    // Review needs the new order in the list first, so keep the spinner while it loads.
    working(true, 'Opening review…');
    await refreshOrders().catch(() => {});
    working(false);
    po = null;
    if (approve && r.approveError) toast(first.number + ' was created, but approving didn’t work: ' + r.approveError, 9000);
    else toast('Added ' + r.orders.map((o) => o.number).join(' and ') + '. No email was sent.', 5000);
    if (first && first.type === 'Cookies') openReview(first.number); else closeReview();
  }

  function renderReview() {
    const review = $('#review');
    const o = orders.find((x) => x.number === rv.number);
    const st = o.status;
    const head = '<div class="panel-head"><div><h2 id="review-title">' + (st === 'Pending review' ? 'Review ' : '') + esc(o.number) + '</h2><p>' + badge(st) + '</p></div>' +
      '<button type="button" class="x-btn" data-rv="close" aria-label="Close">' + SN_ICONS.close + '</button></div>';

    if (st !== 'Pending review') {
      let bodyHtml = requestHtml(o);
      let foot = '';
      if (o.invoice) {
        bodyHtml += invoiceSummary(o);
        if (!isClass(o)) foot = '<button type="button" class="btn ghost block" data-rv="resend">Resend the confirmation email</button>';
      } else if (st === 'Declined') {
        bodyHtml += '<h3 class="rv-h">Declined</h3>' + (o.declineNote ? '<div class="rv-quote">“' + esc(o.declineNote) + '”</div>' : '<p class="hint">No note was included.</p>');
      }
      bodyHtml += messageHtml(o);
      review.innerHTML = head + '<div class="panel-body">' + bodyHtml + '</div>' + (foot ? '<div class="panel-foot">' + foot + '</div>' : '');
      loadPhotos(review);
      return;
    }

    const rows = rv.lines.map((l, j) =>
      '<div class="inv-row">' +
        '<div class="field inv-desc"><label class="sr-only" for="ld-' + j + '">Line ' + (j + 1) + ' description</label><input class="input" id="ld-' + j + '" type="text" data-inv="desc" data-j="' + j + '" value="' + esc(l.desc) + '"></div>' +
        '<div class="field inv-qty"><label class="label" for="lq-' + j + '">Qty</label><input class="input" id="lq-' + j + '" type="number" min="0" data-inv="qty" data-j="' + j + '" value="' + l.qty + '"></div>' +
        '<div class="field inv-unit"><label class="label" for="lu-' + j + '">Each</label><div class="input-wrap"><span>$</span><input id="lu-' + j + '" type="number" step="0.25" data-inv="unit" data-j="' + j + '" value="' + l.unit + '"></div></div>' +
        '<div class="inv-amt" data-amt="' + j + '"></div>' +
        '<button type="button" class="icon-del" data-rv="del-line" data-j="' + j + '" aria-label="Remove line ' + (j + 1) + '">' + SN_ICONS.trash + '</button>' +
      '</div>' +
      // A custom order line picks its QuickBooks product: taxed at the food rate, or not taxed.
      (l.item === 'other' ? '<div class="inv-tax"><label class="hint" for="lt-' + j + '">Custom order line ' + (j + 1) + ':</label>' +
        '<select class="input" id="lt-' + j + '" data-inv="taxable" data-j="' + j + '"><option value="yes"' + (l.taxable !== false ? ' selected' : '') + '>Taxed (food rate)</option>' +
        '<option value="no"' + (l.taxable === false ? ' selected' : '') + '>No tax</option></select></div>' : '')).join('');
    const body = requestHtml(o) +
      '<h3 class="rv-h">Invoice</h3>' +
      '<p class="hint" style="margin:-6px 0 10px">Starts from what they ordered' + (o.discount ? ', with their promo code as a discount line' : '') + '. Change prices or quantities, or add a line for extras or a discount (use a negative price).</p>' +
      rows +
      '<div class="row-gap" style="gap:8px;margin-top:6px"><button type="button" class="btn dashed small" data-rv="add-line">+ Add a line</button>' +
        '<button type="button" class="btn dashed small" data-rv="add-custom-line">+ Add a custom order line</button></div>' +
      (o.fulfillment === 'delivery'
        ? '<div class="field" style="margin-top:16px;max-width:200px"><label class="label" for="inv-fee">Drop-off fee</label><div class="input-wrap"><span>$</span><input id="inv-fee" type="number" min="0" step="1" data-inv="fee" value="' + rv.fee + '"></div></div>'
        : '') +
      '<div class="totals" style="margin-top:16px">' +
        '<div><span class="muted">Subtotal</span><span id="inv-sub"></span></div>' +
        '<div><span class="muted">Sales tax</span><span class="muted">Added by QuickBooks</span></div>' +
        (o.fulfillment === 'delivery' ? '<div><span class="muted">Drop-off</span><span id="inv-feeval"></span></div>' : '') +
        (o.giftCredit ? '<div><span class="muted">Gift card ' + esc(o.promoCode) + ' (estimate)</span><span id="inv-gift"></span></div>' : '') +
      '</div>' +
      '<div class="field" style="margin-top:18px"><label class="label" for="inv-note">Note to the customer <span class="muted" style="font-weight:400" id="note-hint">(optional)</span></label>' +
        '<textarea class="input" id="inv-note" rows="3" data-inv="note" placeholder="e.g. Can’t wait to make these! I added $1 per cookie for the hand-painted details.">' + esc(rv.note) + '</textarea></div>' +
      messageHtml(o);
    const foot = rv.declining
      ? '<div class="stack">' +
          '<div class="field"><label class="label" for="decline-note">Message to the customer</label><textarea class="input" id="decline-note" rows="3" data-inv="declineNote" placeholder="e.g. I’m fully booked that weekend, but I’d love to help with another date!">' + esc(rv.declineNote) + '</textarea></div>' +
          '<div class="row-gap"><button type="button" class="btn ghost small" data-rv="decline-cancel">Back</button><button type="button" class="btn navy small" data-rv="decline-send">Decline &amp; email customer</button></div>' +
        '</div>'
      : '<div class="grand"><strong>Invoice total (before tax)</strong><strong id="inv-total"></strong></div>' +
        '<p class="hint" id="inv-diff" style="margin:-4px 0 12px"></p>' +
        '<p class="err" id="inv-err" hidden style="margin-bottom:10px"></p>' +
        '<button type="button" class="btn block" data-rv="approve" id="approve-btn"></button>' +
        '<div style="text-align:center;margin-top:8px"><button type="button" class="link-btn" data-rv="decline">Can’t take this order? Decline it</button></div>';
    review.innerHTML = head + '<div class="panel-body">' + body + '</div><div class="panel-foot">' + foot + '</div>';
    loadPhotos(review);
    updateReviewTotals();
  }

  function updateReviewTotals() {
    if (!rv || rv.declining) return;
    const review = $('#review');
    const o = orders.find((x) => x.number === rv.number);
    if (o.status !== 'Pending review') return;
    const t = SN.invoiceTotals(rv.lines, rv.fee, 0, o.giftCredit);
    rv.lines.forEach((l, j) => { const el = $('[data-amt="' + j + '"]', review); if (el) el.textContent = money((Number(l.qty) || 0) * (Number(l.unit) || 0)); });
    $('#inv-sub').textContent = money(t.subtotal);
    if ($('#inv-feeval')) $('#inv-feeval').textContent = money(t.fee);
    if ($('#inv-gift')) $('#inv-gift').textContent = '−' + money(t.credit);
    $('#inv-total').textContent = money(t.total);
    const changed = isChanged();
    const diff = Math.round((t.total - o.total) * 100) / 100;
    $('#inv-diff').textContent = changed
      ? 'Changed from the ' + money(o.total) + ' estimate (' + (diff >= 0 ? '+' : '−') + money(Math.abs(diff)) + '). Add a note so they know why.'
      : 'Same as the estimate the customer saw.';
    $('#note-hint').textContent = changed ? '(recommended since the price changed)' : '(optional)';
    $('#approve-btn').textContent = (changed ? 'Approve with changes' : 'Approve') + ' & email confirmation · ' + money(t.total) + ' + tax';
  }

  function onReviewInput(e) {
    const t = e.target;
    if (!rv || !t.dataset.inv) return;
    const k = t.dataset.inv;
    if (k === 'note') { rv.note = t.value; return; }
    if (k === 'message') { rv.message = t.value; return; }
    if (k === 'declineNote') { rv.declineNote = t.value; return; }
    if (k === 'fee') { rv.fee = t.value === '' ? 0 : parseFloat(t.value); updateReviewTotals(); return; }
    if (k === 'taxable') { rv.lines[Number(t.dataset.j)].taxable = t.value !== 'no'; return; }
    rv.lines[Number(t.dataset.j)][k] = k === 'desc' ? t.value : (t.value === '' ? 0 : parseFloat(t.value));
    updateReviewTotals();
  }

  // Swap an updated order into the list and redraw.
  function replaceOrder(o, counts) {
    const i = orders.findIndex((x) => x.number === o.number);
    if (i !== -1) orders[i] = o;
    if (counts) weekCounts = counts;
    renderOrders();
    renderBusyDays();
    renderDashboard();
    if (rv && rv.number === o.number) renderReview();
  }

  async function onReviewClick(b) {
    const act = b.dataset.rv;
    if (act === 'open') { openReview(b.dataset.n, b); return; }
    if (!rv) return;
    const o = orders.find((x) => x.number === rv.number);
    switch (act) {
      case 'close': closeReview(); break;
      case 'add-line': rv.lines.push({ desc: '', qty: 1, unit: 0 }); renderReview(); $('#ld-' + (rv.lines.length - 1)).focus(); break;
      case 'add-custom-line': rv.lines.push({ desc: '', qty: 1, unit: 0, item: 'other', taxable: false }); renderReview(); $('#ld-' + (rv.lines.length - 1)).focus(); break;
      case 'del-line': rv.lines.splice(Number(b.dataset.j), 1); renderReview(); break;
      case 'decline': rv.declining = true; renderReview(); $('#decline-note').focus(); break;
      case 'decline-cancel': rv.declining = false; renderReview(); break;
      case 'date-edit': rv.editingDate = true; renderReview(); $('#rv-date').focus(); break;
      case 'ho-edit': rv.editingHandoff = true; renderReview(); $('#rv-ho-time').focus(); break;
      case 'ho-cancel': rv.editingHandoff = false; renderReview(); break;
      case 'ho-save': {
        const d = $('#rv-ho-date').value, t = $('#rv-ho-time').value;
        if (!d || !t) { toast('Pick a date and a time first.'); return; }
        if (busy) return;
        busy = true; b.textContent = 'Saving…';
        server('adminSetHandoff', o.number, d, t, $('#rv-ho-notify').checked, $('#rv-ho-note').value.trim()).then((r) => {
          busy = false;
          if (!r.ok) { toast(r.error); renderReview(); return; }
          rv.editingHandoff = false;
          replaceOrder(r.order);
          toast('Time saved: ' + SN.prettyDate(d) + ' at ' + fmtTime(t) + (r.emailStatus ? '. Email to customer: ' + r.emailStatus : '.'), 5000);
        }).catch(failed);
        break;
      }
      case 'date-cancel': rv.editingDate = false; renderReview(); break;
      case 'date-save': {
        const d = $('#rv-date').value;
        if (!d) { toast('Pick a date first.'); return; }
        if (d === o.dateNeeded) { rv.editingDate = false; renderReview(); return; }
        if ((cfg.blockedRanges || []).some((r) => d >= r.start && d <= r.end) && !(await ask({ title: 'That date is blocked', text: SN.prettyDate(d) + ' is in one of your blocked date ranges. Use it anyway?', yes: 'Use this date', no: 'Pick another' }))) return;
        if (busy) return;
        busy = true; b.textContent = 'Saving…';
        server('adminChangeDate', o.number, d, $('#rv-date-notify').checked, $('#rv-date-note').value.trim()).then((r) => {
          busy = false;
          if (!r.ok) { toast(r.error); renderReview(); return; }
          rv.editingDate = false;
          replaceOrder(r.order, r.weekCounts);
          toast('Date changed to ' + SN.prettyDate(d) + (r.emailStatus ? '. Email to customer: ' + r.emailStatus : '.'), 5000);
        }).catch(failed);
        break;
      }
      case 'send-msg': {
        const text = rv.message.trim();
        if (!text || text === greeting(o.customer.name).trim()) { toast('Write a message first.'); $('#rv-msg').focus(); return; }
        if (busy) return;
        busy = true; b.textContent = 'Sending…';
        server('adminMessageCustomer', o.number, text).then((r) => {
          busy = false;
          if (!r.ok) { toast(r.error); renderReview(); return; }
          rv.message = '';
          replaceOrder(r.order);
          toast('Message to ' + o.customer.email + ': ' + r.emailStatus, 5000);
        }).catch(failed);
        break;
      }
      case 'decline-send':
        if (busy) return;
        busy = true; b.textContent = 'Sending…';
        server('adminDecline', o.number, rv.declineNote.trim()).then((r) => {
          busy = false;
          if (!r.ok) { toast(r.error); renderReview(); return; }
          rv.declining = false;
          replaceOrder(r.order, r.weekCounts);
          toast(o.number + ' declined. Email to customer: ' + r.emailStatus, 5000);
        }).catch(failed);
        break;
      case 'approve': {
        const err = $('#inv-err');
        const bad = rv.lines.find((l) => !String(l.desc).trim() || !(Number(l.qty) > 0));
        if (!rv.lines.length || bad) { err.hidden = false; err.textContent = 'Every invoice line needs a description and a quantity.'; return; }
        const t = SN.invoiceTotals(rv.lines, rv.fee, 0);
        if (t.total <= 0) { err.hidden = false; err.textContent = 'The invoice total has to be more than $0.'; return; }
        const wk = weekInfo(o);
        if (wk.over && !(await ask({ title: 'Over that week’s limit', text: 'Approving puts that week over your limit (' + wk.over + '). Approve anyway?', yes: 'Approve anyway', no: 'Not yet' }))) return;
        if (busy) return;
        busy = true; b.textContent = 'Approving and sending…';
        server('adminApprove', o.number, { lines: rv.lines, fee: rv.fee, note: rv.note.trim() }).then((r) => {
          busy = false;
          if (!r.ok) { err.hidden = false; err.textContent = r.error; updateReviewTotals(); return; }
          replaceOrder(r.order, r.weekCounts);
          const sent = /^Sent/.test(r.order.invoice.emailStatus);
          // Sent: back to the orders list so the toast is in view. Not sent: stay open, where "Resend" is.
          if (sent) closeReview();
          toast(sent ? 'Approved! Confirmation emailed to ' + o.customer.email : 'Approved, but the email didn\'t send: ' + r.order.invoice.emailStatus, sent ? 3600 : 8000);
        }).catch(failed);
        break;
      }
      case 'resend':
        if (busy) return;
        busy = true; b.textContent = 'Sending…';
        server('adminResendConfirmation', o.number).then((r) => {
          busy = false;
          if (!r.ok) { toast(r.error); renderReview(); return; }
          replaceOrder(r.order, r.weekCounts);
          toast('Confirmation email: ' + r.order.invoice.emailStatus);
        }).catch(failed);
        break;
      case 'retry-qb':
        if (busy) return;
        busy = true; b.textContent = 'Sending to QuickBooks…';
        server('adminRetryInvoice', o.number).then((r) => {
          busy = false;
          if (r.order) replaceOrder(r.order, r.weekCounts);
          if (!r.ok) { toast(r.error, 8000); renderReview(); return; }
          toast('QuickBooks invoice created and the confirmation emailed again, with the Pay button');
        }).catch(failed);
        break;
      default:
    }
  }

  /* ---------- Daily health check: red banner while something's wrong ---------- */
  let health = null;        // the last morning check (or "Run health check now"): { at, problems: [{ id, title, fix }] }
  const healthWhen = (iso) => new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  // A check more than 2 days old means the morning check itself has stopped.
  const healthStale = () => health && Date.now() - Date.parse(health.at) > 2 * 864e5;
  // A reload that started before a check finished brings back the older result; keep whichever is newest.
  const newerHealth = (h) => (!h ? health : !health || Date.parse(h.at) >= Date.parse(health.at) ? h : health);
  function renderHealth() {
    const box = $('#health-banner');
    if (!box) return;
    const probs = (health && health.problems) || [];
    if (!probs.length && !healthStale()) { box.innerHTML = ''; return; }
    const list = probs.length ? probs : [{ title: 'The morning health check hasn’t run since ' + healthWhen(health.at), fix: 'Go to Payments and click Run health check now; that schedules it again.' }];
    box.innerHTML = '<div class="health-alert" role="alert"><strong>' + (list.length === 1 ? 'Something on your website needs attention' : list.length + ' things on your website need attention') + '</strong>' +
      '<ul>' + list.map((x) => '<li><strong>' + esc(x.title) + '.</strong> ' + esc(x.fix) + '</li>').join('') + '</ul>' +
      '<div class="row-gap" style="gap:8px;align-items:center"><button type="button" class="btn small" data-pay="health">Check again</button>' +
        '<span class="hint" style="margin:0">Checked ' + esc(healthWhen(health.at)) + '</span></div></div>';
  }

  /* ---------- Performance: how long things take behind the scenes ---------- */
  // How long this admin took to open (first) and to refresh its orders (latest), measured here in the browser.
  // timing comes from the server's adminLoad; Code.gs older than 2026-11-09 sends none.
  const loadTimes = { first: null, latest: null };
  let perfInfo = null;      // from adminPerformance: the last payment check and Google's daily time
  function sectionPerformance() {
    return card('performance', 'Performance', 'How long things take behind the scenes, so it’s easy to see what’s slow and why. The first open after an update is always slower.',
      '<div id="perf-box"><p class="muted">Loading…</p></div>');
  }
  function loadPerformance() {
    renderPerformance();
    return server('adminPerformance').then((d) => { perfInfo = d; }, (err) => { perfInfo = { error: String(err && err.message ? err.message : err) }; })
      .then(renderPerformance);
  }
  const secs = (ms) => (ms < 100 ? '<0.1s' : (ms / 1000).toFixed(1) + 's');
  // Horizontal bars, slowest first (the slowest in coral). rows = [[label, ms], ...]; parts under 0.05s are left out.
  function perfBars(rows) {
    const shown = rows.filter((r) => r[1] >= 50).sort((a, b) => b[1] - a[1]);
    const max = Math.max.apply(null, shown.map((r) => r[1]).concat(1));
    return '<ul class="perf-bars">' + shown.map((r, i) => '<li class="perf-row' + (i === 0 ? ' slowest' : '') + '"><span>' + esc(r[0]) + '</span>' +
      '<span class="perf-track" aria-hidden="true"><span class="perf-fill" style="display:block;width:' + (r[1] / max * 100).toFixed(1) + '%"></span></span>' +
      '<span class="perf-s">' + secs(r[1]) + '</span></li>').join('') + '</ul>';
  }
  // One admin open or refresh: the browser's own start-up, each part on the server, Google's start-up and the trip
  // there and back (the call's time minus the server's), and drawing the screen.
  function loadRows(t) {
    const rows = [];
    if (t.pageMs) rows.push(['Loading the admin page', t.pageMs]);
    if (t.timing) {
      t.timing.parts.forEach((p) => rows.push([p[0], p[1]]));
      rows.push(['Google start-up and network', Math.max(0, t.ms - t.timing.total)]);
    } else rows.push(['Google (the breakdown needs the newest Code.gs)', t.ms]);
    if (t.drawMs) rows.push(['Drawing the screen', t.drawMs]);
    return rows;
  }
  const loadTotal = (t) => loadRows(t).reduce((n, r) => n + r[1], 0);
  function renderPerformance() {
    const box = $('#perf-box');
    if (!box) return;
    const at = (d) => new Date(d).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const f = loadTimes.first, l = loadTimes.latest;
    let html = '<h3 class="rv-h" style="margin-top:0">Opening the admin</h3>';
    html += f
      ? '<p class="perf-total">' + secs(loadTotal(f)) + '</p><p class="hint" style="margin:0">This visit, opened ' + esc(at(f.at)) +
          (f.timing ? ' · ' + f.timing.orders + ' orders and ' + f.timing.messages + ' messages in the Sheet' : '') + '</p>' + perfBars(loadRows(f))
      : '<p class="muted">Still opening…</p>';
    if (l) html += '<p style="margin:14px 0 0"><strong>Latest refresh: ' + secs(loadTotal(l)) + '</strong> <span class="hint" style="margin:0">' + esc(at(l.at)) +
      '. The admin fetches new orders and messages every 2 minutes and when you come back to it.</span></p>' + perfBars(loadRows(l));
    const p = perfInfo;
    if (!p) html += '<p class="muted" style="margin-top:18px">Loading the payment check…</p>';
    else if (p.error) {
      html += '<p class="hint" style="margin-top:18px">' + (/adminPerformance|reading 'apply'|not a function/.test(p.error)
        ? 'The payment check and Google’s daily time show here once the newest Code.gs is in the Sheet.'
        : 'Couldn’t get the payment check numbers: ' + esc(p.error)) + '</p>';
    } else {
      const lc = p.lastCheck;
      html += '<h3 class="rv-h">Payment check</h3>';
      html += lc && lc.ms
        ? '<p class="perf-total">' + secs(lc.ms) + '</p><p class="hint" style="margin:0">The last check, ' + esc(at(lc.at)) + '. It runs every ' + p.payEvery + ' minutes from 7 AM to 10 PM and once an hour overnight.</p>' +
          (lc.steps ? perfBars([['Reading the Sheet', lc.steps.sheet], ['QuickBooks invoices', lc.steps.quickbooks], ['Square class payments', lc.steps.square], ['Reminders and emails', lc.steps.reminders]]) : '')
        : '<p class="muted">No timed check yet. Payments → Check now runs one.</p>';
      const rt = p.runtime, mins = (ms) => Math.round(ms / 60000);
      const meter = (ms) => '<div class="perf-meter" role="img" aria-label="' + mins(ms) + ' of ' + rt.limitMin + ' minutes">' +
        '<span class="perf-fill' + (mins(ms) >= rt.warnMin ? ' warn' : '') + '" style="display:block;width:' + Math.min(100, ms / 60000 / rt.limitMin * 100).toFixed(1) + '%"></span>' +
        '<span class="perf-mark" style="left:' + (rt.warnMin / rt.limitMin * 100) + '%"></span></div>';
      html += '<h3 class="rv-h">Google’s free daily time</h3>' +
        '<p>Google gives a free account about ' + rt.limitMin + ' minutes a day for scheduled jobs like the payment check. The health check warns you at ' + rt.warnMin + ' minutes (the line).</p>' +
        '<p style="margin:10px 0 0"><strong>Yesterday: ' + mins(rt.yesterday) + ' min</strong></p>' + meter(rt.yesterday) +
        '<p style="margin:10px 0 0"><strong>Today so far: ' + mins(rt.today) + ' min</strong></p>' + meter(rt.today);
    }
    html += '<div class="row-gap" style="gap:8px;margin-top:16px"><button type="button" class="btn ghost small" data-perf="refresh">Measure again</button></div>';
    box.innerHTML = html;
  }

  /* ---------- Payments: QuickBooks (cookie invoices) and Square (class checkout) ---------- */
  let payInfo = null;       // from adminPayments; loaded the first time the tab opens (it calls QuickBooks and Square)
  function sectionPayments() {
    return card('payments', 'Payments', 'Approving a cookie order creates its invoice in <strong>QuickBooks</strong>; the confirmation email has its Pay button. Class bookings pay at checkout through <strong>Square</strong>. Every 15 minutes from 7 AM to 10 PM (hourly overnight) the site checks both and marks orders <strong>Paid</strong>; <strong>Check now</strong> checks right away.',
      '<div id="pay-box"><p class="muted">Loading…</p></div>');
  }
  function loadPayments() {
    $('#pay-box').innerHTML = '<p class="muted">Checking QuickBooks and Square…</p>';
    return server('adminPayments').then((d) => { payInfo = d; renderPayments(); }).catch((err) => {
      $('#pay-box').innerHTML = '<p class="err">Couldn’t check payments: ' + esc(err && err.message ? err.message : err) + '</p><button type="button" class="btn ghost small" data-pay="refresh">Try again</button>';
    });
  }
  function renderPayments() {
    const p = payInfo;
    const when = (iso) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const env = (e) => '<span class="status-badge" style="' + (e === 'production' ? 'background:#DDEFE3;color:#1E5A35' : 'background:#FDF0D5;color:#7A4B00') + '">' + (e === 'production' ? 'Live' : 'Sandbox (test money)') + '</span>';
    const qb = p.qb;
    const qbBody = !qb.keys
      ? '<p class="muted">Not set up yet: add <code>QBO_CLIENT_ID</code> and <code>QBO_CLIENT_SECRET</code> in Apps Script → Project Settings → Script Properties.</p>'
      : qb.connected
        ? '<p>Connected to <strong>' + esc(qb.company || 'your company') + '</strong>.</p>' +
          (qb.items ? '<p class="hint">Invoice items are ready: Custom Cookies, Artisan Cookies, Drop-off Fee, Promo Discount, Gift Card Credit, Custom Order (taxed) and Custom Order (no tax).</p>' : '<p class="hint">Invoice items aren’t set up yet.</p>') +
          '<div class="row-gap" style="gap:8px;margin-top:10px"><button type="button" class="btn ghost small" data-pay="items">' + (qb.items ? 'Re-check invoice items' : 'Set up invoice items') + '</button>' +
          '<button type="button" class="btn ghost small" data-pay="disconnect">Disconnect</button></div>'
        : '<p class="muted">' + (qb.error ? 'Not connected (' + esc(qb.error) + ').' : 'Not connected yet.') + '</p>' +
          '<div class="row-gap" style="gap:8px;margin-top:10px"><button type="button" class="btn small" data-pay="connect">Connect QuickBooks</button></div>' +
          (qb.idHint ? '<p class="hint">Client ID in use: <code>' + esc(qb.idHint) + '</code>, secret ' + qb.secretLength + ' characters. These should match the ' + (qb.env === 'production' ? 'Production' : 'Development') + ' keys on the Intuit app’s Keys &amp; credentials page.</p>' : '') +
          '<p class="hint">Opens Intuit’s sign-in in a new tab. Pick the company, approve, then come back and click Refresh. If Intuit says the redirect URI is wrong, add this one in the Intuit app’s Keys &amp; credentials: <code style="word-break:break-all">' + esc(p.callbackUrl) + '</code></p>';
    const sq = p.square;
    const sqBody = !sq.ready
      ? '<p class="muted">Not set up yet: add <code>SQUARE_ACCESS_TOKEN</code> and <code>SQUARE_LOCATION_ID</code> in Script Properties. Until then, class bookings are confirmed right away and you collect payment yourself.</p>'
      : sq.error
        ? '<p class="err">Square didn’t accept the keys: ' + esc(sq.error) + '</p>'
        : '<p>Connected' + (sq.location ? ' to <strong>' + esc(sq.location) + '</strong>' : '') + '. Class bookings go to Square checkout and hold the spot for ' + (Number(cfg.classHoldMinutes) || 30) + ' minutes.</p>';
    const lc = p.lastCheck;
    const last = lc
      ? 'Last check ' + when(lc.at) + ': ' + [lc.invoicesPaid.length ? lc.invoicesPaid.length + ' invoice' + (lc.invoicesPaid.length > 1 ? 's' : '') + ' paid' : '',
          lc.classesPaid.length ? lc.classesPaid.length + ' class booking' + (lc.classesPaid.length > 1 ? 's' : '') + ' paid' : '',
          lc.expired.length ? lc.expired.length + ' expired' : '',
          lc.completed && lc.completed.length ? lc.completed.length + ' past order' + (lc.completed.length > 1 ? 's' : '') + ' marked Completed' : ''].filter(Boolean).join(', ').replace(/^$/, 'nothing new') + '.' +
        // How long it took is on the Performance tab.
        (lc.ms ? ' <a class="link-btn" href="#performance" target="_self" style="padding:0">How long it took</a>' : '') +
        (lc.errors.length ? ' <span class="err">' + esc(lc.errors.join(' · ')) + '</span>' : '')
      : 'No check has run yet.';
    $('#pay-box').innerHTML =
      ((p.setupMissing && p.setupMissing.length) || p.setupNeeded ? '<p class="err" style="margin-bottom:14px"><strong>The Sheet needs updating:</strong> some tabs or columns from a recent update are missing, so parts of payments can’t save. In the Apps Script editor, run <strong>setupSheet</strong> once (it only adds what’s missing).' +
        (p.setupMissing && p.setupMissing.length ? ' Missing: ' + esc(p.setupMissing.join(' · ')) + '.' : '') + '</p>' : '') +
      '<div class="fields">' +
        '<div class="field"><h3 class="rv-h" style="margin-top:0">QuickBooks ' + (qb.keys ? env(qb.env) : '') + '</h3>' + qbBody + '</div>' +
        '<div class="field"><h3 class="rv-h" style="margin-top:0">Square ' + (sq.ready ? env(sq.env) : '') + '</h3>' + sqBody + '</div>' +
      '</div>' +
      '<h3 class="rv-h">Daily health check</h3>' +
      '<p>' + (p.healthTrigger ? 'Runs every morning at 7: QuickBooks, Square, the payment check, emails and Google’s daily limits. It emails you only when something needs fixing.' : '<span class="err">Not scheduled yet. Click Run health check now to schedule it.</span>') + ' ' +
        (health ? 'Last check ' + esc(healthWhen(health.at)) + ': ' + (health.problems.length ? '<span class="err">' + health.problems.length + ' to fix (see the red box at the top).</span>' : 'all good.') : 'It hasn’t run yet.') + '</p>' +
      '<div class="row-gap" style="gap:8px;margin-top:10px"><button type="button" class="btn ghost small" data-pay="health">Run health check now</button></div>' +
      '<h3 class="rv-h">Payment check</h3>' +
      '<p>' + (p.trigger ? 'Runs every 15 minutes from 7 AM to 10 PM, and once an hour overnight.' : '<span class="err">Not scheduled. Click Check now to schedule it.</span>') + ' ' + last + '</p>' +
      '<div class="row-gap" style="gap:8px;margin-top:10px"><button type="button" class="btn ghost small" data-pay="check">Check now</button><button type="button" class="btn ghost small" data-pay="refresh">Refresh</button></div>';
  }
  async function onPayClick(b) {
    const act = b.dataset.pay;
    if (busy) return;
    if (act === 'refresh') { loadPayments(); return; }
    if (act === 'connect') {
      // Open the tab now (pop-up blockers allow it during the click), then point it at Intuit.
      const w = window.open('', '_blank');
      server('adminQbConnectUrl').then((url) => { if (w) w.location.href = url; else window.open(url, '_blank'); })
        .catch((err) => { if (w) w.close(); failed(err); });
      return;
    }
    if (act === 'health') {
      if (busy) return;
      busy = true;
      const label = b.textContent;
      b.classList.add('is-busy'); b.disabled = true;
      server('adminRunHealthCheck').then((r) => {
        busy = false; b.classList.remove('is-busy'); b.disabled = false; b.textContent = label;
        health = r;
        renderHealth();
        toast(r.problems.length ? r.problems.length + ' thing' + (r.problems.length === 1 ? '' : 's') + ' to fix: see the red box at the top.' : 'All good: everything is working.', r.problems.length ? 6000 : 3200);
        if (payInfo) loadPayments();
      }).catch((err) => { busy = false; b.classList.remove('is-busy'); b.disabled = false; failed(err); });
      return;
    }
    if (act === 'disconnect' && !(await ask({ title: 'Disconnect QuickBooks?', text: 'Approved orders won’t get QuickBooks invoices until you connect again.', yes: 'Disconnect', no: 'Stay connected', danger: true }))) return;
    const fn = { items: 'adminQbSetupItems', disconnect: 'adminQbDisconnect', check: 'adminCheckPaymentsNow' }[act];
    if (!fn) return;
    busy = true;
    b.textContent = 'Working…';
    server(fn).then((r) => {
      busy = false;
      if (act === 'check') {
        if (!r.ok) toast(r.error);
        else toast('Checked: ' + (r.invoicesPaid.length + r.classesPaid.length) + ' newly paid, ' + r.expired.length + ' expired' + (r.completed && r.completed.length ? ', ' + r.completed.length + ' completed' : '') + (r.errors.length ? '. Problems: ' + r.errors.join(' · ') : ''), r.errors.length ? 8000 : 3600);
        refreshOrders().catch((err) => toast('Checked, but the orders list didn’t reload (' + (err && err.message ? err.message : err) + '). Click Refresh on the Dashboard.', 8000));
      }
      if (act === 'items') toast('Invoice items are ready in QuickBooks');
      return loadPayments();
    }).catch(failed);
  }

  /* ---------- Promo & gift codes (saved right away, not with the other settings) ---------- */
  let editingCode = null;   // original code name while editing
  function renderCodes() {
    $('#codes-body').innerHTML = codes.length ? codes.map((c) =>
      '<tr' + (c.active ? '' : ' style="opacity:.6"') + '>' +
        '<td class="nowrap"><strong>' + esc(c.code) + '</strong>' + (c.note ? '<br><span class="muted" style="font-size:12px">' + esc(c.note) + '</span>' : '') + '</td>' +
        '<td>' + esc(c.type) + '</td>' +
        '<td class="nowrap">' + (c.type === 'Gift card' ? money(c.balance) + ' left<br><span class="muted" style="font-size:12px">of ' + money(c.amount) + '</span>' : c.amount + '% off') + '</td>' +
        '<td>' + c.uses + (c.maxUses ? ' of ' + c.maxUses : '') + '</td>' +
        '<td class="nowrap">' + (c.expires ? esc(SN.prettyDate(c.expires, { month: 'short', day: 'numeric', year: 'numeric' })) : '—') + '</td>' +
        '<td><button type="button" class="switch" role="switch" aria-checked="' + c.active + '" data-code-act="toggle" data-code="' + esc(c.code) + '" aria-label="' + esc(c.code) + ' active"><span class="track" aria-hidden="true"></span>' + (c.active ? 'On' : 'Off') + '</button></td>' +
        '<td class="nowrap"><button type="button" class="btn ghost small" data-code-act="edit" data-code="' + esc(c.code) + '">Edit</button> ' +
          '<button type="button" class="icon-del" data-code-act="delete" data-code="' + esc(c.code) + '" aria-label="Delete ' + esc(c.code) + '">' + SN_ICONS.trash + '</button></td>' +
      '</tr>').join('') : '<tr class="empty-row"><td colspan="7">No codes yet. Add one below.</td></tr>';
  }
  function codeFormType() {
    const gift = $('#cf-type').value === 'Gift card';
    $('#cf-amount-label').textContent = gift ? 'Gift card amount' : 'Percent off';
    $('#cf-amount-pre').hidden = !gift;
    $('#cf-amount-post').hidden = gift;
    $('#cf-balance-wrap').hidden = !(gift && editingCode);
  }
  function fillCodeForm(c) {
    editingCode = c ? c.code : null;
    $('#code-form-h').textContent = c ? 'Edit ' + c.code : 'Add a code';
    $('#cf-type').value = c ? c.type : 'Percent off';
    $('#cf-code').value = c ? c.code : '';
    $('#cf-amount').value = c ? c.amount : '';
    $('#cf-balance').value = c ? c.balance : '';
    $('#cf-expires').value = c ? c.expires : '';
    $('#cf-max').value = c && c.maxUses ? c.maxUses : '';
    $('#cf-note').value = c ? c.note : '';
    $('#cf-cancel').hidden = !c;
    $('#cf-err').hidden = true;
    codeFormType();
  }
  function saveCode(c, original) {
    if (busy) return Promise.resolve();
    busy = true;
    return server('adminSaveCode', c, original || '').then((r) => {
      busy = false;
      if (!r.ok) { $('#cf-err').textContent = r.error; $('#cf-err').hidden = false; toast(r.error); return; }
      codes = r.codes;
      renderCodes();
      return true;
    }).catch(failed);
  }
  async function onCodeClick(b) {
    const c = codes.find((x) => x.code === b.dataset.code);
    if (!c) return;
    if (b.dataset.codeAct === 'edit') { fillCodeForm(c); $('#code-form-h').scrollIntoView({ block: 'start' }); $('#cf-amount').focus(); }
    if (b.dataset.codeAct === 'toggle') saveCode(Object.assign({}, c, { active: !c.active }), c.code).then((ok) => { if (ok) toast(c.code + (c.active ? ' turned off' : ' turned on')); });
    if (b.dataset.codeAct === 'delete') {
      if (!(await ask({
        title: 'Delete ' + c.code + '?', danger: true, yes: 'Delete', no: 'Keep it',
        text: c.type === 'Gift card' && c.balance > 0 ? 'It still has ' + money(c.balance) + ' on it. To stop it working for now, turn it off instead.' : 'Customers won’t be able to use it anymore.'
      }))) return;
      server('adminDeleteCode', c.code).then((r) => { codes = r.codes; renderCodes(); if (editingCode === c.code) fillCodeForm(null); toast(c.code + ' deleted'); }).catch(failed);
    }
  }
  function onCodeSubmit(e) {
    e.preventDefault();
    const c = {
      code: $('#cf-code').value.trim().toUpperCase(), type: $('#cf-type').value, amount: $('#cf-amount').value,
      balance: $('#cf-balance').value, expires: $('#cf-expires').value, maxUses: $('#cf-max').value, note: $('#cf-note').value.trim(),
      active: editingCode ? (codes.find((x) => x.code === editingCode) || {}).active !== false : true
    };
    $('#cf-save').textContent = 'Saving…';
    saveCode(c, editingCode).then((ok) => {
      $('#cf-save').textContent = 'Save code';
      if (ok) { toast(c.code + ' saved'); fillCodeForm(null); }
    });
  }
  // A gift card code that's hard to guess, e.g. GIFT-7K3Q-M9XD
  function makeCode() {
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const part = () => Array.from({ length: 4 }, () => abc[Math.floor(Math.random() * abc.length)]).join('');
    return ($('#cf-type').value === 'Gift card' ? 'GIFT-' : 'PROMO-') + part() + '-' + part();
  }

  /* ---------- Flavors, blocked dates, zones, FAQ ---------- */
  function renderFlavors() {
    $('#flavor-list').innerHTML = cfg.flavors.map((f, i) =>
      '<div class="flavor-row" style="flex-wrap:wrap">' +
        '<div style="flex:1 1 200px;min-width:0"><label class="sr-only" for="fn-' + i + '">Flavor name</label>' +
          '<input class="input" id="fn-' + i + '" type="text" data-list="flavors" data-i="' + i + '" data-key="name" value="' + esc(f.name) + '" style="max-width:320px' + (f.on ? '' : ';color:var(--muted)') + '">' +
          (f.special ? ' <span class="badge" style="margin-left:6px">SPECIAL</span>' : '') +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:4px">' +
          '<button type="button" class="link-btn" data-act="special" data-i="' + i + '" style="padding:10px">' + (f.special ? 'Unmark special' : 'Make special') + '</button>' +
          '<button type="button" class="switch" role="switch" aria-checked="' + !!f.on + '" data-act="toggle-flavor" data-i="' + i + '" aria-label="Show ' + esc(f.name) + ' on the menu"><span class="track" aria-hidden="true"></span>' + (f.on ? 'Showing' : 'Hidden') + '</button>' +
          '<button type="button" class="icon-del" data-act="del-flavor" data-i="' + i + '" aria-label="Delete ' + esc(f.name) + '">' + SN_ICONS.trash + '</button>' +
        '</div>' +
      '</div>').join('') || '<p class="hint" style="padding:14px 0">No flavors yet. Add one below.</p>';
  }
  // Blocked ranges you set, plus (read-only) weeks that filled up from approved orders.
  function renderBlocked() {
    const fmt = (d) => SN.prettyDate(d, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    const mine = (cfg.blockedRanges || []).slice().sort((a, b) => (a.start < b.start ? -1 : 1));
    const c = caps();
    const thisWeek = SN.mondayOf(SN.isoDate(new Date()));
    const full = Object.keys(weekCounts).filter((w) => w >= thisWeek).sort().map((w) => ({
      w, kinds: ['custom', 'artisan'].filter((k) => c[k] && weekCounts[w][k].approved >= c[k])
    })).filter((x) => x.kinds.length);
    $('#blocked').innerHTML = (mine.map((r, i) =>
      '<div class="row-gap" style="gap:8px;align-items:center"><span class="chip">' + esc(fmt(r.start)) + (r.end && r.end !== r.start ? ' – ' + esc(fmt(r.end)) : '') +
        (r.note ? ' · ' + esc(r.note) : '') +
        '<button type="button" data-act="del-block" data-i="' + i + '" aria-label="Unblock ' + esc(r.start) + '">' + SN_ICONS.close + '</button></span></div>').join('') +
      full.map((x) => {
        const sun = new Date(x.w + 'T12:00'); sun.setDate(sun.getDate() + 6);
        return '<div class="row-gap" style="gap:8px;align-items:center"><span class="chip" style="background:#FBEDEA">' + esc(fmt(x.w)) + ' – ' + esc(fmt(SN.isoDate(sun))) +
          ' · Full: ' + x.kinds.join(' and ') + ' (automatic)</span></div>';
      }).join('')) || '<span class="hint">No blocked dates.</span>';
  }
  function renderZones() {
    $('#zones-body').innerHTML = cfg.zones.map((z, i) =>
      '<tr>' +
        '<td><label class="sr-only" for="zz-' + i + '">ZIP</label><input class="input" id="zz-' + i + '" type="text" inputmode="numeric" maxlength="5" style="max-width:110px" data-list="zones" data-i="' + i + '" data-key="zip" value="' + esc(z.zip) + '"></td>' +
        '<td><label class="sr-only" for="za-' + i + '">Area name</label><input class="input" id="za-' + i + '" type="text" data-list="zones" data-i="' + i + '" data-key="area" value="' + esc(z.area) + '"></td>' +
        '<td><div class="input-wrap" style="max-width:130px"><span>$</span><label class="sr-only" for="zf-' + i + '">Fee</label><input id="zf-' + i + '" type="number" min="0" step="1" data-list="zones" data-i="' + i + '" data-key="fee" data-type="num" value="' + z.fee + '"></div></td>' +
        '<td><button type="button" class="icon-del" data-act="del-zone" data-i="' + i + '" aria-label="Delete ZIP ' + esc(z.zip) + '">' + SN_ICONS.trash + '</button></td>' +
      '</tr>').join('') || '<tr class="empty-row"><td colspan="4">No drop-off zones. Customers will only see pickup.</td></tr>';
  }
  const UP = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg>';
  const DOWN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
  // Up / down / delete buttons for a reorderable list item.
  function moveButtons(list, i, n, label) {
    return '<span class="row-gap" style="gap:6px">' +
      '<button type="button" class="mini-btn" data-act="up" data-list="' + list + '" data-i="' + i + '" aria-label="Move ' + label + ' up"' + (i === 0 ? ' disabled' : '') + '>' + UP + '</button>' +
      '<button type="button" class="mini-btn" data-act="down" data-list="' + list + '" data-i="' + i + '" aria-label="Move ' + label + ' down"' + (i === n - 1 ? ' disabled' : '') + '>' + DOWN + '</button>' +
      '<button type="button" class="icon-del" data-act="del-item" data-list="' + list + '" data-i="' + i + '" aria-label="Delete ' + label + '">' + SN_ICONS.trash + '</button></span>';
  }
  function renderFaqs() {
    const n = cfg.faqs.length;
    $('#faq-editor').innerHTML = n ? cfg.faqs.map((f, i) =>
      '<div class="faq-edit"><div class="faq-edit-top"><span class="num">Question ' + (i + 1) + '</span>' + moveButtons('faqs', i, n, 'question ' + (i + 1)) + '</div>' +
        '<label class="sr-only" for="fq-' + i + '">Question ' + (i + 1) + '</label>' +
        '<textarea class="input one-line" rows="1" id="fq-' + i + '" placeholder="Question" data-list="faqs" data-i="' + i + '" data-key="q" style="font-weight:600">' + esc(f.q) + '</textarea>' +
        '<label class="sr-only" for="fa-' + i + '">Answer ' + (i + 1) + '</label>' +
        '<textarea class="input" id="fa-' + i + '" rows="3" placeholder="Answer" data-list="faqs" data-i="' + i + '" data-key="a">' + esc(f.a) + '</textarea>' +
      '</div>').join('') : '<p class="hint">No questions yet. Add one below.</p>';
  }

  /* ---------- Events and gallery ---------- */
  // Past classes, worked out the same way as the Events & Parties page: when no class is coming up, the most recent
  // past one shows there as a "Coming soon" card; any other past class is hidden.
  function pastClassNote(ev) {
    const today = SN.isoDate(new Date());
    const isClass = (e) => e.show !== false && e.button === 'Add to bag';
    const isPast = (e) => isClass(e) && e.date && e.date < today;
    if (!isPast(ev)) return '';
    const latest = cfg.events.some((e) => isClass(e) && !isPast(e)) ? null : cfg.events.filter(isPast).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
    return '<p class="ev-past-note">' + (ev === latest
      ? 'This class’s date has passed, so the website shows a <strong>Coming soon</strong> card here until the next class is added. Change the date (and details) here, or add a new class. The card’s wording is under Website pages.'
      : 'This class’s date has passed, so it’s hidden on the website.') + '</p>';
  }
  // The card shows up to 3 lines; everything else belongs in the full description, under "See details".
  const CARD_LINE_MAX = 100;
  function cardLineHint(ev) {
    const n = String(ev.summary || '').length;
    if (n) return n + ' of ' + CARD_LINE_MAX + ' characters. Put everything else in Full description (customers see it under "See details").';
    return String(ev.desc || '').length > CARD_LINE_MAX
      ? 'Blank, so the card shows the first 3 lines of the full description, cut off with “…”. A short line (up to ' + CARD_LINE_MAX + ' characters) looks tidier.'
      : 'Up to ' + CARD_LINE_MAX + ' characters. Leave blank to show the full description on the card.';
  }
  // Under "Max attendees" / "How many you can make": how many are booked or ordered so far.
  function maxHint(ev) {
    const kit = ev.button === 'Pre-order', n = ev.booked || 0;
    if ((ev.button === 'Add to bag' || kit) && ev.max !== '' && ev.max != null) return n + (kit ? ' ordered, ' : ' booked, ') + Math.max(0, ev.max - n) + (kit ? ' left' : ' spots left');
    return n ? n + (kit ? ' ordered' : ' booked') : '';
  }
  // Under "Pre-orders close" / "Sign-ups close": the last day customers can order or sign up.
  function cutoffHint(ev) {
    const by = SN.preorderBy(ev), kit = ev.button === 'Pre-order';
    if (!by) return 'Set the ' + (kit ? 'pickup' : 'class') + ' date to see the last day to ' + (kit ? 'order' : 'sign up') + '.';
    return 'Last day to ' + (kit ? 'order' : 'sign up') + ': ' + SN.prettyDate(by, { weekday: 'short', month: 'short', day: 'numeric' }) + '. Leave 0 to take ' + (kit ? 'orders until the pickup date' : 'sign-ups until the day of the class') + '. Phone orders can still add late ones.';
  }
  function renderEvents() {
    const n = cfg.events.length;
    $('#events-editor').innerHTML = n ? cfg.events.map((ev, i) => {
      const id = (k) => 'ev-' + k + '-' + i;
      const attrs = (k) => 'data-list="events" data-i="' + i + '" data-key="' + k + '"';
      return '<div class="faq-edit"' + (ev.show === false ? ' style="opacity:.7"' : '') + '>' +
        '<div class="faq-edit-top"><span class="num">Event ' + (i + 1) + '</span><span class="row-gap" style="gap:6px">' +
          '<button type="button" class="switch" role="switch" aria-checked="' + (ev.show !== false) + '" data-act="toggle-show" data-list="events" data-i="' + i + '" aria-label="Show event ' + (i + 1) + ' on the page"><span class="track" aria-hidden="true"></span>' + (ev.show !== false ? 'Showing' : 'Hidden') + '</button>' +
          moveButtons('events', i, n, 'event ' + (i + 1)) + '</span></div>' +
        '<div data-past-note="' + i + '">' + pastClassNote(ev) + '</div>' +
        field(id('title'), 'Title', '<textarea class="input one-line" rows="1" id="' + id('title') + '" ' + attrs('title') + ' style="font-weight:600">' + esc(ev.title) + '</textarea>') +
        '<div class="grid-2">' +
          field(id('date'), ev.button === 'Pre-order' ? 'Pickup date' : 'Date', '<input class="input" id="' + id('date') + '" type="date" ' + attrs('date') + ' value="' + esc(ev.date) + '">') +
          field(id('venue'), 'Location name', '<textarea class="input one-line" rows="1" id="' + id('venue') + '" ' + attrs('venue') + ' placeholder="e.g. Khepri Kitchen & Coffee">' + esc(ev.venue) + '</textarea>') +
          field(id('start'), 'Start time', '<input class="input" id="' + id('start') + '" type="text" ' + attrs('start') + ' value="' + esc(ev.start) + '" placeholder="e.g. 2:00 PM">') +
          field(id('end'), 'End time', '<input class="input" id="' + id('end') + '" type="text" ' + attrs('end') + ' value="' + esc(ev.end) + '" placeholder="e.g. 4:00 PM">') +
          field(id('price'), ev.button === 'Pre-order' ? 'Price each' : 'Price per person', '<div class="input-wrap"><span>$</span><input id="' + id('price') + '" type="number" min="0" step="1" ' + attrs('price') + ' value="' + esc(ev.price) + '"></div>') +
          field(id('max'), ev.button === 'Pre-order' ? 'How many you can make' : 'Max attendees', '<input class="input" id="' + id('max') + '" type="number" min="1" ' + attrs('max') + ' value="' + esc(ev.max) + '" placeholder="No limit">',
            maxHint(ev)) +
          (ev.button === 'Pre-order' || ev.button === 'Add to bag' ? field(id('cutoff'), ev.button === 'Pre-order' ? 'Pre-orders close' : 'Sign-ups close', '<div class="input-wrap"><input id="' + id('cutoff') + '" type="number" min="0" step="1" ' + attrs('cutoff') + ' value="' + esc(ev.cutoff) + '" placeholder="0"><span>days before</span></div>',
            '<span data-cutoff-hint="' + i + '">' + cutoffHint(ev) + '</span>') : '') +
        '</div>' +
        field(id('address'), 'Address', '<textarea class="input one-line" rows="1" id="' + id('address') + '" ' + attrs('address') + ' placeholder="e.g. 106 S. Emerson St., Mount Prospect, IL">' + esc(ev.address) + '</textarea>', 'Customers tap it for directions in their maps app.') +
        field(id('when'), 'Small text above the title (optional)', '<textarea class="input one-line" rows="1" id="' + id('when') + '" ' + attrs('when') + ' placeholder="e.g. Holiday special">' + esc(ev.when) + '</textarea>', 'Leave blank to show the date and time there instead.') +
        field(id('summary'), 'Short line on the card', '<textarea class="input one-line" rows="1" maxlength="' + CARD_LINE_MAX + '" id="' + id('summary') + '" ' + attrs('summary') + ' placeholder="e.g. Decorate 6 fall cookies to take home. All supplies included.">' + esc(ev.summary) + '</textarea>',
          '<span data-card-line="' + i + '">' + cardLineHint(ev) + '</span>') +
        field(id('desc'), 'Full description', '<textarea class="input" id="' + id('desc') + '" rows="4" ' + attrs('desc') + '>' + esc(ev.desc) + '</textarea>', 'Shows when customers tap "See details".') +
        photoField(id('photo'), 'Photo', attrs('photo') + ' value="' + esc(ev.photo) + '"') +
        photoField(id('flyer'), 'Flyer (optional)', attrs('flyer') + ' value="' + esc(ev.flyer) + '"') +
        field(id('button'), 'Button', '<select class="input" id="' + id('button') + '" ' + attrs('button') + '>' +
          ['Add to bag', 'Pre-order', 'Order now', 'Message me', 'None'].map((b) => '<option' + (b === ev.button ? ' selected' : '') + '>' + b + '</option>').join('') + '</select>',
          ev.button === 'Add to bag' ? (Number(ev.price) > 0 ? 'A class: customers book and pay at checkout; no approval needed.' : 'Add a price so customers can book it.')
            : ev.button === 'Pre-order' ? (Number(ev.price) > 0 ? 'A kit or other item: customers pre-order and pay at checkout, then pick it up on the date. No approval or sales tax.' : 'Add a price so customers can pre-order it.')
            : 'Add to bag is for a class people book; Pre-order is for a kit or item people pay for ahead.') +
      '</div>';
    }).join('') : '<p class="hint">No events yet. Add one below.</p>';
    $$('#events-editor [data-key="photo"], #events-editor [data-key="flyer"]').forEach(thumb);
  }
  function renderGallery() {
    const n = cfg.gallery.length;
    $('#gallery-editor').innerHTML = n ? cfg.gallery.map((g, i) =>
      '<div class="flavor-row" style="flex-wrap:wrap;gap:10px' + (g.show === false ? ';opacity:.7' : '') + '">' +
        '<span class="photo-thumb" data-thumb-for="gp-' + i + '"></span>' +
        '<div style="flex:2 1 220px;min-width:0"><label class="sr-only" for="gp-' + i + '">Photo ' + (i + 1) + ' link</label><input class="input" id="gp-' + i + '" type="text" placeholder="Photo link" data-list="gallery" data-i="' + i + '" data-key="photo" value="' + esc(g.photo) + '"></div>' +
        '<div style="flex:1 1 160px;min-width:0"><label class="sr-only" for="gc-' + i + '">Photo ' + (i + 1) + ' caption</label><input class="input" id="gc-' + i + '" type="text" placeholder="What it shows, e.g. Baby shower (helps Google)" data-list="gallery" data-i="' + i + '" data-key="caption" value="' + esc(g.caption) + '"></div>' +
        '<div style="display:flex;align-items:center;gap:6px">' +
          '<button type="button" class="switch" role="switch" aria-checked="' + (g.show !== false) + '" data-act="toggle-show" data-list="gallery" data-i="' + i + '" aria-label="Show photo ' + (i + 1) + '"><span class="track" aria-hidden="true"></span>' + (g.show !== false ? 'Showing' : 'Hidden') + '</button>' +
          moveButtons('gallery', i, n, 'photo ' + (i + 1)) +
        '</div>' +
      '</div>').join('') : '<p class="hint" style="padding:14px 0">No photos yet. Add one below.</p>';
    $$('#gallery-editor [data-key="photo"]').forEach(thumb);
  }

  const HOME_LINKS = [['mini', 'Mini Artisan (Order)'], ['large', 'Large Artisan (Order)'], ['custom', 'Custom Cookies (Order)'], ['order', 'Order page'],
    ['events', 'Events & Parties'], ['contact', 'Contact page'], ['message', '"Message me" pop-up']];
  function renderHomeItems() {
    if (!Array.isArray(cfg.homeItems)) cfg.homeItems = [];
    const n = cfg.homeItems.length;
    $('#home-items-editor').innerHTML = n ? cfg.homeItems.map((h, i) =>
      '<div class="flavor-row" style="flex-wrap:wrap;gap:10px">' +
        '<span class="photo-thumb" data-thumb-for="hp-' + i + '"></span>' +
        '<div style="flex:1 1 170px;min-width:0"><label class="sr-only" for="hn-' + i + '">Item ' + (i + 1) + ' name</label><input class="input" id="hn-' + i + '" type="text" placeholder="Name" data-list="homeItems" data-i="' + i + '" data-key="name" value="' + esc(h.name) + '" style="font-weight:600"></div>' +
        '<div style="flex:2 1 260px;min-width:0"><label class="sr-only" for="hl-' + i + '">Item ' + (i + 1) + ' line</label><input class="input" id="hl-' + i + '" type="text" placeholder="' + (h.link === 'mini' || h.link === 'large' || h.link === 'custom' ? 'Blank = shows the price' : 'Short line') + '" data-list="homeItems" data-i="' + i + '" data-key="line" value="' + esc(h.line) + '"></div>' +
        '<div style="flex:2 1 260px;min-width:0"><label class="sr-only" for="hp-' + i + '">Item ' + (i + 1) + ' photo link</label><input class="input" id="hp-' + i + '" type="text" placeholder="Photo link (optional)" data-list="homeItems" data-i="' + i + '" data-key="photo" value="' + esc(h.photo) + '"></div>' +
        '<div style="flex:1 1 230px;min-width:0"><label class="sr-only" for="hg-' + i + '">Item ' + (i + 1) + ' goes to</label><select class="input" id="hg-' + i + '" data-list="homeItems" data-i="' + i + '" data-key="link">' +
          HOME_LINKS.map(([v, t]) => '<option value="' + v + '"' + ((h.link || 'order') === v ? ' selected' : '') + '>Goes to: ' + t + '</option>').join('') + '</select></div>' +
        moveButtons('homeItems', i, n, (h.name || 'item ' + (i + 1))) +
      '</div>').join('') : '<p class="hint" style="padding:14px 0">Nothing in the list. Add one below.</p>';
    $$('#home-items-editor [data-key="photo"]').forEach(thumb);
  }

  function renderHomeSlides() {
    if (!Array.isArray(cfg.homeSlides)) cfg.homeSlides = [];
    const n = cfg.homeSlides.length;
    $('#home-slides-editor').innerHTML = n ? cfg.homeSlides.map((h, i) =>
      '<div class="flavor-row" style="gap:10px">' +
        '<span class="photo-thumb" data-thumb-for="hs-' + i + '"></span>' +
        '<div style="flex:1;min-width:0"><label class="sr-only" for="hs-' + i + '">Slideshow photo ' + (i + 1) + ' link</label><input class="input" id="hs-' + i + '" type="text" placeholder="Photo link" data-list="homeSlides" data-i="' + i + '" data-key="photo" value="' + esc(h.photo) + '"></div>' +
        moveButtons('homeSlides', i, n, 'slideshow photo ' + (i + 1)) +
      '</div>').join('') : '<p class="hint" style="padding:14px 0">No slideshow photos yet.</p>';
    $$('#home-slides-editor [data-key="photo"]').forEach(thumb);
  }

  const RENDER_LIST = { faqs: () => renderFaqs(), events: () => renderEvents(), gallery: () => renderGallery(), homeItems: () => renderHomeItems(), homeSlides: () => renderHomeSlides() };

  async function onListClick(b) {
    const i = Number(b.dataset.i);
    const list = b.dataset.list;
    switch (b.dataset.act) {
      case 'special': cfg.flavors[i].special = !cfg.flavors[i].special; renderFlavors(); break;
      case 'toggle-flavor': cfg.flavors[i].on = !cfg.flavors[i].on; renderFlavors(); break;
      case 'del-flavor':
        if (!(await ask({ title: 'Delete ' + cfg.flavors[i].name + '?', text: 'To take it off the menu for now, use Hidden instead.', yes: 'Delete', no: 'Keep it', danger: true }))) return;
        cfg.flavors.splice(i, 1); renderFlavors(); break;
      case 'del-block': cfg.blockedRanges.splice(i, 1); renderBlocked(); break;
      case 'toggle-page': cfg[b.dataset.key] = cfg[b.dataset.key] === false; fillFields(); break;
      case 'toggle-maint': cfg.maintenanceMode = !cfg.maintenanceMode; fillFields(); break;
      case 'add-zone': cfg.zones.push({ zip: '', area: '', fee: 5 }); renderZones(); $('#zz-' + (cfg.zones.length - 1)).focus(); break;
      case 'del-zone': cfg.zones.splice(i, 1); renderZones(); break;
      case 'add-faq': cfg.faqs.push({ q: '', a: '' }); renderFaqs(); $('#fq-' + (cfg.faqs.length - 1)).focus(); break;
      case 'add-event':
        cfg.events.push({ id: 'e' + Date.now().toString(36), show: true, photo: '', when: '', title: '', date: '', start: '', end: '', venue: '', address: '', price: '', max: '', summary: '', desc: '', flyer: '', button: 'Add to bag' });
        renderEvents(); $('#ev-title-' + (cfg.events.length - 1)).focus(); break;
      case 'add-photo': cfg.gallery.push({ show: true, photo: '', caption: '' }); renderGallery(); $('#gp-' + (cfg.gallery.length - 1)).focus(); break;
      case 'add-home-slide': cfg.homeSlides.push({ photo: '' }); renderHomeSlides(); $('#hs-' + (cfg.homeSlides.length - 1)).focus(); break;
      case 'add-home-item': cfg.homeItems.push({ name: '', line: '', photo: '', link: 'events' }); renderHomeItems(); $('#hn-' + (cfg.homeItems.length - 1)).focus(); break;
      case 'toggle-show': cfg[list][i].show = cfg[list][i].show === false; RENDER_LIST[list](); break;
      case 'del-item': {
        const it = cfg[list][i];
        const filled = list === 'faqs' ? (it.q || it.a) : list === 'events' ? it.title : list === 'homeItems' ? it.name : it.photo;
        if (filled && !(await ask({ title: 'Delete this ' + ({ faqs: 'question', events: 'event', homeItems: 'list item' }[list] || 'photo') + '?', text: 'It comes off the website when you save.', yes: 'Delete', no: 'Keep it', danger: true }))) return;
        cfg[list].splice(i, 1); RENDER_LIST[list](); break;
      }
      case 'up': case 'down': {
        const j = b.dataset.act === 'up' ? i - 1 : i + 1;
        if (j < 0 || j >= cfg[list].length) return;
        cfg[list].splice(j, 0, cfg[list].splice(i, 1)[0]);
        RENDER_LIST[list]();
        const again = $('[data-act="' + b.dataset.act + '"][data-list="' + list + '"][data-i="' + j + '"]');
        if (again && !again.disabled) again.focus();
        break;
      }
      default: return;
    }
    markDirty();
  }

  /* ---------- Messages ---------- */
  // Replies being written on the Messages tab: { message id: text so far }. Kept here so a redraw doesn't lose them.
  const replyOpen = {};
  // How a reply or order message starts ("Hi Everleigh,"): typed into the box so Melissa can see and change it.
  const greeting = (name) => { const first = String(name || '').trim().split(/\s+/)[0]; return first ? 'Hi ' + first + ',\n\n' : ''; };
  function renderMessages() {
    const unread = messages.filter((m) => m.status === 'New').length;
    $('#messages-h').innerHTML = 'Messages' + (unread ? ' <span class="count-pill">' + unread + ' new</span>' : '');
    navCount('messages', unread ? unread + ' new' : '');
    $('#msg-list').innerHTML = messages.length ? messages.map((m) => {
      const when = m.createdAt ? new Date(m.createdAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
      return '<div class="msg' + (m.status === 'New' ? ' unread' : '') + '">' +
        '<div class="msg-top"><strong>' + esc(m.name || m.email) + ' <span class="muted" style="font-weight:400">· ' + esc(m.topic) + (m.orderNumber ? ' · ' + esc(m.orderNumber) : '') + '</span></strong>' +
          '<span class="muted" style="font-size:13px">' + esc(when) + (m.status === 'New' ? ' · <strong style="color:var(--coral-dark)">New</strong>' : ' · Replied') + '</span></div>' +
        '<div class="hint">' + esc(m.email) + (m.phone ? ' · ' + esc(m.phone) : '') + '</div>' +
        '<div class="msg-body">' + esc(m.message) + '</div>' +
        customerPhoto(m, 'Their photo') +
        (m.replies || []).map((r) => '<div class="msg-reply"><span class="hint">You replied · ' +
          esc(new Date(r.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })) +
          (/^Queued/.test(r.emailStatus || '') ? ' · sending from the shop’s email within 5 min' : '') + '</span><div>' + esc(r.text) + '</div></div>').join('') +
        (replyOpen[m.id] !== undefined
          ? '<div class="msg-write"><label class="sr-only" for="reply-' + m.id + '">Your reply to ' + esc(m.name || m.email) + '</label>' +
              '<textarea class="input" id="reply-' + m.id + '" rows="4" data-msg-draft="' + m.id + '" placeholder="Hi! Thanks for reaching out…">' + esc(replyOpen[m.id]) + '</textarea>' +
              '<p class="hint" style="margin:6px 0 0">Sent from the shop’s email to ' + esc(m.email) + ', with their message quoted underneath.</p>' +
              '<div class="row-gap" style="margin-top:8px;gap:8px;align-items:center">' +
                '<button type="button" class="btn small" data-msg="send" data-id="' + m.id + '">Send reply</button>' +
                '<button type="button" class="btn ghost small" data-msg="close" data-id="' + m.id + '">Cancel</button>' +
                '<a class="link-btn" style="font-size:13px" href="' + esc(gmailReply(m)) + '" target="_blank" rel="noopener" data-msg="reply" data-id="' + m.id + '">Open in Gmail instead</a>' +
              '</div></div>'
          : '<div class="row-gap" style="margin-top:6px;gap:8px">' +
              '<button type="button" class="btn small" data-msg="write" data-id="' + m.id + '">Reply</button>' +
              '<button type="button" class="btn ghost small" data-msg="toggle" data-id="' + m.id + '">' + (m.status === 'New' ? 'Mark replied' : 'Mark as new') + '</button>' +
              '<button type="button" class="icon-del" data-msg="delete" data-id="' + m.id + '" aria-label="Delete message from ' + esc(m.name || m.email) + '">' + SN_ICONS.trash + '</button>' +
            '</div>') +
        '</div>';
    }).join('') : '<p class="hint">No messages yet.</p>';
    loadPhotos($('#msg-list'));
  }
  function gmailReply(m) {
    const draft = (replyOpen[m.id] || '').trim();
    const when = m.createdAt ? new Date(m.createdAt).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
    const quoted = (m.message || '').split('\n').map((l) => '> ' + l).join('\n');
    const body = (draft ? draft + '\n\n' : '') + 'On ' + when + ', ' + (m.name || m.email) + ' wrote:\n' + quoted;
    const from = (cfg && (cfg.replyToEmail || cfg.ownerEmail)) || '';
    return 'https://mail.google.com/mail/?view=cm&fs=1' + (from ? '&authuser=' + encodeURIComponent(from) : '') +
      '&to=' + encodeURIComponent(m.email) + '&su=' + encodeURIComponent('Re: your question for Sweet Nothings by M') + '&body=' + encodeURIComponent(body);
  }
  async function onMessageClick(b) {
    const m = messages.find((x) => String(x.id) === b.dataset.id);
    if (!m) return;
    if (b.dataset.msg === 'write') {
      if (replyOpen[m.id] === undefined) replyOpen[m.id] = greeting(m.name);
      renderMessages();
      const box = $('#reply-' + m.id);
      if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }   // cursor after the greeting
      return;
    }
    if (b.dataset.msg === 'close') { delete replyOpen[m.id]; renderMessages(); return; }
    if (b.dataset.msg === 'send') {
      const text = (replyOpen[m.id] || '').trim();
      if (!text || text === greeting(m.name).trim()) { toast('Write your reply first.'); $('#reply-' + m.id).focus(); return; }
      if (busy) return;
      busy = true;
      b.textContent = 'Sending…';
      server('adminReplyMessage', m.id, text).then((r) => {
        busy = false;
        if (!r.ok) { toast(r.error, 7000); renderMessages(); return; }
        Object.assign(m, r.message);
        delete replyOpen[m.id];
        renderMessages();
        toast(/^Queued/.test(r.emailStatus) ? 'Reply saved. It goes out from the shop’s email within 15 minutes.' : 'Reply sent to ' + m.email);
      }).catch(failed);
      return;
    }
    // The admin runs in Google's sandboxed frame, where a plain mailto: link does nothing, so this opens Gmail's
    // compose window in a new tab with what she's typed so far and their message quoted.
    if (b.dataset.msg === 'reply') b.href = gmailReply(m);
    if (b.dataset.msg === 'reply' || b.dataset.msg === 'toggle') {
      const next = b.dataset.msg === 'reply' ? 'Replied' : (m.status === 'New' ? 'Replied' : 'New');
      if (m.status === next) return;
      m.status = next;
      setTimeout(renderMessages, b.dataset.msg === 'reply' ? 300 : 0);
      server('adminSetMessageStatus', m.id, next).catch(failed);
      return;
    }
    if (b.dataset.msg === 'delete') {
      if (!(await ask({ title: 'Delete this message?', text: 'It’s also removed from the Sheet. (The copy in your email inbox stays.)', yes: 'Delete', no: 'Keep it', danger: true }))) return;
      messages = messages.filter((x) => x !== m);
      renderMessages();
      server('adminDeleteMessage', m.id).catch(failed);
    }
  }

  /* ---------- Save, preview, discard ---------- */
  function cleaned(from) {
    const c = SN.clone(from || cfg);
    c.zones = (c.zones || []).filter((z) => /^\d{5}$/.test(z.zip));
    c.faqs = (c.faqs || []).filter((f) => (f.q || '').trim() || (f.a || '').trim());
    c.events = (c.events || []).filter((e) => (e.title || '').trim()).map((e) => { delete e.booked; delete e.spotsLeft; return e; });
    c.gallery = (c.gallery || []).filter((g) => (g.photo || '').trim());
    c.homeItems = (c.homeItems || []).filter((h) => (h.name || '').trim());
    c.homeSlides = (c.homeSlides || []).filter((h) => (h.photo || '').trim());
    delete c.weekCounts;   // booking counts come from orders, not settings
    delete c.codeVersion;  // which Code.gs is running isn't a setting (a saved preview would bring back an old one)
    delete c.codeVersion;
    delete c.images;
    return c;
  }
  // Same setting? Compared by value: the order of an item's details can differ between loads (Google doesn't keep it),
  // and a blank detail counts the same as a missing one.
  const sortedJson = (v) => JSON.stringify(v === undefined ? null : v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
    ? Object.keys(x).sort().reduce((o, key) => { if (x[key] != null) o[key] = x[key]; return o; }, {}) : x));
  const same = (a, b) => sortedJson(a) === sortedJson(b);
  // What changed in this tab since the settings were loaded or saved.
  const changedKeys = (c) => Object.keys(Object.assign({}, c, base)).filter((k) => !same(c[k], base[k]));
  // Plain names for settings, for "someone else changed …".
  const SETTING_NAMES = { flavors: 'artisan flavors', blockedRanges: 'blocked dates', zones: 'drop-off zones', faqs: 'the FAQ', events: 'Events & Parties',
    gallery: 'the gallery', homeItems: 'the home page list', homeSlides: 'the home page slideshow', pages: 'page photos', acceptingOrders: 'taking orders on/off',
    maintenanceMode: 'maintenance mode', showAbout: 'showing the About page', showEvents: 'showing Events & Parties', showGallery: 'showing the Gallery', showFaq: 'showing the FAQ' };
  function settingName(k) {
    if (SETTING_NAMES[k]) return SETTING_NAMES[k];
    const el = $('[data-path="' + k + '"]');
    const label = el && el.id && $('label[for="' + el.id + '"]');
    return label ? '“' + label.textContent.replace(/\s*\(.*$/, '').trim() + '”' : k.replace(/([A-Z])/g, ' $1').toLowerCase();
  }
  function fieldList(keys) {
    const n = keys.map(settingName);
    return n.length > 3 ? n.slice(0, 3).join(', ') + ' and ' + (n.length - 3) + ' more' : n.length > 1 ? n.slice(0, -1).join(', ') + ' and ' + n[n.length - 1] : n[0] || 'the settings';
  }
  async function save(force) {
    if (busy) return;
    const c = cleaned();
    if (cfg.maintenanceMode && !String(cfg.maintenancePassword || '').trim()) {
      location.hash = 'pages';
      toast('Maintenance mode needs a password, or no one (including you) could get into the site. Add one on the Website pages tab.', 7000);
      $('#maintenancePassword').focus();
      return;
    }
    const badZip = cfg.zones.find((z) => z.zip && !/^\d{5}$/.test(z.zip));
    if (badZip && !(await ask({ title: 'Check that ZIP code', text: 'ZIP “' + badZip.zip + '” isn’t 5 digits, so it won’t be saved. Save everything else anyway?', yes: 'Save anyway', no: 'Fix it first' }))) return;
    const keys = changedKeys(c);
    if (!keys.length) { clearDirty(); toast('Nothing to save: no changes.'); return; }
    const changes = {}, was = {};
    keys.forEach((k) => { changes[k] = c[k] === undefined ? null : c[k]; was[k] = base[k] === undefined ? null : base[k]; });
    busy = true;
    $$('[data-save]').forEach((b) => { b.textContent = 'Saving…'; b.classList.add('is-busy'); });
    server('adminSaveSettings', changes, was, !!force).then(async (r) => {
      busy = false;
      $$('[data-save]').forEach((b) => { b.textContent = 'Save changes'; b.classList.remove('is-busy'); });
      if (r.conflict) {
        if (!r.fields || !r.fields.length || !r.config) {
          if (await ask({ title: 'The settings changed', text: 'Someone else saved changes since you opened this page.',
            points: ['Save mine: your version replaces theirs.', 'Keep editing: nothing is saved. Reload the page to see their version (your unsaved edits would be lost).'],
            yes: 'Save mine', no: 'Keep editing' })) save(true);
          return;
        }
        const names = fieldList(r.fields);
        const pick = await ask({
          title: 'Someone else changed this too',
          text: 'Since you opened this page, someone else saved a different version of ' + names + '.',
          points: ['Save mine: your version of ' + names + ' is saved instead of theirs.', 'Use theirs: their version is kept; the rest of your changes are saved.', 'Keep editing: nothing is saved yet.'],
          yes: 'Save mine', alt: 'Use theirs', no: 'Keep editing'
        });
        if (pick === 'alt' && r.config) {
          // Take their version of those settings (and anything else they changed that this tab didn't), then save the rest.
          const theirs = cleaned(r.config), mine = cleaned();
          Object.keys(theirs).forEach((k) => {
            if ((r.fields || []).indexOf(k) !== -1 || same(mine[k], base[k])) { cfg[k] = SN.clone(r.config[k]); base[k] = theirs[k]; }
          });
          renderSettings();
          if (changedKeys(cleaned()).length) save(false);
          else { stamp = r.stamp; clearDirty(); toast('Kept their version. Nothing else to save.'); }
        } else if (pick === true) save(true);
        return;
      }
      const theirs = Object.keys(cleaned(r.config)).filter((k) => keys.indexOf(k) === -1 && !same(cleaned(r.config)[k], base[k]));
      cfg = r.config;
      base = cleaned(cfg);
      stamp = r.stamp;
      clearDirty();
      renderSettings();
      toast('Saved. The website shows your changes now.' + (theirs.length ? ' Changes someone else saved to ' + fieldList(theirs) + ' are kept too.' : ''), theirs.length ? 6000 : 3200);
    }).catch((err) => { busy = false; $$('[data-save]').forEach((b) => { b.textContent = 'Save changes'; b.classList.remove('is-busy'); }); failed(err); });
  }
  // Preview changes: save the unsaved edits to the Sheet's Draft tab, then open the website in preview mode.
  function preview() {
    if (!siteUrl) { toast('Set siteUrl on the Sheet\'s Settings tab first.'); return; }
    const w = window.open('', '_blank');   // open now (not after the server call) so the browser doesn't block it
    if (w) w.document.write('<p style="font-family:sans-serif;padding:24px">Opening a preview with your unsaved changes…</p>');
    server('adminSaveDraft', cleaned()).then(() => {
      const url = siteUrl + 'index.html?preview=1';
      if (w) w.location.href = url; else window.open(url, '_blank');
    }).catch((err) => { if (w) w.close(); failed(err); });
  }
  function discard() {
    const spots = {};
    (cfg.events || []).forEach((e) => { spots[e.id] = { booked: e.booked, spotsLeft: e.spotsLeft }; });
    changedKeys(cleaned()).forEach((k) => { if (base[k] === undefined) delete cfg[k]; else cfg[k] = SN.clone(base[k]); });
    (cfg.events || []).forEach((e) => { if (spots[e.id]) Object.assign(e, spots[e.id]); });   // class bookings aren't settings
    clearDirty();
    renderSettings();
    toast('Changes discarded');
    server('adminClearDraft').catch(() => { /* a leftover preview draft is cleared by the next Save */ });
  }

  // A text box grows to fit its text. Only boxes on screen can be measured, so this runs when a tab opens too.
  function grow(el) {
    if (!el.offsetParent) return;
    el.style.height = 'auto';
    el.style.height = (el.scrollHeight + 2) + 'px';
  }
  const growAll = () => $$('textarea').forEach(grow);
  function renderSettings() {
    fillFields();
    renderFlavors();
    renderBlocked();
    renderZones();
    renderFaqs();
    renderEvents();
    renderGallery();
    renderHomeItems();
    renderHomeSlides();
    renderBusyDays();
    growAll();
  }

  let growTimer = null;
  window.addEventListener('resize', () => { clearTimeout(growTimer); growTimer = setTimeout(growAll, 150); });
  function wire() {
    document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.classList && e.target.classList.contains('one-line')) e.preventDefault(); });
    document.addEventListener('input', (e) => {
      if (e.target.classList && e.target.classList.contains('one-line') && /[\r\n]/.test(e.target.value)) e.target.value = e.target.value.replace(/\s*[\r\n]+\s*/g, ' ');
      if (e.target.tagName === 'TEXTAREA') grow(e.target);
      if (po && e.target.closest('#review')) { onPhoneInput(e); return; }
      if (e.target.closest('#review')) { onReviewInput(e); return; }
      if (e.target.dataset.msgDraft) { replyOpen[e.target.dataset.msgDraft] = e.target.value; return; }
      onInput(e);
    });
    document.addEventListener('change', (e) => {
      if (e.target.matches('#orders-body [data-order], #orders-cards [data-order]')) onStatusChange(e);
    });
    document.addEventListener('toggle', (e) => {
      const k = e.target.getAttribute && e.target.getAttribute('data-dash-class');
      if (k) dashOpenClasses[k] = e.target.open;
    }, true);
    document.addEventListener('click', (e) => {
      const pob = e.target.closest('[data-po]');
      if (pob) { onPhoneClick(pob); return; }
      const rvb = e.target.closest('[data-rv]');
      if (rvb) { onReviewClick(rvb); return; }
      if (e.target.closest('[data-orders-print]')) { printOrdersList(); return; }
      const db = e.target.closest('[data-dash], [data-dash-open], [data-dash-printlist]');
      if (db) { onDashClick(db); return; }
      const pb = e.target.closest('[data-pay]');
      if (pb) { onPayClick(pb); return; }
      if (e.target.closest('[data-perf]')) { refreshOrders().then(loadPerformance, failed); return; }
      const mb = e.target.closest('[data-msg]');
      if (mb) { onMessageClick(mb); return; }
      const ab = e.target.closest('[data-act]');
      if (ab) { onListClick(ab); return; }
      if (e.target.closest('[data-save]')) { save(false); return; }
      if (e.target.closest('[data-preview]')) { preview(); return; }
    });
    $('#accepting').addEventListener('click', () => { cfg.acceptingOrders = !cfg.acceptingOrders; fillFields(); markDirty(); });
    $('#orders-search').addEventListener('input', (e) => { orderSearch = e.target.value.trim(); renderOrders(); });
    $('#help-search').addEventListener('input', (e) => filterHelp(e.target.value.trim()));
    $('[data-tabbar="more"]').addEventListener('click', () => openMore($('#more-sheet').hidden));
    $('#more-sheet').addEventListener('click', (e) => {
      if (e.target.closest('[data-more-close]')) openMore(false);
      else if (e.target.closest('[data-more-refresh]')) { openMore(false); $('#refresh-site').click(); }
      else if (e.target.closest('a[target="_blank"]')) openMore(false);
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#more-sheet').hidden) openMore(false); });
    $('[data-orders-how]').addEventListener('click', (e) => {
      const open = !$('#orders').classList.contains('show-how');
      $('#orders').classList.toggle('show-how', open);
      e.currentTarget.setAttribute('aria-expanded', String(open));
      e.currentTarget.textContent = open ? 'Hide how orders work' : 'How orders work';
    });
    $('#orders').addEventListener('click', (e) => {
      const tab = e.target.closest('[data-orders-view]');
      if (tab) { ordersView = tab.dataset.ordersView; renderOrders(); return; }
      if (e.target.closest('[data-clear-search]')) { $('#orders-search').value = ''; orderSearch = ''; renderOrders(); $('#orders-search').focus(); } });
    // After editing the Sheet directly: the website stops using its saved copy, and this page reloads the Sheet too.
    $('#refresh-site').addEventListener('click', async (e) => {
      const b = e.currentTarget;
      if (dirty && !(await ask({ title: 'Drop your unsaved changes?', text: 'Refreshing reloads everything from the Sheet, so changes you haven’t saved here are lost.', yes: 'Refresh anyway', no: 'Keep editing' }))) return;
      b.classList.add('is-busy'); b.disabled = true;
      server('adminRefreshSite').then(() => { location.reload(); }).catch((err) => { b.classList.remove('is-busy'); b.disabled = false; failed(err); });
    });
    $('#discard').addEventListener('click', discard);
    $('#scrim').addEventListener('click', closeReview);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && (rv || po)) closeReview(); });
    $('#review').addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const f = $$('button:not([disabled]), [href], input, select, textarea', $('#review')).filter((el) => el.offsetParent !== null);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    $('#add-flavor').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = $('#new-flavor');
      const name = input.value.trim();
      if (!name) { input.focus(); return; }
      if (cfg.flavors.some((f) => f.name.toLowerCase() === name.toLowerCase())) { toast(name + ' is already on the list'); return; }
      cfg.flavors.push({ id: 'f' + Date.now().toString(36), name, on: true, special: false });
      input.value = '';
      renderFlavors();
      markDirty();
      toast(name + ' added. Save to put it on the menu.');
    });
    $('#add-block').addEventListener('submit', (e) => {
      e.preventDefault();
      const start = $('#new-block').value;
      let end = $('#new-block-end').value;
      if (!start) { $('#new-block').focus(); return; }
      if (end && end < start) { toast('"To" is before "From". Pick a later end date.'); return; }
      if (!end) end = start;
      cfg.blockedRanges = (cfg.blockedRanges || []).concat([{ start, end, note: $('#new-block-note').value.trim() }]);
      $('#new-block').value = ''; $('#new-block-end').value = ''; $('#new-block-note').value = '';
      renderBlocked();
      markDirty();
    });
    // Promo & gift codes save straight to the Sheet.
    $('#codes-body').addEventListener('click', (e) => { const b = e.target.closest('[data-code-act]'); if (b) onCodeClick(b); });
    $('#code-form').addEventListener('submit', onCodeSubmit);
    $('#cf-type').addEventListener('change', codeFormType);
    $('#cf-generate').addEventListener('click', () => { $('#cf-code').value = makeCode(); });
    $('#cf-cancel').addEventListener('click', () => fillCodeForm(null));
    window.addEventListener('beforeunload', (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
    window.addEventListener('hashchange', showTab);
    showTab();
  }

  /* ---------- Start ---------- */
  function load() {
    const pageMs = Math.round(performance.now());
    const t0 = Date.now();
    return server('adminLoad').then((d) => {
      const ms = Date.now() - t0;
      cfg = d.config;
      base = cleaned(cfg);
      stamp = d.stamp;
      orders = d.orders;
      sortOrders();
      messages = d.messages;
      codes = d.codes || [];
      weekCounts = d.weekCounts || {};
      sheetUrl = d.sheetUrl;
      health = newerHealth(d.health);
      if (!$('#save-bar')) shell();
      clearDirty();
      // Coming back from a preview? The unsaved edits are still in the Sheet's Draft tab.
      if (d.draft) {
        const merged = Object.assign(SN.clone(cfg), d.draft, { codeVersion: cfg.codeVersion });
        if (JSON.stringify(merged) !== JSON.stringify(cfg)) {
          cfg = merged;
          markDirty();
          toast('Your unsaved changes are still here. Save or discard them when you’re ready.', 5000);
        }
      }
      renderSettings();
      renderOrders();
      renderMessages();
      renderCodes();
      fillCodeForm(null);
      dashRefreshed = new Date();
      renderDashboard();
      renderHealth();
      loadTimes.first = { at: new Date(), pageMs: pageMs, ms: ms, timing: d.timing, drawMs: Date.now() - t0 - ms };
      renderPerformance();
    });
  }
  load().catch((err) => {
    app.innerHTML = '<div class="wrap" style="padding:40px 0"><h1>Couldn\'t load the admin</h1><p class="muted">' + esc(err && err.message ? err.message : String(err)) + '</p><p><a class="btn" href="" target="_self">Try again</a></p></div>';
  });
})();
