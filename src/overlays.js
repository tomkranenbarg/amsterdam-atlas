/* =========================================================================
   Amsterdam Atlas — Extensible Overlay Registry & Stadsdeel Palette
   Additional overlays (e.g., Tram/Metro, Parks, Landmarks) can register here
   without modifying the core renderer loop.
   ========================================================================= */

(function (global) {
  "use strict";

  // Harmonious muted cartographic HSL hues per official Stadsdeel code
  const STADSDEEL_PALETTE = {
    A: { name: "Centrum",    h: 20,  s: 52, lLight: 73, lDark: 34, dotLight: "#d89a7a", dotDark: "#9c563a" },
    E: { name: "West",       h: 168, s: 34, lLight: 72, lDark: 31, dotLight: "#80b8ad", dotDark: "#3e7d71" },
    F: { name: "Nieuw-West", h: 210, s: 44, lLight: 74, lDark: 33, dotLight: "#86aed6", dotDark: "#436d98" },
    K: { name: "Zuid",       h: 348, s: 42, lLight: 76, lDark: 35, dotLight: "#d99ea9", dotDark: "#964f5e" },
    M: { name: "Oost",       h: 138, s: 30, lLight: 73, lDark: 30, dotLight: "#93c2a1", dotDark: "#427350" },
    N: { name: "Noord",      h: 44,  s: 54, lLight: 74, lDark: 34, dotLight: "#dcc07b", dotDark: "#917534" },
    T: { name: "Zuidoost",   h: 232, s: 32, lLight: 75, lDark: 34, dotLight: "#9aa5cf", dotDark: "#4f5b8a" },
    B: { name: "Westpoort",  h: 210, s: 10, lLight: 78, lDark: 32, dotLight: "#b8c0c8", dotDark: "#535d67" },
  };

  const AREA_LEVEL_KEYS = [null, "stadsdelen", "gebieden", "wijken", "buurten"];
  const AREA_LEVEL_LABELS = ["Off", "Stadsdelen", "Gebieden", "Wijken", "Buurten"];
  const AREA_LEVEL_SINGULAR = ["", "Stadsdeel", "Gebied", "Wijk", "Buurt"];

  // Deterministic subtle tonal variation for child polygons inside their parent Stadsdeel
  function hashCode(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return Math.abs(h);
  }

  function areaFillColor(item, level, theme, opacity) {
    const pal = STADSDEEL_PALETTE[item.stadsdeelCode] || STADSDEEL_PALETTE.B;
    const isDark = theme === "dark";
    let h = pal.h;
    let s = pal.s;
    let l = isDark ? pal.lDark : pal.lLight;

    if (item.isNonGgw) {
      s = Math.min(s, 10);
      l = isDark ? 27 : 78;
    } else if (level >= 2) {
      const hash = hashCode(item.code || item.name);
      const lShift = ((hash % 15) - 7) * 1.15; // ±8% lightness shift
      const hShift = ((hash >> 4) % 11) - 5;   // ±5° hue shift
      h = (h + hShift + 360) % 360;
      l = Math.max(18, Math.min(86, l + lShift));
    }
    return `hsla(${h}, ${s}%, ${l}%, ${opacity})`;
  }

  function stadsdeelDotColor(code, theme) {
    const pal = STADSDEEL_PALETTE[code] || STADSDEEL_PALETTE.B;
    return theme === "dark" ? pal.dotDark : pal.dotLight;
  }

  // Geometry helpers
  function pointInRing(lon, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      const xi = ring[i], yi = ring[i + 1];
      const xj = ring[j], yj = ring[j + 1];
      const intersect =
        (yi > lat) !== (yj > lat) &&
        lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function pointInArea(lon, lat, area) {
    const b = area.bbox;
    if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) return false;
    for (const poly of area.polys) {
      if (pointInRing(lon, lat, poly[0])) {
        let inHole = false;
        for (let k = 1; k < poly.length; k++) {
          if (pointInRing(lon, lat, poly[k])) {
            inHole = true;
            break;
          }
        }
        if (!inHole) return true;
      }
    }
    return false;
  }

  function distToSegmentSq(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq > 0 ? ((px - x1) * dx + (py - y1) * dy) / lenSq : 0;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const nx = x1 + t * dx;
    const ny = y1 + t * dy;
    return (px - nx) * (px - nx) + (py - ny) * (py - ny);
  }

  // Extensible OverlayRegistry
  class OverlayRegistry {
    constructor() {
      this._overlays = [];
    }

    register(overlay) {
      this._overlays.push(overlay);
      this._overlays.sort((a, b) => a.order - b.order);
    }

    get(id) {
      return this._overlays.find((o) => o.id === id) || null;
    }

    all() {
      return this._overlays;
    }
  }

  // Create default registry for Areas + Ranked Streets
  function createDefaultRegistry(data) {
    const registry = new OverlayRegistry();

    // 1. Official Administrative Areas Overlay
    registry.register({
      id: "areas",
      name: "Official Areas",
      order: 10,
      hitTest(lon, lat, _sx, _sy, _proj, state) {
        const key = AREA_LEVEL_KEYS[state.areaLevel];
        if (!key) return null;
        const list = data.areas[key];
        for (let i = 0; i < list.length; i++) {
          if (pointInArea(lon, lat, list[i])) {
            return { type: "area", level: state.areaLevel, key, item: list[i] };
          }
        }
        return null;
      },
      // Rendering is split across fill (under water/parks) & border (over water/parks)
      // inside Renderer so canals and parks remain crystal clear.
    });

    // 2. Ranked Streets Overlay
    registry.register({
      id: "streets",
      name: "Important Streets",
      order: 30,
      hitTest(_lon, _lat, sx, sy, project, state) {
        if (state.streetCount <= 0) return null;
        const maxDistSq = 9 * 9;
        const visible = data.streets;
        const limit = Math.min(state.streetCount, visible.length);
        let best = null;
        let bestDistSq = maxDistSq;

        // Check in rank order; on close ties, favor higher importance street
        for (let i = 0; i < limit; i++) {
          const st = visible[i];
          const b = st.bbox;
          const pMin = project(b[0], b[3]);
          const pMax = project(b[2], b[1]);
          if (
            sx < pMin[0] - 12 || sx > pMax[0] + 12 ||
            sy < pMin[1] - 12 || sy > pMax[1] + 12
          ) {
            continue;
          }
          for (const line of st.lines) {
            let [px1, py1] = project(line[0], line[1]);
            for (let k = 2; k < line.length; k += 2) {
              const [px2, py2] = project(line[k], line[k + 1]);
              const dSq = distToSegmentSq(sx, sy, px1, py1, px2, py2);
              // Give tiny advantage to higher-ranked streets
              const adjusted = dSq + i * 0.015;
              if (dSq <= maxDistSq && (!best || adjusted < bestDistSq)) {
                bestDistSq = adjusted;
                best = { type: "street", item: st };
              }
              px1 = px2;
              py1 = py2;
            }
          }
        }
        return best;
      },
    });

    return registry;
  }

  global.AMS_OVERLAYS = {
    STADSDEEL_PALETTE,
    AREA_LEVEL_KEYS,
    AREA_LEVEL_LABELS,
    AREA_LEVEL_SINGULAR,
    areaFillColor,
    stadsdeelDotColor,
    OverlayRegistry,
    createDefaultRegistry,
  };
})(window);
