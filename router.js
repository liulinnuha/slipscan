/* Slipscan — hash router (no framework, no build step).
 *
 * Routes: #/calculator (default), #/venues, #/receipt, #/fees.
 * Legacy anchors map: #calculator -> #/calculator, #receipt -> #/receipt,
 * #methodology -> #/fees. Back/forward buttons work via hashchange.
 */

(function () {
  "use strict";

  var ROUTES = ["calculator", "venues", "receipt", "fees"];
  var LEGACY = { calculator: "calculator", receipt: "receipt", methodology: "fees" };

  function currentRoute() {
    var h = (location.hash || "").replace(/^#\/?/, "");
    if (ROUTES.indexOf(h) !== -1) return h;
    if (LEGACY[h]) return LEGACY[h];
    return "calculator";
  }

  function show(route) {
    ROUTES.forEach(function (r) {
      var el = document.getElementById("view-" + r);
      if (el) el.classList.toggle("active", r === route);
    });
    document.querySelectorAll(".header-nav a[data-route]").forEach(function (a) {
      var on = a.getAttribute("data-route") === route;
      a.classList.toggle("active", on);
      if (on) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    // Entering Venues: prefill its controls from the calculator's.
    if (route === "venues") {
      var size = document.getElementById("trade-size");
      var dir = document.getElementById("direction");
      var vs = document.getElementById("venue-size");
      var vd = document.getElementById("venue-direction");
      if (size && vs && size.value) vs.value = size.value;
      if (dir && vd) vd.value = dir.value;
    }
    window.scrollTo(0, 0);
  }

  function syncHash() {
    var route = currentRoute();
    var want = "#/" + route;
    if (location.hash !== want) {
      history.replaceState(null, "", want);
    }
    show(route);
  }

  window.addEventListener("hashchange", function () { show(currentRoute()); });

  document.addEventListener("DOMContentLoaded", syncHash);
  if (document.readyState !== "loading") syncHash();
})();
