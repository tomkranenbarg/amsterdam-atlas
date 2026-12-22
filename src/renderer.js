/* =========================================================================
   Amsterdam Atlas — High-DPI Cartographic Canvas Renderer
   ========================================================================= */

(function (global) {
  "use strict";

  const { AREA_LEVEL_KEYS, areaFillColor } = global.AMS_OVERLAYS;

  // Web Mercator helpers (normalized world coordinates [0, 1])
  function lonToX(lon) {
    return (lon + 180) / 360;
  }

  function latToY(lat) {
    const rad = (lat * Math.PI) / 180;
    return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
  }

  function xToLon(x) {
    return x * 360 - 180;
  }

  function yToLat(y) {
    const n = Math.PI - 2 * Math.PI * y;
    return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  }

  const EARTH_CIRC_M = 40075016.686;
  const AMS_COS_LAT = Math.cos((52.3676 * Math.PI) / 180);

  function readThemePalette() {
    const cs = getComputedStyle(document.documentElement);
    const get = (v) => cs.getPropertyValue(v).trim();
    return {
      backdrop: get("--map-backdrop"),
      land: get("--map-land"),
      landStroke: get("--map-land-stroke"),
      water: get("--map-water"),
      canal: get("--map-canal"),
      park: get("--map-park"),
      parkLabel: get("--map-park-label"),
      motorway: get("--map-motorway"),
      motorwayCasing: get("--map-motorway-casing"),
      rail: get("--map-rail"),
      stationFill: get("--map-station-fill"),
      stationStroke: get("--map-station-stroke"),
      areaBorder: get("--map-area-border"),
      parentBorder: get("--map-parent-border"),
      labelInk: get("--map-label-ink"),
      labelHalo: get("--map-label-halo"),
      streetHalo: get("--map-street-halo"),
      t1: get("--map-street-t1"),
      t2: get("--map-street-t2"),
      t3: get("--map-street-t3"),
      t4: get("--map-street-t4"),
      highlight: get("--map-highlight"),
      highlightGlow: get("--map-highlight-glow"),
    };
  }

  // Simple fast screen-space AABB collision index for labels
  class LabelCollider {
    constructor() {
      this.boxes = [];
    }

    canPlace(x1, y1, x2, y2, pad = 2) {
      const ax1 = x1 - pad, ay1 = y1 - pad, ax2 = x2 + pad, ay2 = y2 + pad;
      for (let i = 0; i < this.boxes.length; i++) {
        const b = this.boxes[i];
        if (!(ax2 < b[0] || ax1 > b[2] || ay2 < b[1] || ay1 > b[3])) {
          return false;
        }
      }
      return true;
    }

    place(x1, y1, x2, y2) {
      this.boxes.push([x1, y1, x2, y2]);
    }
  }

  class AmsterdamRenderer {
    constructor(canvas, data, getState) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.data = data;
      this.getState = getState;

      this.width = 1;
      this.height = 1;
      this.dpr = Math.min(window.devicePixelRatio || 1, 2);

      // Camera state in normalized Web Mercator space
      this.centerX = 0;
      this.centerY = 0;
      this.scale = 1; // pixels per world unit [0, 1]

      // Saved full-city camera for "isDirty" check & reset
      this.fitScale = 1;
      this.fitCenterX = 0;
      this.fitCenterY = 0;

      // Subtle animation target
      this.animId = null;
      this.rafPending = false;
      this.palette = readThemePalette();
    }

    refreshTheme() {
      this.palette = readThemePalette();
      this.requestRender();
    }

    getSidebarInset() {
      const panel = document.getElementById("controlPanel");
      if (!panel || panel.classList.contains("collapsed")) return 18;
      const rect = panel.getBoundingClientRect();
      return Math.min(rect.width + 26, this.width * 0.42);
    }

    getRightInset() {
      const drawer = document.getElementById("streetListDrawer");
      if (!drawer || drawer.classList.contains("hidden")) return 56;
      const rect = drawer.getBoundingClientRect();
      return Math.min(rect.width + 26, this.width * 0.34);
    }

    resize() {
      const rect = this.canvas.parentElement.getBoundingClientRect();
      this.width = Math.max(1, Math.floor(rect.width));
      this.height = Math.max(1, Math.floor(rect.height));
      this.dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.canvas.width = Math.floor(this.width * this.dpr);
      this.canvas.height = Math.floor(this.height * this.dpr);
      this.canvas.style.width = this.width + "px";
      this.canvas.style.height = this.height + "px";
    }

    computeFitForBounds(bounds, padPx = 28) {
      const [minLon, minLat, maxLon, maxLat] = bounds;
      const x1 = lonToX(minLon), x2 = lonToX(maxLon);
      const y1 = latToY(maxLat), y2 = latToY(minLat);
      const worldW = Math.max(1e-6, x2 - x1);
      const worldH = Math.max(1e-6, y2 - y1);

      const leftInset = this.getSidebarInset();
      const rightInset = this.getRightInset();
      const availW = Math.max(160, this.width - leftInset - rightInset - padPx * 2);
      const availH = Math.max(160, this.height - padPx * 2 - 20);

      const scale = Math.min(availW / worldW, availH / worldH);
      // Shift centerX slightly so the map visually centers between left panel and right drawer
      const midWorldX = (x1 + x2) / 2;
      const midWorldY = (y1 + y2) / 2;
      const screenCenterOffset = (leftInset - rightInset) / 2;
      const centerX = midWorldX - screenCenterOffset / scale;
      const centerY = midWorldY;

      return { centerX, centerY, scale };
    }

    fitWholeCity(animate = false) {
      const target = this.computeFitForBounds(this.data.basemap.bounds, 26);
      this.fitScale = target.scale;
      this.fitCenterX = target.centerX;
      this.fitCenterY = target.centerY;
      if (animate) {
        this.animateTo(target.centerX, target.centerY, target.scale, 340);
      } else {
        this.cancelAnim();
        this.centerX = target.centerX;
        this.centerY = target.centerY;
        this.scale = target.scale;
        this.requestRender();
      }
    }

    zoomToBounds(bounds, padPx = 70) {
      const target = this.computeFitForBounds(bounds, padPx);
      const maxS = this.fitScale * 18;
      const clampedScale = Math.min(maxS, Math.max(this.fitScale * 0.9, target.scale));
      this.animateTo(target.centerX, target.centerY, clampedScale, 380);
    }

    cancelAnim() {
      if (this.animId !== null) {
        cancelAnimationFrame(this.animId);
        this.animId = null;
      }
    }

    animateTo(tx, ty, ts, duration = 340) {
      this.cancelAnim();
      const sx = this.centerX, sy = this.centerY, ss = this.scale;
      const t0 = performance.now();
      const tick = (now) => {
        const p = Math.min(1, (now - t0) / duration);
        // Ease-out cubic
        const e = 1 - Math.pow(1 - p, 3);
        this.centerX = sx + (tx - sx) * e;
        this.centerY = sy + (ty - sy) * e;
        this.scale = ss * Math.pow(ts / ss, e);
        this.render();
        if (p < 1) {
          this.animId = requestAnimationFrame(tick);
        } else {
          this.animId = null;
          if (this.onViewChange) this.onViewChange();
        }
      };
      this.animId = requestAnimationFrame(tick);
    }

    project(lon, lat) {
      return [
        (lonToX(lon) - this.centerX) * this.scale + this.width / 2,
        (latToY(lat) - this.centerY) * this.scale + this.height / 2,
      ];
    }

    unproject(sx, sy) {
      const wx = (sx - this.width / 2) / this.scale + this.centerX;
      const wy = (sy - this.height / 2) / this.scale + this.centerY;
      return [xToLon(wx), yToLat(wy)];
    }

    zoomAt(sx, sy, factor) {
      this.cancelAnim();
      const minScale = this.fitScale * 0.85;
      const maxScale = this.fitScale * 24;
      const newScale = Math.max(minScale, Math.min(maxScale, this.scale * factor));
      if (Math.abs(newScale - this.scale) < 1e-3) return;
      const wx = (sx - this.width / 2) / this.scale + this.centerX;
      const wy = (sy - this.height / 2) / this.scale + this.centerY;
      this.scale = newScale;
      this.centerX = wx - (sx - this.width / 2) / this.scale;
      this.centerY = wy - (sy - this.height / 2) / this.scale;
      this.requestRender();
      if (this.onViewChange) this.onViewChange();
    }

    panBy(dx, dy) {
      this.cancelAnim();
      this.centerX -= dx / this.scale;
      this.centerY -= dy / this.scale;
      this.requestRender();
      if (this.onViewChange) this.onViewChange();
    }

    getZoomRatio() {
      return this.fitScale > 0 ? this.scale / this.fitScale : 1;
    }

    isViewModified() {
      const ratio = this.getZoomRatio();
      const dx = Math.abs(this.centerX - this.fitCenterX) * this.scale;
      const dy = Math.abs(this.centerY - this.fitCenterY) * this.scale;
      return Math.abs(ratio - 1) > 0.04 || dx > 12 || dy > 12;
    }

    getMetersPerPixel() {
      return (EARTH_CIRC_M * AMS_COS_LAT) / this.scale;
    }

    requestRender() {
      if (this.rafPending) return;
      this.rafPending = true;
      requestAnimationFrame(() => {
        this.rafPending = false;
        this.render();
      });
    }

    // Fast path helper for flat [lon, lat, ...] ring/polyline
    traceRing(ctx, ring) {
      if (ring.length < 4) return;
      const s = this.scale, cx = this.centerX, cy = this.centerY;
      const hw = this.width / 2, hh = this.height / 2;
      ctx.moveTo(
        (lonToX(ring[0]) - cx) * s + hw,
        (latToY(ring[1]) - cy) * s + hh
      );
      for (let i = 2; i < ring.length; i += 2) {
        ctx.lineTo(
          (lonToX(ring[i]) - cx) * s + hw,
          (latToY(ring[i + 1]) - cy) * s + hh
        );
      }
    }

    tracePolys(ctx, polys) {
      for (let p = 0; p < polys.length; p++) {
        const rings = polys[p];
        for (let r = 0; r < rings.length; r++) {
          this.traceRing(ctx, rings[r]);
          ctx.closePath();
        }
      }
    }

    bboxVisible(b, pad = 20) {
      const p1 = this.project(b[0], b[3]);
      const p2 = this.project(b[2], b[1]);
      return !(
        p2[0] < -pad || p1[0] > this.width + pad ||
        p2[1] < -pad || p1[1] > this.height + pad
      );
    }

    render() {
      const ctx = this.ctx;
      const pal = this.palette;
      const state = this.getState();
      const bm = this.data.basemap;
      const zr = this.getZoomRatio();

      ctx.save();
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

      // 1. Backdrop
      ctx.fillStyle = pal.backdrop;
      ctx.fillRect(0, 0, this.width, this.height);

      // Subtle outer IJ/water feel when nature layer is on
      if (state.showNature) {
        ctx.beginPath();
        for (let i = 0; i < bm.water.length; i++) {
          this.tracePolys(ctx, [bm.water[i]]);
        }
        ctx.fillStyle = pal.water;
        ctx.fill("evenodd");
      }

      // 2. Official 8-stadsdeel municipal silhouette land base
      ctx.beginPath();
      this.tracePolys(ctx, bm.silhouette);
      ctx.fillStyle = pal.land;
      ctx.fill("evenodd");
      ctx.strokeStyle = pal.landStroke;
      ctx.lineWidth = 1.2;
      ctx.stroke();

      // 3. Area Overlay Fills (under water & parks so canals stay vivid!)
      const activeLevelKey = AREA_LEVEL_KEYS[state.areaLevel];
      const activeAreas = activeLevelKey ? this.data.areas[activeLevelKey] : null;
      if (activeAreas) {
        for (let i = 0; i < activeAreas.length; i++) {
          const item = activeAreas[i];
          if (!this.bboxVisible(item.bbox, 10)) continue;
          let op = state.areaOpacity;
          if (state.legendHighlightSd && item.stadsdeelCode === state.legendHighlightSd) {
            op = Math.min(0.75, op + 0.25);
          } else if (state.legendHighlightSd && item.stadsdeelCode !== state.legendHighlightSd) {
            op = op * 0.28;
          }
          ctx.beginPath();
          this.tracePolys(ctx, item.polys);
          ctx.fillStyle = areaFillColor(item, state.areaLevel, state.theme, op);
          ctx.fill("evenodd");
        }
      }

      // 4. Nature context: Parks, Water polygons & Iconic canal centerlines
      if (state.showNature) {
        // Parks
        ctx.beginPath();
        for (let i = 0; i < bm.parks.length; i++) {
          this.tracePolys(ctx, [bm.parks[i]]);
        }
        ctx.fillStyle = pal.park;
        ctx.globalAlpha = activeAreas ? 0.62 : 0.92;
        ctx.fill("evenodd");
        ctx.globalAlpha = 1;

        // Water bodies inside Amsterdam (Het IJ, Sloterplas, Nieuwe Meer, Gaasperplas)
        ctx.beginPath();
        for (let i = 0; i < bm.water.length; i++) {
          this.tracePolys(ctx, [bm.water[i]]);
        }
        ctx.fillStyle = pal.water;
        ctx.fill("evenodd");

        // Canal & river lines (Grachtengordel, Amstel, Singel)
        ctx.beginPath();
        for (let i = 0; i < bm.canals.length; i++) {
          this.traceRing(ctx, bm.canals[i]);
        }
        ctx.strokeStyle = pal.canal;
        ctx.lineWidth = Math.max(0.75, Math.min(2.1, 0.85 * Math.pow(zr, 0.45)));
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.stroke();
      }

      // 5. Quiet infrastructure context: Rail + Motorways (A10/A2/A4/A9)
      if (state.showInfra) {
        // Railways
        ctx.save();
        ctx.beginPath();
        for (let i = 0; i < bm.rails.length; i++) {
          this.traceRing(ctx, bm.rails[i]);
        }
        ctx.strokeStyle = pal.rail;
        ctx.lineWidth = Math.max(0.85, Math.min(1.6, 0.95 * Math.pow(zr, 0.3)));
        ctx.setLineDash([4, 3]);
        ctx.stroke();
        ctx.restore();

        // Motorways (casing + quiet warm fill)
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        for (let i = 0; i < bm.motorways.length; i++) {
          this.traceRing(ctx, bm.motorways[i]);
        }
        const mwWidth = Math.max(2.0, Math.min(5.0, 2.2 * Math.pow(zr, 0.4)));
        ctx.strokeStyle = pal.motorwayCasing;
        ctx.lineWidth = mwWidth + 1.8;
        ctx.stroke();
        ctx.strokeStyle = pal.motorway;
        ctx.lineWidth = mwWidth;
        ctx.stroke();
      }

      // 6. Area Borders (active granularity + stronger parent Stadsdeel boundaries)
      if (activeAreas) {
        ctx.beginPath();
        for (let i = 0; i < activeAreas.length; i++) {
          const item = activeAreas[i];
          if (!this.bboxVisible(item.bbox, 10)) continue;
          this.tracePolys(ctx, item.polys);
        }
        ctx.strokeStyle = pal.areaBorder;
        ctx.lineWidth =
          state.areaLevel === 1 ? 1.55 :
          state.areaLevel === 2 ? 1.15 :
          state.areaLevel === 3 ? 0.85 : 0.65;
        ctx.lineJoin = "round";
        ctx.stroke();

        // Draw faint parent Stadsdeel outlines for hierarchy reinforcement
        if (state.areaLevel >= 2) {
          ctx.beginPath();
          const sds = this.data.areas.stadsdelen;
          for (let i = 0; i < sds.length; i++) {
            this.tracePolys(ctx, sds[i].polys);
          }
          ctx.strokeStyle = pal.parentBorder;
          ctx.lineWidth = state.areaLevel >= 3 ? 1.6 : 1.8;
          ctx.stroke();
        }
      }

      // Highlight selected / hovered area outline cleanly
      const drawAreaHighlight = (area, isLocked) => {
        if (!area) return;
        ctx.save();
        ctx.beginPath();
        this.tracePolys(ctx, area.polys);
        ctx.fillStyle = pal.highlightGlow;
        ctx.globalAlpha = isLocked ? 0.35 : 0.22;
        ctx.fill("evenodd");
        ctx.globalAlpha = 1;
        ctx.strokeStyle = pal.highlight;
        ctx.lineWidth = isLocked ? 2.6 : 2.0;
        ctx.lineJoin = "round";
        ctx.stroke();
        ctx.restore();
      };

      const activeHoveredArea = state.hovered && state.hovered.type === "area" ? state.hovered.item : null;
      const activeSelectedArea = state.selected && state.selected.type === "area" ? state.selected.item : null;
      if (activeHoveredArea && activeHoveredArea !== activeSelectedArea) {
        drawAreaHighlight(activeHoveredArea, false);
      }
      if (activeSelectedArea) {
        drawAreaHighlight(activeSelectedArea, true);
      }

      // 7. Ranked Streets Overlay (drawn in reverse rank so #1 renders on top!)
      const limit = Math.min(state.streetCount, this.data.streets.length);
      if (limit > 0) {
        const zoomBoost = Math.pow(zr, 0.38);
        ctx.lineCap = "round";
        ctx.lineJoin = "round";

        // Group by tier for fast batched strokes
        const tierStyles = [
          null,
          { color: pal.t1, width: Math.min(5.8, 3.0 * zoomBoost), halo: 2.0 },
          { color: pal.t2, width: Math.min(4.4, 2.2 * zoomBoost), halo: 1.6 },
          { color: pal.t3, width: Math.min(3.3, 1.55 * zoomBoost), halo: 1.1 },
          { color: pal.t4, width: Math.min(2.4, 1.05 * zoomBoost), halo: 0.7 },
        ];

        for (let tier = 4; tier >= 1; tier--) {
          const stStyle = tierStyles[tier];
          // Check if any street in this tier is visible
          ctx.beginPath();
          let any = false;
          for (let i = limit - 1; i >= 0; i--) {
            const st = this.data.streets[i];
            if (st.tier !== tier) continue;
            if (!this.bboxVisible(st.bbox, 16)) continue;
            any = true;
            for (let l = 0; l < st.lines.length; l++) {
              this.traceRing(ctx, st.lines[l]);
            }
          }
          if (!any) continue;

          // Subtle casing halo keeps streets crisp over colored district fills
          ctx.strokeStyle = pal.streetHalo;
          ctx.lineWidth = stStyle.width + stStyle.halo;
          ctx.stroke();

          ctx.strokeStyle = stStyle.color;
          ctx.lineWidth = stStyle.width;
          ctx.stroke();
        }
      }

      // Highlight hovered / selected street (works even if outside current slider count via search!)
      const drawStreetHighlight = (st, isLocked) => {
        if (!st) return;
        ctx.save();
        ctx.beginPath();
        for (let l = 0; l < st.lines.length; l++) {
          this.traceRing(ctx, st.lines[l]);
        }
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.strokeStyle = pal.highlightGlow;
        ctx.lineWidth = isLocked ? 10 : 8;
        ctx.stroke();
        ctx.strokeStyle = pal.labelHalo;
        ctx.lineWidth = isLocked ? 5.6 : 4.8;
        ctx.stroke();
        ctx.strokeStyle = pal.highlight;
        ctx.lineWidth = isLocked ? 3.8 : 3.2;
        ctx.stroke();
        ctx.restore();
      };

      const activeHoveredStreet = state.hovered && state.hovered.type === "street" ? state.hovered.item : null;
      const activeSelectedStreet = state.selected && state.selected.type === "street" ? state.selected.item : null;
      if (activeHoveredStreet && activeHoveredStreet !== activeSelectedStreet) {
        drawStreetHighlight(activeHoveredStreet, false);
      }
      if (activeSelectedStreet) {
        drawStreetHighlight(activeSelectedStreet, true);
      }

      // 8. Major NS train station dots (quiet spatial anchors)
      if (state.showInfra) {
        for (let i = 0; i < bm.stations.length; i++) {
          const stn = bm.stations[i];
          const [sx, sy] = this.project(stn.pt[0], stn.pt[1]);
          if (sx < -20 || sx > this.width + 20 || sy < -20 || sy > this.height + 20) continue;
          ctx.beginPath();
          ctx.arc(sx, sy, Math.min(4.2, 2.7 + zr * 0.25), 0, Math.PI * 2);
          ctx.fillStyle = pal.stationFill;
          ctx.fill();
          ctx.strokeStyle = pal.stationStroke;
          ctx.lineWidth = 1.4;
          ctx.stroke();
        }
      }

      // 9. Collision-Free Prioritized Labels (hidden when Quiz Mode is ON!)
      if (!state.quizMode) {
        this.renderLabels(ctx, pal, state, activeAreas, limit, zr);
      } else {
        // Still allow highway shields in quiz mode? No, keep clean so user tests themselves purely.
        // Only show label for explicitly locked/selected feature if desired?
        // Plan: Quiz mode hides map labels while keeping hover-to-reveal tooltip & Inspector active.
      }

      ctx.restore();
      this.updateScaleBar();
    }

    renderLabels(ctx, pal, state, activeAreas, streetLimit, zr) {
      const collider = new LabelCollider();
      const bm = this.data.basemap;

      const drawHaloText = (text, x, y, font, fill, halo, haloW, maxW = null) => {
        ctx.font = font;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const w = ctx.measureText(text).width;
        const hMatch = font.match(/(\d+(?:\.\d+)?)px/);
        const h = hMatch ? parseFloat(hMatch[1]) * 1.15 : 13;
        if (maxW !== null && w > maxW) return false;
        const x1 = x - w / 2, x2 = x + w / 2;
        const y1 = y - h / 2, y2 = y + h / 2;
        if (!collider.canPlace(x1, y1, x2, y2, 3)) return false;
        ctx.lineWidth = haloW;
        ctx.lineJoin = "round";
        ctx.strokeStyle = halo;
        ctx.strokeText(text, x, y);
        ctx.fillStyle = fill;
        ctx.fillText(text, x, y);
        collider.place(x1, y1, x2, y2);
        return true;
      };

      // Priority 0: Locked/selected street or area label always wins!
      if (state.selected) {
        const item = state.selected.item;
        const [sx, sy] = this.project(item.label[0], item.label[1]);
        drawHaloText(
          item.name, sx, sy,
          "700 12.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
          pal.highlight, pal.labelHalo, 4.2
        );
      }
      if (
        state.hovered &&
        state.hovered.fromList &&
        (!state.selected || state.selected.item !== state.hovered.item)
      ) {
        const item = state.hovered.item;
        const [sx, sy] = this.project(item.label[0], item.label[1]);
        drawHaloText(
          item.name, sx, sy,
          "700 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
          pal.highlight, pal.labelHalo, 4.2
        );
      }

      // Priority 1: Highway shields (A10, A2, A4, A9)
      if (state.showInfra) {
        ctx.font = "700 9.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        for (let i = 0; i < bm.motorwayShields.length; i++) {
          const sh = bm.motorwayShields[i];
          const [sx, sy] = this.project(sh.pt[0], sh.pt[1]);
          if (sx < 10 || sx > this.width - 10 || sy < 10 || sy > this.height - 10) continue;
          const tw = ctx.measureText(sh.ref).width + 8;
          const th = 14;
          if (!collider.canPlace(sx - tw / 2, sy - th / 2, sx + tw / 2, sy + th / 2, 2)) continue;
          ctx.fillStyle = state.theme === "dark" ? "#263140" : "#ffffff";
          ctx.strokeStyle = pal.motorway;
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          if (ctx.roundRect) {
            ctx.roundRect(sx - tw / 2, sy - th / 2, tw, th, 4);
          } else {
            ctx.rect(sx - tw / 2, sy - th / 2, tw, th);
          }
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = state.theme === "dark" ? "#b7c4d6" : "#6c5d49";
          ctx.fillText(sh.ref, sx, sy + 0.5);
          collider.place(sx - tw / 2, sy - th / 2, sx + tw / 2, sy + th / 2);
        }
      }

      // Priority 2: Active Area Labels (sorted largest first for clean legibility)
      if (activeAreas) {
        const sorted = activeAreas.slice().sort((a, b) => (b.areaKm2 || 0) - (a.areaKm2 || 0));
        const lvl = state.areaLevel;
        for (let i = 0; i < sorted.length; i++) {
          const a = sorted[i];
          if (!this.bboxVisible(a.bbox, 0)) continue;
          const p1 = this.project(a.bbox[0], a.bbox[3]);
          const p2 = this.project(a.bbox[2], a.bbox[1]);
          const pxW = p2[0] - p1[0];
          const pxH = p2[1] - p1[1];
          // Skip polygons too tiny to read at current zoom
          const minDim = lvl === 1 ? 30 : (lvl === 2 ? 36 : (lvl === 3 ? 38 : 44));
          if (Math.max(pxW, pxH) < minDim) continue;

          const [sx, sy] = this.project(a.label[0], a.label[1]);
          if (sx < 10 || sx > this.width - 10 || sy < 10 || sy > this.height - 10) continue;

          if (lvl === 1) {
            drawHaloText(
              a.name.toUpperCase(), sx, sy,
              "800 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
              pal.labelInk, pal.labelHalo, 4.0
            );
          } else if (lvl === 2) {
            drawHaloText(
              a.name, sx, sy,
              "700 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
              pal.labelInk, pal.labelHalo, 3.6
            );
          } else if (lvl === 3) {
            drawHaloText(
              a.name, sx, sy,
              "600 10px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
              pal.labelInk, pal.labelHalo, 3.2
            );
          } else {
            // Buurten: show names when zoomed in or large enough
            if (Math.max(pxW, pxH) < 58 && zr < 1.7) continue;
            drawHaloText(
              a.name, sx, sy,
              "600 9.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
              pal.labelInk, pal.labelHalo, 3.0
            );
          }
        }
      }

      // Priority 3: Major NS station short labels (when infra on)
      if (state.showInfra && (zr >= 1.1 || streetLimit <= 80)) {
        for (let i = 0; i < bm.stations.length; i++) {
          const stn = bm.stations[i];
          if (zr < 1.2 && !["Centraal", "Zuid", "Sloterdijk", "Amstel", "Bijlmer ArenA"].includes(stn.name)) continue;
          const [sx, sy] = this.project(stn.pt[0], stn.pt[1]);
          if (sx < 20 || sx > this.width - 20 || sy < 20 || sy > this.height - 20) continue;
          drawHaloText(
            stn.name, sx, sy - 10,
            "600 9.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
            pal.stationStroke, pal.labelHalo, 3.0
          );
        }
      }

      // Priority 4: Ranked Street Labels (in rank order #1 → #limit!)
      if (streetLimit > 0) {
        // Cap simultaneous visible labels gracefully by zoom so whole-city stays readable
        const maxLabels = Math.min(streetLimit, Math.round(28 + zr * 42));
        let placedCount = 0;

        for (let i = 0; i < streetLimit && placedCount < maxLabels; i++) {
          const st = this.data.streets[i];
          if (!this.bboxVisible(st.bbox, 10)) continue;
          const [sx, sy] = this.project(st.label[0], st.label[1]);
          if (sx < 20 || sx > this.width - 20 || sy < 20 || sy > this.height - 20) continue;

          // At full-city view, prioritize Tier 1–2 labels first; reveal Tier 3–4 freely as zoom increases
          const fontSize = st.tier === 1 ? 10.5 : (st.tier === 2 ? 9.8 : 9.2);
          const weight = st.tier === 1 ? 700 : 600;
          const color =
            st.tier === 1 ? pal.t1 :
            st.tier === 2 ? pal.t2 :
            st.tier === 3 ? pal.t3 : pal.t4;

          const font = `${weight} ${fontSize}px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`;
          ctx.font = font;
          const tw = ctx.measureText(st.name).width;
          const th = fontSize + 2;

          // Use subtle horizontal label with halo for clean scannability on overview map
          // (rotated labels only when zoomed in close along angled streets)
          const useAngle = zr >= 1.85 && Math.abs(st.angle) > 0.12 && Math.abs(st.angle) < 1.25;
          if (!useAngle) {
            if (drawHaloText(st.name, sx, sy, font, color, pal.labelHalo, 3.4)) {
              placedCount++;
            }
          } else {
            // Projected axis-aligned bounding box for collision check
            const c = Math.abs(Math.cos(st.angle));
            const s = Math.abs(Math.sin(st.angle));
            const bw = tw * c + th * s;
            const bh = tw * s + th * c;
            if (!collider.canPlace(sx - bw / 2, sy - bh / 2, sx + bw / 2, sy + bh / 2, 2)) continue;
            ctx.save();
            ctx.translate(sx, sy);
            ctx.rotate(st.angle);
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.lineWidth = 3.2;
            ctx.lineJoin = "round";
            ctx.strokeStyle = pal.labelHalo;
            ctx.strokeText(st.name, 0, 0);
            ctx.fillStyle = color;
            ctx.fillText(st.name, 0, 0);
            ctx.restore();
            collider.place(sx - bw / 2, sy - bh / 2, sx + bw / 2, sy + bh / 2);
            placedCount++;
          }
        }
      }

      // Priority 5: Subtle italic park labels for major parks
      if (state.showNature && zr >= 0.95) {
        for (let i = 0; i < bm.parkLabels.length; i++) {
          const pk = bm.parkLabels[i];
          const [sx, sy] = this.project(pk.label[0], pk.label[1]);
          if (sx < 15 || sx > this.width - 15 || sy < 15 || sy > this.height - 15) continue;
          drawHaloText(
            pk.name, sx, sy,
            "italic 600 9.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
            pal.parkLabel, pal.labelHalo, 2.8
          );
        }
      }
    }

    updateScaleBar() {
      const lbl = document.getElementById("scaleBarLabel");
      const line = document.getElementById("scaleBarLine");
      if (!lbl || !line) return;
      const mpp = this.getMetersPerPixel();
      const targetMeters = mpp * 96;
      const niceSteps = [100, 200, 250, 500, 1000, 2000, 2500, 5000];
      let chosen = niceSteps[0];
      for (const s of niceSteps) {
        if (s <= targetMeters * 1.25) chosen = s;
      }
      const px = Math.max(36, Math.round(chosen / mpp));
      line.style.width = px + "px";
      lbl.textContent = chosen >= 1000 ? `${chosen / 1000} km` : `${chosen} m`;
    }
  }

  global.AmsterdamRenderer = AmsterdamRenderer;
})(window);
