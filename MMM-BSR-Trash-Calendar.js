/**
 * MMM-BSR-Trash-Calendar.js — MagicMirror² Frontend Module
 * Displays BSR (Berliner Stadtreinigung) trash pickup dates.
 *
 * This is a browser module — no ES module imports/exports.
 * Date labels and formatting are computed by node_helper.js (see prepareDisplayDates).
 */

Module.register("MMM-BSR-Trash-Calendar", {
  // Default configuration values
  defaults: {
    street: "",
    houseNumber: "",
    dateFormat: "dd.MM.yyyy",
    maxEntries: 5,
    updateInterval: 86400000,
    debug: false,
    categories: ["BI", "HM", "LT", "WS", "WB", "PP", "GL", "GW"],
    berlinRecycling: {
      enabled: false,
      usePortal: true,
    },
  },

  /**
   * Called when the module is started.
   * Initializes state and sends config to node_helper.
   */
  start() {
    Log.info(`[MMM-BSR-Trash-Calendar] Starting module`);
    this.state = "loading";
    this.pickupDates = [];
    this.errorMessage = "";
    this.sendSocketNotification("BSR_INIT_MODULE", this.config);
    this._scheduleMidnightRefresh();
  },

  /**
   * Asks node_helper to resend the display dates shortly after each local midnight,
   * so past pickups disappear and "Heute"/"Morgen" move on without a refetch.
   */
  _scheduleMidnightRefresh() {
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
    setTimeout(() => {
      this.sendSocketNotification("BSR_REFRESH_DISPLAY");
      this._scheduleMidnightRefresh();
    }, next - now);
  },

  /**
   * Returns the list of CSS files to load.
   * @returns {string[]}
   */
  getStyles() {
    return ["font-awesome.css", "MMM-BSR-Trash-Calendar.css"];
  },

  /**
   * Handles socket notifications from node_helper.
   * @param {string} notification
   * @param {object} payload
   */
  socketNotificationReceived(notification, payload) {
    if (notification === "BSR_PICKUP_DATA") {
      const dates = payload && Array.isArray(payload.dates) ? payload.dates : [];
      this.pickupDates = dates;
      this.state = dates.length > 0 ? "data" : "empty";
      this.updateDom();
    } else if (notification === "BSR_ERROR") {
      this.errorMessage = payload && payload.message ? payload.message : "Unbekannter Fehler";
      this.state = "error";
      this.updateDom();
    }
  },

  /**
   * Builds and returns the DOM for the current state.
   * @returns {HTMLElement}
   */
  getDom() {
    const wrapper = document.createElement("div");
    wrapper.className = "bsr-trash-calendar";

    if (this.state === "loading") {
      const loading = document.createElement("div");
      loading.className = "bsr-loading";
      loading.textContent = "Lade Abfuhrtermine...";
      wrapper.appendChild(loading);
      return wrapper;
    }

    if (this.state === "error") {
      const error = document.createElement("div");
      error.className = "bsr-error";
      error.textContent = this.errorMessage;
      wrapper.appendChild(error);
      return wrapper;
    }

    if (this.state === "empty") {
      const empty = document.createElement("div");
      empty.className = "bsr-empty";
      empty.textContent = "Keine Termine verfügbar";
      wrapper.appendChild(empty);
      return wrapper;
    }

    // state === "data"
    // node_helper rejects anything but a positive integer, so 0 never reaches here.
    const maxEntries = this.config.maxEntries ?? 5;
    const entries = this.pickupDates.slice(0, maxEntries);

    for (const pickup of entries) {
      // Entry row
      const entry = document.createElement("div");
      entry.className = "bsr-entry";
      if (pickup.label === "Heute") {
        entry.classList.add("today");
      } else if (pickup.label === "Morgen") {
        entry.classList.add("tomorrow");
      }

      // Icon — use BSR SVG if available, fall back to Font Awesome
      const icon = document.createElement("span");
      icon.className = "bsr-category-icon";
      if (pickup.svgIcon) {
        icon.innerHTML = pickup.svgIcon;
      } else {
        icon.classList.add("fa", pickup.icon);
        icon.style.color = pickup.color;
      }
      entry.appendChild(icon);

      // Category name
      const categoryName = document.createElement("span");
      categoryName.className = "bsr-category-name";
      categoryName.textContent = pickup.categoryName;
      entry.appendChild(categoryName);

      // Date (relative label or formatted)
      const dateSpan = document.createElement("span");
      dateSpan.className = "bsr-date";
      dateSpan.textContent = pickup.dateText;
      entry.appendChild(dateSpan);

      // Disposal company
      const disposal = document.createElement("span");
      disposal.className = "bsr-disposal";
      disposal.textContent = pickup.disposalCompany;
      entry.appendChild(disposal);

      wrapper.appendChild(entry);

      // Warning notice (below the entry)
      if (pickup.warningText && pickup.warningText.trim() !== "") {
        const warning = document.createElement("div");
        warning.className = "bsr-warning";
        warning.textContent = pickup.warningText;
        wrapper.appendChild(warning);
      }
    }

    return wrapper;
  },
});
