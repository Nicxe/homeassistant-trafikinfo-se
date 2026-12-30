import assert from 'node:assert/strict';
import { test } from 'node:test';

const elements = new Map();
const template = (strings, ...values) => ({ strings, values });
globalThis.customElements = {
  get: (name) => elements.get(name),
  define: (name, element) => elements.set(name, element),
};
globalThis.window = {
  LitElement: class extends EventTarget { disconnectedCallback() {} },
  litHtml: { html: template, css: template },
  location: new URL('http://ha.test/lovelace/home'),
};
await import('../custom_components/trafikinfo_se/www/trafikinfo-se-alert-card.js');

const entity = 'sensor.incidents';
const item = { event_key: 'incident', road_number: 'E6', header: 'Test' };
const pointer = { button: 0, pointerId: 1, clientX: 1, clientY: 1 };
const key = { key: 'Enter', preventDefault() {} };
const modern = {
  action: 'perform-action',
  perform_action: 'light.turn_on',
  data: { brightness: 128 },
  target: { entity_id: ['light.hall', 'light.desk'] },
  confirmation: { text: 'Proceed?', exemptions: [{ user: 'user-id' }] },
};

function setup(config, type = 'alert') {
  const Card = elements.get('trafikinfo-se-' + type + '-card');
  const card = new Card();
  card.setConfig({ entity, ...config });
  const events = [];
  card.hass = {
    language: 'sv',
    services: {
      light: { turn_on: { target: {}, fields: {} } },
      persistent_notification: { create: { fields: { message: { required: true } } } },
    },
    states: { [entity]: { attributes: { events: [item] } } },
    callService: () => assert.fail('Card bypassed Home Assistant confirmation'),
  };
  card.addEventListener('hass-action', (event) => {
    assert.ok(event.bubbles && event.composed);
    events.push(event.detail);
  });
  return { card, events };
}

for (const type of ['alert', 'viktig-trafikinformation']) {
  test(type + ' requires explicit review before enabling saved perform-action', () => {
    const { card, events } = setup({ tap_action: modern }, type);
    card._onKeydown(key);
    assert.deepEqual(events, []);
    assert.ok(JSON.stringify(card.render()).includes('Granska'));
    card.setConfig({ entity, tap_action: modern, actions_reviewed: true });
    card._onKeydown(key);
    assert.deepEqual(events, [{ action: 'tap', config: { entity, tap_action: modern } }]);
  });
}

test('legacy call-service keeps service_data, target and confirmation without a second call', () => {
  for (const fields of [
    { service_data: { entity_id: 'light.desk', brightness: 50 } },
    { service_data: { brightness: 50 }, target: { area_id: 'hall' } },
    { data: { brightness: 50 }, target: { device_id: ['abc'] } },
  ]) {
    const action = { action: 'call-service', service: 'light.turn_on', confirmation: true, ...fields };
    const { card, events } = setup({ tap_action: action });
    card._onKeydown(key);
    assert.deepEqual(events, [{ action: 'tap', config: { entity, tap_action: action } }]);
  }
});

test('empty editor targets act like missing targets without mutating saved actions', () => {
  for (const action of [
    { action: 'perform-action', perform_action: 'persistent_notification.create', data: { message: 'Test' } },
    ...['entity_id', 'area_id', 'device_id', 'floor_id', 'label_id'].map(field => ({
      action: 'call-service', service: 'light.turn_on',
      service_data: { [field]: field === 'entity_id' ? 'light.desk' : 'abc' },
    })),
  ]) {
    const saved = Object.freeze({ ...action, target: {} });
    const { card, events } = setup({ actions_reviewed: true, tap_action: saved });
    card._onKeydown(key);
    assert.deepEqual(events, [{ action: 'tap', config: { entity, tap_action: action } }]);
  }
});

test('a target cannot override or broaden an embedded destination', () => {
  for (const action of [
    { action: 'call-service', service: 'light.turn_on', service_data: { entity_id: 'light.desk' },
      target: { entity_id: 'light.hall' } },
    { action: 'call-service', service: 'light.turn_on', service_data: { area_id: 'office' },
      target: { entity_id: 'light.hall' } },
    { ...modern, data: { entity_id: 'light.desk' } },
    { ...modern, data: { area_id: [] }, target: {} },
    { ...modern, target: {} },
  ]) {
    const { card, events } = setup({ actions_reviewed: true, tap_action: action });
    card._onKeydown(key);
    assert.deepEqual(events, []);
    assert.ok(JSON.stringify(card.render()).includes('Ogiltig'));
  }
});

test('a service with an entity field but no target selector keeps the legacy destination', () => {
  const action = {
    action: 'call-service', service: 'example.update',
    service_data: { entity_id: 'sensor.first' },
  };
  const { card, events } = setup({ tap_action: action });
  card.hass.services.example = { update: { fields: { entity_id: { required: true } } } };
  card._onKeydown(key);
  assert.deepEqual(events, [{ action: 'tap', config: { entity, tap_action: action } }]);
  card._runAction({ ...action, target: { entity_id: 'sensor.second' } });
  assert.equal(events.length, 1);
  assert.ok(JSON.stringify(card.render()).includes('Ogiltig'));
});

test('tap, double tap and hold each dispatch the selected action exactly once', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hold = {
    action: 'perform-action', perform_action: 'persistent_notification.create',
    data: { message: 'Test' }, confirmation: true,
  };
  const double = { ...modern, target: { label_id: 'desk' } };
  const { card, events } = setup({
    actions_reviewed: true, tap_action: modern, hold_action: hold, double_tap_action: double,
  });
  function click(ms = 20) {
    card._onPointerDown(pointer, item);
    t.mock.timers.tick(ms);
    card._onPointerUp(pointer, item);
  }
  click();
  t.mock.timers.tick(300);
  click();
  click();
  t.mock.timers.tick(300);
  click(520);
  t.mock.timers.tick(300);
  assert.deepEqual(events, [
    { action: 'tap', config: { entity, tap_action: modern } },
    { action: 'double_tap', config: { entity, double_tap_action: double } },
    { action: 'hold', config: { entity, hold_action: hold } },
  ]);
});

test('cancelled gestures, other controls and stale timers cannot run a service', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const config = { entity, actions_reviewed: true, tap_action: modern };
  const { card, events } = setup(config);
  card._onKeydown({ ...key, repeat: true });
  card._onKeydown({ ...key, target: {}, currentTarget: {} });
  card._onPointerUp(pointer, item);
  card._onPointerDown({ ...pointer, target: { closest: () => ({}) } }, item);
  card._onPointerUp(pointer, item);
  t.mock.timers.tick(300);
  card._onPointerDown(pointer, item);
  card._onPointerUp({ ...pointer, clientY: 60 }, item);
  card._onPointerDown(pointer, item);
  card._onPointerUp(pointer, { ...item });
  card._onPointerDown(pointer, item);
  card._onKeydown({ ...key, key: 'Escape' });
  card._onPointerUp(pointer, item);
  t.mock.timers.tick(300);
  for (const cancel of [() => card.setConfig(config), () => card.disconnectedCallback()]) {
    card._onPointerDown(pointer, item);
    card._onPointerUp(pointer, item);
    cancel();
    t.mock.timers.tick(300);
  }
  assert.deepEqual(events, []);
});

test('default, empty and disabled actions never run services by accident', () => {
  for (const tap_action of [undefined, {}]) {
    const { card, events } = setup({ tap_action });
    card._onKeydown(key);
    assert.deepEqual(events, [{ action: 'tap', config: { entity, tap_action: { action: 'more-info' } } }]);
  }
  const { card, events } = setup({
    actions_reviewed: true, tap_action: modern, hold_action: {}, double_tap_action: { action: 'none' },
  });
  card._gesture('hold');
  card._gesture('double_tap');
  assert.deepEqual(events, [{ action: 'hold', config: { entity, hold_action: { action: 'more-info' } } }]);
});

test('navigation uses HA, URLs respect confirmation and cannot execute non-web protocols', (t) => {
  const navigation = { action: 'navigate', navigation_path: '/dashboard/traffic', navigation_replace: true };
  const { card, events } = setup({ tap_action: navigation });
  card._onKeydown(key);
  card._runAction({ ...navigation, navigation_path: '//elsewhere.test' });
  assert.deepEqual(events, [{ action: 'tap', config: { entity, tap_action: navigation } }]);
  const url = { action: 'url', url_path: 'https://traffic.test/road', confirmation: true };
  window.confirm = t.mock.fn(() => false);
  window.open = t.mock.fn();
  card._runAction(url);
  card._runAction({ action: 'url', url_path: 'javascript:void 0' });
  assert.equal(window.confirm.mock.callCount(), 1);
  assert.equal(window.open.mock.callCount(), 0);
  card.hass.user = { id: 'user-id' };
  card._runAction({ ...url, confirmation: modern.confirmation });
  assert.equal(window.confirm.mock.callCount(), 1);
  assert.deepEqual(window.open.mock.calls[0].arguments, [url.url_path, '_blank', 'noopener,noreferrer']);
});

test('invalid actions fail closed with feedback instead of a partial service call', () => {
  for (const patch of [
    { perform_action: 'invalid' }, { perform_action: 'unknown.service' },
    { service: 'other.service' }, { service_data: {} }, { data: [] },
    { target: {} }, { target: undefined }, { target: { entity_id: [] } },
    { target: { invalid: 'light.desk' } }, { confirmation: { exemptions: [{}] } },
    { perform_action: 'persistent_notification.create', data: {}, target: undefined },
  ]) {
    const { card, events } = setup({ actions_reviewed: true, tap_action: { ...modern, ...patch } });
    card._onKeydown(key);
    assert.deepEqual(events, []);
    assert.ok(JSON.stringify(card.render()).includes('Ogiltig'));
  }
});

test('editor exposes review and resets it when a target changes, not when a title changes', () => {
  const Editor = elements.get('trafikinfo-se-alert-card-editor');
  const editor = new Editor();
  editor.hass = { language: 'sv' };
  editor.setConfig({ entity, tap_action: modern, actions_reviewed: true });
  const fields = editor.render().values.find(value => Array.isArray(value)
    && value.some(field => field?.name === 'tap_action'));
  assert.ok(fields.find(field => field.name === 'actions_reviewed').selector.boolean);
  assert.ok(fields.find(field => field.name === 'tap_action').selector.ui_action.actions.includes('perform-action'));
  const update = value => editor._valueChanged({ detail: { value } });
  update({ title: 'Edited', hold_action: {}, double_tap_action: {} });
  assert.equal(editor._config.actions_reviewed, true);
  update({ tap_action: { ...modern, target: { area_id: 'kitchen' } }, actions_reviewed: true });
  assert.equal(editor._config.actions_reviewed, false);
  update({ actions_reviewed: true });
  assert.equal(editor._config.actions_reviewed, true);
});

test('editor placeholders do not erase a reviewed action or reset an equivalent target', () => {
  const Editor = elements.get('trafikinfo-se-alert-card-editor');
  const editor = new Editor();
  editor.hass = { language: 'sv' };
  const tap_action = {
    action: 'perform-action', perform_action: 'persistent_notification.create', data: { message: 'Test' },
  };
  editor.setConfig({ entity, tap_action, actions_reviewed: true });
  const update = value => editor._valueChanged({ detail: { value } });
  update({ tap_action: {}, title: 'Edited' });
  assert.deepEqual(editor._config.tap_action, tap_action);
  assert.equal(editor._config.actions_reviewed, true);
  update({ tap_action: { ...tap_action, target: {} } });
  assert.equal(editor._config.actions_reviewed, true);
  update({ tap_action: { action: 'none' } });
  assert.deepEqual(editor._config.tap_action, { action: 'none' });
  assert.equal(editor._config.actions_reviewed, false);
});
