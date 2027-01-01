/*
 * UI/UX intentionally aligned with:
 * - www/smhi-alert-card.js
 * - www/krisinformation-alert-card.js
 */
// Använd HA:s inbyggda Lit om tillgängligt, annars fallback till CDN.
const getLit = async () => {
  if (window.LitElement && window.litHtml) {
    return {
      LitElement: window.LitElement,
      html: window.litHtml.html,
      css: window.litHtml.css,
    };
  }

  // Try known HA frontend classes without waiting forever.
  const candidates = ['ha-panel-lovelace', 'hui-masonry-view', 'hui-view'];
  for (const name of candidates) {
    const el = customElements.get(name);
    if (!el) {
      continue;
    }
    const base = Object.getPrototypeOf(el);
    if (base?.prototype?.html && base?.prototype?.css) {
      return {
        LitElement: base,
        html: base.prototype.html,
        css: base.prototype.css,
      };
    }
  }

  // Last fallback for older HA versions or standalone testing.
  return import('https://unpkg.com/lit@3.1.0?module');
};

const { LitElement, html, css } = await getLit();

const LEAFLET_CSS_HREF = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
const LEAFLET_JS_SRC = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
const LEAFLET_ESM_URL = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet-src.esm.js';
const OSM_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors';
const MAP_TILE_REFERRER_POLICY = 'strict-origin-when-cross-origin';
const DEFAULT_MAP_TILE_MAX_ZOOM = 18;
const MAX_MAP_TILE_MAX_ZOOM = 22;

const normalizeMapTileConfig = (config) => {
  const tileUrl = String(config.map_tile_url || '').trim();
  const attribution = String(config.map_tile_attribution || '').trim();
  const rawMaxZoom = config.map_tile_max_zoom;
  const maxZoom = rawMaxZoom === '' || rawMaxZoom === null || rawMaxZoom === undefined
    ? DEFAULT_MAP_TILE_MAX_ZOOM
    : Number(rawMaxZoom);

  if (!Number.isInteger(maxZoom) || maxZoom < 0 || maxZoom > MAX_MAP_TILE_MAX_ZOOM) {
    throw new Error(`Map tile max zoom must be an integer between 0 and ${MAX_MAP_TILE_MAX_ZOOM}.`);
  }

  if (tileUrl) {
    if (!tileUrl.includes('{z}') || !tileUrl.includes('{x}') || !tileUrl.includes('{y}')) {
      throw new Error('Custom map tile URL must include {z}, {x}, and {y}.');
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(tileUrl, window.location.href);
    } catch (err) {
      throw new Error('Custom map tile URL is invalid.', { cause: err });
    }

    const isSameOrigin = parsedUrl.origin === window.location.origin;
    if (parsedUrl.protocol !== 'https:' && !isSameOrigin) {
      throw new Error('Custom map tile URL must use HTTPS or be same-origin.');
    }
    if (!attribution) {
      throw new Error('Custom map tile attribution is required.');
    }
  }

  config.map_tile_url = tileUrl || null;
  config.map_tile_attribution = tileUrl ? attribution : null;
  config.map_tile_max_zoom = maxZoom;
  return config;
};

function isEmptyObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length;
}

// The action editor may add an empty target even for services with no target.
function withoutEmptyTarget(action) {
  if (!isEmptyObject(action?.target)) return action;
  const { target, ...rest } = action;
  return rest;
}

class TrafikinfoSeAlertCard extends LitElement {
  static properties = {
    hass: {},
    config: {},
    _expanded: {},
    _pendingDismiss: {},
    _dismissingKeys: {},
    _actionError: { state: true },
  };

  static styles = css`
    :host {
      /* Strength of the severity-tinted background when enabled (used in color-mix) */
      --trafikinfo-alert-bg-strong: 22%;
      --trafikinfo-alert-bg-soft: 12%;
      /* Optical vertical adjustment for the title in compact (1-row) mode */
      --trafikinfo-alert-compact-title-offset: 2px;
      /* Outer horizontal padding for the list (set to 0 to align with other cards) */
      --trafikinfo-alert-outer-padding: 0px;
      display: block;
    }

    ha-card {
      /* Keep the container tight so stacking multiple transparent cards doesn't show "gaps" */
      padding: 0;
      background: transparent;
      box-shadow: none;
      border: none;
      --ha-card-background: transparent;
      --ha-card-border-width: 0;
      --ha-card-border-color: transparent;
    }
    .alerts {
      display: flex;
      flex-direction: column;
      gap: 8px;
      /* No vertical padding: otherwise it becomes visible whitespace between stacked cards */
      padding: 0 var(--trafikinfo-alert-outer-padding, 0px);
    }
    .area-group {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .alert {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 12px;
      align-items: start;
      padding: 12px;
      border-radius: var(--trafikinfo-alert-border-radius, 8px);
      border: 1px solid var(--divider-color);
      background: var(--card-background-color);
      position: relative;
    }
    /* Compact (single-line) layout: vertically center the whole row */
    .alert.compact {
      align-items: center;
    }

    /* Optional severity-tinted background (keeps normal card background as base) */
    .alert.bg-severity {
      background: linear-gradient(
          90deg,
          color-mix(in srgb, var(--trafikinfo-accent) var(--trafikinfo-alert-bg-strong, 22%), var(--card-background-color)) 0%,
          color-mix(in srgb, var(--trafikinfo-accent) var(--trafikinfo-alert-bg-soft, 12%), var(--card-background-color)) 55%,
          var(--card-background-color) 100%
        );
    }
    .alert::before {
      content: '';
      position: absolute;
      left: 0;
      top: 0;
      bottom: 0;
      width: 4px;
      border-top-left-radius: inherit;
      border-bottom-left-radius: inherit;
      background: var(--trafikinfo-accent, var(--primary-color));
    }
    /* Align severity accents with existing cards */
    .alert.sev-yellow { --trafikinfo-accent: var(--trafikinfo-alert-yellow, #f1c40f); }
    .alert.sev-orange { --trafikinfo-accent: var(--trafikinfo-alert-orange, #e67e22); }
    .alert.sev-red { --trafikinfo-accent: var(--trafikinfo-alert-red, var(--error-color, #e74c3c)); }
    .alert.sev-message { --trafikinfo-accent: var(--trafikinfo-alert-message, var(--primary-color)); }

    .icon {
      width: 32px;
      height: 32px;
      margin-inline-start: 4px;
      margin-top: 2px;
    }
    .icon-col {
      display: flex;
      align-items: flex-start;
    }
    .icon-col.compact {
      align-items: center;
    }
    .content {
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
      align-self: stretch;
    }
    /* In compact layout, don't stretch the content; let the grid center it precisely */
    .content.compact {
      align-self: center;
    }
    .title {
      display: flex;
      gap: 8px;
      align-items: center;
      min-width: 0;
    }
    .headline {
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1 1 auto;
      min-width: 0;
    }
    /* In compact mode, apply a tiny optical offset so the text looks centered */
    .headline.compact {
      transform: translateY(var(--trafikinfo-alert-compact-title-offset, 2px));
      line-height: 1;
    }
    .meta {
      color: var(--secondary-text-color);
      font-size: 0.9em;
      display: flex;
      flex-wrap: wrap;
      gap: 8px 12px;
    }
    .details { margin-top: 6px; }
    .md-text {
      white-space: pre-wrap;
      line-height: 1.5;
      font-family: inherit;
      font-size: 0.95em;
      color: var(--primary-text-color);
      overflow-wrap: anywhere;
    }
    .details-toggle {
      color: var(--primary-color);
      cursor: pointer;
      user-select: none;
      font-size: 0.95em;
      margin-bottom: 6px;
    }
    .toggle-col {
      display: flex;
      justify-content: flex-end;
      align-items: center;
      margin-left: auto;
    }
    .toggle-col.compact {
      align-items: center;
    }
    /* Compact toggle when placed in the right column (prevents it from consuming an extra line) */
    .details-toggle.compact {
      margin: 0;
      font-size: 0.9em;
      white-space: nowrap;
    }
    /* Ensure consistent spacing when details are expanded */
    .details .meta + .md-text { margin-top: 6px; }
    .empty {
      color: var(--secondary-text-color);
      padding: 8px var(--trafikinfo-alert-outer-padding, 0px);
    }

    /* Optional minimap (Leaflet) */
    .map-wrap {
      margin-top: 10px;
      border-radius: var(--trafikinfo-alert-border-radius, 8px);
      overflow: hidden;
      border: 1px solid var(--divider-color);
      background: var(--card-background-color);
      position: relative;
      /* Prevent Leaflet's high z-index panes/controls from escaping above HA dialogs/menus */
      z-index: 0;
      isolation: isolate;
    }
    .geo-map {
      width: 100%;
      aspect-ratio: var(--trafikinfo-alert-map-aspect, 16 / 9);
      height: auto;
      min-height: var(--trafikinfo-alert-map-min-height, 140px);
      max-height: var(--trafikinfo-alert-map-max-height, 260px);
      /* Leaflet attaches panes/controls with high z-index; lock them into this local stacking context */
      position: relative;
      z-index: 0 !important;
    }
    .geo-map.leaflet-container { z-index: 0 !important; }
    /* Keep Leaflet controls above map tiles (but still inside the local stacking context) */
    .geo-map .leaflet-top,
    .geo-map .leaflet-bottom { z-index: 1000 !important; }
    .geo-map .leaflet-control { z-index: 1000 !important; }
    .map-status {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 0.9em;
      color: var(--secondary-text-color);
      background: color-mix(in srgb, var(--card-background-color) 85%, transparent);
      pointer-events: none;
      opacity: 0;
      transition: opacity 120ms ease;
    }
    .map-status.show { opacity: 1; }
    /* Keep OSM attribution visible to satisfy tile usage policy. */
    .geo-map .leaflet-control-attribution {
      display: block;
      max-width: calc(100% - 16px);
      margin: 0;
      padding: 2px 6px;
      overflow-wrap: anywhere;
      font-size: 10px;
      line-height: 1.2;
      color: var(--secondary-text-color);
      background: color-mix(in srgb, var(--card-background-color) 94%, transparent);
    }
    .geo-map .leaflet-control-attribution a {
      color: inherit;
      text-decoration: underline;
    }
    .geo-map .leaflet-control-zoom {
      box-shadow: none;
      border: 1px solid var(--divider-color);
      border-radius: 6px;
      overflow: hidden;
      margin: 8px;
    }
    .geo-map .leaflet-control-zoom a {
      background: color-mix(in srgb, var(--card-background-color) 92%, transparent);
      color: var(--primary-text-color);
      border-bottom: 1px solid var(--divider-color);
    }
    .geo-map .leaflet-control-zoom a:last-child { border-bottom: none; }

    /* Editor-only controls */
    .meta-fields { margin: 12px 0; padding: 0 12px; }
    .meta-row { display: grid; grid-template-columns: 1fr auto auto; align-items: center; gap: 8px; padding: 6px 0; }
    .order-actions { display: flex; gap: 6px; }
    .meta-divider-row { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 8px; padding: 6px 0; color: var(--secondary-text-color); }
    .meta-divider { border-top: 1px dashed var(--divider-color); height: 0; }

    a { color: var(--primary-color); text-decoration: none; }
    a:hover { text-decoration: underline; }

    /* Dismiss animation */
    .alert.dismissing {
      animation: dismiss-fade 250ms ease-out forwards;
      pointer-events: none;
    }
    @keyframes dismiss-fade {
      0% { opacity: 1; transform: scale(1); }
      100% { opacity: 0; transform: scale(0.96); }
    }

    /* Dismiss button - inline in title row */
    .dismiss-btn {
      width: 28px;
      height: 28px;
      border: none;
      background: transparent;
      cursor: pointer;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      opacity: 0.5;
      transition: opacity 150ms ease, background 150ms ease;
      padding: 0;
      flex-shrink: 0;
      margin-left: 4px;
    }
    .dismiss-btn:hover {
      opacity: 1;
      background: var(--secondary-background-color, rgba(0,0,0,0.1));
    }
    .dismiss-btn ha-icon {
      --mdc-icon-size: 18px;
      color: var(--secondary-text-color);
    }

    /* Dismissed count footer */
    .dismissed-footer {
      display: flex;
      justify-content: center;
      align-items: center;
      gap: 8px;
      padding: 8px var(--trafikinfo-alert-outer-padding, 0px);
      color: var(--secondary-text-color);
      font-size: 0.9em;
    }
    .dismissed-footer .restore-link {
      color: var(--primary-color);
      cursor: pointer;
      text-decoration: none;
    }
    .dismissed-footer .restore-link:hover {
      text-decoration: underline;
    }
  `;

  constructor() {
    super();
    this._maps = new Map();
    this._mapInitFrame = 0;
    this._pendingDismiss = new Set();
    this._dismissingKeys = new Set();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._cancelActions();
    this._clearMaps();
  }

  _clearMaps() {
    if (this._mapInitFrame) {
      cancelAnimationFrame(this._mapInitFrame);
      this._mapInitFrame = 0;
    }
    for (const [, entry] of this._maps.entries()) {
      try {
        entry?.map?.remove?.();
      } catch (e) {
        // Ignorera fel vid cleanup
      }
    }
    this._maps.clear();
  }

  setConfig(config) {
    if (!config?.entity) throw new Error('You must specify an entity.');
    const normalized = this._normalizeConfig(config);
    const tileConfigChanged = this.config
      && (
        this.config.map_tile_url !== normalized.map_tile_url
        || this.config.map_tile_attribution !== normalized.map_tile_attribution
        || this.config.map_tile_max_zoom !== normalized.map_tile_max_zoom
      );
    if (tileConfigChanged) this._clearMaps();
    this._cancelActions();
    this._actionError = null;
    this.config = normalized;
    this._expanded = {};
  }

  _mapTileConfig() {
    const customUrl = this.config?.map_tile_url;
    return {
      url: customUrl || OSM_TILE_URL,
      attribution: customUrl ? this.config.map_tile_attribution : OSM_ATTRIBUTION,
      maxZoom: this.config?.map_tile_max_zoom ?? DEFAULT_MAP_TILE_MAX_ZOOM,
    };
  }

  getCardSize() {
    const header = this._showHeader() ? 1 : 0;

    // Important: HA may call getCardSize() before hass is injected.
    // If we return 0 here, Lovelace can drop the card entirely from the editor UI.
    if (!this.hass) return header + 1;

    const events = this._visibleEvents();
    const count = Array.isArray(events) ? events.length : 0;

    // When empty (including in editor), reserve at least one row for the empty state.
    return header + (count > 0 ? count : 1);
  }

  /**
   * Sections (grid) view support.
   * Home Assistant uses this to determine the default/min size and to enable the UI "Layout" tab resizing.
   * Each section is 12 columns wide.
   */
  getGridOptions() {
    // Provide only column sizing. Avoid returning `rows` here so Sections can auto-size height
    // based on content (prevents fixed-height behavior and overlap issues when expanding).
    return {
      columns: 12,
      min_columns: 1,
      max_columns: 12,
      // In edit mode + empty state, HA Sections can collapse cards to 0 height unless a min is provided.
      // This keeps the card selectable/movable even when there is no data.
      min_rows: 1,
    };
  }

  _stateObj() {
    if (!this.hass || !this.config) return null;
    return this.hass.states?.[this.config.entity] || null;
  }

  _events() {
    const stateObj = this._stateObj();
    const raw = stateObj ? stateObj.attributes?.events || [] : [];
    return Array.isArray(raw) ? raw : [];
  }

  _visibleEvents() {
    const events = this._events();
    const cfg = this.config || {};
    const preset = String(cfg.preset || 'accident');
    const filterSev = (cfg.filter_severities || []).map((s) => String(s).toUpperCase());
    const filterRoadsRaw = cfg.filter_roads;
    const filterRoadsList = Array.isArray(filterRoadsRaw)
      ? filterRoadsRaw
      : (typeof filterRoadsRaw === 'string' ? filterRoadsRaw.split(/[;,]/g) : []);
    const filterRoads = filterRoadsList
      .map((s) => this._normalizeRoadFilterToken(s))
      .filter(Boolean);

    const filtered = events.filter((e) => {
      // Optimistic dismiss: hide events that are pending dismissal
      if (this._pendingDismiss?.has(e.event_key)) return false;

      const sev = this._severityBucket(e);
      // Important traffic info typically has no severity; ignore severity filter there
      const sevOk = preset === 'important' || filterSev.length === 0 || filterSev.includes(sev);
      const roadOk = filterRoads.length === 0 || this._roadFilterMatch(e, filterRoads);
      return sevOk && roadOk;
    });

    const sorted = [...filtered].sort((a, b) => {
      const order = cfg.sort_order || 'severity_then_time';
      const at = this._eventTime(a);
      const bt = this._eventTime(b);
      if (order === 'time_desc') return bt - at;
      // severity_then_time
      const as = this._severityRank(a);
      const bs = this._severityRank(b);
      if (as !== bs) return bs - as; // higher first
      return bt - at;
    });

    const max = Number(cfg.max_items || 0);
    return max > 0 ? sorted.slice(0, max) : sorted;
  }

  _eventTime(item) {
    const candidates = [
      item?.start_time,
      item?.publication_time,
      item?.modified_time,
      item?.version_time,
      item?.end_time,
    ];
    for (const v of candidates) {
      const ts = new Date(v || 0).getTime();
      if (!Number.isNaN(ts) && ts > 0) return ts;
    }
    return 0;
  }

  _severityBucket(item) {
    const code = Number(item?.severity_code);
    if (!Number.isNaN(code) && Number.isFinite(code)) {
      if (code >= 4) return 'HIGH';
      if (code >= 3) return 'MEDIUM';
      if (code >= 1) return 'LOW';
      return 'UNKNOWN';
    }
    const txt = String(item?.severity_text || '').trim().toLowerCase();
    if (!txt) return 'UNKNOWN';
    // Swedish/English heuristics
    if (txt.includes('extreme') || txt.includes('severe') || txt.includes('mycket stor') || txt.includes('very high') || txt.includes('hög')) return 'HIGH';
    if (txt.includes('high') || txt.includes('stor')) return 'MEDIUM';
    if (txt.includes('moderate') || txt.includes('måttlig') || txt.includes('medium') || txt.includes('låg') || txt.includes('liten') || txt.includes('low')) return 'LOW';
    return 'UNKNOWN';
  }

  _normalizeRoadFilterToken(value) {
    if (value === null || value === undefined) return '';
    let s = String(value).toLowerCase().trim();
    if (!s) return '';
    // Allow user-friendly inputs like "Väg 163" / "Road 163" by stripping the prefix.
    s = s.replace(/^(väg|vag|road)\s+/i, '');
    // Normalize whitespace
    s = s.replace(/\s+/g, ' ').trim();
    return s;
  }

  _roadFilterMatch(item, tokens) {
    const roadNo = this._normalizeRoadFilterToken(item?.road_number);
    const roadName = String(item?.road_name || '').toLowerCase().replace(/\s+/g, ' ').trim();

    return tokens.some((token) => {
      if (!token) return false;

      const wildcardCount = (token.match(/\*/g) || []).length;
      if (token.endsWith('*') && wildcardCount === 1) {
        const prefix = token.slice(0, -1).trim();
        return Boolean(prefix && roadNo.startsWith(prefix));
      }

      if (token.includes('*')) return false;
      if (/\d/.test(token)) return Boolean(roadNo && token === roadNo);
      return roadName.includes(token);
    });
  }

  _severityRank(item) {
    const bucket = this._severityBucket(item);
    switch (bucket) {
      case 'HIGH': return 3;
      case 'MEDIUM': return 2;
      case 'LOW': return 1;
      default: return 0;
    }
  }

  _severityClass(item) {
    const bucket = this._severityBucket(item);
    if (bucket === 'HIGH') return 'sev-red';
    if (bucket === 'MEDIUM') return 'sev-orange';
    if (bucket === 'LOW') return 'sev-yellow';
    return 'sev-message';
  }

  _handleIconError(e) {
    const img = e.target;
    if (img) img.remove();
  }

  _iconTemplate(item) {
    if (this.config.show_icon === false) return html``;
    const url = String(item?.icon_url || '').trim();
    if (url) {
      return html`<img class="icon" src="${url}" alt="icon" @error=${(e) => this._handleIconError(e)} />`;
    }
    return html`<ha-icon class="icon" icon="mdi:alert" aria-hidden="true"></ha-icon>`;
  }

  render() {
    if (!this.hass || !this.config) return html``;
    const stateObj = this._stateObj();
    const t = this._t.bind(this);
    const events = this._visibleEvents();

    const header = this._showHeader()
      ? (this.config.title || stateObj?.attributes?.friendly_name || 'Trafikinfo')
      : undefined;

    const eventsTotal = Number(stateObj?.attributes?.events_total || 0);
    const sensorMaxItems = Number(stateObj?.attributes?.max_items ?? null);
    const hasMoreButCapped = events.length === 0 && eventsTotal > 0 && sensorMaxItems === 0;
    const category = String(stateObj?.attributes?.message_type || '').trim();
    const emptyText = hasMoreButCapped
      ? t('max_items_zero')
      : this._emptyTextForCategory(category);

    // Dismissed count from sensor attributes
    const dismissedCount = Number(stateObj?.attributes?.dismissed_count || 0);
    const showDismissedFooter = this.config?.enable_dismiss === true
      && this.config?.show_dismissed_count !== false
      && dismissedCount > 0;

    const dismissedText = dismissedCount === 1
      ? t('dismissed_count_one')
      : t('dismissed_count').replace('{count}', String(dismissedCount));

    return html`
      <ha-card .header=${header}>
        ${this._actionError ? html`<div class="empty" role="alert">${t(this._actionError)}</div>` : ''}
        ${events.length === 0
          ? html`<div class="empty">${emptyText}</div>`
          : html`<div class="alerts">${this._renderGrouped(events)}</div>`}
        ${showDismissedFooter ? html`
          <div class="dismissed-footer">
            <span>${dismissedText}</span>
            <span class="restore-link" @click=${(e) => this._restoreAllEvents(e)}>${t('restore_all')}</span>
          </div>
        ` : html``}
      </ha-card>
    `;
  }

  _renderGrouped(events) {
    const groupBy = this.config?.group_by || 'none';
    if (groupBy === 'none') {
      return events.map((item, idx) => this._renderAlert(item, idx));
    }
    const groups = {};
    const getKey = (e) => {
      if (groupBy === 'road') return (e.road_name || e.road_number || '—');
      if (groupBy === 'severity') return this._severityBucket(e);
      return '—';
    };
    for (const e of events) {
      const key = getKey(e);
      if (!groups[key]) groups[key] = [];
      groups[key].push(e);
    }
    let keys = Object.keys(groups);
    if (groupBy === 'severity') {
      const rankBucket = (bucket) => {
        const b = String(bucket || '').toUpperCase();
        if (b === 'HIGH') return 3;
        if (b === 'MEDIUM') return 2;
        if (b === 'LOW') return 1;
        return 0;
      };
      keys.sort((a, b) => rankBucket(b) - rankBucket(a));
    } else {
      keys.sort((a, b) => String(a).localeCompare(String(b)));
    }
    return keys.map((key) => html`
      <div class="area-group">
        <div class="meta" style="margin: 0;">${key}</div>
        ${groups[key].map((item, idx) => this._renderAlert(item, idx))}
      </div>
    `);
  }

  _renderAlert(item, idx) {
    const t = this._t.bind(this);
    const sevClass = this._severityClass(item);
    const sevBgClass = this.config?.severity_background ? 'bg-severity' : '';
    const showIcon = this.config.show_icon !== false;

    const headline = this._headline(item);
    const detailsText = this._detailsText(item);

    const mkMapBlock = () => {
      if (!this.config?.show_map) return null;
      const wkt = String(item?.geometry_wgs84 || '').trim();
      if (!wkt) return null;
      const key = this._alertKey(item, idx);
      const mapId = `trafikinfo-alert-map-${this._sanitizeDomId(key)}`;
      const statusId = `trafikinfo-alert-map-status-${this._sanitizeDomId(key)}`;
      return html`
        <div
          class="map-wrap"
          @pointerdown=${(e) => e.stopPropagation()}
          @pointerup=${(e) => e.stopPropagation()}
          @click=${(e) => e.stopPropagation()}
        >
          <div id=${statusId} class="map-status show">${t('map_loading')}</div>
          <div
            id=${mapId}
            class="geo-map"
            data-map-key=${key}
          ></div>
        </div>
      `;
    };

    const metaFields = {
      // Single road field (most information): combines RoadName + RoadNumber when available
      road: (this.config.show_road !== false && (item.road_name || item.road_number))
        ? html`<span><b>${t('road')}:</b> ${this._fmtRoad(item)}</span>`
        : null,
      location: (this.config.show_location !== false && (item.location_descriptor || item.positional_description))
        ? html`<span><b>${t('location')}:</b> ${item.location_descriptor || item.positional_description}</span>`
        : null,
      severity: (this.config.show_severity !== false && (item.severity_text || item.severity_code !== null && item.severity_code !== undefined))
        ? html`<span><b>${t('severity')}:</b> ${item.severity_text || item.severity_code}</span>`
        : null,
      restriction: (this.config.show_restriction !== false && item.traffic_restriction_type)
        ? html`<span><b>${t('restriction')}:</b> ${item.traffic_restriction_type}</span>`
        : null,
      direction: (this.config.show_direction !== false && (item.affected_direction || item.affected_direction_value))
        ? html`<span><b>${t('direction')}:</b> ${item.affected_direction || item.affected_direction_value}</span>`
        : null,
      period: (this.config.show_period !== false && (item.start_time || item.end_time || item.valid_until_further_notice))
        ? html`<span><b>${t('period')}:</b> ${this._fmtPeriod(item)}</span>`
        : null,
      published: (this.config.show_published !== false && item.publication_time)
        ? html`<span><b>${t('published')}:</b> ${this._fmtTs(item.publication_time)}</span>`
        : null,
      updated: (this.config.show_updated !== false && (item.modified_time || item.version_time))
        ? html`<span><b>${t('updated')}:</b> ${this._fmtTs(item.modified_time || item.version_time)}</span>`
        : null,
      link: (this.config.show_link !== false && item.weblink)
        ? html`<span><b>${t('link')}:</b> <a href="${item.weblink}" target="_blank" rel="noopener">${t('open_link')}</a></span>`
        : null,
      subtype: (this.config.show_subtype !== false && item.message_type_value)
        ? html`<span><b>${t('subtype')}:</b> ${item.message_type_value}</span>`
        : null,
      temporary_limit: (this.config.show_temporary_limit !== false && item.temporary_limit)
        ? html`<span><b>${t('temporary_limit')}:</b> ${item.temporary_limit}</span>`
        : null,
      lanes_restricted: (this.config.show_lanes_restricted !== false && (item.number_of_lanes_restricted !== null && item.number_of_lanes_restricted !== undefined))
        ? html`<span><b>${t('lanes_restricted')}:</b> ${item.number_of_lanes_restricted}</span>`
        : null,
      safety_related: (this.config.show_safety_related !== false && (item.safety_related_message === true || item.safety_related_message === false))
        ? html`<span><b>${t('safety_related')}:</b> ${item.safety_related_message ? t('yes') : t('no')}</span>`
        : null,
      suspended: (this.config.show_suspended !== false && (item.suspended === true || item.suspended === false))
        ? html`<span><b>${t('suspended')}:</b> ${item.suspended ? t('yes') : t('no')}</span>`
        : null,
      text: (this.config.show_text !== false && detailsText)
        ? (() => {
            const textContent = this._normalizeMultiline(detailsText);
            return html`<div class="md-text">${textContent}</div>`;
          })()
        : null,
      map: mkMapBlock(),
    };

    // Divider-driven meta layout
    const defaultOrder = ['road','location','severity','restriction','direction','period','divider','published','updated','link','text','map'];
    const rawOrder = Array.isArray(this.config.meta_order) && this.config.meta_order.length
      ? this.config.meta_order
      : defaultOrder;
    let order = rawOrder.filter((k, i) => rawOrder.indexOf(k) === i);
    // Keep divider+text enforced for backwards compatibility and consistent UX
    // (important preset uses divider to allow collapse/expand of details).
    if (!order.includes('divider')) order = [...order, 'divider'];
    if (!order.includes('text')) order = [...order, 'text'];
    if (!order.includes('map')) order = [...order, 'map'];
    // Remove deprecated/duplicate keys if they exist in saved configs.
    order = order.filter((k) => !['message', 'road_name', 'road_number'].includes(k));

    const dividerIndex = order.indexOf('divider');
    const inlineKeys = dividerIndex >= 0 ? order.slice(0, dividerIndex) : order.filter((k) => k !== 'divider');
    const detailsKeys = dividerIndex >= 0 ? order.slice(dividerIndex + 1) : [];

    const key = this._alertKey(item, idx);
    const hasStored = Object.prototype.hasOwnProperty.call(this._expanded || {}, key);
    const expanded = hasStored ? !!this._expanded[key] : false;

    const buildSectionBlocks = (keys, section) => {
      // Build blocks in order, but group consecutive meta spans into <div class="meta">...</div>
      const blocks = [];
      let metaGroup = [];
      const flushMeta = () => {
        if (metaGroup.length > 0) {
          blocks.push(html`<div class="meta">${metaGroup}</div>`);
          metaGroup = [];
        }
      };

      for (const k of keys) {
        if (k === 'divider') continue;
        if (k === 'text') {
          flushMeta();
          const node = metaFields.text;
          if (node) blocks.push(section === 'inline' ? html`<div class="details">${node}</div>` : node);
          continue;
        }
        if (k === 'map') {
          // In details section, only render map when expanded.
          if (section === 'details' && !expanded) {
            flushMeta();
            continue;
          }
          flushMeta();
          const node = metaFields.map;
          if (node) blocks.push(section === 'inline' ? html`<div class="details">${node}</div>` : node);
          continue;
        }
        const span = metaFields[k];
        if (span) metaGroup.push(span);
      }

      flushMeta();
      return blocks;
    };

    const sectionHasPotentialContent = (keys) => {
      for (const k of keys) {
        if (k === 'divider') continue;
        if (k === 'text') {
          if (this.config.show_text !== false && !!detailsText) return true;
          continue;
        }
        if (k === 'map') {
          if (this.config?.show_map && !!String(item?.geometry_wgs84 || '').trim()) return true;
          continue;
        }
        if (metaFields[k]) return true;
      }
      return false;
    };

    const inlineBlocks = buildSectionBlocks(inlineKeys, 'inline');
    const detailsBlocks = buildSectionBlocks(detailsKeys, 'details');
    const expandable = sectionHasPotentialContent(detailsKeys);
    const isCompact = !expanded && inlineBlocks.length === 0;
    const showDismiss = this.config?.enable_dismiss === true && item?.event_key;
    const isDismissing = this._dismissingKeys?.has(item?.event_key);

    return html`
      <div
        class="alert ${sevClass} ${sevBgClass} ${isCompact ? 'compact' : ''} ${isDismissing ? 'dismissing' : ''}"
        role="button"
        tabindex="0"
        aria-label="${headline}"
        @pointerdown=${(e) => this._onPointerDown(e, item)}
        @pointercancel=${() => this._cancelActions()}
        @pointerleave=${() => this._cancelPress()}
        @pointermove=${(e) => { if (this._moved(e)) this._cancelPress(); }}
        @pointerup=${(e) => this._onPointerUp(e, item)}
        @keydown=${(e) => this._onKeydown(e)}
      >
        ${showIcon ? html`<div class="icon-col ${isCompact ? 'compact' : ''}">${this._iconTemplate(item)}</div>` : html``}
        <div class="content ${isCompact ? 'compact' : ''}">
          <div class="title">
            <div class="headline ${isCompact ? 'compact' : ''}">${headline}</div>
            ${expandable ? html`
              <div class="toggle-col ${isCompact ? 'compact' : ''}">
                <div
                  class="details-toggle compact"
                  role="button"
                  tabindex="0"
                  aria-expanded="${expanded}"
                  title="${expanded ? t('hide_details') : t('show_details')}"
                  @click=${(e) => this._toggleDetails(e, item, idx)}
                  @pointerdown=${(e) => e.stopPropagation()}
                  @pointerup=${(e) => e.stopPropagation()}
                  @keydown=${(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      this._toggleDetails(e, item, idx);
                    }
                    e.stopPropagation();
                  }}
                >
                  ${expanded ? t('hide_details') : t('show_details')}
                </div>
              </div>
            ` : html``}
            ${showDismiss ? html`
              <button
                class="dismiss-btn"
                title="${t('dismiss')}"
                @click=${(e) => this._dismissEvent(e, item)}
                @pointerdown=${(e) => e.stopPropagation()}
                @pointerup=${(e) => e.stopPropagation()}
              >
                <ha-icon icon="mdi:eye-off-outline"></ha-icon>
              </button>
            ` : html``}
          </div>
          ${inlineBlocks.length > 0 ? html`${inlineBlocks}` : html``}
          ${expandable
            ? html`
                <div class="details">
                  ${expanded ? html`
                    ${detailsBlocks.length > 0 ? html`${detailsBlocks}` : html``}
                  ` : html``}
                </div>
              `
            : html``}
        </div>
      </div>`;
  }

  _headlineFromConfigFields(item) {
    const fields = Array.isArray(this.config?.headline_fields)
      ? this.config.headline_fields.map((x) => String(x)).filter(Boolean)
      : [];
    if (fields.length === 0) return '';

    const sepRaw = (this.config?.headline_separator !== undefined)
      ? String(this.config.headline_separator)
      : ' ';
    const sep = sepRaw.length > 0 ? sepRaw : ' ';

    const get = (key) => {
      switch (String(key)) {
        case 'header':
          return String(item?.header || '').trim();
        case 'message_type':
          return String(item?.message_type || item?.message_type_value || '').trim();
        case 'message_type_value':
          return String(item?.message_type_value || '').trim();
        case 'road_number':
          return String(item?.road_number || '').trim();
        case 'road_name':
          return String(item?.road_name || '').trim();
        case 'road':
          return String(this._fmtRoad(item) || '').trim();
        case 'location_descriptor':
          return String(item?.location_descriptor || '').trim();
        case 'positional_description':
          return String(item?.positional_description || '').trim();
        case 'location':
          return String(item?.location_descriptor || item?.positional_description || '').trim();
        case 'traffic_restriction_type':
          return String(item?.traffic_restriction_type || '').trim();
        case 'restriction':
          return String(item?.traffic_restriction_type || '').trim();
        case 'severity_text':
          return String(item?.severity_text || '').trim();
        case 'severity':
          return String(item?.severity_text || (item?.severity_code !== null && item?.severity_code !== undefined ? item?.severity_code : '') || '').trim();
        case 'direction':
          return String(item?.affected_direction || item?.affected_direction_value || '').trim();
        case 'temporary_limit':
          return String(item?.temporary_limit || '').trim();
        default:
          return '';
      }
    };

    const parts = fields.map((k) => get(k)).filter((s) => s && s.length > 0);
    return parts.join(sep).trim();
  }

  _headline(item) {
    const configured = this._headlineFromConfigFields(item);
    if (configured) return configured;

    // Default (backwards compatible) behavior:
    // prefer header/location, fall back to road/type.
    return String(
      item?.header
      || item?.location_descriptor
      || item?.positional_description
      || this._fmtRoad(item)
      || item?.message_type
      || item?.message_type_value
      || this._t('incident')
    );
  }

  _emptyTextForCategory(category) {
    const t = this._t.bind(this);
    const lang = (this.hass?.language || this.hass?.locale?.language || 'en').toLowerCase();
    const sv = {
      'Viktig trafikinformation': 'Ingen viktig trafikinformation',
      'Hinder': 'Inga hinder',
      'Olycka': 'Inga olyckor',
      'Restriktion': 'Inga restriktioner',
      'Trafikmeddelande': 'Inga trafikmeddelanden',
      'Vägarbete': 'Inga vägarbeten',
    };
    const en = {
      'Important traffic information': 'No important traffic information',
      'Obstacle': 'No obstacles',
      'Accident': 'No accidents',
      'Restriction': 'No restrictions',
      'Traffic message': 'No traffic messages',
      'Roadwork': 'No roadworks',
    };
    if (lang.startsWith('sv')) {
      return sv[category] || t('no_alerts');
    }
    return en[category] || t('no_alerts');
  }

  _detailsText(item) {
    const primary = item?.message;
    const fallback = item?.header;
    const text = (primary && String(primary).trim().length > 0)
      ? String(primary)
      : (fallback && String(fallback).trim().length > 0)
        ? String(fallback)
        : '';
    return text || '';
  }

  _fmtRoad(item) {
    const rn = String(item?.road_number || '').trim();
    const name = String(item?.road_name || '').trim();
    if (rn && name) return `${name} (${rn})`;
    return name || rn || '';
  }

  _fmtPeriod(item) {
    const start = item?.start_time ? this._fmtTs(item.start_time) : this._t('unknown');
    const end = (item?.valid_until_further_notice === true)
      ? this._t('until_further_notice')
      : (item?.end_time ? this._fmtTs(item.end_time) : this._t('unknown'));
    return `${start} – ${end}`;
  }

  _normalizeMultiline(value) {
    if (!value) return '';
    let text = String(value).replace(/\r\n?/g, '\n');
    // Trim leading/trailing empty lines
    text = text.replace(/^\s*\n/, '').replace(/\n\s*$/, '');
    const lines = text.split('\n');
    // Determine common leading indent among non-empty lines, preferring positive indents.
    const indents = lines
      .filter((ln) => ln.trim().length > 0)
      .map((ln) => {
        const m = ln.match(/^(\s*)/);
        return m ? m[1].length : 0;
      });
    const positive = indents.filter((n) => n > 0);
    const minIndent = positive.length > 0 ? Math.min(...positive) : (indents.length > 0 ? Math.min(...indents) : 0);
    const deindented = lines.map((ln) => (minIndent > 0 && ln.startsWith(' '.repeat(minIndent)) ? ln.slice(minIndent) : ln));
    return deindented.join('\n');
  }

  _toggleDetails(e, item, idx) {
    e.stopPropagation();
    const key = this._alertKey(item, idx);
    this._expanded = { ...this._expanded, [key]: !this._expanded[key] };
  }

  async _dismissEvent(e, item) {
    e.stopPropagation();
    e.preventDefault();

    const stateObj = this._stateObj();
    if (!stateObj) return;

    const entryId = stateObj.attributes?.entry_id;
    const eventKey = item?.event_key;
    if (!entryId || !eventKey) {
      console.warn('Cannot dismiss: missing entry_id or event_key');
      return;
    }

    // Start dismiss animation
    this._dismissingKeys = new Set(this._dismissingKeys);
    this._dismissingKeys.add(eventKey);
    this.requestUpdate();

    // Wait for animation to complete
    await new Promise((resolve) => setTimeout(resolve, 250));

    // Move from animating to hidden
    this._dismissingKeys = new Set(this._dismissingKeys);
    this._dismissingKeys.delete(eventKey);
    this._pendingDismiss = new Set(this._pendingDismiss);
    this._pendingDismiss.add(eventKey);
    this.requestUpdate();

    const serviceData = {
      entry_id: entryId,
      event_key: eventKey,
    };

    // If dismiss_behavior is 'until_update', include signature
    if (this.config?.dismiss_behavior === 'until_update') {
      const signature = item?.event_signature;
      if (signature) {
        serviceData.signature = signature;
      }
    }

    try {
      await this.hass.callService('trafikinfo_se', 'dismiss_event', serviceData);
    } catch (err) {
      console.error('Failed to dismiss event:', err);
      // On error, restore the event in UI
      this._pendingDismiss = new Set(this._pendingDismiss);
      this._pendingDismiss.delete(eventKey);
      this.requestUpdate();
    }
  }

  async _restoreAllEvents(e) {
    e.stopPropagation();
    e.preventDefault();

    const stateObj = this._stateObj();
    if (!stateObj) return;

    const entryId = stateObj.attributes?.entry_id;
    if (!entryId) {
      console.warn('Cannot restore: missing entry_id');
      return;
    }

    try {
      await this.hass.callService('trafikinfo_se', 'restore_all_events', {
        entry_id: entryId,
      });
      // Clear local pending state so events can appear again
      this._pendingDismiss = new Set();
      this._dismissingKeys = new Set();
      this.requestUpdate();
    } catch (err) {
      console.error('Failed to restore events:', err);
    }
  }

  _cancelPress() {
    clearTimeout(this._holdTimer);
    this._press = null;
  }

  _cancelActions() {
    this._cancelPress();
    clearTimeout(this._tapTimer);
    this._pendingTap = null;
  }

  _moved(e) {
    return this._press && Math.hypot(e.clientX - this._press.x, e.clientY - this._press.y) > 10;
  }

  _onPointerDown(e, item) {
    const double = this._pendingTap === item;
    this._cancelActions();
    if (e.button !== 0 || e.isPrimary === false || e.target?.closest?.('a')) return;
    const press = { id: e.pointerId, item, x: e.clientX, y: e.clientY, double, held: false };
    this._press = press;
    this._holdTimer = setTimeout(() => { press.held = true; }, 500);
  }

  _onPointerUp(e, item) {
    const press = this._press;
    const moved = this._moved(e);
    this._cancelPress();
    if (!press || moved || e.button !== 0 || e.pointerId !== press.id || press.item !== item) return;
    if (press.held || press.double) {
      this._gesture(press.held ? 'hold' : 'double_tap');
      return;
    }
    this._pendingTap = item;
    this._tapTimer = setTimeout(() => {
      this._pendingTap = null;
      this._gesture('tap');
    }, 250);
  }

  _onKeydown(e) {
    if (e.key === 'Escape') this._cancelActions();
    if (e.currentTarget !== e.target || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    if (e.repeat) return;
    this._cancelActions();
    this._gesture('tap');
  }

  _gesture(gesture) {
    const action = this.config[gesture + '_action'] ?? this.config.tap_action ?? {};
    // Older editors saved {} for an unconfigured gesture, which opened more-info.
    this._runAction(isEmptyObject(action) ? { action: 'more-info' } : action, gesture);
  }

  _validServiceAction(action) {
    const modern = action.action === 'perform-action';
    const name = modern ? action.perform_action : action.service;
    if (typeof name !== 'string' || !/^[a-z0-9_]+\.[a-z0-9_]+$/.test(name)
      || (modern ? action.service : action.perform_action) !== undefined
      || (action.data !== undefined && action.service_data !== undefined)) return false;
    const [domain, service] = name.split('.');
    const definition = this.hass.services?.[domain]?.[service];
    if (!definition) return false;
    const record = value => value && typeof value === 'object' && !Array.isArray(value);
    const data = action.data !== undefined ? action.data : action.service_data;
    if (data !== undefined && !record(data)) return false;
    const targetKeys = ['entity_id', 'device_id', 'area_id', 'floor_id', 'label_id'];
    const validIds = ids => {
      const list = Array.isArray(ids) ? ids : [ids];
      return list.length && list.every(id => typeof id === 'string' && id.trim());
    };
    const target = action.target;
    if (target !== undefined && (!record(target) || !Object.keys(target).length
      || !Object.entries(target).every(([key, ids]) => targetKeys.includes(key) && validIds(ids)))) return false;
    if (definition.target || target) {
      const embedded = targetKeys.filter(key => data && Object.hasOwn(data, key));
      if (!target && !embedded.length) return false;
      if (!embedded.every(key => validIds(data[key]))) return false;
      // HA merges target into service data. Do not silently replace or extend a saved destination.
      if (target && embedded.length && (embedded.length !== Object.keys(target).length
        || embedded.some(key => JSON.stringify(data[key]) !== JSON.stringify(target[key])))) return false;
    }
    return Object.entries(definition.fields || {}).every(([key, field]) =>
      !field.required || data?.[key] != null || target?.[key] != null);
  }

  _runAction(action, gesture = 'tap') {
    this._actionError = null;
    const invalid = () => { this._actionError = 'invalid_action'; };
    if (!action || typeof action !== 'object') return invalid();
    const confirmation = action.confirmation;
    if (confirmation !== undefined && typeof confirmation !== 'boolean'
      && (!confirmation || typeof confirmation !== 'object' || Array.isArray(confirmation)
        || (confirmation.exemptions !== undefined && (!Array.isArray(confirmation.exemptions)
          || !confirmation.exemptions.every(item => typeof item?.user === 'string' && item.user))))) return invalid();
    switch (action.action) {
      case 'none': return;
      case 'more-info': break;
      case 'navigate':
      case 'url': {
        const navigate = action.action === 'navigate';
        const path = navigate ? action.navigation_path : action.url_path;
        if (typeof path !== 'string' || !path.trim()) return invalid();
        let url;
        try { url = new URL(path, window.location.href); } catch { return invalid(); }
        if (url.username || url.password || !['https:', 'http:'].includes(url.protocol)) return invalid();
        if (navigate) {
          if (url.origin !== window.location.origin) return invalid();
          break;
        }
        if (confirmation && !confirmation.exemptions?.some(item => item.user === this.hass.user?.id)
          && !window.confirm([confirmation.title, confirmation.text, url.href].filter(Boolean).join('\n'))) return;
        window.open(url.href, '_blank', 'noopener,noreferrer');
        return;
      }
      case 'perform-action':
      case 'call-service':
        if (action.action === 'perform-action' && this.config.actions_reviewed !== true) {
          this._actionError = 'review_action';
          return;
        }
        action = withoutEmptyTarget(action);
        if (!this._validServiceAction(action)) return invalid();
        break;
      default: return invalid();
    }
    // Let HA handle confirmation, user exemptions, data and targets in a single action.
    const config = { entity: this.config.entity, [gesture + '_action']: action };
    this.dispatchEvent(new CustomEvent('hass-action', {
      bubbles: true, composed: true, detail: { config, action: gesture },
    }));
  }

  _alertKey(item, idx) {
    const sid = String(item?.situation_id || '');
    const did = String(item?.deviation_id || '');
    const t = String(item?.start_time || item?.publication_time || item?.modified_time || idx);
    return `${sid}-${did}-${t}`;
  }

  _fmtTs(value) {
    return this._formatDate(value);
  }

  _formatDate(value) {
    if (!value) return '';
    const date = this._parseDate(value);
    if (!date) return String(value);
    const locale = (this.hass?.language || this.hass?.locale?.language || 'en').toLowerCase();
    const format = this.config?.date_format || 'locale';
    if (format === 'weekday_time') {
      return this._formatDateParts(
        date,
        locale,
        { weekday: 'long' },
        { hour: '2-digit', minute: '2-digit' },
      );
    }
    if (format === 'day_month_time') {
      return this._formatDateParts(
        date,
        locale,
        { day: 'numeric', month: 'long' },
        { hour: '2-digit', minute: '2-digit' },
      );
    }
    if (format === 'day_month_time_year') {
      return this._formatDateParts(
        date,
        locale,
        { day: 'numeric', month: 'long', year: 'numeric' },
        { hour: '2-digit', minute: '2-digit' },
      );
    }
    return date.toLocaleString(locale);
  }

  _formatDateParts(date, locale, dateOptions, timeOptions) {
    const safeTimeOptions = timeOptions ? { ...timeOptions } : null;
    if (safeTimeOptions && !Object.prototype.hasOwnProperty.call(safeTimeOptions, 'hour12')) {
      safeTimeOptions.hour12 = false;
    }
    const dateStr = dateOptions
      ? new Intl.DateTimeFormat(locale, dateOptions).format(date)
      : '';
    const timeStr = safeTimeOptions
      ? new Intl.DateTimeFormat(locale, safeTimeOptions).format(date)
      : '';
    if (dateStr && timeStr) return `${dateStr} ${timeStr}`;
    return dateStr || timeStr || '';
  }

  _parseDate(value) {
    if (!value) return null;
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value;
    }
    if (typeof value === 'number') {
      const numericDate = new Date(value);
      return Number.isNaN(numericDate.getTime()) ? null : numericDate;
    }
    const raw = String(value).trim();
    if (!raw) return null;
    let normalized = raw;
    if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(raw)) {
      normalized = raw.replace(' ', 'T');
    }
    const parsed = new Date(normalized);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  _formatDate(value) {
    if (!value) return '';
    const date = this._parseDate(value);
    if (!date) return String(value);
    const locale = (this.hass?.language || this.hass?.locale?.language || 'en').toLowerCase();
    const format = this.config?.date_format || 'locale';
    if (format === 'weekday_time') {
      return this._formatDateParts(
        date,
        locale,
        { weekday: 'long' },
        { hour: '2-digit', minute: '2-digit' },
      );
    }
    if (format === 'day_month_time') {
      return this._formatDateParts(
        date,
        locale,
        { day: 'numeric', month: 'long' },
        { hour: '2-digit', minute: '2-digit' },
      );
    }
    if (format === 'day_month_time_year') {
      return this._formatDateParts(
        date,
        locale,
        { day: 'numeric', month: 'long', year: 'numeric' },
        { hour: '2-digit', minute: '2-digit' },
      );
    }
    return date.toLocaleString(locale);
  }

  _formatDateParts(date, locale, dateOptions, timeOptions) {
    const safeTimeOptions = timeOptions ? { ...timeOptions } : null;
    if (safeTimeOptions && !Object.prototype.hasOwnProperty.call(safeTimeOptions, 'hour12')) {
      safeTimeOptions.hour12 = false;
    }
    const dateStr = dateOptions
      ? new Intl.DateTimeFormat(locale, dateOptions).format(date)
      : '';
    const timeStr = safeTimeOptions
      ? new Intl.DateTimeFormat(locale, safeTimeOptions).format(date)
      : '';
    if (dateStr && timeStr) return `${dateStr} ${timeStr}`;
    return dateStr || timeStr || '';
  }

  _parseDate(value) {
    if (!value) return null;
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value;
    }
    if (typeof value === 'number') {
      const numericDate = new Date(value);
      return Number.isNaN(numericDate.getTime()) ? null : numericDate;
    }
    const raw = String(value).trim();
    if (!raw) return null;
    let normalized = raw;
    if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(raw)) {
      normalized = raw.replace(' ', 'T');
    }
    const parsed = new Date(normalized);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  _showHeader() {
    return this.config?.show_header !== false;
  }

  updated() {
    this._scheduleMapInit(() => this._maybeInitMaps());
  }

  _scheduleMapInit(callback) {
    if (this._mapInitFrame) {
      cancelAnimationFrame(this._mapInitFrame);
    }
    this._mapInitFrame = requestAnimationFrame(() => {
      this._mapInitFrame = 0;
      callback();
    });
  }

  _maybeInitMaps() {
    if (!this.config?.show_map) return;
    if (!this.renderRoot) return;

    const events = this._visibleEvents();
    const rawOrder = Array.isArray(this.config.meta_order) && this.config.meta_order.length
      ? this.config.meta_order
      : ['road','location','severity','restriction','direction','period','divider','published','updated','link','text','map'];
    let order = rawOrder.filter((k, i) => rawOrder.indexOf(k) === i);
    if (!order.includes('divider')) order = [...order, 'divider'];
    if (!order.includes('text')) order = [...order, 'text'];
    if (!order.includes('map')) order = [...order, 'map'];
    const dividerIndex = order.indexOf('divider');
    const inlineKeys = dividerIndex >= 0 ? order.slice(0, dividerIndex) : order.filter((k) => k !== 'divider');
    const detailsKeys = dividerIndex >= 0 ? order.slice(dividerIndex + 1) : [];
    const mapInInline = inlineKeys.includes('map');
    const mapInDetails = detailsKeys.includes('map');

    const activeKeys = new Set();
    for (let i = 0; i < events.length; i++) {
      const item = events[i];
      const key = this._alertKey(item, i);
      const expanded = !!this._expanded?.[key];
      const mapVisible = (mapInInline || (mapInDetails && expanded));
      if (!mapVisible) continue;
      const wkt = String(item?.geometry_wgs84 || '').trim();
      if (!wkt) continue;

      const mapId = `trafikinfo-alert-map-${this._sanitizeDomId(key)}`;
      const el = this.renderRoot.querySelector(`#${mapId}`);
      if (!el) continue;
      activeKeys.add(key);
      this._ensureLeafletAndRenderMap(key, el, wkt, item).catch(() => {
        const statusEl = this.renderRoot?.querySelector?.(`#trafikinfo-alert-map-status-${this._sanitizeDomId(key)}`);
        if (statusEl) {
          statusEl.textContent = this._t('map_failed');
          statusEl.classList.add('show');
        }
      });
    }

    // Cleanup maps that are no longer rendered (collapsed/filtered away)
    for (const [key, entry] of this._maps.entries()) {
      if (activeKeys.has(key)) continue;
      try { entry?.map?.remove?.(); } catch (e) {}
      this._maps.delete(key);
    }
  }

  _sanitizeDomId(value) {
    return String(value || '').replace(/[^a-zA-Z0-9\-_]/g, '_');
  }

  _severityStyle(item) {
    // Align with the card severity colors used for the left stripe.
    const bucket = this._severityBucket(item);
    const accentVar =
      bucket === 'HIGH' ? 'var(--trafikinfo-alert-red, var(--error-color, #e74c3c))'
      : bucket === 'MEDIUM' ? 'var(--trafikinfo-alert-orange, #e67e22)'
      : bucket === 'LOW' ? 'var(--trafikinfo-alert-yellow, #f1c40f)'
      : 'var(--trafikinfo-alert-message, var(--primary-color))';
    return {
      color: accentVar,
      fillColor: accentVar,
      weight: 3,
      opacity: 0.95,
      fillOpacity: 0.22,
    };
  }

  _wktLonLatPoints(wkt) {
    // WKT in Trafikverket WGS84 comes as lon/lat pairs (e.g. "POINT (11.97 57.70)").
    // We extract all numbers and treat them as lon/lat(/z) sequences.
    try {
      const s = String(wkt || '').trim();
      if (!s) return [];
      const header = s.split('(')[0].toUpperCase();
      const dim = (header.includes(' Z') || header.endsWith('Z')) ? 3 : 2;
      const nums = s.match(/[-+]?\d+(?:\.\d+)?/g) || [];
      const floats = nums.map((n) => Number(n)).filter((n) => Number.isFinite(n));
      if (floats.length < 2) return [];
      const step = dim === 3 ? 3 : 2;
      const pts = [];
      for (let i = 0; i + 1 < floats.length; i += step) {
        const lon = floats[i];
        const lat = floats[i + 1];
        if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
        pts.push([lat, lon]); // Leaflet wants [lat, lon]
      }
      return pts;
    } catch (e) {
      return [];
    }
  }

  _mapStatusElement(statusId) {
    return statusId ? this.renderRoot?.querySelector?.(`#${statusId}`) : null;
  }

  _setMapStatus(statusId, text) {
    const statusEl = this._mapStatusElement(statusId);
    if (!statusEl) return;
    statusEl.textContent = text || '';
    statusEl.classList.toggle('show', !!text);
  }

  _setMapStatusKey(statusId, key) {
    this._setMapStatus(statusId, key ? this._t(key) : '');
  }

  _refreshMapStatus(entry) {
    if (!entry?.statusId) return;
    if (entry.tileState?.hasError) {
      this._setMapStatusKey(entry.statusId, 'map_tiles_failed');
      return;
    }
    if (entry.renderPending) {
      this._setMapStatusKey(entry.statusId, 'map_rendering');
      return;
    }
    if (entry.tileState?.loading && !entry.tileState?.loadedOnce) {
      this._setMapStatusKey(entry.statusId, 'map_loading_tiles');
      return;
    }
    this._setMapStatus(entry.statusId, '');
  }

  _attachTileLayerStatus(entry, tileLayer) {
    tileLayer.on('loading', () => {
      entry.tileState.loading = true;
      entry.tileState.hasError = false;
      this._refreshMapStatus(entry);
    });
    tileLayer.on('load', () => {
      entry.tileState.loading = false;
      entry.tileState.loadedOnce = true;
      this._refreshMapStatus(entry);
    });
    tileLayer.on('tileerror', () => {
      entry.tileState.loading = false;
      entry.tileState.hasError = true;
      this._refreshMapStatus(entry);
    });
  }

  _createMapEntry(L, key, containerEl, statusId) {
    const map = L.map(containerEl, {
      zoomControl: this.config?.map_zoom_controls !== false,
      attributionControl: true,
      scrollWheelZoom: this.config?.map_scroll_wheel === true,
      doubleClickZoom: true,
      boxZoom: false,
      keyboard: false,
      touchZoom: true,
      tap: false,
    });
    const entry = {
      map,
      layer: null,
      tileLayer: null,
      sig: '',
      container: containerEl,
      zoomKey: 'auto',
      statusId,
      renderPending: false,
      tileState: {
        loading: false,
        hasError: false,
        loadedOnce: false,
      },
    };
    const tileConfig = this._mapTileConfig();
    const tileLayer = L.tileLayer(tileConfig.url, {
      maxZoom: tileConfig.maxZoom,
      attribution: tileConfig.attribution,
      referrerPolicy: MAP_TILE_REFERRER_POLICY,
    });
    this._attachTileLayerStatus(entry, tileLayer);
    tileLayer.addTo(map);
    entry.tileLayer = tileLayer;
    this._maps.set(key, entry);
    return entry;
  }

  async _ensureLeafletAndRenderMap(key, containerEl, wkt, item) {
    this._ensureLeafletCssInShadowRoot();
    const statusId = `trafikinfo-alert-map-status-${this._sanitizeDomId(key)}`;
    if (!(window.L && window.L.map)) {
      this._setMapStatusKey(statusId, 'map_loading_leaflet');
    }
    const L = await this._ensureLeaflet();
    if (!L) return;

    const pts = this._wktLonLatPoints(wkt);
    if (!pts.length) {
      this._setMapStatusKey(statusId, 'map_failed');
      return;
    }
    const sig = `${pts.length}|${String(pts[0]?.[0] || '')},${String(pts[0]?.[1] || '')}|${this._severityBucket(item)}`;
    const mapZoom = Number.isFinite(this.config?.map_zoom) ? this.config.map_zoom : null;
    const zoomKey = mapZoom === null ? 'auto' : String(mapZoom);
    const existing = this._maps.get(key);
    const containerChanged = existing?.container && existing.container !== containerEl;
    if (existing && containerChanged) {
      try { existing.map.remove(); } catch (e) {}
      this._maps.delete(key);
    }

    let entry = this._maps.get(key);
    if (!entry) {
      entry = this._createMapEntry(L, key, containerEl, statusId);
    }
    entry.statusId = statusId;

    let layerUpdated = false;
    if (entry.sig !== sig) {
      entry.renderPending = true;
      this._refreshMapStatus(entry);
      try { entry.layer?.remove?.(); } catch (e) {}

      const style = this._severityStyle(item);
      if (pts.length === 1) {
        entry.layer = L.circleMarker(pts[0], { ...style, radius: 8 }).addTo(entry.map);
      } else {
        // If multiple points, draw a polyline and fit bounds.
        entry.layer = L.polyline(pts, style).addTo(entry.map);
      }
      entry.sig = sig;
      layerUpdated = true;
    }

    if (layerUpdated || entry.zoomKey !== zoomKey) {
      const zoomOutSteps = 2; // default: zoom out a bit for better overview
      if (pts.length === 1) {
        if (mapZoom !== null) {
          entry.map.setView(pts[0], mapZoom);
        } else {
          entry.map.setView(pts[0], 14);
          try { entry.map.zoomOut(zoomOutSteps); } catch (e) {}
        }
      } else {
        try {
          const bounds = entry.layer?.getBounds?.();
          if (bounds && bounds.isValid && bounds.isValid()) {
            if (mapZoom !== null) {
              const center = bounds.getCenter?.();
              if (center) {
                entry.map.setView(center, mapZoom);
              } else {
                entry.map.fitBounds(bounds, { padding: [12, 12] });
              }
            } else {
              entry.map.fitBounds(bounds, { padding: [12, 12] });
              try { entry.map.zoomOut(zoomOutSteps); } catch (e) {}
            }
          }
        } catch (e) {}
      }
      entry.zoomKey = zoomKey;
      requestAnimationFrame(() => {
        try { entry.map.invalidateSize(); } catch (e) {}
      });
    }
    entry.renderPending = false;
    this._refreshMapStatus(entry);
  }

  _ensureLeaflet() {
    window.__trafikinfoSeLeafletPromise = window.__trafikinfoSeLeafletPromise || null;
    if (window.L && window.L.map) return Promise.resolve(window.L);
    if (window.__trafikinfoSeLeafletPromise) return window.__trafikinfoSeLeafletPromise;

    window.__trafikinfoSeLeafletPromise = (async () => {
      try {
        const mod = await this._withTimeout(import(LEAFLET_ESM_URL), 12000, 'Leaflet ESM import timed out');
        const L = mod?.default || mod?.L || mod;
        if (L && L.map) {
          window.L = window.L || L;
          return L;
        }
        throw new Error('Leaflet ESM loaded but did not expose L.map');
      } catch (err) {
        const jsId = 'trafikinfo-se-leaflet-js';
        return await new Promise((resolve, reject) => {
          try {
            if (window.L && window.L.map) {
              resolve(window.L);
              return;
            }
            let script = document.getElementById(jsId);
            if (!script) {
              script = document.createElement('script');
              script.id = jsId;
              script.src = LEAFLET_JS_SRC;
              script.async = true;
              document.head.appendChild(script);
            }
            script.addEventListener('load', () => resolve(window.L));
            script.addEventListener('error', () => reject(err || new Error('Failed to load Leaflet')));
          } catch (e) {
            reject(err || e);
          }
        });
      }
    })().catch((err) => {
      window.__trafikinfoSeLeafletPromise = null;
      throw err;
    });

    return window.__trafikinfoSeLeafletPromise;
  }

  _withTimeout(promise, ms, message) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(message || 'Timed out')), ms);
      promise.then((v) => { clearTimeout(t); resolve(v); }).catch((e) => { clearTimeout(t); reject(e); });
    });
  }

  _ensureLeafletCssInShadowRoot() {
    const id = 'trafikinfo-se-leaflet-css-shadow';
    try {
      if (!this.renderRoot) return;
      if (this.renderRoot.querySelector(`#${id}`)) return;
      const link = document.createElement('link');
      link.id = id;
      link.rel = 'stylesheet';
      link.href = LEAFLET_CSS_HREF;
      this.renderRoot.appendChild(link);
    } catch (e) {
      // ignore
    }
  }

  shouldUpdate(changed) {
    if (changed.has('config') || changed.has('_actionError')) return true;
    if (changed.has('hass')) {
      const stateObj = this._stateObj();
      const events = stateObj?.attributes?.events || [];
      const msgKey = JSON.stringify(
        (Array.isArray(events) ? events : []).map((m) => [
          m.situation_id,
          m.deviation_id,
          m.severity_code,
          m.severity_text,
          m.message_type_value,
          m.header,
          m.message,
          m.road_name,
          m.road_number,
          m.location_descriptor,
          m.positional_description,
          m.temporary_limit,
          m.number_of_lanes_restricted,
          m.safety_related_message,
          m.suspended,
          m.start_time,
          m.end_time,
          m.publication_time,
          m.modified_time,
          m.version_time,
          m.weblink,
        ])
      );
      const combinedKey = `${String(stateObj?.attributes?.last_modified || '')}|${String(stateObj?.attributes?.last_change_id || '')}|${msgKey}`;
      if (this._lastKey !== combinedKey) {
        this._lastKey = combinedKey;
        return true;
      }
      return false;
    }
    return true;
  }

  _t(key) {
    const lang = (this.hass?.language || this.hass?.locale?.language || 'en').toLowerCase();
    const dict = {
      en: {
        no_alerts: 'No incidents',
        max_items_zero: 'Incidents exist but are not exposed to the UI. Increase max_items in the Trafikinfo SE integration options.',
        incident: 'Incident',
        road: 'Road',
        location: 'Location',
        severity: 'Severity',
        route: 'Route',
        travel_time: 'Travel time',
        free_flow: 'Free-flow',
        delay: 'Delay',
        traffic_status: 'Traffic status',
        speed: 'Speed',
        length: 'Length',
        measured: 'Measured',
        restriction: 'Restriction',
        direction: 'Direction',
        period: 'Period',
        published: 'Published',
        updated: 'Updated',
        subtype: 'Type',
        temporary_limit: 'Temporary speed limit',
        lanes_restricted: 'Lanes restricted',
        safety_related: 'Safety related',
        suspended: 'Suspended',
        yes: 'Yes',
        no: 'No',
        link: 'Link',
        open_link: 'Open',
        show_details: 'Show details',
        invalid_action: 'Invalid or incomplete action. Check the card settings.',
        review_action: 'Review the actions and targets in the card editor before enabling them.',
        hide_details: 'Hide details',
        unknown: 'Unknown',
        until_further_notice: 'Until further notice',
        map_loading: 'Loading map…',
        map_loading_leaflet: 'Loading map (Leaflet)…',
        map_loading_tiles: 'Loading map tiles…',
        map_rendering: 'Rendering location…',
        map_failed: 'Map failed to load.',
        map_tiles_failed: 'Map tiles could not be loaded. The tile server may have blocked the request or the browser may be omitting Referer.',
        dismiss: 'Dismiss',
        dismissed_count: '{count} dismissed',
        dismissed_count_one: '1 dismissed',
        restore_all: 'Restore all',
        route_no_data: 'No travel time data',
        route_ended: 'Travel times have ended.',
        route_remove_before_may: 'Remove this card before 1 May 2027.',
        route_remove: 'Remove this card from your dashboard.',
        route_repairs: 'For help with remaining routes, go to Settings → System → Repairs.',
        status_freeflow: 'Free flow',
        status_heavy: 'Heavy traffic',
        status_congested: 'Congested',
      },
      sv: {
        no_alerts: 'Inga händelser',
        max_items_zero: 'Händelser finns men listas inte i sensorn. Höj max_items i Trafikinfo SE-integrationens inställningar.',
        incident: 'Händelse',
        road: 'Väg',
        route: 'Rutt',
        travel_time: 'Restid',
        free_flow: 'Friflöde',
        delay: 'Försening',
        traffic_status: 'Trafikstatus',
        speed: 'Hastighet',
        length: 'Längd',
        measured: 'Mätt',
        location: 'Plats',
        severity: 'Allvarlighetsgrad',
        restriction: 'Restriktion',
        direction: 'Riktning',
        period: 'Period',
        published: 'Publicerad',
        updated: 'Uppdaterad',
        subtype: 'Typ',
        temporary_limit: 'Tillfällig hastighet',
        lanes_restricted: 'Avstängda körfält',
        safety_related: 'Säkerhetsrelaterat',
        suspended: 'Avstängd',
        yes: 'Ja',
        no: 'Nej',
        link: 'Länk',
        open_link: 'Öppna',
        show_details: 'Visa detaljer',
        invalid_action: 'Ogiltig eller ofullständig åtgärd. Kontrollera kortets inställningar.',
        review_action: 'Granska och godkänn åtgärder och mål i kortets redigerare innan de kan köras.',
        hide_details: 'Dölj detaljer',
        unknown: 'Okänt',
        until_further_notice: 'Tills vidare',
        map_loading: 'Laddar karta…',
        map_loading_leaflet: 'Laddar karta (Leaflet)…',
        map_loading_tiles: 'Laddar kartplattor…',
        map_rendering: 'Ritar plats…',
        map_failed: 'Kartan kunde inte laddas.',
        map_tiles_failed: 'Kartplattorna kunde inte laddas. Kartservern kan ha blockerat förfrågan eller så skickar webbläsaren ingen referer.',
        dismiss: 'Dölj',
        dismissed_count: '{count} dolda',
        dismissed_count_one: '1 dold',
        restore_all: 'Återställ alla',
        route_no_data: 'Ingen restidsdata',
        route_ended: 'Restiderna har upphört.',
        route_remove_before_may: 'Ta bort kortet före den 1 maj 2027.',
        route_remove: 'Ta bort kortet från instrumentpanelen.',
        route_repairs: 'Se Reparationer under Inställningar → System för hjälp med kvarvarande rutter.',
        status_freeflow: 'Normalt flöde',
        status_heavy: 'Tät trafik',
        status_congested: 'Köer',
      },
    };
    return (dict[lang] || dict.en)[key] || key;
  }

  _normalizeConfig(config) {
    const normalized = { ...config };

    // Backwards compatibility mappings (message removed; keep any existing configs stable)

    if (normalized.preset === undefined) normalized.preset = 'accident';

    // Defaults
    if (normalized.show_header === undefined) normalized.show_header = true;
    if (normalized.show_icon === undefined) normalized.show_icon = true;
    if (normalized.severity_background === undefined) normalized.severity_background = false;
    if (normalized.show_map === undefined) normalized.show_map = false;
    if (normalized.map_zoom_controls === undefined) normalized.map_zoom_controls = true;
    if (normalized.map_scroll_wheel === undefined) normalized.map_scroll_wheel = false;
    normalizeMapTileConfig(normalized);
    if (normalized.map_zoom === '' || normalized.map_zoom === null || normalized.map_zoom === undefined) {
      normalized.map_zoom = null;
    } else {
      const zoomVal = Number(normalized.map_zoom);
      normalized.map_zoom = Number.isFinite(zoomVal)
        ? Math.max(0, Math.min(normalized.map_tile_max_zoom, zoomVal))
        : null;
    }
    if (normalized.max_items === undefined) normalized.max_items = 0;
    if (normalized.sort_order === undefined) normalized.sort_order = 'severity_then_time';
    if (normalized.date_format === undefined) normalized.date_format = 'locale';
    if (normalized.group_by === undefined) normalized.group_by = 'none';
    const allowedDateFormats = ['locale', 'day_month_time', 'weekday_time', 'day_month_time_year'];
    if (!allowedDateFormats.includes(normalized.date_format)) {
      normalized.date_format = 'locale';
    }

    // Headline customization (optional). When empty/not set: keep old auto headline behavior.
    if (!Array.isArray(normalized.headline_fields)) normalized.headline_fields = [];
    if (normalized.headline_separator === undefined) normalized.headline_separator = ' ';

    // Per-meta toggles
    if (normalized.show_road === undefined) normalized.show_road = true;
    if (normalized.show_location === undefined) normalized.show_location = true;
    if (normalized.show_severity === undefined) normalized.show_severity = true;
    if (normalized.show_restriction === undefined) normalized.show_restriction = true;
    if (normalized.show_direction === undefined) normalized.show_direction = true;
    if (normalized.show_period === undefined) normalized.show_period = true;
    if (normalized.show_published === undefined) normalized.show_published = true;
    if (normalized.show_updated === undefined) normalized.show_updated = true;
    if (normalized.show_link === undefined) normalized.show_link = true;
    if (normalized.show_text === undefined) normalized.show_text = true;
    if (normalized.show_subtype === undefined) normalized.show_subtype = false;
    if (normalized.show_temporary_limit === undefined) normalized.show_temporary_limit = false;
    if (normalized.show_lanes_restricted === undefined) normalized.show_lanes_restricted = false;
    if (normalized.show_safety_related === undefined) normalized.show_safety_related = false;
    if (normalized.show_suspended === undefined) normalized.show_suspended = false;

    // Dismiss/acknowledge functionality
    if (normalized.enable_dismiss === undefined) normalized.enable_dismiss = false;
    if (normalized.dismiss_behavior === undefined) normalized.dismiss_behavior = 'until_update';
    if (!['until_update', 'permanent'].includes(normalized.dismiss_behavior)) {
      normalized.dismiss_behavior = 'until_update';
    }
    if (normalized.show_dismissed_count === undefined) normalized.show_dismissed_count = true;

    if (!Array.isArray(normalized.filter_severities)) normalized.filter_severities = [];
    // `filter_roads` is edited as a string for better UX; normalize to array here.
    if (typeof normalized.filter_roads === 'string') {
      normalized.filter_roads = normalized.filter_roads
        .split(/[;,]/g)
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (!Array.isArray(normalized.filter_roads)) {
      normalized.filter_roads = [];
    }
    // "Viktig trafikinformation" has no severity fields; avoid configs accidentally filtering everything.
    if (String(normalized.preset) === 'important') normalized.filter_severities = [];

    // Enforce a minimal, consistent layout for the important preset:
    // put period + message behind the details toggle.
    if (String(normalized.preset) === 'important') {
      if (normalized.use_details === undefined) normalized.use_details = true;
      normalized.meta_order = normalized.use_details ? ['divider', 'period', 'text'] : ['period', 'text'];
      // Keep map off by default for important preset (often national/unlocated).
      if (normalized.show_map === undefined) normalized.show_map = false;
      if (Object.prototype.hasOwnProperty.call(normalized, 'hide_when_empty')) delete normalized.hide_when_empty;
      return normalized;
    }

    if (!Array.isArray(normalized.meta_order) || normalized.meta_order.length === 0) {
      // Default: keep map in the details section (after divider) so the list stays compact.
      normalized.meta_order = ['road','location','severity','restriction','direction','period','divider','published','updated','link','text','map'];
    } else {
      if (!normalized.meta_order.includes('text')) normalized.meta_order = [...normalized.meta_order, 'text'];
      if (!normalized.meta_order.includes('divider')) normalized.meta_order = [...normalized.meta_order, 'divider'];
      if (!normalized.meta_order.includes('map')) normalized.meta_order = [...normalized.meta_order, 'map'];
      // If old configs had `message` in the order, remove it (it was duplicating `text`)
      normalized.meta_order = normalized.meta_order.filter((k) => !['message', 'road_name', 'road_number'].includes(k));
    }
    // Remove deprecated toggles if present
    if (Object.prototype.hasOwnProperty.call(normalized, 'show_road_name')) delete normalized.show_road_name;
    if (Object.prototype.hasOwnProperty.call(normalized, 'show_road_number')) delete normalized.show_road_number;
    if (Object.prototype.hasOwnProperty.call(normalized, 'hide_when_empty')) delete normalized.hide_when_empty;
    // Ensure numeric
    if (Object.prototype.hasOwnProperty.call(normalized, 'map_height')) delete normalized.map_height;
    return normalized;
  }

  static getConfigElement() {
    return document.createElement('trafikinfo-se-alert-card-editor');
  }

  static getStubConfig(hass, entities) {
    // Prefer a relevant Trafikinfo SE "incident" sensor for previews.
    // Avoid auto-picking the "important traffic information" sensor (that makes selection confusing).
    const candidates = [
      'sensor.trafikinfo_se_olycka',
      'sensor.trafikinfo_se_hinder',
      'sensor.trafikinfo_se_vägarbete',
      'sensor.trafikinfo_se_restriktioner',
      'sensor.trafikinfo_se_trafikmeddelande',
    ];
    const suggested =
      candidates.map((id) => (entities || []).find((e) => e === id)).find(Boolean)
      || (entities || []).find((e) => {
        const s = String(e || '');
        return s.startsWith('sensor.trafikinfo_se_') && !s.includes('viktig_trafikinformation');
      })
      || '';
    return {
      preset: 'accident',
      entity: suggested,
      // Make the "Add card" preview clearly show which card this is.
      title: 'Händelser',
      show_header: true,
      show_icon: true,
      severity_background: false,
      show_map: false,
      map_zoom: null,
      map_zoom_controls: true,
      map_scroll_wheel: false,
      map_tile_url: '',
      map_tile_attribution: '',
      map_tile_max_zoom: DEFAULT_MAP_TILE_MAX_ZOOM,
      max_items: 0,
      sort_order: 'severity_then_time',
      date_format: 'locale',
      group_by: 'none',
      filter_severities: [],
      filter_roads: [],
      show_road: true,
      show_location: true,
      show_severity: true,
      show_restriction: true,
      show_direction: true,
      show_period: true,
      show_published: true,
      show_updated: true,
      show_link: true,
      show_text: true,
      // Headline: empty means "auto" (backwards compatible default)
      headline_fields: [],
      headline_separator: ' ',
      meta_order: ['road','location','severity','restriction','direction','period','divider','published','updated','link','text','map'],
      tap_action: {},
      double_tap_action: {},
      hold_action: {},
    };
  }
}

/**
 * Preset card: Viktig trafikinformation
 * Same UI/behavior as TrafikinfoSeAlertCard but with different defaults.
 */
class TrafikinfoSeViktigTrafikinformationCard extends TrafikinfoSeAlertCard {
  setConfig(config) {
    // Force preset to keep defaults stable and avoid accidental cross-preset configs.
    super.setConfig({ ...config, preset: 'important' });
  }

  static getConfigElement() {
    return document.createElement('trafikinfo-se-alert-card-editor');
  }

  static getStubConfig(hass, entities) {
    // For the "important" preset, prefer the important traffic information sensor.
    // Do not fall back to arbitrary sensors as it makes the card selection unclear.
    const suggested = (entities || []).find((e) => e === 'sensor.trafikinfo_se_viktig_trafikinformation')
      || (entities || []).find((e) => e && String(e).includes('viktig_trafikinformation'))
      || '';
    return {
      preset: 'important',
      entity: suggested,
      // Make the "Add card" preview clearly show which card this is.
      title: 'Viktig trafikinformation',
      show_header: true,
      show_icon: true,
      severity_background: false,
      // Headline: empty means "auto" (backwards compatible default)
      headline_fields: [],
      headline_separator: ' ',
      date_format: 'locale',
      // If true: period+text are hidden behind the details toggle by default.
      // If false: show everything directly (no details toggle).
      use_details: true,
      // Keep it simple for important messages:
      // - show period + message behind the details toggle
      meta_order: ['divider', 'period', 'text'],
      tap_action: {},
      double_tap_action: {},
      hold_action: {},
    };
  }
}

// Midnight in Europe/Stockholm, independently of the browser's time zone.
const ROUTE_DATA_END = Date.parse('2027-02-01T00:00:00+01:00');
const ROUTE_TRANSITION_END = Date.parse('2027-05-01T00:00:00+02:00');

function routeRemovalNotice(now = Date.now()) {
  if (now < ROUTE_DATA_END) return null;
  return now < ROUTE_TRANSITION_END ? 'route_remove_before_may' : 'route_remove';
}

class TrafikinfoSeRouteCard extends TrafikinfoSeAlertCard {
  static styles = [
    TrafikinfoSeAlertCard.styles,
    css`
      .route-card {
        grid-template-columns: 1fr;
        gap: 14px;
        align-items: stretch;
      }
      .route-content {
        gap: 10px;
      }
      .route-summary {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: 12px;
        align-items: start;
      }
      .route-main {
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .route-name {
        font-weight: 700;
        font-size: 1.05rem;
        line-height: 1.3;
        overflow-wrap: anywhere;
      }
      .route-status {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        color: var(--secondary-text-color);
        font-size: 0.92em;
      }
      .route-metrics {
        min-width: 116px;
        text-align: right;
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 4px;
      }
      .route-value {
        font-size: clamp(1.35rem, 3vw, 1.8rem);
        font-weight: 700;
        line-height: 1;
        white-space: nowrap;
      }
      .route-delta {
        font-size: 0.95em;
        font-weight: 600;
        white-space: nowrap;
      }
      .route-delta.route-positive {
        color: var(--error-color, #c62828);
      }
      .route-delta.route-negative {
        color: var(--success-color, #2e7d32);
      }
      .route-details {
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .route-freeflow {
        --trafikinfo-accent: var(--success-color, #2e7d32);
      }
      .route-heavy {
        --trafikinfo-accent: var(--warning-color, #ef6c00);
      }
      .route-congested {
        --trafikinfo-accent: var(--error-color, #c62828);
      }
      .route-unknown {
        --trafikinfo-accent: var(--primary-color);
      }
      @media (max-width: 480px) {
        .route-summary {
          grid-template-columns: 1fr;
        }
        .route-metrics {
          min-width: 0;
          text-align: left;
          align-items: flex-start;
        }
      }
    `,
  ];

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('visibilitychange', this._checkRouteDeadline);
    window.addEventListener('pageshow', this._checkRouteDeadline);
    window.addEventListener('online', this._checkRouteDeadline);
    this._checkRouteDeadline();
  }

  disconnectedCallback() {
    document.removeEventListener('visibilitychange', this._checkRouteDeadline);
    window.removeEventListener('pageshow', this._checkRouteDeadline);
    window.removeEventListener('online', this._checkRouteDeadline);
    clearTimeout(this._routeTimer);
    this._lastRouteNotice = undefined;
    super.disconnectedCallback();
  }

  _checkRouteDeadline = () => {
    clearTimeout(this._routeTimer);
    const now = Date.now();
    const notice = routeRemovalNotice(now);
    if (notice !== this._lastRouteNotice) {
      this._lastRouteNotice = notice;
      this._lastRouteKey = undefined;
      if (notice) this._clearMaps();
      this.requestUpdate();
    }

    // Both deadlines can be more than a browser timer's maximum delay away.
    const next = now < ROUTE_DATA_END ? ROUTE_DATA_END : ROUTE_TRANSITION_END;
    if (now < next) {
      this._routeTimer = setTimeout(this._checkRouteDeadline, Math.min(next - now, 86_400_000));
    }
  };

  _clearMaps() {
    if (this._routeResizeFrame) {
      cancelAnimationFrame(this._routeResizeFrame);
      this._routeResizeFrame = 0;
    }
    super._clearMaps();
  }

  setConfig(config) {
    if (routeRemovalNotice()) {
      // Old entity and map settings must never prevent removal guidance.
      this.config = config || {};
      return;
    }
    const hasSingle = Boolean(config?.entity);
    const hasMultiple = Array.isArray(config?.entities) && config.entities.length > 0;
    if (!hasSingle && !hasMultiple) throw new Error('You must specify one or more entities.');
    const normalized = this._normalizeRouteConfig(config);
    const tileConfigChanged = this.config
      && (
        this.config.map_tile_url !== normalized.map_tile_url
        || this.config.map_tile_attribution !== normalized.map_tile_attribution
        || this.config.map_tile_max_zoom !== normalized.map_tile_max_zoom
      );
    if (tileConfigChanged) this._clearMaps();
    this.config = normalized;
  }

  static getConfigElement() {
    return document.createElement('trafikinfo-se-route-card-editor');
  }

  static getStubConfig(hass, entities) {
    const routeEntities = (entities || []).filter((entityId) => {
      const stateObj = hass?.states?.[entityId];
      return stateObj?.attributes?.route_id && entityId.startsWith('sensor.');
    });
    const suggested = routeEntities.find((entityId) => String(entityId).includes('_travel_time'))
      || routeEntities[0]
      || '';
    return {
      entities: suggested ? [suggested] : [],
      entity: suggested,
      title: '',
      show_header: true,
      view_mode: 'summary',
      show_delta: true,
      show_status: true,
      show_updated: true,
      show_map: false,
      time_format: 'auto',
      map_zoom: null,
      map_zoom_controls: true,
      map_scroll_wheel: false,
      map_tile_url: '',
      map_tile_attribution: '',
      map_tile_max_zoom: DEFAULT_MAP_TILE_MAX_ZOOM,
    };
  }

  getCardSize() {
    if (routeRemovalNotice()) return 2;
    const count = Math.max(this._routeItems().length, 1);
    const base = (this._showHeader() ? 1 : 0) + count;
    const showMap = this.config?.view_mode === 'detail'
      && this.config?.show_map === true
      && this._routeItems().some((item) => item.geometry);
    return showMap ? base + 2 : base;
  }

  shouldUpdate(changed) {
    if (changed.has('config')) return true;
    if (changed.has('hass')) {
      const notice = routeRemovalNotice();
      const key = notice ? this._t(notice) : JSON.stringify(
        this._routeItems().map((item) => [
          item.entityId,
          item.routeId,
          item.travelTimeMin,
          item.delayMin,
          item.status,
          item.measureTime,
          item.modifiedTime,
          item.speedKmh,
          item.lengthM,
          item.freeFlowMin,
          item.geometry,
        ])
      );
      if (this._lastRouteKey !== key) {
        this._lastRouteKey = key;
        return true;
      }
      return false;
    }
    return true;
  }

  updated() {
    if (routeRemovalNotice()) {
      this._clearMaps();
      return;
    }
    if (this.isConnected) this._scheduleMapInit(() => this._maybeInitRouteMap());
  }

  render() {
    if (!this.hass || !this.config) return html``;
    const t = this._t.bind(this);
    const notice = routeRemovalNotice();
    if (notice) {
      return html`
        <ha-card>
          <div class="alert" role="status">
            <ha-icon icon="mdi:information-outline"></ha-icon>
            <div><strong>${t('route_ended')}</strong> ${t(notice)} ${t('route_repairs')}</div>
          </div>
        </ha-card>
      `;
    }
    const routes = this._routeItems();
    const firstRoute = routes[0];
    const header = this._showHeader()
      ? (
          this.config.title
          || (routes.length === 1 ? firstRoute?.routeName : null)
          || t('travel_time')
        )
      : undefined;

    if (routes.length === 0) {
      return html`
        <ha-card .header=${header}>
          <div class="empty">${t('route_no_data')}</div>
        </ha-card>
      `;
    }

    const detailMode = this.config.view_mode === 'detail';
    const routesWithGeometry = routes.filter((route) => !!route.geometry);
    const showMap = detailMode && this.config.show_map === true && routesWithGeometry.length > 0;
    const mapKey = this._routeMapKey(routesWithGeometry);
    const mapId = `trafikinfo-route-map-${this._sanitizeDomId(mapKey)}`;
    const statusId = `trafikinfo-route-map-status-${this._sanitizeDomId(mapKey)}`;
    return html`
      <ha-card .header=${header}>
        <div class="alerts">
          ${routes.map((route, idx) => this._renderRouteItem(route, idx))}
          ${showMap ? html`
            <div
              class="map-wrap"
              @pointerdown=${(e) => e.stopPropagation()}
              @pointerup=${(e) => e.stopPropagation()}
              @click=${(e) => e.stopPropagation()}
            >
              <div id=${statusId} class="map-status show">${t('map_loading')}</div>
              <div id=${mapId} class="geo-map" data-map-key=${mapKey}></div>
            </div>
          ` : html``}
        </div>
      </ha-card>
    `;
  }

  _normalizeRouteConfig(config) {
    const normalized = { ...config };
    const entityList = Array.isArray(normalized.entities)
      ? normalized.entities.map((entityId) => String(entityId || '').trim()).filter(Boolean)
      : [];
    if (entityList.length === 0 && normalized.entity) {
      entityList.push(String(normalized.entity).trim());
    }
    normalized.entities = [...new Set(entityList)];
    if (normalized.entities.length === 1) {
      normalized.entity = normalized.entities[0];
    }
    if (normalized.show_header === undefined) normalized.show_header = true;
    if (normalized.view_mode === undefined) normalized.view_mode = 'summary';
    if (!['summary', 'detail'].includes(String(normalized.view_mode))) {
      normalized.view_mode = 'summary';
    }
    if (normalized.show_delta === undefined) normalized.show_delta = true;
    if (normalized.show_status === undefined) normalized.show_status = true;
    if (normalized.show_updated === undefined) normalized.show_updated = true;
    if (normalized.show_map === undefined) normalized.show_map = false;
    if (normalized.map_zoom_controls === undefined) normalized.map_zoom_controls = true;
    if (normalized.map_scroll_wheel === undefined) normalized.map_scroll_wheel = false;
    normalizeMapTileConfig(normalized);
    if (normalized.map_zoom === '' || normalized.map_zoom === null || normalized.map_zoom === undefined) {
      normalized.map_zoom = null;
    } else {
      const zoomVal = Number(normalized.map_zoom);
      normalized.map_zoom = Number.isFinite(zoomVal)
        ? Math.max(0, Math.min(normalized.map_tile_max_zoom, zoomVal))
        : null;
    }
    if (!['auto', 'minutes', 'hours_minutes'].includes(String(normalized.time_format))) {
      normalized.time_format = 'auto';
    }
    return normalized;
  }

  _routeEntityIds() {
    const entities = Array.isArray(this.config?.entities) ? this.config.entities : [];
    const fallback = this.config?.entity ? [this.config.entity] : [];
    return [...new Set([...entities, ...fallback].map((entityId) => String(entityId || '').trim()).filter(Boolean))];
  }

  _routeItems() {
    const entityIds = this._routeEntityIds();
    return entityIds
      .map((entityId) => {
        const stateObj = this.hass?.states?.[entityId];
        const attrs = stateObj?.attributes || {};
        const routeId = String(attrs.route_id || '').trim();
        if (!stateObj || !routeId) return null;
        return {
          entityId,
          routeId,
          routeName: attrs.route_name || attrs.friendly_name || entityId,
          travelTimeMin: this._routeNumber(stateObj.state),
          delayMin: this._routeNumber(attrs.delay_min),
          freeFlowMin: this._routeNumber(attrs.free_flow_time_min),
          speedKmh: this._routeNumber(attrs.speed_kmh),
          lengthM: this._routeNumber(attrs.length_m),
          status: this._routeStatus(attrs.traffic_status),
          measureTime: attrs.measure_time || null,
          modifiedTime: attrs.modified_time || null,
          geometry: String(attrs.geometry_wgs84 || '').trim() || null,
        };
      })
      .filter(Boolean);
  }

  _renderRouteItem(route) {
    const t = this._t.bind(this);
    const detailMode = this.config.view_mode === 'detail';
    const measureTime = route.measureTime || route.modifiedTime || null;
    return html`
      <div class="alert route-card ${this._routeStatusClass(route.status)} bg-severity">
        <div class="content route-content">
          <div class="route-summary">
            <div class="route-main">
              <div class="route-name">${route.routeName}</div>
              ${this.config.show_status !== false && route.status ? html`
                <div class="route-status">
                  <ha-icon icon=${this._routeStatusIcon(route.status)}></ha-icon>
                  <span>${this._routeStatusLabel(route.status)}</span>
                </div>
              ` : html``}
            </div>
            <div class="route-metrics">
              <div class="route-value">${this._formatRouteDuration(route.travelTimeMin)}</div>
              ${this.config.show_delta !== false && route.delayMin !== null ? html`
                <div class="route-delta ${this._routeDeltaClass(route.delayMin)}">
                  ${this._formatSignedRouteDuration(route.delayMin)}
                </div>
              ` : html``}
            </div>
          </div>

          <div class="meta">
            ${this.config.show_updated !== false && measureTime ? html`
              <span><b>${t('measured')}:</b> ${this._formatDate(measureTime)}</span>
            ` : html``}
            ${this.config.show_delta !== false && route.delayMin !== null ? html`
              <span><b>${t('delay')}:</b> ${this._formatSignedRouteDuration(route.delayMin)}</span>
            ` : html``}
          </div>

          ${detailMode ? html`
            <div class="route-details">
              <div class="meta">
                ${route.freeFlowMin !== null ? html`<span><b>${t('free_flow')}:</b> ${this._formatRouteDuration(route.freeFlowMin)}</span>` : html``}
                ${route.speedKmh !== null ? html`<span><b>${t('speed')}:</b> ${this._formatSpeed(route.speedKmh)}</span>` : html``}
                ${route.lengthM !== null ? html`<span><b>${t('length')}:</b> ${this._formatLength(route.lengthM)}</span>` : html``}
                ${this.config.show_status !== false && route.status ? html`<span><b>${t('traffic_status')}:</b> ${this._routeStatusLabel(route.status)}</span>` : html``}
              </div>
            </div>
          ` : html``}
        </div>
      </div>
    `;
  }

  _routeNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  _routeStatus(value) {
    const normalized = String(value || '').trim().toLowerCase();
    return normalized || null;
  }

  _routeStatusClass(status) {
    if (status === 'freeflow') return 'route-freeflow';
    if (status === 'heavy') return 'route-heavy';
    if (status === 'congested') return 'route-congested';
    return 'route-unknown';
  }

  _routeStatusIcon(status) {
    if (status === 'freeflow') return 'mdi:traffic-light-outline';
    if (status === 'heavy') return 'mdi:traffic-light';
    if (status === 'congested') return 'mdi:car-brake-alert';
    return 'mdi:traffic-light';
  }

  _routeStatusLabel(status) {
    if (status === 'freeflow') return this._t('status_freeflow');
    if (status === 'heavy') return this._t('status_heavy');
    if (status === 'congested') return this._t('status_congested');
    return String(status || this._t('unknown'))
      .replace(/_/g, ' ')
      .replace(/\b\w/g, (char) => char.toUpperCase());
  }

  _routeDeltaClass(value) {
    if (value > 0) return 'route-positive';
    if (value < 0) return 'route-negative';
    return '';
  }

  _formatRouteDuration(value) {
    if (value === null || value === undefined) return '—';
    const rounded = Math.round(value * 10) / 10;
    if (this.config?.time_format === 'minutes') {
      return `${this._formatDecimalMinutes(rounded)} min`;
    }

    if (this.config?.time_format === 'hours_minutes' || Math.abs(rounded) >= 60) {
      const sign = rounded < 0 ? '-' : '';
      const totalMinutes = Math.round(Math.abs(rounded));
      const hours = Math.floor(totalMinutes / 60);
      const minutes = totalMinutes % 60;
      if (hours > 0) {
        return `${sign}${hours} h ${minutes} min`;
      }
      return `${sign}${minutes} min`;
    }

    return `${this._formatDecimalMinutes(rounded)} min`;
  }

  _formatSignedRouteDuration(value) {
    if (value === null || value === undefined) return '—';
    if (value === 0) return '±0 min';
    const sign = value > 0 ? '+' : '−';
    return `${sign}${this._formatRouteDuration(Math.abs(value))}`;
  }

  _formatDecimalMinutes(value) {
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  }

  _formatSpeed(value) {
    return `${this._formatDecimalMinutes(Math.round(value * 10) / 10)} km/h`;
  }

  _formatLength(value) {
    const km = value / 1000;
    const rounded = Math.round(km * 10) / 10;
    return `${this._formatDecimalMinutes(rounded)} km`;
  }

  _routeMapKey(routes) {
    if (Array.isArray(routes) && routes.length > 0) {
      return `trafikinfo-route-map-${routes.map((route) => route.routeId).join('-')}`;
    }
    return this.config.entity || 'trafikinfo-route';
  }

  _severityStyle(item) {
    const status = this._routeStatus(item?.traffic_status);
    const accentVar =
      status === 'freeflow' ? 'var(--success-color, #2e7d32)'
      : status === 'heavy' ? 'var(--warning-color, #ef6c00)'
      : status === 'congested' ? 'var(--error-color, #c62828)'
      : 'var(--primary-color)';
    return {
      color: accentVar,
      fillColor: accentVar,
      weight: 4,
      opacity: 0.95,
      fillOpacity: 0.18,
    };
  }

  _maybeInitRouteMap() {
    if (routeRemovalNotice() || !this.isConnected || !this.renderRoot) return;

    const detailMode = this.config?.view_mode === 'detail';
    const routes = this._routeItems().filter((route) => !!route.geometry);
    const showMap = detailMode && this.config?.show_map === true && routes.length > 0;
    const key = this._routeMapKey(routes);
    const activeKeys = new Set();

    if (showMap) {
      const mapId = `trafikinfo-route-map-${this._sanitizeDomId(key)}`;
      const el = this.renderRoot.querySelector(`#${mapId}`);
      if (el) {
        activeKeys.add(key);
        this._ensureLeafletAndRenderRouteCollection(key, el, routes).catch(() => {
          if (routeRemovalNotice() || !el.isConnected) return;
          const statusEl = this.renderRoot?.querySelector?.(`#trafikinfo-route-map-status-${this._sanitizeDomId(key)}`);
          if (statusEl) {
            statusEl.textContent = this._t('map_failed');
            statusEl.classList.add('show');
          }
        });
      }
    }

    for (const [mapKey, entry] of this._maps.entries()) {
      if (activeKeys.has(mapKey)) continue;
      try { entry?.map?.remove?.(); } catch (e) {}
      this._maps.delete(mapKey);
    }
  }

  async _ensureLeafletAndRenderRouteCollection(key, containerEl, routes) {
    if (routeRemovalNotice() || !containerEl.isConnected) return;
    this._ensureLeafletCssInShadowRoot();
    const statusId = `trafikinfo-route-map-status-${this._sanitizeDomId(key)}`;
    if (!(window.L && window.L.map)) {
      this._setMapStatusKey(statusId, 'map_loading_leaflet');
    }
    const L = await this._ensureLeaflet();
    if (!L || routeRemovalNotice() || !containerEl.isConnected || containerEl.dataset.mapKey !== key) return;

    const routeSegments = routes
      .map((route) => ({
        ...route,
        points: this._wktLonLatPoints(route.geometry),
      }))
      .filter((route) => route.points.length > 0);

    if (!routeSegments.length) {
      this._setMapStatusKey(statusId, 'map_failed');
      return;
    }

    const sig = routeSegments
      .map((route) => `${route.routeId}:${route.status}:${route.geometry}`)
      .join('|');
    const mapZoom = Number.isFinite(this.config?.map_zoom) ? this.config.map_zoom : null;
    const zoomKey = mapZoom === null ? 'auto' : String(mapZoom);
    const existing = this._maps.get(key);
    const containerChanged = existing?.container && existing.container !== containerEl;
    if (existing && containerChanged) {
      try { existing.map.remove(); } catch (e) {}
      this._maps.delete(key);
    }

    let entry = this._maps.get(key);
    if (!entry) {
      entry = this._createMapEntry(L, key, containerEl, statusId);
    }
    entry.statusId = statusId;

    let layerUpdated = false;
    if (entry.sig !== sig) {
      entry.renderPending = true;
      this._refreshMapStatus(entry);
      try { entry.layer?.remove?.(); } catch (e) {}

      const layers = routeSegments.map((route) => {
        const style = this._severityStyle({ traffic_status: route.status });
        if (route.points.length === 1) {
          return L.circleMarker(route.points[0], { ...style, radius: 8 });
        }
        return L.polyline(route.points, style);
      });
      entry.layer = L.featureGroup(layers).addTo(entry.map);
      entry.sig = sig;
      layerUpdated = true;
    }

    if (layerUpdated || entry.zoomKey !== zoomKey) {
      try {
        const bounds = entry.layer?.getBounds?.();
        if (bounds && bounds.isValid && bounds.isValid()) {
          if (mapZoom !== null) {
            const center = bounds.getCenter?.();
            if (center) {
              entry.map.setView(center, mapZoom);
            } else {
              entry.map.fitBounds(bounds, { padding: [12, 12] });
            }
          } else {
            entry.map.fitBounds(bounds, { padding: [12, 12] });
          }
        }
      } catch (e) {}
      entry.zoomKey = zoomKey;
      if (this._routeResizeFrame) cancelAnimationFrame(this._routeResizeFrame);
      this._routeResizeFrame = requestAnimationFrame(() => {
        this._routeResizeFrame = 0;
        if (routeRemovalNotice() || !containerEl.isConnected) return;
        try { entry.map.invalidateSize(); } catch (e) {}
      });
    }
    entry.renderPending = false;
    this._refreshMapStatus(entry);
  }
}

class TrafikinfoSeRoadConditionCard extends TrafikinfoSeAlertCard {
  static styles = [
    TrafikinfoSeAlertCard.styles,
    css`
      .condition-card {
        grid-template-columns: auto minmax(0, 1fr);
      }
      .condition-card.condition-normal { --trafikinfo-accent: var(--success-color, #2e7d32); }
      .condition-card.condition-difficult { --trafikinfo-accent: var(--warning-color, #f9a825); }
      .condition-card.condition-very-difficult { --trafikinfo-accent: var(--error-color, #c62828); }
      .condition-card.condition-ice-snow { --trafikinfo-accent: #1976d2; }
      .condition-card.condition-unknown { --trafikinfo-accent: var(--primary-color); }
      .condition-icon {
        color: var(--trafikinfo-accent);
        width: 30px;
        height: 30px;
      }
      .condition-summary {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .condition-title {
        font-size: 1.02em;
        font-weight: 700;
        overflow-wrap: anywhere;
      }
      .condition-state {
        color: var(--trafikinfo-accent);
        font-weight: 600;
      }
      .condition-details {
        display: flex;
        flex-direction: column;
        gap: 5px;
        margin-top: 3px;
      }
      .condition-normal-status {
        --trafikinfo-normal-accent: var(--success-color, #2e7d32);
        display: grid;
        grid-template-columns: 42px minmax(0, 1fr);
        gap: 12px;
        align-items: center;
        margin: 12px 16px 16px;
        padding: 13px 14px;
        border: 1px solid color-mix(in srgb, var(--trafikinfo-normal-accent) 35%, var(--divider-color));
        border-radius: var(--trafikinfo-alert-border-radius, 8px);
        background: linear-gradient(
          135deg,
          color-mix(in srgb, var(--trafikinfo-normal-accent) 12%, var(--card-background-color)) 0%,
          color-mix(in srgb, var(--trafikinfo-normal-accent) 4%, var(--card-background-color)) 72%
        );
      }
      .condition-normal-status-icon {
        display: grid;
        place-items: center;
        width: 42px;
        height: 42px;
        border-radius: 50%;
        color: var(--trafikinfo-normal-accent);
        background: color-mix(in srgb, var(--trafikinfo-normal-accent) 13%, var(--card-background-color));
        box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--trafikinfo-normal-accent) 24%, transparent);
      }
      .condition-normal-status-icon ha-icon {
        --mdc-icon-size: 24px;
      }
      .condition-normal-status-copy {
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      .condition-normal-status-title {
        color: var(--primary-text-color);
        font-size: 1rem;
        font-weight: 700;
        line-height: 1.3;
      }
      .condition-normal-status-detail {
        color: var(--secondary-text-color);
        font-size: 0.84rem;
        line-height: 1.35;
      }
    `,
  ];

  setConfig(config) {
    if (!config?.entity) throw new Error('You must specify a road condition entity.');
    const normalized = { ...config };
    if (normalized.show_header === undefined) normalized.show_header = true;
    if (normalized.show_normal === undefined) normalized.show_normal = false;
    if (normalized.show_normal_status === undefined) normalized.show_normal_status = true;
    if (normalized.show_details === undefined) normalized.show_details = true;
    if (normalized.show_map === undefined) normalized.show_map = false;
    if (normalized.max_items === undefined) normalized.max_items = 0;
    if (normalized.map_zoom_controls === undefined) normalized.map_zoom_controls = true;
    if (normalized.map_scroll_wheel === undefined) normalized.map_scroll_wheel = false;
    normalizeMapTileConfig(normalized);
    if (normalized.map_zoom === '' || normalized.map_zoom === null || normalized.map_zoom === undefined) {
      normalized.map_zoom = null;
    } else {
      const zoom = Number(normalized.map_zoom);
      normalized.map_zoom = Number.isFinite(zoom)
        ? Math.max(0, Math.min(normalized.map_tile_max_zoom, zoom))
        : null;
    }
    const tileConfigChanged = this.config
      && (
        this.config.map_tile_url !== normalized.map_tile_url
        || this.config.map_tile_attribution !== normalized.map_tile_attribution
        || this.config.map_tile_max_zoom !== normalized.map_tile_max_zoom
      );
    if (tileConfigChanged) this._clearMaps();
    this.config = normalized;
  }

  static getConfigElement() {
    return document.createElement('trafikinfo-se-road-condition-card-editor');
  }

  static getStubConfig(hass, entities) {
    const suggested = (entities || []).find((entityId) => {
      const stateObj = hass?.states?.[entityId];
      return entityId?.startsWith('sensor.') && Array.isArray(stateObj?.attributes?.conditions);
    }) || '';
    return {
      entity: suggested,
      title: '',
      show_header: true,
      show_normal: false,
      show_normal_status: true,
      show_details: true,
      show_map: false,
      max_items: 0,
      map_zoom: null,
      map_zoom_controls: true,
      map_scroll_wheel: false,
      map_tile_url: '',
      map_tile_attribution: '',
      map_tile_max_zoom: DEFAULT_MAP_TILE_MAX_ZOOM,
    };
  }

  shouldUpdate(changed) {
    if (changed.has('config')) return true;
    if (changed.has('hass')) {
      const stateObj = this._stateObj();
      const key = JSON.stringify([
        stateObj?.state,
        stateObj?.attributes?.conditions_total,
        stateObj?.attributes?.hazardous_sections,
        stateObj?.attributes?.last_modified,
        stateObj?.attributes?.conditions,
      ]);
      if (this._lastConditionKey !== key) {
        this._lastConditionKey = key;
        return true;
      }
      return false;
    }
    return true;
  }

  updated() {
    this._scheduleMapInit(() => this._maybeInitConditionMap());
  }

  getCardSize() {
    const items = this._conditionItems();
    const base = (this._showHeader() ? 1 : 0) + Math.max(items.length, 1);
    const hasMap = this.config?.show_map === true
      && items.some((item) => String(item.geometry_wgs84 || '').trim());
    return hasMap ? base + 2 : base;
  }

  render() {
    if (!this.hass || !this.config) return html``;
    const stateObj = this._stateObj();
    const items = this._conditionItems();
    const header = this._showHeader()
      ? (this.config.title || stateObj?.attributes?.friendly_name || this._conditionText('road_condition'))
      : undefined;
    const mapItems = items.filter((item) => String(item.geometry_wgs84 || '').trim());
    const showMap = this.config.show_map === true && mapItems.length > 0;
    const mapKey = `${this.config.entity}-road-condition`;
    const mapId = `trafikinfo-condition-map-${this._sanitizeDomId(mapKey)}`;
    const statusId = `trafikinfo-condition-map-status-${this._sanitizeDomId(mapKey)}`;

    if (!stateObj || ['unknown', 'unavailable'].includes(stateObj.state)) {
      return html`<ha-card .header=${header}><div class="empty">${this._conditionText('unavailable')}</div></ha-card>`;
    }
    if (items.length === 0) {
      const normalStatus = this._normalStatusData();
      if (normalStatus.isNormal && this.config.show_normal_status !== false) {
        return html`
          <ha-card .header=${header}>
            <div class="condition-normal-status" role="status" aria-live="polite">
              <div class="condition-normal-status-icon">
                <ha-icon icon="mdi:check-circle-outline"></ha-icon>
              </div>
              <div class="condition-normal-status-copy">
                <div class="condition-normal-status-title">${this._conditionText('normal_status')}</div>
                <div class="condition-normal-status-detail">${this._normalStatusDetail(normalStatus.total)}</div>
              </div>
            </div>
          </ha-card>
        `;
      }
      const total = Number(stateObj.attributes?.conditions_total || 0);
      const message = total > 0 && this.config.show_normal !== true
        ? this._conditionText('no_hazards')
        : this._conditionText('no_data');
      return html`<ha-card .header=${header}><div class="empty">${message}</div></ha-card>`;
    }

    return html`
      <ha-card .header=${header}>
        <div class="alerts">
          ${items.map((item) => this._renderCondition(item))}
          ${showMap ? html`
            <div
              class="map-wrap"
              @pointerdown=${(event) => event.stopPropagation()}
              @pointerup=${(event) => event.stopPropagation()}
              @click=${(event) => event.stopPropagation()}
            >
              <div id=${statusId} class="map-status show">${this._t('map_loading')}</div>
              <div id=${mapId} class="geo-map" data-map-key=${mapKey}></div>
            </div>
          ` : html``}
        </div>
      </ha-card>
    `;
  }

  _normalStatusData() {
    const stateObj = this._stateObj();
    const totalValue = Number(stateObj?.attributes?.conditions_total || 0);
    const total = Number.isFinite(totalValue) && totalValue > 0 ? totalValue : 0;
    const hazardousValue = Number(stateObj?.attributes?.hazardous_sections || 0);
    const hazardous = Number.isFinite(hazardousValue) && hazardousValue > 0 ? hazardousValue : 0;
    return {
      isNormal: stateObj?.state === 'normal' && hazardous === 0,
      total,
    };
  }

  _normalStatusDetail(total) {
    if (total === 1) return this._conditionText('normal_detail_one');
    if (total > 1) return this._conditionText('normal_detail_many').replace('{count}', String(total));
    return this._conditionText('normal_detail');
  }

  _conditionItems() {
    const conditions = this._stateObj()?.attributes?.conditions;
    const items = Array.isArray(conditions) ? conditions.filter((item) => item && typeof item === 'object') : [];
    const visible = this.config?.show_normal === true
      ? items
      : items.filter((item) => Number(item.condition_code) !== 1 && item.state !== 'normal');
    const sorted = [...visible].sort((left, right) => {
      const severity = Number(right.condition_code || 0) - Number(left.condition_code || 0);
      if (severity !== 0) return severity;
      return String(left.road_number || left.location_text || left.id || '')
        .localeCompare(String(right.road_number || right.location_text || right.id || ''));
    });
    const maxItems = Number(this.config?.max_items || 0);
    return Number.isInteger(maxItems) && maxItems > 0 ? sorted.slice(0, maxItems) : sorted;
  }

  _renderCondition(item) {
    const road = item.road_number || (item.road_number_numeric ? String(item.road_number_numeric) : null);
    const headline = [road, item.location_text].filter(Boolean).join(' · ') || this._conditionText('road_condition');
    const details = [
      [this._conditionText('warnings'), item.warnings],
      [this._conditionText('causes'), item.causes],
      [this._conditionText('measures'), item.measures],
      [this._conditionText('information'), item.condition_info],
    ].filter(([, value]) => Array.isArray(value) && value.length > 0);
    return html`
      <div class="alert condition-card ${this._conditionClass(item)} bg-severity">
        <ha-icon class="condition-icon" icon=${this._conditionIcon(item)}></ha-icon>
        <div class="content condition-summary">
          <div class="condition-title">${headline}</div>
          <div class="condition-state">${item.condition_text || this._conditionStateLabel(item.state)}</div>
          <div class="meta">
            ${item.distance_km !== null && item.distance_km !== undefined
              ? html`<span><b>${this._conditionText('distance')}:</b> ${item.distance_km} km</span>`
              : html``}
            ${item.start_time || item.end_time
              ? html`<span><b>${this._t('period')}:</b> ${this._formatDate(item.start_time)} – ${item.end_time ? this._formatDate(item.end_time) : this._t('until_further_notice')}</span>`
              : html``}
          </div>
          ${this.config.show_details !== false && details.length > 0 ? html`
            <div class="condition-details">
              ${details.map(([label, value]) => html`<div><b>${label}:</b> ${value.join(', ')}</div>`)}
            </div>
          ` : html``}
        </div>
      </div>
    `;
  }

  _conditionClass(item) {
    if (Number(item?.condition_code) === 1 || item?.state === 'normal') return 'condition-normal';
    if (Number(item?.condition_code) === 2 || item?.state === 'difficult') return 'condition-difficult';
    if (Number(item?.condition_code) === 3 || item?.state === 'very_difficult') return 'condition-very-difficult';
    if (Number(item?.condition_code) === 4 || item?.state === 'ice_snow') return 'condition-ice-snow';
    return 'condition-unknown';
  }

  _conditionIcon(item) {
    if (Number(item?.condition_code) === 1 || item?.state === 'normal') return 'mdi:road-variant';
    if (Number(item?.condition_code) === 4 || item?.state === 'ice_snow') return 'mdi:snowflake-alert';
    if (Number(item?.condition_code) >= 3 || item?.state === 'very_difficult') return 'mdi:alert-octagon-outline';
    if (Number(item?.condition_code) === 2 || item?.state === 'difficult') return 'mdi:weather-partly-snowy-rainy';
    return 'mdi:road-variant';
  }

  _conditionStateLabel(state) {
    const labels = {
      no_data: this._conditionText('no_data'),
      normal: this._conditionText('normal'),
      difficult: this._conditionText('difficult'),
      very_difficult: this._conditionText('very_difficult'),
      ice_snow: this._conditionText('ice_snow'),
      unknown: this._t('unknown'),
    };
    return labels[state] || this._t('unknown');
  }

  _conditionText(key) {
    const lang = (this.hass?.language || this.hass?.locale?.language || 'en').toLowerCase();
    const labels = {
      en: {
        road_condition: 'Road condition',
        no_data: 'No road condition data in the selected area',
        no_hazards: 'No hazardous road conditions',
        unavailable: 'Road condition data is unavailable',
        normal: 'Normal',
        normal_status: 'Normal road conditions',
        normal_detail: 'No hazardous road conditions in the selected area',
        normal_detail_one: '1 road section checked – no hazardous conditions',
        normal_detail_many: '{count} road sections checked – no hazardous conditions',
        difficult: 'Difficult or risk',
        very_difficult: 'Very difficult',
        ice_snow: 'Ice and snow',
        warnings: 'Warnings',
        causes: 'Causes',
        measures: 'Measures',
        information: 'Information',
        distance: 'Distance',
      },
      sv: {
        road_condition: 'Väglag',
        no_data: 'Ingen väglagsdata i det valda området',
        no_hazards: 'Inga avvikande väglag',
        unavailable: 'Väglagsdata är inte tillgänglig',
        normal: 'Normalt',
        normal_status: 'Normalt väglag',
        normal_detail: 'Inga avvikande väglag i det valda området',
        normal_detail_one: '1 vägavsnitt kontrollerat – inga avvikande väglag',
        normal_detail_many: '{count} vägavsnitt kontrollerade – inga avvikande väglag',
        difficult: 'Besvärligt eller risk',
        very_difficult: 'Mycket besvärligt',
        ice_snow: 'Is och snö',
        warnings: 'Varningar',
        causes: 'Orsaker',
        measures: 'Åtgärder',
        information: 'Information',
        distance: 'Avstånd',
      },
    };
    const dict = lang.startsWith('sv') ? labels.sv : labels.en;
    return dict[key] || labels.en[key] || key;
  }

  _conditionMapStyle(item) {
    const colors = {
      1: 'var(--success-color, #2e7d32)',
      2: 'var(--warning-color, #f9a825)',
      3: 'var(--error-color, #c62828)',
      4: '#1976d2',
    };
    const accent = colors[Number(item?.condition_code)] || 'var(--primary-color)';
    return { color: accent, fillColor: accent, weight: 5, opacity: 0.95, fillOpacity: 0.2 };
  }

  _maybeInitConditionMap() {
    if (!this.renderRoot) return;
    const items = this._conditionItems().filter((item) => String(item.geometry_wgs84 || '').trim());
    const showMap = this.config?.show_map === true && items.length > 0;
    const key = `${this.config?.entity || 'trafikinfo'}-road-condition`;
    const activeKeys = new Set();
    if (showMap) {
      const mapId = `trafikinfo-condition-map-${this._sanitizeDomId(key)}`;
      const element = this.renderRoot.querySelector(`#${mapId}`);
      if (element) {
        activeKeys.add(key);
        this._ensureLeafletAndRenderConditionCollection(key, element, items).catch(() => {
          const status = this.renderRoot?.querySelector?.(`#trafikinfo-condition-map-status-${this._sanitizeDomId(key)}`);
          if (status) {
            status.textContent = this._t('map_failed');
            status.classList.add('show');
          }
        });
      }
    }
    for (const [mapKey, entry] of this._maps.entries()) {
      if (activeKeys.has(mapKey)) continue;
      try { entry?.map?.remove?.(); } catch (error) {}
      this._maps.delete(mapKey);
    }
  }

  async _ensureLeafletAndRenderConditionCollection(key, container, items) {
    this._ensureLeafletCssInShadowRoot();
    const statusId = `trafikinfo-condition-map-status-${this._sanitizeDomId(key)}`;
    if (!(window.L && window.L.map)) this._setMapStatusKey(statusId, 'map_loading_leaflet');
    const L = await this._ensureLeaflet();
    if (!L) return;
    const segments = items
      .map((item) => ({ ...item, points: this._wktLonLatPoints(item.geometry_wgs84) }))
      .filter((item) => item.points.length > 0);
    if (segments.length === 0) {
      this._setMapStatusKey(statusId, 'map_failed');
      return;
    }
    const signature = segments
      .map((item) => `${item.id}:${item.condition_code}:${item.geometry_wgs84}`)
      .join('|');
    const mapZoom = Number.isFinite(this.config?.map_zoom) ? this.config.map_zoom : null;
    const zoomKey = mapZoom === null ? 'auto' : String(mapZoom);
    const current = this._maps.get(key);
    if (current?.container && current.container !== container) {
      try { current.map.remove(); } catch (error) {}
      this._maps.delete(key);
    }
    let entry = this._maps.get(key);
    if (!entry) entry = this._createMapEntry(L, key, container, statusId);
    entry.statusId = statusId;
    let layerUpdated = false;
    if (entry.sig !== signature) {
      entry.renderPending = true;
      this._refreshMapStatus(entry);
      try { entry.layer?.remove?.(); } catch (error) {}
      const layers = segments.map((item) => {
        const style = this._conditionMapStyle(item);
        return item.points.length === 1
          ? L.circleMarker(item.points[0], { ...style, radius: 8 })
          : L.polyline(item.points, style);
      });
      entry.layer = L.featureGroup(layers).addTo(entry.map);
      entry.sig = signature;
      layerUpdated = true;
    }
    if (layerUpdated || entry.zoomKey !== zoomKey) {
      try {
        const bounds = entry.layer?.getBounds?.();
        if (bounds?.isValid?.()) {
          if (mapZoom !== null) entry.map.setView(bounds.getCenter(), mapZoom);
          else entry.map.fitBounds(bounds, { padding: [12, 12] });
        }
      } catch (error) {}
      entry.zoomKey = zoomKey;
      requestAnimationFrame(() => {
        try { entry.map.invalidateSize(); } catch (error) {}
      });
    }
    entry.renderPending = false;
    this._refreshMapStatus(entry);
  }
}

class TrafikinfoSeTrafficFlowCard extends TrafikinfoSeAlertCard {
  static styles = [
    TrafikinfoSeAlertCard.styles,
    css`
      :host {
        --trafikinfo-flow-good: var(--success-color, #2e7d32);
        --trafikinfo-flow-degraded: var(--warning-color, #f9a825);
        --trafikinfo-flow-bad: var(--error-color, #c62828);
        --trafikinfo-flow-stale: #ef6c00;
        --trafikinfo-flow-unknown: var(--secondary-text-color, #757575);
      }
      .flow-card {
        grid-template-columns: minmax(0, 1fr);
        gap: 0;
        overflow: hidden;
        --trafikinfo-accent: var(--trafikinfo-flow-unknown);
      }
      .flow-card.flow-good { --trafikinfo-accent: var(--trafikinfo-flow-good); }
      .flow-card.flow-degraded { --trafikinfo-accent: var(--trafikinfo-flow-degraded); }
      .flow-card.flow-bad { --trafikinfo-accent: var(--trafikinfo-flow-bad); }
      .flow-card.flow-stale { --trafikinfo-accent: var(--trafikinfo-flow-stale); }
      .flow-card.flow-no-data,
      .flow-card.flow-unknown,
      .flow-card.flow-unavailable { --trafikinfo-accent: var(--trafikinfo-flow-unknown); }
      .flow-content {
        gap: 12px;
      }
      .flow-topline {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
      }
      .flow-site {
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      .flow-site-kicker {
        color: var(--secondary-text-color);
        font-size: 0.72rem;
        font-weight: 700;
        letter-spacing: 0.08em;
        line-height: 1;
        text-transform: uppercase;
      }
      .flow-site-name {
        color: var(--primary-text-color);
        font-size: 1rem;
        font-weight: 650;
        line-height: 1.35;
        overflow-wrap: anywhere;
      }
      .flow-quality {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex: 0 0 auto;
        padding: 5px 9px;
        border: 1px solid color-mix(in srgb, var(--trafikinfo-accent) 45%, var(--divider-color));
        border-radius: 999px;
        color: var(--trafikinfo-accent);
        background: color-mix(in srgb, var(--trafikinfo-accent) 10%, var(--card-background-color));
        font-size: 0.78rem;
        font-weight: 700;
        line-height: 1;
        white-space: nowrap;
      }
      .flow-quality ha-icon {
        --mdc-icon-size: 16px;
      }
      .flow-metrics {
        display: grid;
        grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr);
        gap: 1px;
        border: 1px solid var(--divider-color);
        border-radius: calc(var(--trafikinfo-alert-border-radius, 8px) - 1px);
        overflow: hidden;
        background: var(--divider-color);
      }
      .flow-metric {
        position: relative;
        min-width: 0;
        display: grid;
        grid-template-columns: auto minmax(0, 1fr);
        gap: 10px;
        align-items: center;
        padding: 14px;
        background: color-mix(in srgb, var(--trafikinfo-accent) 4%, var(--card-background-color));
      }
      .flow-metric.primary {
        background: linear-gradient(
          135deg,
          color-mix(in srgb, var(--trafikinfo-accent) 13%, var(--card-background-color)) 0%,
          color-mix(in srgb, var(--trafikinfo-accent) 4%, var(--card-background-color)) 72%
        );
      }
      .flow-metric-icon {
        --mdc-icon-size: 28px;
        color: var(--trafikinfo-accent);
      }
      .flow-metric-copy {
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      .flow-value-row {
        min-width: 0;
        display: flex;
        align-items: baseline;
        flex-wrap: wrap;
        gap: 5px;
      }
      .flow-value {
        color: var(--primary-text-color);
        font-size: clamp(1.7rem, 6vw, 2.35rem);
        font-variant-numeric: tabular-nums;
        font-weight: 750;
        letter-spacing: -0.035em;
        line-height: 0.95;
      }
      .flow-unit {
        color: var(--secondary-text-color);
        font-size: 0.8rem;
        font-weight: 650;
        white-space: nowrap;
      }
      .flow-metric-label {
        color: var(--secondary-text-color);
        font-size: 0.78rem;
        line-height: 1.2;
      }
      .flow-reference {
        margin-top: 7px;
        color: var(--secondary-text-color);
        font-size: 0.82rem;
        line-height: 1.35;
      }
      .flow-deviation {
        color: var(--primary-text-color);
        font-size: 0.85rem;
        line-height: 1.35;
        font-variant-numeric: tabular-nums;
      }
      .flow-comparison-message {
        color: var(--secondary-text-color);
        font-size: 0.82rem;
        line-height: 1.35;
      }
      .flow-statusline {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 7px 14px;
        color: var(--secondary-text-color);
        font-size: 0.82rem;
      }
      .flow-statusline span {
        display: inline-flex;
        align-items: center;
        gap: 5px;
      }
      .flow-statusline ha-icon {
        --mdc-icon-size: 16px;
        color: var(--trafikinfo-accent);
      }
      .flow-lanes {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding-top: 2px;
      }
      .flow-lanes-title {
        color: var(--secondary-text-color);
        font-size: 0.75rem;
        font-weight: 700;
        letter-spacing: 0.07em;
        text-transform: uppercase;
      }
      .flow-lane {
        display: grid;
        grid-template-columns: minmax(74px, 0.8fr) minmax(100px, 1fr) minmax(86px, 0.8fr) auto;
        gap: 9px;
        align-items: center;
        min-height: 34px;
        padding: 6px 9px;
        border: 1px solid var(--divider-color);
        border-radius: 7px;
        background: color-mix(in srgb, var(--secondary-background-color) 54%, transparent);
        font-size: 0.82rem;
      }
      .flow-lane-name {
        min-width: 0;
        color: var(--primary-text-color);
        font-weight: 700;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .flow-lane-value {
        color: var(--primary-text-color);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .flow-lane-quality {
        width: 9px;
        height: 9px;
        border-radius: 50%;
        background: var(--lane-quality-color, var(--trafikinfo-flow-unknown));
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--lane-quality-color, var(--trafikinfo-flow-unknown)) 16%, transparent);
      }
      .flow-lane-quality.lane-good { --lane-quality-color: var(--trafikinfo-flow-good); }
      .flow-lane-quality.lane-degraded { --lane-quality-color: var(--trafikinfo-flow-degraded); }
      .flow-lane-quality.lane-bad { --lane-quality-color: var(--trafikinfo-flow-bad); }
      .flow-lane-quality.lane-stale { --lane-quality-color: var(--trafikinfo-flow-stale); }
      .flow-unavailable-message {
        display: flex;
        align-items: center;
        gap: 8px;
        color: var(--secondary-text-color);
        padding: 4px 0;
      }
      .flow-unavailable-message ha-icon {
        --mdc-icon-size: 22px;
        color: var(--trafikinfo-accent);
      }
      @media (max-width: 520px) {
        .flow-topline {
          align-items: stretch;
          flex-direction: column;
        }
        .flow-quality {
          align-self: flex-start;
        }
        .flow-metrics {
          grid-template-columns: minmax(0, 1fr);
        }
        .flow-lane {
          grid-template-columns: minmax(72px, 1fr) minmax(94px, 1fr) auto;
        }
        .flow-lane-speed {
          display: none;
        }
      }
    `,
  ];

  setConfig(config) {
    const flowEntity = String(config?.flow_entity || config?.entity || '').trim();
    const speedEntity = String(config?.speed_entity || '').trim();
    const qualityEntity = String(config?.quality_entity || '').trim();
    if (!flowEntity || !speedEntity || !qualityEntity) {
      throw new Error('You must specify flow, speed, and quality entities.');
    }
    this.config = {
      ...config,
      entity: flowEntity,
      flow_entity: flowEntity,
      speed_entity: speedEntity,
      quality_entity: qualityEntity,
      show_header: config.show_header !== false,
      show_updated: config.show_updated !== false,
      show_lanes: config.show_lanes === true,
      severity_background: config.severity_background !== false,
    };
  }

  static getConfigElement() {
    return document.createElement('trafikinfo-se-traffic-flow-card-editor');
  }

  static getStubConfig(hass, entities) {
    const entityIds = Array.isArray(entities) && entities.length > 0
      ? entities
      : Object.keys(hass?.states || {});
    const candidates = entityIds
      .map((entityId) => ({ entityId, stateObj: hass?.states?.[entityId] }))
      .filter(({ entityId, stateObj }) => entityId.startsWith('sensor.') && Array.isArray(stateObj?.attributes?.site_ids));
    const flow = candidates.find(({ stateObj }) => Array.isArray(stateObj.attributes?.measurements))
      || candidates.find(({ stateObj }) => String(stateObj.attributes?.unit_of_measurement || '').toLowerCase().includes('vehicles'));
    const siteSignature = JSON.stringify(flow?.stateObj?.attributes?.site_ids || []);
    const sameSite = candidates.filter(({ stateObj }) => JSON.stringify(stateObj.attributes?.site_ids || []) === siteSignature);
    const qualityStates = new Set(['no_data', 'good', 'degraded', 'bad', 'stale', 'unknown']);
    const quality = sameSite.find(({ stateObj }) => qualityStates.has(String(stateObj?.state || '').toLowerCase()));
    const speed = sameSite.find(({ stateObj }) => stateObj?.attributes?.device_class === 'speed'
      || String(stateObj?.attributes?.unit_of_measurement || '').toLowerCase() === 'km/h');
    return {
      flow_entity: flow?.entityId || '',
      speed_entity: speed?.entityId || '',
      quality_entity: quality?.entityId || '',
      title: '',
      show_header: true,
      show_updated: true,
      show_lanes: false,
      severity_background: true,
    };
  }

  getCardSize() {
    const header = this._showHeader() ? 1 : 0;
    const laneRows = this.config?.show_lanes === true ? Math.min(this._measurements().length, 4) : 0;
    const comparisonRows = this._trafficFlowData().comparison ? 1 : 0;
    return header + 2 + laneRows + comparisonRows;
  }

  shouldUpdate(changed) {
    if (changed.has('config')) return true;
    if (!changed.has('hass')) return false;
    const snapshot = this._trafficFlowData();
    const key = JSON.stringify([
      snapshot.flowRate,
      snapshot.speed,
      snapshot.quality,
      snapshot.measurementTime,
      snapshot.dataAgeMinutes,
      snapshot.validCount,
      snapshot.totalCount,
      snapshot.siteLabel,
      snapshot.measurements,
      snapshot.comparison,
      snapshot.unavailable,
      this.hass?.locale?.language || this.hass?.language,
    ]);
    if (this._lastTrafficFlowKey === key) return false;
    this._lastTrafficFlowKey = key;
    return true;
  }

  render() {
    if (!this.hass || !this.config) return html``;
    const data = this._trafficFlowData();
    const header = this._showHeader()
      ? (this.config.title || this._flowText('traffic_flow'))
      : undefined;
    const qualityClass = this._qualityClass(data.quality);
    const accentBackground = this.config.severity_background !== false ? 'bg-severity' : '';
    const ariaLabel = `${this._flowText('traffic_flow')}: ${this._formatFlow(data.flowRate)}, ${this._flowText('average_speed')}: ${this._formatSpeedValue(data.speed)}, ${this._qualityLabel(data.quality)}`;
    return html`
      <ha-card .header=${header}>
        <div class="alerts">
          <div
            class="alert flow-card ${qualityClass} ${accentBackground}"
            role="button"
            tabindex="0"
            aria-label=${ariaLabel}
            @click=${() => this._openMoreInfo()}
            @keydown=${(event) => this._handleFlowKeydown(event)}
          >
            <div class="content flow-content">
              <div class="flow-topline">
                <div class="flow-site">
                  <div class="flow-site-kicker">${this._flowText('measurement_site')}</div>
                  <div class="flow-site-name">${data.siteLabel || this._flowText('selected_site')}</div>
                </div>
                <div class="flow-quality" title=${this._flowText(`quality_description_${data.quality}`)}>
                  <ha-icon icon=${this._qualityIcon(data.quality)}></ha-icon>
                  <span>${this._qualityLabel(data.quality)}</span>
                </div>
              </div>

              ${data.unavailable ? html`
                <div class="flow-unavailable-message">
                  <ha-icon icon="mdi:cloud-alert-outline"></ha-icon>
                  <span>${this._flowText('unavailable')}</span>
                </div>
              ` : html`
                <div class="flow-metrics">
                  <div class="flow-metric primary">
                    <ha-icon class="flow-metric-icon" icon="mdi:counter"></ha-icon>
                    <div class="flow-metric-copy">
                      <div class="flow-value-row">
                        <span class="flow-value">${this._formatNumber(data.flowRate, 0)}</span>
                        <span class="flow-unit">${this._flowText('vehicles_per_hour')}</span>
                      </div>
                      <div class="flow-metric-label">${this._flowText('total_flow')}</div>
                      ${this._renderFlowComparison(data.comparison, 'flow')}
                    </div>
                  </div>
                  <div class="flow-metric">
                    <ha-icon class="flow-metric-icon" icon="mdi:speedometer"></ha-icon>
                    <div class="flow-metric-copy">
                      <div class="flow-value-row">
                        <span class="flow-value">${this._formatNumber(data.speed, 1)}</span>
                        <span class="flow-unit">km/h</span>
                      </div>
                      <div class="flow-metric-label">${this._flowText('weighted_speed')}</div>
                      ${this._renderFlowComparison(data.comparison, 'speed')}
                    </div>
                  </div>
                </div>

                ${data.comparison && data.comparison.status !== 'valid' ? html`
                  <div class="flow-comparison-message" role="status">
                    ${this._flowText(`comparison_${data.comparison.status}`)}
                  </div>
                ` : html``}

                <div class="flow-statusline">
                  ${this.config.show_updated !== false && data.measurementTime ? html`
                    <span>
                      <ha-icon icon="mdi:clock-outline"></ha-icon>
                      ${this._flowText('measured')} ${this._formatDate(data.measurementTime)}
                    </span>
                  ` : html``}
                  ${this.config.show_updated !== false && data.dataAgeMinutes !== null ? html`
                    <span>
                      <ha-icon icon="mdi:update"></ha-icon>
                      ${this._formatAge(data.dataAgeMinutes)}
                    </span>
                  ` : html``}
                  <span>
                    <ha-icon icon="mdi:road-variant"></ha-icon>
                    ${this._formatDetectorCount(data.validCount, data.totalCount)}
                  </span>
                </div>

                ${this.config.show_lanes === true && data.measurements.length > 0 ? html`
                  <div class="flow-lanes">
                    <div class="flow-lanes-title">${this._flowText('lane_details')}</div>
                    ${data.measurements.map((measurement, index) => this._renderLane(measurement, index))}
                  </div>
                ` : html``}
              `}
            </div>
          </div>
        </div>
      </ha-card>
    `;
  }

  _trafficFlowState(entityId) {
    return this.hass?.states?.[entityId] || null;
  }

  _trafficFlowData() {
    const flowState = this._trafficFlowState(this.config?.flow_entity);
    const speedState = this._trafficFlowState(this.config?.speed_entity);
    const qualityState = this._trafficFlowState(this.config?.quality_entity);
    const flowAttrs = flowState?.attributes || {};
    const speedAttrs = speedState?.attributes || {};
    const qualityAttrs = qualityState?.attributes || {};
    const states = [flowState, speedState, qualityState];
    const unavailable = states.some((stateObj) => !stateObj || stateObj.state === 'unavailable');
    const rawQuality = unavailable
      ? 'unavailable'
      : (
          !['unknown', 'unavailable', ''].includes(String(qualityState?.state || '').toLowerCase())
            ? qualityState.state
            : (qualityAttrs.data_quality || flowAttrs.data_quality || speedAttrs.data_quality || 'unknown')
        );
    const quality = this._normalizeQuality(rawQuality);
    const measurements = Array.isArray(flowAttrs.measurements)
      ? flowAttrs.measurements.filter((item) => item && typeof item === 'object')
      : [];
    const flowRate = this._flowNumber(flowState?.state);
    const speedConversion = this._flowSpeedConversion(speedAttrs.unit_of_measurement);
    const rawSpeed = this._flowNumber(speedState?.state);
    const speed = rawSpeed !== null && speedConversion !== null ? rawSpeed * speedConversion : null;
    const dataAgeMinutes = this._flowNumber(flowAttrs.data_age_minutes ?? speedAttrs.data_age_minutes ?? qualityAttrs.data_age_minutes);
    return {
      flowRate,
      speed,
      comparison: this._flowComparison(
        flowAttrs.baseline_comparison,
        unavailable ? 'unavailable' : this._normalizeQuality(qualityState?.state),
        flowRate,
        speed,
        dataAgeMinutes,
        flowAttrs.baseline_comparison == null || this._flowComparisonSourcesMatch([flowAttrs, speedAttrs, qualityAttrs]),
        speedConversion !== null,
      ),
      quality,
      measurementTime: flowAttrs.measurement_time || speedAttrs.measurement_time || qualityAttrs.measurement_time || null,
      dataAgeMinutes,
      validCount: this._flowNumber(flowAttrs.valid_measurement_count ?? qualityAttrs.valid_measurement_count) ?? 0,
      totalCount: this._flowNumber(flowAttrs.total_measurement_count ?? qualityAttrs.total_measurement_count) ?? measurements.length,
      siteLabel: this._cleanSiteLabel(flowAttrs.site_label || speedAttrs.site_label || qualityAttrs.site_label),
      measurements,
      unavailable,
    };
  }

  _flowSpeedConversion(unit) {
    // HA may convert a SPEED entity's state to the user's selected unit.
    // Keep the card's km/h labels and the integration's reference values aligned.
    const factors = {
      'km/h': 1, 'mph': 1.609344, 'm/s': 3.6, 'kn': 1.852,
      'ft/s': 1.09728, 'in/s': 0.09144, 'm/min': 0.06, 'mm/s': 0.0036,
    };
    const selected = unit ?? 'km/h';
    return Object.prototype.hasOwnProperty.call(factors, selected) ? factors[selected] : null;
  }

  _flowComparisonSourcesMatch(sources) {
    const siteKey = (attributes) => {
      const ids = attributes.site_ids;
      if (!Array.isArray(ids) || ids.length === 0) return null;
      if (ids.some((id) => (typeof id !== 'string' && typeof id !== 'number')
        || (typeof id === 'number' && !Number.isFinite(id)) || String(id).trim() === '')) return null;
      return JSON.stringify([...new Set(ids.map((id) => String(id).trim()))].sort());
    };
    const measuredAt = (attributes) => {
      const value = attributes.measurement_time;
      // Require a timezone-qualified source timestamp, never a browser-local date.
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed : null;
    };
    const expectedSite = siteKey(sources[0]);
    const expectedTime = measuredAt(sources[0]);
    return expectedSite !== null && expectedTime !== null
      && sources.every((attributes) => siteKey(attributes) === expectedSite && measuredAt(attributes) === expectedTime);
  }

  _flowComparison(raw, quality, flowRate, speed, dataAgeMinutes, sourcesMatch, speedUnitSupported) {
    // This is the integration's normalized contract, not Trafikverket's XML schema.
    // Older integration versions omit it entirely and keep the existing layout.
    if (raw === undefined || raw === null) return null;
    const invalid = { status: 'invalid_data' };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !sourcesMatch) return invalid;
    if (!['good', 'degraded'].includes(quality) || (dataAgeMinutes !== null && dataAgeMinutes > 5)) return invalid;
    if (['missing_reference', 'incomplete', 'invalid_data'].includes(raw.status)) return { status: raw.status };
    if (raw.status !== 'valid') return invalid;
    const numericKeys = [
      'flow_reference', 'speed_reference',
      'flow_deviation_percent', 'speed_deviation_percent',
      'flow_deviation_absolute', 'speed_deviation_absolute',
    ];
    if (numericKeys.some((key) => raw[key] !== null && (typeof raw[key] !== 'number' || !Number.isFinite(raw[key])))) return invalid;
    if (!Number.isInteger(raw.expected_detector_count) || raw.expected_detector_count <= 0
      || !Number.isInteger(raw.matched_detector_count) || raw.matched_detector_count < 0) return invalid;
    if (raw.matched_detector_count !== raw.expected_detector_count) return { status: 'incomplete' };
    const values = Object.fromEntries(numericKeys.map((key) => [key, raw[key]]));
    if (!speedUnitSupported) {
      values.speed_reference = null;
      values.speed_deviation_percent = null;
      values.speed_deviation_absolute = null;
    }
    if (values.flow_reference === null && values.speed_reference === null) return invalid;
    for (const [metric, current] of [['flow', flowRate], ['speed', speed]]) {
      const reference = values[`${metric}_reference`];
      const percent = values[`${metric}_deviation_percent`];
      const absolute = values[`${metric}_deviation_absolute`];
      if (reference === null) {
        if (absolute !== null || percent !== null) return invalid;
      } else if (reference < 0 || current === null || current < 0 || absolute === null
        || (reference === 0 && percent !== null)
        || (reference > 0 && percent === null)) return invalid;
    }
    return {
      status: 'valid',
      ...values,
      matched_detector_count: raw.matched_detector_count,
      expected_detector_count: raw.expected_detector_count,
    };
  }

  _renderFlowComparison(comparison, metric) {
    if (!comparison || comparison.status !== 'valid') return html``;
    const reference = comparison[`${metric}_reference`];
    if (reference === null) return html`
      <div class="flow-reference">${this._flowText(`comparison_${metric}_unavailable`)}</div>
    `;
    const unit = metric === 'flow' ? this._flowText('vehicles_per_hour') : 'km/h';
    const formattedReference = `${this._formatComparisonNumber(reference)} ${unit}`;
    return html`
      <div class="flow-reference">${this._flowText('historical_reference')}: ${formattedReference}</div>
      <div class="flow-deviation">${this._formatFlowDeviation(comparison, metric)}</div>
    `;
  }

  _formatFlowDeviation(comparison, metric) {
    const percent = comparison[`${metric}_deviation_percent`];
    const absolute = comparison[`${metric}_deviation_absolute`];
    const value = percent ?? absolute;
    if (value === null) return '';
    if (value === 0) return this._flowText('same_as_reference');
    const unit = percent !== null ? '%' : metric === 'flow' ? this._flowText('vehicles_per_hour') : 'km/h';
    const direction = `${metric}_${value > 0 ? 'above' : 'below'}`;
    return this._flowText(direction)
      .replace('{value}', this._formatComparisonNumber(Math.abs(value)))
      .replace('{unit}', unit);
  }

  _formatComparisonNumber(value) {
    if (value !== 0 && Math.abs(value) < 1) {
      const locale = this.hass?.locale?.language || this.hass?.language || 'en';
      return new Intl.NumberFormat(locale, {
        maximumSignificantDigits: 3,
        notation: Math.abs(value) < 0.0001 ? 'scientific' : 'standard',
      }).format(value);
    }
    return this._formatNumber(value, 1);
  }

  _measurements() {
    return this._trafficFlowData().measurements;
  }

  _flowNumber(value) {
    if (value === null || value === undefined || value === '' || ['unknown', 'unavailable'].includes(String(value).toLowerCase())) {
      return null;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  _normalizeQuality(value) {
    const normalized = String(value || '').trim().toLowerCase();
    return ['no_data', 'good', 'degraded', 'bad', 'stale', 'unknown', 'unavailable'].includes(normalized)
      ? normalized
      : 'unknown';
  }

  _qualityClass(quality) {
    return `flow-${this._normalizeQuality(quality).replace('_', '-')}`;
  }

  _qualityIcon(quality) {
    const icons = {
      good: 'mdi:check-decagram-outline',
      degraded: 'mdi:alert-circle-outline',
      bad: 'mdi:close-octagon-outline',
      stale: 'mdi:clock-alert-outline',
      no_data: 'mdi:database-off-outline',
      unavailable: 'mdi:cloud-alert-outline',
      unknown: 'mdi:help-circle-outline',
    };
    return icons[this._normalizeQuality(quality)] || icons.unknown;
  }

  _qualityLabel(quality) {
    return this._flowText(`quality_${this._normalizeQuality(quality)}`);
  }

  _cleanSiteLabel(value) {
    const parts = String(value || '')
      .split('•')
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length > 1 && /(fordon\s*\/\s*tim|fordon\/tim|vehicles\s*\/\s*h|flöde saknas)/i.test(parts.at(-1))) {
      parts.pop();
    }
    return parts.join(' • ');
  }

  _formatNumber(value, maximumFractionDigits = 0) {
    if (value === null || value === undefined) return '—';
    const locale = this.hass?.locale?.language || this.hass?.language || 'en';
    return new Intl.NumberFormat(locale, {
      maximumFractionDigits,
      minimumFractionDigits: 0,
    }).format(value);
  }

  _formatFlow(value) {
    return value === null ? this._flowText('unknown_value') : `${this._formatNumber(value, 0)} ${this._flowText('vehicles_per_hour')}`;
  }

  _formatSpeedValue(value) {
    return value === null ? this._flowText('unknown_value') : `${this._formatNumber(value, 1)} km/h`;
  }

  _formatAge(value) {
    if (value === null) return '';
    if (value < 1) return this._flowText('updated_now');
    const rounded = Math.round(value);
    return this._flowText(rounded === 1 ? 'minute_old' : 'minutes_old').replace('{count}', String(rounded));
  }

  _formatDetectorCount(valid, total) {
    return this._flowText('detectors').replace('{valid}', String(valid ?? 0)).replace('{total}', String(total ?? 0));
  }

  _laneName(measurement, index) {
    const raw = String(measurement?.specific_lane || '').trim();
    const number = raw.match(/\d+/)?.[0];
    if (number) return `${this._flowText('lane')} ${number}`;
    return raw || `${this._flowText('lane')} ${index + 1}`;
  }

  _renderLane(measurement, index) {
    const quality = this._normalizeQuality(measurement?.effective_quality || measurement?.data_quality || 'unknown');
    return html`
      <div class="flow-lane" title=${this._qualityLabel(quality)}>
        <span class="flow-lane-name">${this._laneName(measurement, index)}</span>
        <span class="flow-lane-value">${this._formatFlow(this._flowNumber(measurement?.vehicle_flow_rate))}</span>
        <span class="flow-lane-value flow-lane-speed">${this._formatSpeedValue(this._flowNumber(measurement?.average_vehicle_speed_kmh))}</span>
        <span class="flow-lane-quality lane-${quality.replace('_', '-')}" aria-label=${this._qualityLabel(quality)}></span>
      </div>
    `;
  }

  _openMoreInfo() {
    const event = new CustomEvent('hass-more-info', {
      bubbles: true,
      composed: true,
      detail: { entityId: this.config.flow_entity },
    });
    this.dispatchEvent(event);
  }

  _handleFlowKeydown(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    this._openMoreInfo();
  }

  _flowText(key) {
    const language = (this.hass?.locale?.language || this.hass?.language || 'en').toLowerCase();
    const labels = {
      en: {
        traffic_flow: 'Traffic flow',
        measurement_site: 'Measurement site',
        selected_site: 'Selected Trafikverket site',
        total_flow: 'Total traffic flow',
        average_speed: 'Average speed',
        weighted_speed: 'Flow-weighted average speed',
        vehicles_per_hour: 'vehicles/h',
        historical_reference: 'Historical reference',
        same_as_reference: 'Same as reference',
        flow_above: '{value} {unit} above reference',
        flow_below: '{value} {unit} below reference',
        speed_above: '{value} {unit} above reference',
        speed_below: '{value} {unit} below reference',
        comparison_missing_reference: 'Comparison unavailable: reference data is missing.',
        comparison_incomplete: 'Comparison unavailable: incomplete detector coverage.',
        comparison_invalid_data: 'Comparison unavailable: measurements or reference data are invalid.',
        comparison_flow_unavailable: 'Flow comparison unavailable',
        comparison_speed_unavailable: 'Speed comparison unavailable',
        measured: 'Measured',
        detectors: '{valid} of {total} detectors',
        lane_details: 'Lane details',
        lane: 'Lane',
        unavailable: 'Traffic-flow data is unavailable. Home Assistant will retry automatically.',
        updated_now: 'Updated less than a minute ago',
        minute_old: '{count} minute old',
        minutes_old: '{count} minutes old',
        unknown_value: 'Unknown',
        quality_good: 'Good data',
        quality_degraded: 'Degraded data',
        quality_bad: 'Bad data',
        quality_stale: 'Stale data',
        quality_no_data: 'No data',
        quality_unknown: 'Unknown quality',
        quality_unavailable: 'Unavailable',
        quality_description_good: 'All current detector values have good source quality.',
        quality_description_degraded: 'At least one current detector value has degraded source quality.',
        quality_description_bad: 'At least one detector reports bad data and is excluded from the totals.',
        quality_description_stale: 'The latest detector data is too old and is excluded from the totals.',
        quality_description_no_data: 'Trafikverket returned no measurements for the selected site.',
        quality_description_unknown: 'The source quality could not be determined.',
        quality_description_unavailable: 'The integration is temporarily unavailable and will retry automatically.',
      },
      sv: {
        traffic_flow: 'Trafikflöde',
        measurement_site: 'Mätplats',
        selected_site: 'Vald mätplats hos Trafikverket',
        total_flow: 'Totalt trafikflöde',
        average_speed: 'Medelhastighet',
        weighted_speed: 'Flödesviktad medelhastighet',
        vehicles_per_hour: 'fordon/tim',
        historical_reference: 'Historisk referens',
        same_as_reference: 'Samma som referensen',
        flow_above: '{value} {unit} över referensen',
        flow_below: '{value} {unit} under referensen',
        speed_above: '{value} {unit} högre hastighet',
        speed_below: '{value} {unit} lägre hastighet',
        comparison_missing_reference: 'Jämförelse saknas: referensvärden saknas.',
        comparison_incomplete: 'Jämförelse saknas: ofullständigt underlag från detektorerna.',
        comparison_invalid_data: 'Jämförelse saknas: mätningar eller referensvärden är ogiltiga.',
        comparison_flow_unavailable: 'Flödesjämförelse saknas',
        comparison_speed_unavailable: 'Hastighetsjämförelse saknas',
        measured: 'Mätt',
        detectors: '{valid} av {total} detektorer',
        lane_details: 'Körfältsdetaljer',
        lane: 'Körfält',
        unavailable: 'Trafikflödesdata är inte tillgänglig. Home Assistant försöker igen automatiskt.',
        updated_now: 'Uppdaterad för mindre än en minut sedan',
        minute_old: '{count} minut gammal',
        minutes_old: '{count} minuter gammal',
        unknown_value: 'Okänt',
        quality_good: 'Bra data',
        quality_degraded: 'Nedsatt data',
        quality_bad: 'Dålig data',
        quality_stale: 'För gammal data',
        quality_no_data: 'Ingen data',
        quality_unknown: 'Okänd kvalitet',
        quality_unavailable: 'Inte tillgänglig',
        quality_description_good: 'Alla aktuella detektorvärden har bra källkvalitet.',
        quality_description_degraded: 'Minst ett aktuellt detektorvärde har nedsatt källkvalitet.',
        quality_description_bad: 'Minst en detektor rapporterar dålig data och räknas inte med i totalvärdena.',
        quality_description_stale: 'Den senaste detektordatan är för gammal och räknas inte med i totalvärdena.',
        quality_description_no_data: 'Trafikverket returnerade inga mätningar för den valda platsen.',
        quality_description_unknown: 'Källkvaliteten kunde inte fastställas.',
        quality_description_unavailable: 'Integrationen är tillfälligt otillgänglig och försöker igen automatiskt.',
      },
    };
    const dictionary = language.startsWith('sv') ? labels.sv : labels.en;
    return dictionary[key] || labels.en[key] || key;
  }
}

if (!customElements.get('trafikinfo-se-alert-card')) {
  customElements.define('trafikinfo-se-alert-card', TrafikinfoSeAlertCard);
}

if (!customElements.get('trafikinfo-se-viktig-trafikinformation-card')) {
  customElements.define('trafikinfo-se-viktig-trafikinformation-card', TrafikinfoSeViktigTrafikinformationCard);
}

if (!customElements.get('trafikinfo-se-route-card')) {
  customElements.define('trafikinfo-se-route-card', TrafikinfoSeRouteCard);
}

if (!customElements.get('trafikinfo-se-road-condition-card')) {
  customElements.define('trafikinfo-se-road-condition-card', TrafikinfoSeRoadConditionCard);
}

if (!customElements.get('trafikinfo-se-traffic-flow-card')) {
  customElements.define('trafikinfo-se-traffic-flow-card', TrafikinfoSeTrafficFlowCard);
}

class TrafikinfoSeAlertCardEditor extends LitElement {
  static properties = {
    hass: {},
    _config: {},
  };

  static styles = css`
    .container { padding: 8px 0 0 0; }
    .map-hint { margin: 10px 0 12px 0; padding: 0 12px; }
    .map-hint .hint-title { font-weight: 600; margin-bottom: 4px; }
    .map-hint .hint-text { color: var(--secondary-text-color); font-size: 0.95em; line-height: 1.4; }
    .meta-fields { margin: 12px 0; padding: 8px 12px; }
    .meta-fields-title { color: var(--secondary-text-color); margin-bottom: 6px; }
    .meta-row { display: grid; grid-template-columns: 1fr auto auto; align-items: center; gap: 8px; padding: 6px 0; }
    .order-actions { display: flex; gap: 6px; }
    .meta-divider-row { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 8px; padding: 6px 0; color: var(--secondary-text-color); }
    .meta-divider { border-top: 1px dashed var(--divider-color); height: 0; }
  `;

  setConfig(config) {
    const next = { ...config };
    if (Object.prototype.hasOwnProperty.call(next, 'map_height')) delete next.map_height;
    this._config = next;
  }

  render() {
    if (!this.hass || !this._config) return html``;
    const preset = String(this._config.preset || 'accident');
    const lang = (this.hass?.language || this.hass?.locale?.language || 'en').toLowerCase();
    const dateFormatOptions = lang.startsWith('sv')
      ? [
          { value: 'locale', label: 'Systemstandard' },
          { value: 'day_month_time', label: '14 januari 13:00' },
          { value: 'weekday_time', label: 'Onsdag 13:00' },
          { value: 'day_month_time_year', label: '14 januari 2026 13:00' },
        ]
      : [
          { value: 'locale', label: 'System default' },
          { value: 'day_month_time', label: '14 January 13:00' },
          { value: 'weekday_time', label: 'Wednesday 13:00' },
          { value: 'day_month_time_year', label: '14 January 2026 13:00' },
        ];
    const dateFormatLabel = lang.startsWith('sv') ? 'Datumformat' : 'Date format';
    const actionSelector = { ui_action: { actions: ['none', 'more-info', 'navigate', 'url', 'perform-action'] } };
    const dateFormatField = {
      name: 'date_format',
      label: dateFormatLabel,
      selector: { select: { mode: 'dropdown', options: dateFormatOptions } },
    };
    const schema = [
      // Restrict the picker to the Trafikinfo SE integration sensors for clarity.
      { name: 'entity', label: 'Entity', required: true, selector: { entity: { domain: 'sensor', integration: 'trafikinfo_se' } } },
      { name: 'title', label: 'Title', selector: { text: {} } },
      {
        name: 'headline_fields',
        label: 'Incident headline fields (bold title)',
        selector: { select: { multiple: true, options: [
          { value: 'message_type', label: 'Type (message_type)' },
          { value: 'road_number', label: 'Road number (road_number)' },
          { value: 'road_name', label: 'Road name (road_name)' },
          { value: 'road', label: 'Road (combined)' },
          { value: 'location_descriptor', label: 'Location descriptor (location_descriptor)' },
          { value: 'positional_description', label: 'Positional description (positional_description)' },
          { value: 'location', label: 'Location (descriptor or positional)' },
          { value: 'traffic_restriction_type', label: 'Restriction (traffic_restriction_type)' },
          { value: 'severity', label: 'Severity (text/code)' },
          { value: 'direction', label: 'Direction (affected_direction)' },
          { value: 'temporary_limit', label: 'Temporary speed limit (temporary_limit)' },
          { value: 'header', label: 'Header (header)' },
        ] } },
      },
      { name: 'headline_separator', label: 'Headline separator', selector: { text: {} } },
      { name: 'show_header', label: 'Show header', selector: { boolean: {} } },
      { name: 'show_icon', label: 'Show icon', selector: { boolean: {} } },
      { name: 'severity_background', label: 'Severity background', selector: { boolean: {} } },
      { name: 'enable_dismiss', label: 'Enable dismiss', selector: { boolean: {} } },
      {
        name: 'dismiss_behavior',
        label: 'Dismiss behavior',
        selector: { select: { mode: 'dropdown', options: [
          { value: 'until_update', label: 'Show again when updated' },
          { value: 'permanent', label: 'Permanently hidden' },
        ] } },
      },
      { name: 'show_dismissed_count', label: 'Show dismissed count', selector: { boolean: {} } },
      // actions
      { name: 'tap_action', label: 'Tap action', selector: actionSelector },
      { name: 'double_tap_action', label: 'Double tap action', selector: actionSelector },
      { name: 'hold_action', label: 'Hold action', selector: actionSelector },
      { name: 'actions_reviewed', label: lang.startsWith('sv')
        ? 'Jag har granskat åtgärder och mål. Aktivera perform-action för det här kortet.'
        : 'I reviewed the actions and targets. Enable perform-action for this card.', selector: { boolean: {} } },
    ];
    if (preset === 'important') {
      schema.splice(6, 0, { name: 'use_details', label: 'Use details (collapse/expand)', selector: { boolean: {} } }, dateFormatField);
    }
    if (preset !== 'important') {
      schema.splice(6, 0,
        { name: 'show_map', label: 'Show map (location)', selector: { boolean: {} } },
        { name: 'map_zoom', label: 'Map zoom level (0 = world, 18 = street)', selector: { number: { min: 0, max: 18, mode: 'box' } } },
        { name: 'map_zoom_controls', label: 'Map zoom controls (+/−)', selector: { boolean: {} } },
        { name: 'map_scroll_wheel', label: 'Map scroll wheel zoom', selector: { boolean: {} } },
        { name: 'map_tile_url', label: 'Custom map tile URL', selector: { text: {} } },
        { name: 'map_tile_attribution', label: 'Custom map tile attribution', selector: { text: {} } },
        { name: 'map_tile_max_zoom', label: 'Map tile maximum zoom', selector: { number: { min: 0, max: MAX_MAP_TILE_MAX_ZOOM, mode: 'box' } } },
        { name: 'max_items', label: 'Max items', selector: { number: { min: 0, mode: 'box' } } },
        {
          name: 'sort_order', label: 'Sort order',
          selector: { select: { mode: 'dropdown', options: [
            { value: 'severity_then_time', label: 'Severity then time' },
            { value: 'time_desc', label: 'Time (newest first)' },
          ] } },
        },
        dateFormatField,
        { name: 'group_by', label: 'Group by', selector: { select: { mode: 'dropdown', options: [
          { value: 'none', label: 'No grouping' },
          { value: 'road', label: 'By road' },
          { value: 'severity', label: 'By severity' },
        ] } } },
        { name: 'filter_roads', label: 'Filter roads (exact numbers/names; 71* for prefixes; comma/semicolon-separated)', selector: { text: {} } },
      );
    }
    if (preset !== 'important') {
      schema.splice(10, 0, { name: 'filter_severities', label: 'Filter severities', selector: { select: { multiple: true, options: [
        { value: 'HIGH', label: 'High' },
        { value: 'MEDIUM', label: 'Medium' },
        { value: 'LOW', label: 'Low' },
        { value: 'UNKNOWN', label: 'Unknown' },
      ] } } });
    }

    const data = {
      entity: this._config.entity || '',
      title: this._config.title || '',
      headline_fields: Array.isArray(this._config.headline_fields) ? this._config.headline_fields : [],
      headline_separator: this._config.headline_separator !== undefined ? String(this._config.headline_separator) : ' ',
      show_header: this._config.show_header !== undefined ? this._config.show_header : true,
      show_icon: this._config.show_icon !== undefined ? this._config.show_icon : true,
      severity_background: this._config.severity_background !== undefined ? this._config.severity_background : false,
      enable_dismiss: this._config.enable_dismiss !== undefined ? this._config.enable_dismiss : false,
      dismiss_behavior: this._config.dismiss_behavior || 'until_update',
      show_dismissed_count: this._config.show_dismissed_count !== undefined ? this._config.show_dismissed_count : true,
      show_map: this._config.show_map !== undefined ? this._config.show_map : false,
      map_zoom: this._config.map_zoom !== undefined && this._config.map_zoom !== null ? this._config.map_zoom : undefined,
      map_zoom_controls: this._config.map_zoom_controls !== undefined ? this._config.map_zoom_controls : true,
      map_scroll_wheel: this._config.map_scroll_wheel !== undefined ? this._config.map_scroll_wheel : false,
      map_tile_url: this._config.map_tile_url || '',
      map_tile_attribution: this._config.map_tile_attribution || '',
      map_tile_max_zoom: this._config.map_tile_max_zoom ?? DEFAULT_MAP_TILE_MAX_ZOOM,
      use_details: this._config.use_details !== undefined ? this._config.use_details : true,
      max_items: this._config.max_items ?? 0,
      sort_order: this._config.sort_order || 'severity_then_time',
      date_format: this._config.date_format || 'locale',
      group_by: this._config.group_by || 'none',
      filter_severities: this._config.filter_severities || [],
      filter_roads: Array.isArray(this._config.filter_roads)
        ? (this._config.filter_roads || []).join(', ')
        : (this._config.filter_roads || ''),
      // meta toggles (rendered below)
      show_road: this._config.show_road !== undefined ? this._config.show_road : true,
      show_location: this._config.show_location !== undefined ? this._config.show_location : true,
      show_severity: this._config.show_severity !== undefined ? this._config.show_severity : true,
      show_restriction: this._config.show_restriction !== undefined ? this._config.show_restriction : true,
      show_direction: this._config.show_direction !== undefined ? this._config.show_direction : true,
      show_period: this._config.show_period !== undefined ? this._config.show_period : true,
      show_published: this._config.show_published !== undefined ? this._config.show_published : true,
      show_updated: this._config.show_updated !== undefined ? this._config.show_updated : true,
      show_link: this._config.show_link !== undefined ? this._config.show_link : true,
      show_text: this._config.show_text !== undefined ? this._config.show_text : true,
      tap_action: this._config.tap_action || {},
      double_tap_action: this._config.double_tap_action || {},
      hold_action: this._config.hold_action || {},
      actions_reviewed: this._config.actions_reviewed === true,
    };

    // Keep "important" preset editor minimal (message + period). Accident preset keeps the full set.
    const allowed = (preset === 'important')
      ? ['period']
      : ['road','location','severity','restriction','direction','period','published','updated','link','map'];
    const special = (preset === 'important')
      ? ['text']
      : ['divider','text'];
    const allowedWithSpecial = [...allowed, ...special];
    const currentOrderRaw = (this._config.meta_order && Array.isArray(this._config.meta_order) && this._config.meta_order.length)
      ? this._config.meta_order.filter((k) => allowedWithSpecial.includes(k))
      : ['road','location','severity','restriction','direction','period','divider','published','updated','link','text','map'];
    let currentOrder = [...currentOrderRaw];
    if (!currentOrder.includes('text')) currentOrder.push('text');
    if (preset !== 'important') {
      if (!currentOrder.includes('divider')) currentOrder.push('divider');
    }
    const filledOrder = [...currentOrder, ...allowedWithSpecial.filter((k) => !currentOrder.includes(k))];

    const actionFields = ['tap_action', 'double_tap_action', 'hold_action', 'actions_reviewed'];
    const schemaTop = schema.filter((s) => !actionFields.includes(s.name));
    const schemaActions = schema.filter((s) => actionFields.includes(s.name));

    const zoomHint = lang.startsWith('sv')
      ? {
          title: 'Zoomnivå',
          text: '0 = hela världen, 18 = gatunivå (mycket nära). Lämna tomt för automatisk zoom.',
        }
      : {
          title: 'Zoom level',
          text: '0 = whole world, 18 = street level (very close). Leave empty for automatic zoom.',
        };
    const showZoomHint = preset !== 'important' && data.show_map;

    return html`
      <div class="container">
        <ha-form
          .hass=${this.hass}
          .data=${data}
          .schema=${schemaTop}
          .computeLabel=${this._computeLabel}
          @value-changed=${this._valueChanged}
        ></ha-form>
        ${showZoomHint ? html`
          <div class="map-hint">
            <div class="hint-title">${zoomHint.title}</div>
            <div class="hint-text">${zoomHint.text}</div>
          </div>
        ` : html``}
        ${preset === 'important' ? html`` : html`
          <div class="meta-fields">
            ${filledOrder.map((key, index) => {
              if (key === 'divider') {
                return html`
                  <ha-settings-row class="meta-divider-row">
                    <span slot="heading">Details divider</span>
                    <div class="order-actions">
                      <mwc-icon-button @click=${() => this._moveMeta(key, -1)} .disabled=${index === 0} aria-label="Move up">
                        <ha-icon icon="mdi:chevron-up"></ha-icon>
                      </mwc-icon-button>
                      <mwc-icon-button @click=${() => this._moveMeta(key, 1)} .disabled=${index === filledOrder.length - 1} aria-label="Move down">
                        <ha-icon icon="mdi:chevron-down"></ha-icon>
                      </mwc-icon-button>
                    </div>
                    <div class="meta-divider"></div>
                  </ha-settings-row>
                `;
              }
              return html`
                <ha-settings-row class="meta-row">
                  <span slot="heading">${this._labelForMeta(key)}</span>
                  <span slot="description"></span>
                  <div class="order-actions">
                    <mwc-icon-button @click=${() => this._moveMeta(key, -1)} .disabled=${index === 0} aria-label="Move up">
                      <ha-icon icon="mdi:chevron-up"></ha-icon>
                    </mwc-icon-button>
                    <mwc-icon-button @click=${() => this._moveMeta(key, 1)} .disabled=${index === filledOrder.length - 1} aria-label="Move down">
                      <ha-icon icon="mdi:chevron-down"></ha-icon>
                    </mwc-icon-button>
                  </div>
                  <ha-switch
                    .checked=${this._isMetaShown(key)}
                    @change=${(e) => this._toggleMeta(key, e)}
                  ></ha-switch>
                </ha-settings-row>`;
            })}
          </div>
        `}
        <ha-form
          .hass=${this.hass}
          .data=${data}
          .schema=${schemaActions}
          .computeLabel=${this._computeLabel}
          @value-changed=${this._valueChanged}
        ></ha-form>
      </div>
    `;
  }

  _valueChanged = (ev) => {
    if (!this._config || !this.hass) return;
    const value = ev.detail?.value || {};
    const next = { ...this._config, ...value };
    for (const key of ['tap_action', 'double_tap_action', 'hold_action']) {
      // An empty selector is a placeholder. The explicit "none" action disables a gesture.
      if (isEmptyObject(next[key])) {
        if (this._config[key]) next[key] = this._config[key];
        else delete next[key];
      }
      if (JSON.stringify(withoutEmptyTarget(this._config[key])) !== JSON.stringify(withoutEmptyTarget(next[key]))) {
        next.actions_reviewed = false;
      }
    }
    // Keep `filter_roads` as a raw string while editing. The card normalizes it in `_normalizeConfig`.
    this._config = next;
    this.dispatchEvent(new CustomEvent('config-changed', { detail: { config: next } }));
  };

  _isMetaShown(key) {
    if (key === 'road') return this._config.show_road !== false;
    if (key === 'location') return this._config.show_location !== false;
    if (key === 'severity') return this._config.show_severity !== false;
    if (key === 'restriction') return this._config.show_restriction !== false;
    if (key === 'direction') return this._config.show_direction !== false;
    if (key === 'period') return this._config.show_period !== false;
    if (key === 'published') return this._config.show_published !== false;
    if (key === 'updated') return this._config.show_updated !== false;
    if (key === 'link') return this._config.show_link !== false;
    if (key === 'text') return this._config.show_text !== false;
    if (key === 'map') return this._config.show_map === true;
    if (key === 'divider') return true;
    return true;
  }

  _toggleMeta(key, ev) {
    const on = ev?.target?.checked ?? true;
    let next = { ...this._config };
    if (key === 'road') next.show_road = on;
    else if (key === 'location') next.show_location = on;
    else if (key === 'severity') next.show_severity = on;
    else if (key === 'restriction') next.show_restriction = on;
    else if (key === 'direction') next.show_direction = on;
    else if (key === 'period') next.show_period = on;
    else if (key === 'published') next.show_published = on;
    else if (key === 'updated') next.show_updated = on;
    else if (key === 'link') next.show_link = on;
    else if (key === 'text') next.show_text = on;
    else if (key === 'map') next.show_map = on;
    this._config = next;
    this.dispatchEvent(new CustomEvent('config-changed', { detail: { config: next } }));
  }

  _moveMeta(key, delta) {
    const preset = String(this._config?.preset || 'accident');
    const baseKeys = (preset === 'important')
      ? ['period']
      : ['road','location','severity','restriction','direction','period','published','updated','link','map'];
    const specialKeys = (preset === 'important')
      ? ['text']
      : ['divider','text'];
    const allKeys = [...baseKeys, ...specialKeys];
    const raw = (this._config.meta_order && Array.isArray(this._config.meta_order) && this._config.meta_order.length)
      ? this._config.meta_order.filter((k) => allKeys.includes(k))
      : [...allKeys];
    let current = raw.filter((k, i) => raw.indexOf(k) === i);
    if (!current.includes('text')) current.push('text');
    if (preset !== 'important') {
      if (!current.includes('divider')) current.push('divider');
    }
    const filled = [...current, ...allKeys.filter((k) => !current.includes(k))];

    const idx = filled.indexOf(key);
    if (idx < 0) return;
    const newIdx = Math.max(0, Math.min(filled.length - 1, idx + delta));
    if (newIdx === idx) return;
    const next = [...filled];
    next.splice(idx, 1);
    next.splice(newIdx, 0, key);
    this._config = { ...this._config, meta_order: next };
    this.dispatchEvent(new CustomEvent('config-changed', { detail: { config: this._config } }));
  }

  _labelForMeta(key) {
    const map = {
      road: 'Road',
      location: 'Location',
      severity: 'Severity',
      restriction: 'Restriction',
      direction: 'Direction',
      period: 'Period',
      published: 'Published',
      updated: 'Updated',
      link: 'Link',
      map: 'Map',
      subtype: 'Type',
      temporary_limit: 'Temporary speed limit',
      lanes_restricted: 'Lanes restricted',
      safety_related: 'Safety related',
      suspended: 'Suspended',
      text: 'Text',
      divider: '— Details —',
    };
    return map[key] || key;
  }

  _computeLabel = (schema) => {
    if (schema.label) return schema.label;
    const labels = {
      entity: 'Entity',
      title: 'Title',
      headline_fields: 'Incident headline fields (bold title)',
      headline_separator: 'Headline separator',
      show_header: 'Show header',
      show_icon: 'Show icon',
      severity_background: 'Severity background',
      show_map: 'Show map (location)',
      map_zoom: 'Map zoom level (0 = world, 18 = street)',
      map_zoom_controls: 'Map zoom controls (+/−)',
      map_scroll_wheel: 'Map scroll wheel zoom',
      map_tile_url: 'Custom map tile URL',
      map_tile_attribution: 'Custom map tile attribution',
      map_tile_max_zoom: 'Map tile maximum zoom',
      use_details: 'Use details (collapse/expand)',
      max_items: 'Max items',
      sort_order: 'Sort order',
      date_format: 'Date format',
      group_by: 'Group by',
      filter_severities: 'Filter severities',
      filter_roads: 'Filter roads (exact numbers/names; 71* for prefixes; comma/semicolon-separated)',
      tap_action: 'Tap action',
      double_tap_action: 'Double tap action',
      hold_action: 'Hold action',
    };
    return labels[schema.name] || schema.name;
  };
}

class TrafikinfoSeRouteCardEditor extends LitElement {
  static properties = {
    hass: {},
    _config: {},
  };

  static styles = css`
    .container { padding: 8px 0 0 0; }
  `;

  setConfig(config) {
    this._config = { ...config };
  }

  render() {
    if (!this.hass || !this._config) return html``;

    const schema = [
      { name: 'entities', label: 'Entities', required: true, selector: { entity: { domain: 'sensor', integration: 'trafikinfo_se', multiple: true } } },
      { name: 'title', label: 'Title', selector: { text: {} } },
      { name: 'show_header', label: 'Show header', selector: { boolean: {} } },
      {
        name: 'view_mode',
        label: 'View mode',
        selector: { select: { mode: 'dropdown', options: [
          { value: 'summary', label: 'Summary' },
          { value: 'detail', label: 'Detail' },
        ] } },
      },
      { name: 'show_delta', label: 'Show delta vs free-flow', selector: { boolean: {} } },
      { name: 'show_status', label: 'Show traffic status', selector: { boolean: {} } },
      { name: 'show_updated', label: 'Show measured time', selector: { boolean: {} } },
      { name: 'show_map', label: 'Show map in detail view', selector: { boolean: {} } },
      {
        name: 'time_format',
        label: 'Time format',
        selector: { select: { mode: 'dropdown', options: [
          { value: 'auto', label: 'Auto' },
          { value: 'minutes', label: 'Minutes' },
          { value: 'hours_minutes', label: 'Hours and minutes' },
        ] } },
      },
      { name: 'map_zoom', label: 'Map zoom level (0 = world, 18 = street)', selector: { number: { min: 0, max: 18, mode: 'box' } } },
      { name: 'map_zoom_controls', label: 'Map zoom controls (+/−)', selector: { boolean: {} } },
      { name: 'map_scroll_wheel', label: 'Map scroll wheel zoom', selector: { boolean: {} } },
      { name: 'map_tile_url', label: 'Custom map tile URL', selector: { text: {} } },
      { name: 'map_tile_attribution', label: 'Custom map tile attribution', selector: { text: {} } },
      { name: 'map_tile_max_zoom', label: 'Map tile maximum zoom', selector: { number: { min: 0, max: MAX_MAP_TILE_MAX_ZOOM, mode: 'box' } } },
    ];

    const data = {
      entities: Array.isArray(this._config.entities)
        ? this._config.entities
        : (this._config.entity ? [this._config.entity] : []),
      title: this._config.title || '',
      show_header: this._config.show_header !== undefined ? this._config.show_header : true,
      view_mode: this._config.view_mode || 'summary',
      show_delta: this._config.show_delta !== undefined ? this._config.show_delta : true,
      show_status: this._config.show_status !== undefined ? this._config.show_status : true,
      show_updated: this._config.show_updated !== undefined ? this._config.show_updated : true,
      show_map: this._config.show_map !== undefined ? this._config.show_map : false,
      time_format: this._config.time_format || 'auto',
      map_zoom: this._config.map_zoom !== undefined && this._config.map_zoom !== null ? this._config.map_zoom : undefined,
      map_zoom_controls: this._config.map_zoom_controls !== undefined ? this._config.map_zoom_controls : true,
      map_scroll_wheel: this._config.map_scroll_wheel !== undefined ? this._config.map_scroll_wheel : false,
      map_tile_url: this._config.map_tile_url || '',
      map_tile_attribution: this._config.map_tile_attribution || '',
      map_tile_max_zoom: this._config.map_tile_max_zoom ?? DEFAULT_MAP_TILE_MAX_ZOOM,
    };

    return html`
      <div class="container">
        <ha-form
          .hass=${this.hass}
          .data=${data}
          .schema=${schema}
          .computeLabel=${this._computeLabel}
          @value-changed=${this._valueChanged}
        ></ha-form>
      </div>
    `;
  }

  _valueChanged = (ev) => {
    if (!this._config) return;
    const value = ev.detail?.value || {};
    const next = { ...this._config, ...value };
    if (Array.isArray(next.entities)) {
      next.entities = [...new Set(next.entities.map((entityId) => String(entityId || '').trim()).filter(Boolean))];
      if (next.entities.length === 1) next.entity = next.entities[0];
      else delete next.entity;
    }
    this._config = next;
    this.dispatchEvent(new CustomEvent('config-changed', { detail: { config: this._config } }));
  };

  _computeLabel = (schema) => schema.label || schema.name;
}

class TrafikinfoSeRoadConditionCardEditor extends LitElement {
  static properties = {
    hass: {},
    _config: {},
  };

  static styles = css`
    .container { padding: 8px 0 0 0; }
  `;

  setConfig(config) {
    this._config = { ...config };
  }

  render() {
    if (!this.hass || !this._config) return html``;
    const schema = [
      { name: 'entity', label: 'Entity', required: true, selector: { entity: { domain: 'sensor', integration: 'trafikinfo_se' } } },
      { name: 'title', label: 'Title', selector: { text: {} } },
      { name: 'show_header', label: 'Show header', selector: { boolean: {} } },
      { name: 'show_normal_status', label: 'Show normal status when no hazards are found', selector: { boolean: {} } },
      { name: 'show_normal', label: 'Show individual normal road sections', selector: { boolean: {} } },
      { name: 'show_details', label: 'Show warnings, causes, and measures', selector: { boolean: {} } },
      { name: 'show_map', label: 'Show map', selector: { boolean: {} } },
      { name: 'max_items', label: 'Max items (0 = all)', selector: { number: { min: 0, max: 200, mode: 'box' } } },
      { name: 'map_zoom', label: 'Map zoom level (empty = automatic)', selector: { number: { min: 0, max: 18, mode: 'box' } } },
      { name: 'map_zoom_controls', label: 'Map zoom controls (+/−)', selector: { boolean: {} } },
      { name: 'map_scroll_wheel', label: 'Map scroll wheel zoom', selector: { boolean: {} } },
      { name: 'map_tile_url', label: 'Custom map tile URL', selector: { text: {} } },
      { name: 'map_tile_attribution', label: 'Custom map tile attribution', selector: { text: {} } },
      { name: 'map_tile_max_zoom', label: 'Map tile maximum zoom', selector: { number: { min: 0, max: MAX_MAP_TILE_MAX_ZOOM, mode: 'box' } } },
    ];
    const data = {
      entity: this._config.entity || '',
      title: this._config.title || '',
      show_header: this._config.show_header !== undefined ? this._config.show_header : true,
      show_normal_status: this._config.show_normal_status !== undefined ? this._config.show_normal_status : true,
      show_normal: this._config.show_normal !== undefined ? this._config.show_normal : false,
      show_details: this._config.show_details !== undefined ? this._config.show_details : true,
      show_map: this._config.show_map !== undefined ? this._config.show_map : false,
      max_items: this._config.max_items ?? 0,
      map_zoom: this._config.map_zoom !== undefined && this._config.map_zoom !== null ? this._config.map_zoom : undefined,
      map_zoom_controls: this._config.map_zoom_controls !== undefined ? this._config.map_zoom_controls : true,
      map_scroll_wheel: this._config.map_scroll_wheel !== undefined ? this._config.map_scroll_wheel : false,
      map_tile_url: this._config.map_tile_url || '',
      map_tile_attribution: this._config.map_tile_attribution || '',
      map_tile_max_zoom: this._config.map_tile_max_zoom ?? DEFAULT_MAP_TILE_MAX_ZOOM,
    };
    return html`
      <div class="container">
        <ha-form
          .hass=${this.hass}
          .data=${data}
          .schema=${schema}
          .computeLabel=${(field) => field.label || field.name}
          @value-changed=${this._valueChanged}
        ></ha-form>
      </div>
    `;
  }

  _valueChanged = (event) => {
    if (!this._config) return;
    this._config = { ...this._config, ...(event.detail?.value || {}) };
    this.dispatchEvent(new CustomEvent('config-changed', { detail: { config: this._config } }));
  };
}

class TrafikinfoSeTrafficFlowCardEditor extends LitElement {
  static properties = {
    hass: {},
    _config: {},
  };

  static styles = css`
    .container { padding: 8px 0 0 0; }
    .hint {
      margin: 2px 12px 14px;
      padding: 10px 12px;
      border-left: 3px solid var(--primary-color);
      border-radius: 6px;
      color: var(--secondary-text-color);
      background: var(--secondary-background-color);
      font-size: 0.85rem;
      line-height: 1.4;
    }
  `;

  setConfig(config) {
    this._config = { ...config };
  }

  render() {
    if (!this.hass || !this._config) return html``;
    const schema = [
      {
        name: 'flow_entity',
        label: this._editorText('flow_entity'),
        required: true,
        selector: { entity: { domain: 'sensor', integration: 'trafikinfo_se' } },
      },
      {
        name: 'speed_entity',
        label: this._editorText('speed_entity'),
        required: true,
        selector: { entity: { domain: 'sensor', integration: 'trafikinfo_se' } },
      },
      {
        name: 'quality_entity',
        label: this._editorText('quality_entity'),
        required: true,
        selector: { entity: { domain: 'sensor', integration: 'trafikinfo_se' } },
      },
      { name: 'title', label: this._editorText('title'), selector: { text: {} } },
      { name: 'show_header', label: this._editorText('show_header'), selector: { boolean: {} } },
      { name: 'show_updated', label: this._editorText('show_updated'), selector: { boolean: {} } },
      { name: 'show_lanes', label: this._editorText('show_lanes'), selector: { boolean: {} } },
      { name: 'severity_background', label: this._editorText('quality_background'), selector: { boolean: {} } },
    ];
    const data = {
      flow_entity: this._config.flow_entity || this._config.entity || '',
      speed_entity: this._config.speed_entity || '',
      quality_entity: this._config.quality_entity || '',
      title: this._config.title || '',
      show_header: this._config.show_header !== false,
      show_updated: this._config.show_updated !== false,
      show_lanes: this._config.show_lanes === true,
      severity_background: this._config.severity_background !== false,
    };
    return html`
      <div class="container">
        <div class="hint">${this._editorText('hint')}</div>
        <ha-form
          .hass=${this.hass}
          .data=${data}
          .schema=${schema}
          .computeLabel=${(field) => field.label || field.name}
          @value-changed=${this._valueChanged}
        ></ha-form>
      </div>
    `;
  }

  _valueChanged = (event) => {
    if (!this._config) return;
    const next = { ...this._config, ...(event.detail?.value || {}) };
    if (next.flow_entity) next.entity = next.flow_entity;
    this._config = next;
    this.dispatchEvent(new CustomEvent('config-changed', { detail: { config: this._config } }));
  };

  _editorText(key) {
    const language = (this.hass?.locale?.language || this.hass?.language || 'en').toLowerCase();
    const labels = {
      en: {
        flow_entity: 'Traffic flow entity',
        speed_entity: 'Average speed entity',
        quality_entity: 'Data quality entity',
        title: 'Title',
        show_header: 'Show header',
        show_updated: 'Show measurement time and age',
        show_lanes: 'Show lane details',
        quality_background: 'Tint background by data quality',
        hint: 'Select the three entities that belong to the same TrafficFlow measurement site.',
      },
      sv: {
        flow_entity: 'Entitet för trafikflöde',
        speed_entity: 'Entitet för medelhastighet',
        quality_entity: 'Entitet för datakvalitet',
        title: 'Rubrik',
        show_header: 'Visa rubrik',
        show_updated: 'Visa mättid och dataålder',
        show_lanes: 'Visa körfältsdetaljer',
        quality_background: 'Tona bakgrunden efter datakvalitet',
        hint: 'Välj de tre entiteter som tillhör samma TrafficFlow-mätplats.',
      },
    };
    const dictionary = language.startsWith('sv') ? labels.sv : labels.en;
    return dictionary[key] || labels.en[key] || key;
  }
}

if (!customElements.get('trafikinfo-se-alert-card-editor')) {
  customElements.define('trafikinfo-se-alert-card-editor', TrafikinfoSeAlertCardEditor);
}

if (!customElements.get('trafikinfo-se-route-card-editor')) {
  customElements.define('trafikinfo-se-route-card-editor', TrafikinfoSeRouteCardEditor);
}

if (!customElements.get('trafikinfo-se-road-condition-card-editor')) {
  customElements.define('trafikinfo-se-road-condition-card-editor', TrafikinfoSeRoadConditionCardEditor);
}

if (!customElements.get('trafikinfo-se-traffic-flow-card-editor')) {
  customElements.define('trafikinfo-se-traffic-flow-card-editor', TrafikinfoSeTrafficFlowCardEditor);
}

// Register the card so it appears in the "Add card" dialog
window.customCards = window.customCards || [];
window.customCards.push({
  type: 'trafikinfo-se-alert-card',
  name: 'Trafikinfo SE – Händelser (Olycka/Hinder/Vägarbete/Restriktion)',
  description: 'Använd med en av Trafikinfo SE-sensorerna för händelser, t.ex. sensor.trafikinfo_se_olycka / sensor.trafikinfo_se_hinder / sensor.trafikinfo_se_vägarbete / sensor.trafikinfo_se_restriktioner / sensor.trafikinfo_se_trafikmeddelande.',
  preview: true,
});

window.customCards.push({
  type: 'trafikinfo-se-viktig-trafikinformation-card',
  name: 'Trafikinfo SE – Viktig trafikinformation',
  description: 'Använd med sensor.trafikinfo_se_viktig_trafikinformation.',
  preview: true,
});

window.customCards.push({
  type: 'trafikinfo-se-road-condition-card',
  name: 'Trafikinfo SE – Väglag',
  description: 'Visar Trafikverkets aktuella väglag per vägsträcka, med allvarlighetsgrad, varningar, åtgärder och valfri karta.',
  preview: true,
});

window.customCards.push({
  type: 'trafikinfo-se-traffic-flow-card',
  name: 'Trafikinfo SE – Trafikflöde',
  description: 'Visar aktuellt trafikflöde, flödesviktad medelhastighet, datakvalitet och valfria körfältsdetaljer för en TrafficFlow-mätplats.',
  preview: true,
});
