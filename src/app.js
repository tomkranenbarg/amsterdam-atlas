/* =========================================================================
   Amsterdam Atlas — Application Controller
   Wires sliders, piecewise street curve, search, hover/click inspector,
   Quiz Mode, theme toggle, pan/zoom gestures, and keyboard shortcuts.
   ========================================================================= */

(function () {
  "use strict";

  const data = window.__AMSTERDAM_DATA__;
  if (!data) {
    console.error("Amsterdam map data failed to load.");
    return;
  }

  const {
    AREA_LEVEL_KEYS,
    AREA_LEVEL_LABELS,
    AREA_LEVEL_SINGULAR,
    stadsdeelDotColor,
    createDefaultRegistry,
  } = window.AMS_OVERLAYS;

  const MAX_STREETS = data.streets.length;

  // Piecewise slider curve:
  // pos 0 -> 0
  // pos 1..50 -> 1..100 (fine granularity over iconic & major streets)
  // pos 51..100 -> 100..MAX_STREETS
  function sliderPosToStreetCount(pos) {
    pos = Number(pos);
    if (pos <= 0) return 0;
    if (pos <= 50) return Math.round((pos / 50) * 100);
    return Math.round(100 + ((pos - 50) / 50) * (MAX_STREETS - 100));
  }

  function streetCountToSliderPos(count) {
    count = Math.max(0, Math.min(MAX_STREETS, Number(count)));
    if (count === 0) return 0;
    if (count <= 100) return Math.round((count / 100) * 50);
    return Math.round(50 + ((count - 100) / Math.max(1, MAX_STREETS - 100)) * 50);
  }

  function updateRangeProgress(el) {
    const min = Number(el.min || 0);
    const max = Number(el.max || 100);
    const val = Number(el.value || 0);
    const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
    el.style.setProperty("--pct", `${pct}%`);
  }

  // App state
  const state = {
    areaLevel: 1,          // 0=Off, 1=Stadsdelen, 2=Gebieden, 3=Wijken, 4=Buurten
    areaOpacity: 0.36,
    streetCount: 30,       // starts with Top 30 (includes Overtoom, Ferdinand Bolstraat, De Boelelaan, Herengracht)
    quizMode: false,
    showNature: true,
    showInfra: true,
    theme: "light",
    legendHighlightSd: null,
    hovered: null,         // { type: 'area'|'street', item, level?, key?, fromList? }
    selected: null,        // locked feature on click or search
    streetListOpen: window.innerWidth >= 1180,
    listQuery: "",
    listDistrict: "",
  };

  // DOM refs
  const appEl = document.getElementById("app");
  const mapStage = document.querySelector(".map-stage");
  const canvas = document.getElementById("mapCanvas");
  const controlPanel = document.getElementById("controlPanel");
  const collapsePanelBtn = document.getElementById("collapsePanelBtn");
  const themeToggleBtn = document.getElementById("themeToggleBtn");
  const themeIconSun = document.getElementById("themeIconSun");
  const themeIconMoon = document.getElementById("themeIconMoon");

  const areaSlider = document.getElementById("areaSlider");
  const areaLevelBadge = document.getElementById("areaLevelBadge");
  const areaStepLabels = document.getElementById("areaStepLabels");
  const areaOpacitySlider = document.getElementById("areaOpacitySlider");
  const areaOpacityValue = document.getElementById("areaOpacityValue");
  const stadsdeelLegend = document.getElementById("stadsdeelLegend");

  const streetSlider = document.getElementById("streetSlider");
  const streetCountBadge = document.getElementById("streetCountBadge");
  const presetPills = Array.from(document.querySelectorAll(".preset-pill"));

  const toggleStreetListBtn = document.getElementById("toggleStreetListBtn");
  const toggleStreetListLabel = document.getElementById("toggleStreetListLabel");
  const streetListDrawer = document.getElementById("streetListDrawer");
  const closeStreetListBtn = document.getElementById("closeStreetListBtn");
  const drawerCountBadge = document.getElementById("drawerCountBadge");
  const streetListFilterInput = document.getElementById("streetListFilterInput");
  const streetListDistrictSelect = document.getElementById("streetListDistrictSelect");
  const streetListItems = document.getElementById("streetListItems");

  const quizToggle = document.getElementById("quizToggle");
  const quizBadge = document.getElementById("quizBadge");
  const quizExitBtn = document.getElementById("quizExitBtn");
  const natureToggle = document.getElementById("natureToggle");
  const infraToggle = document.getElementById("infraToggle");

  const zoomInBtn = document.getElementById("zoomInBtn");
  const zoomOutBtn = document.getElementById("zoomOutBtn");
  const resetViewBtn = document.getElementById("resetViewBtn");
  const fullCityFooterBtn = document.getElementById("fullCityFooterBtn");

  const hoverTooltip = document.getElementById("hoverTooltip");
  const inspectorCard = document.getElementById("inspectorCard");
  const inspectorContent = document.getElementById("inspectorContent");

  const searchInput = document.getElementById("searchInput");
  const searchClearBtn = document.getElementById("searchClearBtn");
  const searchResults = document.getElementById("searchResults");
  const searchWrap = searchInput.closest(".search-wrap");

  // Initialize extensible overlay registry & renderer
  const registry = createDefaultRegistry(data);
  const renderer = new window.AmsterdamRenderer(canvas, data, () => state);

  renderer.onViewChange = () => {
    resetViewBtn.classList.toggle("is-dirty", renderer.isViewModified());
  };

  // Precompute quick search index (all official areas + ranked streets)
  const searchIndex = [];
  for (let lvl = 1; lvl <= 4; lvl++) {
    const key = AREA_LEVEL_KEYS[lvl];
    for (const item of data.areas[key]) {
      const subParts = [];
      if (lvl >= 2 && item.stadsdeel && item.stadsdeel !== item.name) subParts.push(item.stadsdeel);
      if (lvl >= 3 && item.gebied && item.gebied !== item.name) subParts.push(item.gebied);
      if (lvl >= 4 && item.wijk && item.wijk !== item.name) subParts.push(item.wijk);
      searchIndex.push({
        type: "area",
        level: lvl,
        key,
        item,
        name: item.name,
        norm: item.name.toLowerCase(),
        sub: subParts.join(" · ") || "Official Stadsdeel",
        tag: AREA_LEVEL_SINGULAR[lvl],
        priority: lvl,
      });
    }
  }
  for (const st of data.streets) {
    searchIndex.push({
      type: "street",
      item: st,
      name: st.name,
      norm: st.name.toLowerCase(),
      sub: st.stadsdelen.join(", "),
      tag: `#${st.rank}`,
      priority: 1.5 + st.rank / 200,
    });
  }

  // Render interactive 8-Stadsdeel legend
  function buildStadsdeelLegend() {
    stadsdeelLegend.innerHTML = "";
    const sds = data.areas.stadsdelen;
    for (const sd of sds) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sd-chip";
      btn.title = `${sd.name} (${sd.areaKm2.toFixed(1)} km²) — click to inspect`;
      const dot = document.createElement("span");
      dot.className = "sd-dot";
      dot.style.background = stadsdeelDotColor(sd.code, state.theme);
      const label = document.createElement("span");
      label.className = "sd-name";
      label.textContent = sd.name;
      btn.appendChild(dot);
      btn.appendChild(label);

      btn.addEventListener("mouseenter", () => {
        state.legendHighlightSd = sd.code;
        renderer.requestRender();
      });
      btn.addEventListener("mouseleave", () => {
        state.legendHighlightSd = null;
        renderer.requestRender();
      });
      btn.addEventListener("click", () => {
        state.selected = { type: "area", level: 1, key: "stadsdelen", item: sd };
        updateInspector();
        renderer.requestRender();
      });
      stadsdeelLegend.appendChild(btn);
    }
  }

  // UI Sync Helpers
  function syncAreaUI() {
    const lvl = state.areaLevel;
    areaSlider.value = String(lvl);
    updateRangeProgress(areaSlider);
    if (lvl === 0) {
      areaLevelBadge.textContent = "Off";
    } else {
      const cnt = data.areas[AREA_LEVEL_KEYS[lvl]].length;
      areaLevelBadge.textContent = `${AREA_LEVEL_LABELS[lvl]} · ${cnt}`;
    }
    areaStepLabels.querySelectorAll("button").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.level) === lvl);
    });
    const opPct = Math.round(state.areaOpacity * 100);
    areaOpacitySlider.value = String(opPct);
    updateRangeProgress(areaOpacitySlider);
    areaOpacityValue.textContent = `${opPct}%`;
  }

  function syncStreetUI() {
    const c = state.streetCount;
    const pos = streetCountToSliderPos(c);
    streetSlider.value = String(pos);
    updateRangeProgress(streetSlider);
    const label = c === 0 ? "Off" : (c >= MAX_STREETS ? `All ${MAX_STREETS}` : `Top ${c}`);
    streetCountBadge.textContent = label;
    if (drawerCountBadge) drawerCountBadge.textContent = label;
    if (toggleStreetListLabel) toggleStreetListLabel.textContent = c === 0 ? "Street list" : `Street list (${c})`;
    if (streetListFilterInput) {
      streetListFilterInput.placeholder = c === 0 ? "No streets visible" : `Filter these ${c}…`;
    }
    presetPills.forEach((pill) => {
      pill.classList.toggle("active", Number(pill.dataset.streets) === c);
    });
    renderStreetList();
  }

  function syncDrawerUI() {
    const open = state.streetListOpen;
    streetListDrawer.classList.toggle("hidden", !open);
    appEl.classList.toggle("drawer-is-open", open);
    toggleStreetListBtn.classList.toggle("active", open);
    toggleStreetListBtn.setAttribute("aria-expanded", String(open));
    if (open) {
      renderStreetList();
      syncStreetListHighlights(false);
    }
  }

  function syncStreetListHighlights(scrollSelected = false) {
    if (!state.streetListOpen) return;
    const hovRank = state.hovered && state.hovered.type === "street" ? state.hovered.item.rank : -1;
    const selRank = state.selected && state.selected.type === "street" ? state.selected.item.rank : -1;
    let selectedEl = null;
    streetListItems.querySelectorAll(".street-row").forEach((el) => {
      const rk = Number(el.dataset.rank);
      el.classList.toggle("is-hovered", rk === hovRank);
      const isSel = rk === selRank;
      el.classList.toggle("is-selected", isSel);
      if (isSel) selectedEl = el;
    });
    if (scrollSelected && selectedEl) {
      selectedEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }

  function renderStreetList() {
    if (!streetListItems) return;
    const limit = Math.min(state.streetCount, MAX_STREETS);
    if (limit <= 0) {
      streetListItems.innerHTML = `<div class="drawer-empty">Move the <strong>Streets</strong> slider above 0 to browse Amsterdam's top ranked streets here.</div>`;
      return;
    }
    const q = state.listQuery.trim().toLowerCase();
    const sd = state.listDistrict;
    const rows = [];
    for (let i = 0; i < limit; i++) {
      const st = data.streets[i];
      if (sd && !(st.stadsdelen || []).includes(sd)) continue;
      if (q && st.name.toLowerCase().indexOf(q) === -1) continue;
      rows.push(st);
    }
    if (rows.length === 0) {
      streetListItems.innerHTML = `<div class="drawer-empty">No streets in the top ${limit} match your filter.</div>`;
      return;
    }
    const hovRank = state.hovered && state.hovered.type === "street" ? state.hovered.item.rank : -1;
    const selRank = state.selected && state.selected.type === "street" ? state.selected.item.rank : -1;
    const frag = document.createDocumentFragment();
    for (const st of rows) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "street-row";
      btn.dataset.rank = String(st.rank);
      btn.setAttribute("role", "listitem");
      if (st.rank === hovRank) btn.classList.add("is-hovered");
      if (st.rank === selRank) btn.classList.add("is-selected");

      const metaParts = [];
      if (st.stadsdelen && st.stadsdelen.length > 0) metaParts.push(st.stadsdelen.join(", "));
      const tagParts = [];
      if (st.sRoutes && st.sRoutes.length > 0) tagParts.push(st.sRoutes[0]);
      if (st.trams && st.trams.length > 0) tagParts.push(`T${st.trams.slice(0, 2).join("/")}`);
      if (tagParts.length > 0) metaParts.push(tagParts.join(" · "));

      btn.innerHTML = `
        <span class="street-row-rank tier-${st.tier}">#${st.rank}</span>
        <span class="street-row-main">
          <span class="street-row-name">${escapeHtml(st.name)}</span>
          <span class="street-row-meta">${escapeHtml(metaParts.join(" · "))}</span>
        </span>
        <span class="street-row-score">${st.score.toFixed(1)}</span>
      `;

      btn.addEventListener("mouseenter", () => {
        state.hovered = { type: "street", item: st, fromList: true };
        syncStreetListHighlights(false);
        if (!state.selected) updateInspector();
        renderer.requestRender();
      });
      btn.addEventListener("mouseleave", () => {
        if (state.hovered && state.hovered.fromList && state.hovered.item === st) {
          state.hovered = null;
          syncStreetListHighlights(false);
          if (!state.selected) updateInspector();
          renderer.requestRender();
        }
      });
      btn.addEventListener("click", () => {
        state.selected = { type: "street", item: st };
        syncStreetListHighlights(false);
        updateInspector();
        renderer.requestRender();
      });
      frag.appendChild(btn);
    }
    streetListItems.innerHTML = "";
    streetListItems.appendChild(frag);
  }

  function syncQuizUI() {
    quizToggle.checked = state.quizMode;
    quizBadge.classList.toggle("hidden", !state.quizMode);
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Inspector Card Rendering
  function updateInspector() {
    const feat = state.selected || state.hovered;
    if (!feat) {
      inspectorCard.classList.add("hidden");
      return;
    }
    // In Quiz Mode, only show full Inspector when user clicks to lock (hover shows lightweight reveal tooltip)
    if (state.quizMode && !state.selected) {
      inspectorCard.classList.add("hidden");
      return;
    }

    const isLocked = Boolean(state.selected);
    inspectorCard.classList.remove("hidden");

    if (feat.type === "area") {
      const a = feat.item;
      const lvl = feat.level;
      const singular = AREA_LEVEL_SINGULAR[lvl] || "Area";
      const crumbs = [a.stadsdeel];
      if (lvl >= 2 && a.gebied && a.gebied !== a.stadsdeel) crumbs.push(a.gebied);
      if (lvl >= 3 && a.wijk && a.wijk !== a.gebied) crumbs.push(a.wijk);
      if (lvl >= 4 && a.buurt && a.buurt !== a.wijk) crumbs.push(a.buurt);

      const dotCol = stadsdeelDotColor(a.stadsdeelCode, state.theme);
      let topStreetsHtml = "";
      if (Array.isArray(a.topStreets) && a.topStreets.length > 0) {
        const rows = a.topStreets
          .map((rk) => data.streets[rk - 1])
          .filter(Boolean)
          .map(
            (st) =>
              `<button type="button" class="top-street-btn" data-street-rank="${st.rank}">
                 <span class="top-street-rank">#${st.rank}</span>
                 <span>${escapeHtml(st.name)}</span>
               </button>`
          )
          .join("");
        topStreetsHtml = `
          <div class="top-streets-box">
            <div class="top-streets-title">Key streets in this area</div>
            ${rows}
          </div>`;
      }

      inspectorContent.innerHTML = `
        <div class="insp-head">
          <div>
            <div class="insp-kicker">
              <span class="sd-dot" style="background:${dotCol}"></span>
              <span>${escapeHtml(singular)}</span>
            </div>
            <h3 class="insp-title">${escapeHtml(a.name)}</h3>
          </div>
          <div class="insp-actions">
            <button type="button" class="insp-btn" id="inspZoomBtn" title="Zoom to area">Zoom</button>
            ${isLocked ? '<button type="button" class="insp-btn" id="inspCloseBtn" title="Close (Esc)">×</button>' : ""}
          </div>
        </div>
        <div class="insp-breadcrumb">${crumbs.map(escapeHtml).join('<span class="sep">›</span>')}</div>
        <div class="insp-meta-grid">
          <div class="insp-stat">
            <span class="insp-stat-label">Official code</span>
            <span class="insp-stat-val">${escapeHtml(a.cbsCode || a.code)}</span>
          </div>
          <div class="insp-stat">
            <span class="insp-stat-label">Area</span>
            <span class="insp-stat-val">${a.areaKm2.toFixed(2)} km²</span>
          </div>
        </div>
        ${a.note ? `<div class="insp-note">${escapeHtml(a.note)}</div>` : ""}
        ${topStreetsHtml}
        ${!isLocked ? '<div class="insp-pin-hint">Click on the map to pin this area</div>' : ""}
      `;
    } else {
      const st = feat.item;
      const [pFame, pAct, pCorr, pTransit, pScale] = st.pillars;
      const pillarMeta = [
        ["Cultural fame", pFame, 38],
        ["Urban activity", pAct, 22],
        ["Corridor & route", pCorr, 20],
        ["Public transit", pTransit, 10],
        ["Scale & balance", pScale, 10],
      ];
      const tags = [];
      for (const sr of st.sRoutes || []) {
        tags.push(`<span class="insp-tag tag-sroute">${escapeHtml(sr)}</span>`);
      }
      if ((st.trams || []).length > 0) {
        tags.push(`<span class="insp-tag tag-tram">Tram ${escapeHtml(st.trams.join(", "))}</span>`);
      }
      if (st.busCount > 0) {
        tags.push(`<span class="insp-tag">${st.busCount} bus${st.busCount === 1 ? "" : "es"}</span>`);
      }
      for (const sd of st.stadsdelen || []) {
        tags.push(`<span class="insp-tag">${escapeHtml(sd)}</span>`);
      }

      inspectorContent.innerHTML = `
        <div class="insp-head">
          <div>
            <div class="insp-kicker is-street">
              <span>Rank #${st.rank} of ${MAX_STREETS} · Tier ${st.tier}</span>
            </div>
            <h3 class="insp-title">${escapeHtml(st.name)}</h3>
          </div>
          <div class="insp-actions">
            <button type="button" class="insp-btn" id="inspZoomBtn" title="Zoom to street">Zoom</button>
            ${isLocked ? '<button type="button" class="insp-btn" id="inspCloseBtn" title="Close (Esc)">×</button>' : ""}
          </div>
        </div>
        <div class="insp-tags">${tags.join("")}</div>
        ${st.summary ? `<p class="insp-summary">${escapeHtml(st.summary)}</p>` : ""}
        <div class="insp-meta-grid">
          <div class="insp-stat">
            <span class="insp-stat-label">Importance score</span>
            <span class="insp-stat-val">${st.score.toFixed(1)} / 100</span>
          </div>
          <div class="insp-stat">
            <span class="insp-stat-label">Length</span>
            <span class="insp-stat-val">${(st.lengthM / 1000).toFixed(2)} km</span>
          </div>
        </div>
        <div class="pillars-box">
          <div class="pillars-head">
            <span>Ranking breakdown</span>
            <span>pts / max</span>
          </div>
          ${pillarMeta
            .map(([lbl, val, mx]) => {
              const pct = Math.min(100, Math.round((val / mx) * 100));
              return `
                <div class="pillar-row">
                  <span class="pillar-label">${lbl}</span>
                  <div class="pillar-track"><div class="pillar-fill" style="width:${pct}%"></div></div>
                  <span class="pillar-val">${val.toFixed(1)}/${mx}</span>
                </div>`;
            })
            .join("")}
        </div>
        ${!isLocked ? '<div class="insp-pin-hint">Click on the map to pin this street</div>' : ""}
      `;
    }

    const closeBtn = document.getElementById("inspCloseBtn");
    if (closeBtn) {
      closeBtn.addEventListener("click", () => {
        state.selected = null;
        syncStreetListHighlights(false);
        updateInspector();
        renderer.requestRender();
      });
    }
    const zoomBtn = document.getElementById("inspZoomBtn");
    if (zoomBtn) {
      zoomBtn.addEventListener("click", () => {
        renderer.zoomToBounds(feat.item.bbox, 90);
      });
    }
    inspectorContent.querySelectorAll(".top-street-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rk = Number(btn.dataset.streetRank);
        const st = data.streets[rk - 1];
        if (!st) return;
        // Make sure the street is visible if outside current slider setting
        if (state.streetCount < st.rank) {
          state.streetCount = Math.min(MAX_STREETS, st.rank);
          syncStreetUI();
        }
        state.selected = { type: "street", item: st };
        syncStreetListHighlights(true);
        updateInspector();
        renderer.requestRender();
      });
    });
  }

  // Hit testing using the extensible OverlayRegistry (streets prioritized over areas)
  function hitTestAt(sx, sy) {
    const [lon, lat] = renderer.unproject(sx, sy);
    const projectFn = (lo, la) => renderer.project(lo, la);
    const streetsOverlay = registry.get("streets");
    const areasOverlay = registry.get("areas");
    const stHit = streetsOverlay ? streetsOverlay.hitTest(lon, lat, sx, sy, projectFn, state) : null;
    if (stHit) return stHit;
    const arHit = areasOverlay ? areasOverlay.hitTest(lon, lat, sx, sy, projectFn, state) : null;
    return arHit;
  }

  // Hover tooltip helper
  function updateTooltip(hit, sx, sy) {
    if (!hit || dragging) {
      hoverTooltip.classList.add("hidden");
      return;
    }
    if (hit.type === "street") {
      hoverTooltip.innerHTML = `${escapeHtml(hit.item.name)}<span class="tt-meta">#${hit.item.rank}</span>`;
    } else {
      hoverTooltip.innerHTML = `${escapeHtml(hit.item.name)}<span class="tt-meta">${AREA_LEVEL_SINGULAR[hit.level]}</span>`;
    }
    hoverTooltip.classList.remove("hidden");
    const pad = 14;
    const rect = hoverTooltip.getBoundingClientRect();
    let tx = sx + pad;
    let ty = sy - rect.height - 10;
    if (tx + rect.width > renderer.width - 10) tx = sx - rect.width - pad;
    if (ty < 10) ty = sy + 18;
    hoverTooltip.style.left = `${tx}px`;
    hoverTooltip.style.top = `${ty}px`;
  }

  // Pointer / Drag / Wheel Gestures
  let dragging = false;
  let pointerDown = false;
  let movedDist = 0;
  let lastX = 0, lastY = 0;

  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    pointerDown = true;
    dragging = false;
    movedDist = 0;
    lastX = e.clientX;
    lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });

  canvas.addEventListener("pointermove", (e) => {
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    if (pointerDown) {
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      movedDist += Math.hypot(dx, dy);
      if (movedDist > 4) {
        dragging = true;
        mapStage.classList.add("is-dragging");
        hoverTooltip.classList.add("hidden");
        renderer.panBy(dx, dy);
        return;
      }
    }

    const hit = hitTestAt(sx, sy);
    const prevKey = state.hovered ? `${state.hovered.type}:${state.hovered.item.name}` : "";
    const nextKey = hit ? `${hit.type}:${hit.item.name}` : "";
    state.hovered = hit;
    mapStage.classList.toggle("is-hovering-feature", Boolean(hit));
    updateTooltip(hit, sx, sy);

    if (prevKey !== nextKey) {
      syncStreetListHighlights(false);
      if (!state.selected) updateInspector();
      renderer.requestRender();
    }
  });

  const endPointer = (e) => {
    if (!pointerDown) return;
    const wasClick = !dragging && movedDist <= 5;
    pointerDown = false;
    dragging = false;
    mapStage.classList.remove("is-dragging");
    if (wasClick) {
      const rect = canvas.getBoundingClientRect();
      const hit = hitTestAt(e.clientX - rect.left, e.clientY - rect.top);
      state.selected = hit;
      syncStreetListHighlights(true);
      updateInspector();
      renderer.requestRender();
    }
  };

  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", endPointer);
  canvas.addEventListener("pointerleave", () => {
    if (!dragging) {
      state.hovered = null;
      hoverTooltip.classList.add("hidden");
      mapStage.classList.remove("is-hovering-feature");
      syncStreetListHighlights(false);
      if (!state.selected) updateInspector();
      renderer.requestRender();
    }
  });

  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const delta = -e.deltaY;
      const factor = Math.exp(delta * 0.0018);
      renderer.zoomAt(sx, sy, factor);
    },
    { passive: false }
  );

  canvas.addEventListener("dblclick", (e) => {
    const rect = canvas.getBoundingClientRect();
    renderer.zoomAt(e.clientX - rect.left, e.clientY - rect.top, 1.75);
  });

  // Control Listeners (moving sliders NEVER moves/zooms the whole-city camera!)
  areaSlider.addEventListener("input", () => {
    state.areaLevel = Number(areaSlider.value);
    // If a selected area belongs to a different level, clear selection cleanly
    if (state.selected && state.selected.type === "area" && state.selected.level !== state.areaLevel) {
      state.selected = null;
      updateInspector();
    }
    syncAreaUI();
    renderer.requestRender();
  });

  areaStepLabels.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.areaLevel = Number(btn.dataset.level);
      if (state.selected && state.selected.type === "area" && state.selected.level !== state.areaLevel) {
        state.selected = null;
        updateInspector();
      }
      syncAreaUI();
      renderer.requestRender();
    });
  });

  areaOpacitySlider.addEventListener("input", () => {
    state.areaOpacity = Number(areaOpacitySlider.value) / 100;
    syncAreaUI();
    renderer.requestRender();
  });

  streetSlider.addEventListener("input", () => {
    state.streetCount = sliderPosToStreetCount(streetSlider.value);
    syncStreetUI();
    renderer.requestRender();
  });

  presetPills.forEach((pill) => {
    pill.addEventListener("click", () => {
      state.streetCount = Number(pill.dataset.streets);
      syncStreetUI();
      renderer.requestRender();
    });
  });

  quizToggle.addEventListener("change", () => {
    state.quizMode = quizToggle.checked;
    syncQuizUI();
    updateInspector();
    renderer.requestRender();
  });

  quizExitBtn.addEventListener("click", () => {
    state.quizMode = false;
    syncQuizUI();
    updateInspector();
    renderer.requestRender();
  });

  natureToggle.addEventListener("change", () => {
    state.showNature = natureToggle.checked;
    renderer.requestRender();
  });

  infraToggle.addEventListener("change", () => {
    state.showInfra = infraToggle.checked;
    renderer.requestRender();
  });

  // Theme Toggle
  themeToggleBtn.addEventListener("click", () => {
    state.theme = state.theme === "light" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", state.theme);
    themeIconSun.classList.toggle("hidden", state.theme === "dark");
    themeIconMoon.classList.toggle("hidden", state.theme === "light");
    buildStadsdeelLegend();
    renderer.refreshTheme();
  });

  // Collapse Sidebar
  collapsePanelBtn.addEventListener("click", () => {
    const collapsed = controlPanel.classList.toggle("collapsed");
    appEl.classList.toggle("panel-is-collapsed", collapsed);
    collapsePanelBtn.title = collapsed ? "Show controls" : "Collapse controls";
    collapsePanelBtn.setAttribute("aria-label", collapsed ? "Show control panel" : "Collapse control panel");
    // Only update fit reference if the user hasn't manually zoomed away
    if (!renderer.isViewModified()) {
      setTimeout(() => renderer.fitWholeCity(true), 60);
    }
  });

  // Visible Streets Drawer Toggle & Filters
  function setStreetListOpen(open) {
    state.streetListOpen = open;
    syncDrawerUI();
    if (!renderer.isViewModified()) {
      setTimeout(() => renderer.fitWholeCity(true), 40);
    }
  }

  toggleStreetListBtn.addEventListener("click", () => {
    setStreetListOpen(!state.streetListOpen);
  });

  closeStreetListBtn.addEventListener("click", () => {
    setStreetListOpen(false);
  });

  streetListFilterInput.addEventListener("input", () => {
    state.listQuery = streetListFilterInput.value;
    renderStreetList();
  });

  streetListDistrictSelect.addEventListener("change", () => {
    state.listDistrict = streetListDistrictSelect.value;
    renderStreetList();
  });

  // Map Zoom / Reset Buttons
  zoomInBtn.addEventListener("click", () => {
    const cx = (renderer.width + renderer.getSidebarInset() - renderer.getRightInset()) / 2;
    renderer.zoomAt(cx, renderer.height / 2, 1.45);
  });

  zoomOutBtn.addEventListener("click", () => {
    const cx = (renderer.width + renderer.getSidebarInset() - renderer.getRightInset()) / 2;
    renderer.zoomAt(cx, renderer.height / 2, 1 / 1.45);
  });

  const doReset = () => {
    renderer.fitWholeCity(true);
    resetViewBtn.classList.remove("is-dirty");
  };
  resetViewBtn.addEventListener("click", doReset);
  fullCityFooterBtn.addEventListener("click", doReset);

  // Quick Search
  let activeResultIdx = -1;
  let currentMatches = [];

  function selectSearchMatch(m) {
    if (!m) return;
    if (m.type === "area") {
      if (state.areaLevel !== m.level) {
        state.areaLevel = m.level;
        syncAreaUI();
      }
      state.selected = { type: "area", level: m.level, key: m.key, item: m.item };
    } else {
      if (state.streetCount < m.item.rank) {
        state.streetCount = Math.min(MAX_STREETS, m.item.rank);
        syncStreetUI();
      }
      state.selected = { type: "street", item: m.item };
    }
    searchResults.classList.add("hidden");
    searchInput.blur();
    syncStreetListHighlights(true);
    updateInspector();
    renderer.requestRender();
  }

  function renderSearchResults(q) {
    const query = q.trim().toLowerCase();
    searchWrap.classList.toggle("has-query", query.length > 0);
    searchClearBtn.classList.toggle("hidden", query.length === 0);
    if (!query) {
      searchResults.classList.add("hidden");
      currentMatches = [];
      activeResultIdx = -1;
      return;
    }
    const matches = [];
    for (let i = 0; i < searchIndex.length; i++) {
      const entry = searchIndex[i];
      const pos = entry.norm.indexOf(query);
      if (pos === -1) continue;
      // Prefix matches first, then higher importance / official level
      const rankScore = (pos === 0 ? 0 : 10) + entry.priority;
      matches.push({ entry, rankScore });
    }
    matches.sort((a, b) => a.rankScore - b.rankScore);
    currentMatches = matches.slice(0, 12).map((x) => x.entry);
    activeResultIdx = currentMatches.length > 0 ? 0 : -1;

    if (currentMatches.length === 0) {
      searchResults.innerHTML = `<div class="search-empty">No areas or ranked streets match “${escapeHtml(q)}”</div>`;
    } else {
      searchResults.innerHTML = currentMatches
        .map(
          (m, i) => `
            <button type="button" class="search-item ${i === 0 ? "active" : ""}" data-idx="${i}" role="option">
              <span class="search-item-main">
                <span class="search-item-name">${escapeHtml(m.name)}</span>
                <span class="search-item-sub">${escapeHtml(m.sub)}</span>
              </span>
              <span class="search-item-tag">${escapeHtml(m.tag)}</span>
            </button>`
        )
        .join("");
      searchResults.querySelectorAll(".search-item").forEach((btn) => {
        btn.addEventListener("mousedown", (e) => {
          e.preventDefault();
          selectSearchMatch(currentMatches[Number(btn.dataset.idx)]);
        });
      });
    }
    searchResults.classList.remove("hidden");
  }

  searchInput.addEventListener("input", () => renderSearchResults(searchInput.value));
  searchInput.addEventListener("focus", () => {
    if (searchInput.value.trim()) renderSearchResults(searchInput.value);
  });
  searchInput.addEventListener("blur", () => {
    setTimeout(() => searchResults.classList.add("hidden"), 120);
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" && currentMatches.length) {
      e.preventDefault();
      activeResultIdx = (activeResultIdx + 1) % currentMatches.length;
      searchResults.querySelectorAll(".search-item").forEach((el, i) => {
        el.classList.toggle("active", i === activeResultIdx);
      });
    } else if (e.key === "ArrowUp" && currentMatches.length) {
      e.preventDefault();
      activeResultIdx = (activeResultIdx - 1 + currentMatches.length) % currentMatches.length;
      searchResults.querySelectorAll(".search-item").forEach((el, i) => {
        el.classList.toggle("active", i === activeResultIdx);
      });
    } else if (e.key === "Enter" && activeResultIdx >= 0) {
      e.preventDefault();
      selectSearchMatch(currentMatches[activeResultIdx]);
    } else if (e.key === "Escape") {
      searchInput.value = "";
      renderSearchResults("");
      searchInput.blur();
    }
  });
  searchClearBtn.addEventListener("click", () => {
    searchInput.value = "";
    renderSearchResults("");
    searchInput.focus();
  });

  // Global Keyboard Shortcuts
  document.addEventListener("keydown", (e) => {
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (e.key === "/") {
      e.preventDefault();
      if (controlPanel.classList.contains("collapsed")) {
        collapsePanelBtn.click();
      }
      searchInput.focus();
    } else if (e.key === "r" || e.key === "R") {
      doReset();
    } else if (e.key === "s" || e.key === "S") {
      setStreetListOpen(!state.streetListOpen);
    } else if (e.key === "l" || e.key === "L") {
      state.quizMode = !state.quizMode;
      syncQuizUI();
      updateInspector();
      renderer.requestRender();
    } else if (e.key === "Escape") {
      state.selected = null;
      syncStreetListHighlights(false);
      updateInspector();
      renderer.requestRender();
    }
  });

  // Resize handling
  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const wasModified = renderer.isViewModified();
      renderer.resize();
      if (!wasModified) renderer.fitWholeCity(false);
      else renderer.requestRender();
    }, 60);
  });

  // Initial boot
  buildStadsdeelLegend();
  syncAreaUI();
  syncStreetUI();
  syncDrawerUI();
  syncQuizUI();
  renderer.resize();
  renderer.fitWholeCity(false);
})();
