// Google tag, loaded only after the visitor accepts analytics cookies.
// Until then nothing is requested from Google. The choice is kept in localStorage and can be
// changed from any link marked data-cookie-settings (in every page footer).
(function () {
  const CONTAINER_ID = "GTM-W4DWG3RK";
  const MEASUREMENT_ID = "G-7PJ4NN9MWH";
  const KEY = "vcf_analytics_consent";
  let choice = null; // also covers browsers where storage is unavailable
  let loaded = false;

  try { choice = localStorage.getItem(KEY); } catch (e) {}

  function loadGoogleTag() {
    if (loaded) return;
    loaded = true;
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag("js", new Date());
    const script = document.createElement("script");
    script.async = true;
    script.src = "https://www.googletagmanager.com/gtm.js?id=" + CONTAINER_ID;
    document.head.appendChild(script);
  }

  // Google sets its cookies on the widest domain it can, so clear them on each parent domain.
  function clearGoogleCookies() {
    const parts = location.hostname.split(".");
    document.cookie.split(";").forEach(function (pair) {
      const name = pair.split("=")[0].trim();
      if (!/^_ga(_|$)/.test(name)) return;
      const expire = name + "=; Max-Age=0; path=/";
      document.cookie = expire;
      for (let i = 0; i < parts.length - 1; i++) {
        document.cookie = expire + "; domain=" + parts.slice(i).join(".");
      }
    });
  }

  function choose(value) {
    choice = value;
    try { localStorage.setItem(KEY, value); } catch (e) {}
    const banner = document.getElementById("cookie-banner");
    if (banner) banner.remove();
    reserveSpace();
    if (value === "granted") {
      window["ga-disable-" + MEASUREMENT_ID] = false;
      loadGoogleTag();
    } else {
      window["ga-disable-" + MEASUREMENT_ID] = true;
      clearGoogleCookies();
    }
  }

  // Tells the page how much of the bottom edge the banner covers (used on phones, see base.css).
  function reserveSpace() {
    const banner = document.getElementById("cookie-banner");
    const root = document.documentElement.style;
    if (banner) root.setProperty("--banner-h", banner.offsetHeight + 16 + "px");
    else root.removeProperty("--banner-h");
  }
  window.addEventListener("resize", reserveSpace);

  function showBanner(focus) {
    let banner = document.getElementById("cookie-banner");
    if (!banner) {
      banner = document.createElement("section");
      banner.id = "cookie-banner";
      banner.className = "cookie-banner";
      banner.setAttribute("aria-label", "Cookie choice");
      banner.innerHTML =
        '<p>Can we use Google Analytics cookies to see how the site is used? ' +
        'It works the same either way. <a href="/terms.html#cookies">Learn more</a></p>' +
        '<div class="cookie-actions">' +
        '<button type="button" class="btn btn-secondary btn-sm" data-choice="denied">Decline</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" data-choice="granted">Accept</button></div>';
      banner.addEventListener("click", function (e) {
        const button = e.target.closest("[data-choice]");
        if (button) choose(button.dataset.choice);
      });
      document.body.appendChild(banner);
      reserveSpace();
    }
    if (focus) banner.querySelector("button").focus();
  }

  document.addEventListener("click", function (e) {
    const link = e.target.closest && e.target.closest("[data-cookie-settings]");
    if (!link) return;
    e.preventDefault();
    showBanner(true);
  });

  if (choice === "granted") loadGoogleTag();
  else if (choice !== "denied") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", function () { showBanner(false); });
    else showBanner(false);
  }
})();
