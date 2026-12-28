import assert from 'node:assert/strict';
import { test } from 'node:test';

const elements = new Map();
const tag = (strings, ...values) => String.raw({ raw: strings }, ...values);
globalThis.customElements = {
  define: (name, element) => elements.set(name, element),
  get: (name) => elements.get(name),
};
globalThis.window = Object.assign(new EventTarget(), {
  LitElement: class extends EventTarget {
    connectedCallback() { this.isConnected = true; }
    disconnectedCallback() { this.isConnected = false; }
    requestUpdate() {}
  },
  litHtml: { html: tag, css: tag },
  customCards: [],
});
globalThis.document = Object.assign(new EventTarget(), {
  createElement: (name) => new (elements.get(name))(),
  visibilityState: 'visible',
});
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 16);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

await import('../custom_components/trafikinfo_se/www/trafikinfo-se-alert-card.js');

const RouteCard = elements.get('trafikinfo-se-route-card');
const FEBRUARY = Date.parse('2027-01-31T23:00:00Z');
const MAY = Date.parse('2027-04-30T22:00:00Z');
const entities = ['sensor.route_a', 'sensor.route_b', 'sensor.route_c'];

function clock(t, now) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  return t.mock.timers;
}

function savedCard(config = { entities }, language = 'sv') {
  const card = new RouteCard();
  card.setConfig({ view_mode: 'detail', show_map: true, ...config });
  card.hass = {
    language,
    states: Object.fromEntries(entities.map((entity, index) => [entity, {
      state: String(17 + index),
      attributes: {
        route_id: String(100 + index),
        route_name: `Test route ${index}`,
        delay_min: 5,
        traffic_status: 'heavy',
        geometry_wgs84: 'LINESTRING (12 57, 13 58)',
      },
    }])),
  };
  return card;
}

test('only the route card leaves the picker, saved cards and their editor still load', () => {
  assert.ok(RouteCard);
  assert.ok(RouteCard.getConfigElement() instanceof elements.get('trafikinfo-se-route-card-editor'));
  const otherCards = ['alert', 'viktig-trafikinformation', 'road-condition', 'traffic-flow']
    .map((kind) => `trafikinfo-se-${kind}-card`);
  assert.deepEqual(window.customCards.map(({ type }) => type).sort(), otherCards.sort());
  for (const type of otherCards) assert.ok(elements.get(type));
});

test('saved single and multi-route cards still render and can be edited in January', (t) => {
  clock(t, FEBRUARY - 1000);
  const single = savedCard({ entity: entities[0] });
  assert.match(single.render(), /17 min/);
  assert.match(single.render(), /geo-map/);
  const card = savedCard();
  assert.match(card.render(), /Test route 0.*Test route 1.*Test route 2/s);

  const editor = RouteCard.getConfigElement();
  editor.setConfig(card.config);
  editor.addEventListener('config-changed', (event) => card.setConfig(event.detail.config));
  for (const remaining of [entities.slice(1), entities.slice(2)]) {
    editor._valueChanged({ detail: { value: { entities: remaining } } });
    assert.deepEqual(card._routeEntityIds(), remaining);
  }
  assert.match(card.render(), /19 min/);
  assert.doesNotMatch(card.render(), /17 min|18 min/);
});

for (const [language, ended, deadline, remove, repairs] of [
  ['sv', /Restiderna har upphört/, /före den 1 maj 2027/, /Ta bort kortet/, /Reparationer/],
  ['en', /Travel times have ended/, /before 1 May 2027/, /Remove this card/, /Repairs/],
]) {
  test(`Swedish midnight deadlines for stale and missing sensors (${language})`, (t) => {
    const time = clock(t, FEBRUARY - 1000);
    for (const now of [FEBRUARY, FEBRUARY + 1000, MAY - 1000, MAY, MAY + 1000]) {
      time.setTime(now);
      for (const config of [{ entity: entities[0] }, { entities }, { entity: 'sensor.missing' }]) {
        const card = savedCard(config, language);
        const output = card.render();
        assert.match(output, ended);
        assert.match(output, remove);
        assert.match(output, repairs);
        if (now < MAY) assert.match(output, deadline);
        else assert.doesNotMatch(output, /2027|before|före/);
        assert.doesNotMatch(output, /Test route| min|geo-map|map-status|route-metrics/);
      }
    }
  });
}

test('retired card ignores invalid old tiles and never reads sensor data, even on language change', (t) => {
  clock(t, FEBRUARY);
  const card = savedCard({ entities, map_tile_url: 'invalid' });
  card.hass = { language: 'sv', get states() { assert.fail('Read retired sensor data'); } };
  const changed = new Map([['hass', {}]]);
  assert.ok(card.getCardSize() > 0);
  assert.equal(card.shouldUpdate(changed), true);
  assert.match(card.render(), /Reparationer/);
  assert.equal(card.shouldUpdate(changed), false);
  card.hass.language = 'en';
  assert.equal(card.shouldUpdate(changed), true);
  assert.match(card.render(), /Repairs/);
});

test('an open card switches at both deadlines without a state change and removes its map', (t) => {
  const time = clock(t, FEBRUARY - 1000);
  const card = savedCard();
  let output = card.render();
  card.requestUpdate = () => {
    if (card.shouldUpdate(new Map())) output = card.render();
  };
  card.connectedCallback();
  const remove = t.mock.fn();
  card._maps.set('active', { map: { remove } });
  card._maybeInitRouteMap = () => assert.fail('Queued map initialization ran after retirement');
  time.tick(999);
  card.updated();
  assert.match(output, /17 min/);
  time.tick(1);
  assert.match(output, /före den 1 maj 2027/);
  assert.equal(remove.mock.callCount(), 1);
  assert.equal(card._maps.size, 0);
  card.updated();
  time.tick(MAY - FEBRUARY - 1);
  assert.match(output, /före den 1 maj 2027/);
  time.tick(1);
  assert.match(output, /Ta bort kortet/);
  assert.doesNotMatch(output, /2027/);
  card.disconnectedCallback();
});

for (const [target, event] of [[document, 'visibilitychange'], [window, 'pageshow'], [window, 'online']]) {
  test(`an open card checks deadlines on ${event} and reconnect, and cleans up on detach`, (t) => {
    const time = clock(t, FEBRUARY - 1000);
    const card = savedCard();
    let output = card.render();
    card.requestUpdate = () => { output = card.render(); };
    card.connectedCallback();
    time.setTime(FEBRUARY);
    target.dispatchEvent(new Event(event));
    assert.match(output, /före den 1 maj 2027/);
    card.disconnectedCallback();
    time.setTime(MAY);
    target.dispatchEvent(new Event(event));
    time.tick(1000);
    assert.match(output, /före den 1 maj 2027/);
    card.connectedCallback();
    assert.match(output, /Ta bort kortet/);
    assert.doesNotMatch(output, /2027/);
    card.disconnectedCallback();
  });
}

test('removing a route while Leaflet loads only draws the remaining routes on a reused map container', async (t) => {
  clock(t, FEBRUARY - 1000);
  const card = savedCard();
  card.connectedCallback();
  const { promise, resolve } = Promise.withResolvers();
  card._ensureLeaflet = () => promise;
  const routes = card._routeItems();
  const key = card._routeMapKey(routes);
  const container = { isConnected: true, dataset: { mapKey: key } };
  const before = card._ensureLeafletAndRenderRouteCollection(key, container, routes);

  card.setConfig({ ...card.config, entities: entities.slice(1) });
  const remaining = card._routeItems();
  const newKey = card._routeMapKey(remaining);
  // Lit updates data-map-key in place while the first draw is still pending.
  container.dataset.mapKey = newKey;
  const after = card._ensureLeafletAndRenderRouteCollection(newKey, container, remaining);
  resolve({
    map: () => ({ remove() {}, invalidateSize() {} }),
    tileLayer: () => ({ on() {}, addTo() {} }),
    polyline: () => ({}),
    featureGroup: () => ({ addTo: () => ({}) }),
  });
  await Promise.all([before, after]);
  assert.deepEqual([...card._maps.keys()], [newKey]);
  card.disconnectedCallback();
});

test('a live map can resize in January but queued resizes stop at the cutoff', async (t) => {
  const time = clock(t, FEBRUARY - 1000);
  const card = savedCard();
  card.connectedCallback();
  const map = { remove: t.mock.fn(), invalidateSize: t.mock.fn() };
  card._ensureLeaflet = async () => ({
    polyline: () => ({}),
    featureGroup: () => ({ addTo: () => ({}) }),
  });
  card._createMapEntry = (L, key, container) => {
    const entry = { map, container };
    card._maps.set(key, entry);
    return entry;
  };
  const container = { isConnected: true, dataset: { mapKey: 'a' } };
  const draw = () => card._ensureLeafletAndRenderRouteCollection('a', container, card._routeItems());
  await draw();
  time.tick(999);
  assert.equal(map.invalidateSize.mock.callCount(), 1);
  card.hass.states[entities[0]].attributes.traffic_status = 'congested';
  await draw();
  time.tick(1000);
  assert.equal(map.remove.mock.callCount(), 1);
  assert.equal(map.invalidateSize.mock.callCount(), 1);
  card.disconnectedCallback();
});

test('a late Leaflet result cannot create a map even before the deadline timer fires', async (t) => {
  const time = clock(t, FEBRUARY - 1000);
  const card = savedCard();
  card.connectedCallback();
  let resolveLeaflet;
  card._ensureLeaflet = () => new Promise((resolve) => { resolveLeaflet = resolve; });
  card._createMapEntry = () => assert.fail('Created a map after retirement');
  const container = { isConnected: true, dataset: { mapKey: 'a' } };
  const pending = card._ensureLeafletAndRenderRouteCollection('a', container, card._routeItems());
  time.setTime(FEBRUARY);
  resolveLeaflet({});
  await pending;
  card.disconnectedCallback();
});
