// Built from scripts/seo/static/motion.js by scripts/seo/build.mjs. Edit that file, not this copy.
// Shared motion and header behaviour for every page. Loaded with defer.
// - Header: gains its frosted background after 80px of scroll.
// - Header: shows "Account" instead of "Log in" when this tab is logged in.
// - Reveals: one IntersectionObserver reveals [data-reveal] blocks once, staggering children of
//   [data-stagger] by the given number of ms. The hidden start state lives in CSS under html.js,
//   which the page sets in <head>, so without JS everything is simply visible.
// - Copy buttons: vcfCopy(text, button) shows "Copied" with a check for 1.5s.
(function () {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");

  // ---------- Header ----------
  const nav = document.querySelector(".site-nav");
  if (nav) {
    let scrolled = null;
    const onScroll = () => {
      const now = window.scrollY > 80;
      if (now !== scrolled) { scrolled = now; nav.classList.toggle("is-scrolled", now); }
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
  }
  try {
    if (window.sessionStorage.getItem("vcf_api_key")) {
      const account = document.getElementById("nav-account");
      if (account) account.textContent = "Account";
    }
  } catch (e) {}

  // ---------- Copy button ----------
  window.vcfCopy = function (text, btn) {
    const label = btn.querySelector(".copy-label");
    const done = () => {
      clearTimeout(btn._copyTimer);
      btn.classList.add("is-copied");
      if (label) label.textContent = "Copied";
      btn._copyTimer = setTimeout(() => {
        btn.classList.remove("is-copied");
        if (label) label.textContent = "Copy";
      }, 1500);
    };
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, () => {});
  };

  // ---------- Reveals ----------
  const targets = document.querySelectorAll("[data-reveal]");
  if (!targets.length) return;

  const show = (el) => {
    const step = Number(el.dataset.stagger || 0);
    if (step) {
      Array.from(el.children).forEach((child, i) => { child.style.setProperty("--i", i); });
      el.style.setProperty("--step", step + "ms");
    }
    el.classList.add("is-in");
    el.dispatchEvent(new CustomEvent("vcf:reveal", { bubbles: true }));
  };

  if (!("IntersectionObserver" in window) || reduce.matches) {
    targets.forEach(show);
    return;
  }
  const io = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      io.unobserve(entry.target);
      show(entry.target);
    });
  }, { threshold: 0.2 });
  targets.forEach((el) => io.observe(el));

  // Safety net: if a block somehow never reports (very tall on a short screen), show it
  // once the reader has scrolled past its top.
  window.addEventListener("scroll", () => {
    document.querySelectorAll("[data-reveal]:not(.is-in)").forEach((el) => {
      if (el.getBoundingClientRect().top < window.innerHeight * 0.6) { io.unobserve(el); show(el); }
    });
  }, { passive: true });
})();
