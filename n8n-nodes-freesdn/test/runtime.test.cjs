const test = require('node:test');
const assert = require('node:assert/strict');
const {createHmac} = require('node:crypto');
const path = require('node:path');
const root = process.env.FREESDN_PACKAGE_ROOT || path.resolve(__dirname, '..');
const {FreeSdnTrigger} = require(path.join(root, 'dist/nodes/FreeSDN/FreeSdnTrigger.node.js'));
const {FreeSDN} = require(path.join(root, 'dist/nodes/FreeSDN/FreeSDN.node.js'));
const {FreeSDNApi} = require(path.join(root, 'dist/credentials/FreeSDNApi.credentials.js'));
const {apiRequest, apiRequestAllItems} = require(path.join(root, 'dist/nodes/FreeSDN/GenericFunctions.js'));

function context() {
  const state = {calls: [], staticData: {}, credentials: {
    serverUrl: 'https://owned.example.invalid/', apiKey: 'owned-fixture-api-key', webhookSecret: 'owned-fixture-signing-secret',
  }, parameters: {events: ['device.*', 'alert.fired'], webhookName: 'Owned trigger'}};
  const ctx = {
    getCredentials: async () => state.credentials,
    getNode: () => ({id: 'owned', name: 'Owned', type: 'test', typeVersion: 1, position: [0, 0], parameters: {}}),
    getNodeParameter: name => state.parameters[name],
    getNodeWebhookUrl: () => 'https://workflow.example.invalid/hook',
    getWorkflowStaticData: () => state.staticData,
    getInputData: () => [{json: {}}], continueOnFail: () => false,
    helpers: {request: async options => {state.calls.push(options); return state.respond ? state.respond(options) : {id: 'hook-id'};},
      returnJsonArray: values => values.map(json => ({json}))},
  };
  return {state, ctx};
}

function delivery() {
  const fixture = context();
  const body = {type: 'device.status.changed', value: 'é'};
  const raw = Buffer.from(' {"type":"device.status.changed", "value":"é"}\n');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', fixture.state.credentials.webhookSecret)
    .update(Buffer.concat([Buffer.from(timestamp + '.'), raw])).digest('hex');
  const request = {rawBody: raw};
  const headers = {'x-webhook-signature': 'sha256=' + signature, 'x-webhook-timestamp': timestamp};
  const response = {status(code) {this.code = code; return this;}, json(data) {this.data = data; return this;}};
  Object.assign(fixture.ctx, {getRequestObject: () => request, getHeaderData: () => headers,
    getResponseObject: () => response, getBodyData: () => body});
  return {...fixture, request, headers, response, body, raw};
}

const trigger = new FreeSdnTrigger();
const hooks = trigger.webhookMethods.default;

test('credential requires protected API and signing values', () => {
  const properties = new FreeSDNApi().properties;
  for (const name of ['apiKey', 'webhookSecret']) {
    const prop = properties.find(p => p.name === name);
    assert.equal(prop.required, true); assert.equal(prop.typeOptions.password, true);
  }
});

test('API requests preserve authentication, path, body and query', async () => {
  const {ctx, state} = context();
  await apiRequest.call(ctx, 'POST', '/fabric/ingest', {name: 'owned'}, {limit: 1});
  assert.deepEqual(state.calls[0], {method: 'POST', uri: 'https://owned.example.invalid/api/v1/fabric/ingest',
    headers: {'X-API-Key': state.credentials.apiKey, 'Content-Type': 'application/json'},
    qs: {limit: 1}, json: true, body: {name: 'owned'}});
});

test('pagination traverses a full page and preserves caller filters', async () => {
  const {ctx, state} = context();
  state.respond = options => ({items: Array.from({length: options.qs.page === 1 ? 100 : 2}, (_, i) => ({id: (options.qs.page - 1) * 100 + i}))});
  const rows = await apiRequestAllItems.call(ctx, 'GET', '/devices', {}, {site_id: 'owned-site'});
  assert.equal(rows.length, 102); assert.deepEqual(state.calls.map(c => c.qs), [1, 2].map(page => ({site_id: 'owned-site', page, per_page: 100})));
});

test('registration uses backend schema and retains only a secret fingerprint', async () => {
  const {ctx, state} = context();
  assert.equal(await hooks.create.call(ctx), true);
  assert.deepEqual(state.calls[0].body, {name: 'Owned trigger', url: ctx.getNodeWebhookUrl(), event_types: state.parameters.events,
    enabled: true, secret: state.credentials.webhookSecret});
  assert.equal(state.staticData.webhookId, 'hook-id');
  assert.ok(!JSON.stringify(state.staticData).includes(state.credentials.webhookSecret));
  assert.equal(await hooks.checkExists.call(ctx), true);
  state.parameters.events.reverse(); assert.equal(await hooks.checkExists.call(ctx), true);
  state.parameters.events.push('site.created'); assert.equal(await hooks.checkExists.call(ctx), false);
  await hooks.create.call(ctx); assert.equal(state.calls.at(-1).method, 'PATCH');
  assert.equal(state.calls.filter(c => c.method === 'POST').length, 1);
});

test('secret rotation and URL drift invalidate a previous registration', async () => {
  const {ctx, state} = context(); await hooks.create.call(ctx);
  state.credentials.webhookSecret = 'owned-rotated-secret'; assert.equal(await hooks.checkExists.call(ctx), false);
  await hooks.create.call(ctx); assert.equal(await hooks.checkExists.call(ctx), true);
  ctx.getNodeWebhookUrl = () => 'https://workflow.example.invalid/changed';
  assert.equal(await hooks.checkExists.call(ctx), false);
});

for (const statusCode of [401, 403, 429, 500, 503]) {
  test(`a PATCH ${statusCode} cannot silently create a duplicate webhook`, async () => {
    const {ctx, state} = context(); state.staticData.webhookId = 'retained-id';
    state.respond = options => {if (options.method === 'PATCH') throw {statusCode, message: 'owned refusal'}; return {id: 'duplicate'};};
    await assert.rejects(() => hooks.create.call(ctx));
    assert.equal(state.staticData.webhookId, 'retained-id');
    assert.deepEqual(state.calls.map(c => c.method), ['PATCH']);
  });
}

test('a confirmed missing registration can be recreated', async () => {
  const {ctx, state} = context(); state.staticData.webhookId = 'deleted-id';
  state.respond = options => {if (options.method === 'PATCH') throw {statusCode: 404, message: 'owned missing'}; return {id: 'replacement'};};
  assert.equal(await hooks.create.call(ctx), true); assert.equal(state.staticData.webhookId, 'replacement');
  assert.deepEqual(state.calls.map(c => c.method), ['PATCH', 'POST']);
});

test('delete failure retains the ID for an operator retry', async () => {
  const {ctx, state} = context(); state.staticData.webhookId = 'retained-id';
  state.respond = () => {throw {statusCode: 503, message: 'owned unavailable'};};
  assert.equal(await hooks.delete.call(ctx), false); assert.equal(state.staticData.webhookId, 'retained-id');
  delete state.respond; assert.equal(await hooks.delete.call(ctx), true); assert.equal(state.staticData.webhookId, undefined);
});

test('HMAC accepts the original UTF-8 wire bytes, with lazy body parsing', async () => {
  const f = delivery(); delete f.request.rawBody;
  f.request.readRawBody = async () => {f.request.rawBody = f.raw;};
  const result = await trigger.webhook.call(f.ctx);
  assert.deepEqual(result.workflowData, [[{json: f.body}]]); assert.equal(f.response.code, undefined);
});

for (const failure of ['secret', 'signature', 'timestamp', 'body', 'expired', 'future', 'tamper', 'multibyte', 'parse']) {
  test(`delivery ${failure} fails closed with an immediate response`, async () => {
    const f = delivery();
    if (failure === 'secret') f.state.credentials.webhookSecret = '';
    if (failure === 'signature') delete f.headers['x-webhook-signature'];
    if (failure === 'timestamp') delete f.headers['x-webhook-timestamp'];
    if (failure === 'body' || failure === 'parse') delete f.request.rawBody;
    if (failure === 'parse') f.request.readRawBody = async () => {throw new Error('owned parser refusal');};
    if (failure === 'expired') f.headers['x-webhook-timestamp'] = String(Math.floor(Date.now() / 1000) - 301);
    if (failure === 'future') f.headers['x-webhook-timestamp'] = String(Math.floor(Date.now() / 1000) + 301);
    if (failure === 'tamper') f.request.rawBody = Buffer.from(JSON.stringify(f.body));
    if (failure === 'multibyte') f.headers['x-webhook-signature'] = 'é'.repeat(32);
    assert.deepEqual(await trigger.webhook.call(f.ctx), {noWebhookResponse: true});
    assert.equal(f.response.code, failure === 'secret' ? 500 : 401); assert.ok(f.response.data.error);
  });
}

test('compiled action node encodes Fabric operation ID and preserves pairing', async () => {
  const {ctx, state} = context(); Object.assign(state.parameters, {resource: 'fabric', operation: 'invoke', fabricOperationId: 'owned/op', fabricParams: '{"value":1}'});
  const result = await new FreeSDN().execute.call(ctx);
  assert.equal(state.calls[0].uri, 'https://owned.example.invalid/api/v1/fabric/operations/owned%2Fop/invoke');
  assert.deepEqual(state.calls[0].body, {params: {value: 1}}); assert.equal(result[0][0].pairedItem, 0);
});

// A workflow saved with the Reason field, which FreeSDN never used, still has its value.
test('a confirmed reboot tells the API so, as it refuses it otherwise', async () => {
  const {ctx, state} = context();
  Object.assign(state.parameters, {resource: 'device', operation: 'reboot', id: 'owned-id', reason: 'maintenance', confirmReboot: true});
  await new FreeSDN().execute.call(ctx);
  assert.equal(state.calls[0].uri, 'https://owned.example.invalid/api/v1/devices/owned-id/reboot');
  assert.deepEqual(state.calls[0].qs, {confirm: true});
  assert.equal(state.calls[0].body, undefined);
  assert.ok(!new FreeSDN().description.properties.some(p => p.name === 'reason'));
});

// undefined: a workflow saved before the checkbox was there.
for (const confirmReboot of [false, undefined]) {
  test(`a reboot with Confirm Reboot ${confirmReboot} reaches no device and says why`, async () => {
    const {ctx, state} = context();
    Object.assign(state.parameters, {resource: 'device', operation: 'reboot', id: 'owned-id', reason: 'maintenance', confirmReboot});
    await assert.rejects(() => new FreeSDN().execute.call(ctx), /owned-id was not rebooted: turn on "Confirm Reboot"/);
    assert.deepEqual(state.calls, []);
  });
}

test('Confirm Reboot is a required checkbox that starts off', () => {
  const field = new FreeSDN().description.properties.find(p => p.name === 'confirmReboot');
  assert.deepEqual([field.type, field.required, field.default], ['boolean', true, false]);
  assert.deepEqual(field.displayOptions, {show: {resource: ['device'], operation: ['reboot']}});
});

test('VLAN creation names its site, as the API refuses it otherwise', async () => {
  const {ctx, state} = context();
  Object.assign(state.parameters, {resource: 'vlan', operation: 'create', vlanId: 30, vlanName: 'Cameras', vlanSiteId: 'owned-site'});
  await new FreeSDN().execute.call(ctx);
  assert.deepEqual(state.calls[0].body, {vlan_id: 30, name: 'Cameras', site_id: 'owned-site'});
  const field = new FreeSDN().description.properties.find(p => p.name === 'vlanSiteId');
  assert.equal(field.required, true);
});

test('compiled getClients resolves the device site and calls the network router', async () => {
  const {ctx, state} = context(); Object.assign(state.parameters, {resource: 'device', operation: 'getClients', id: 'owned-id'});
  const clients = Array.from({length: 2100}, (_, id) => ({id}));
  state.respond = options => {
    if (options.uri.endsWith('/devices/owned-id')) return {site_id: 'owned-site'};
    assert.equal(options.uri, 'https://owned.example.invalid/api/v1/network/clients');
    const {site_id, skip, limit} = options.qs;
    assert.equal(site_id, 'owned-site'); assert.ok(limit <= 1000, 'the API refuses more');
    return {items: clients.slice(skip, skip + limit), total: clients.length, skip, limit};
  };
  const [rows] = await new FreeSDN().execute.call(ctx);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].json.items, clients); assert.equal(rows[0].json.total, 2100);
  assert.deepEqual(state.calls.slice(1).map(c => c.qs.skip), [0, 1000, 2000]);
});

test('getClients gives a client once that came on two pages', async () => {
  const {ctx, state} = context(); Object.assign(state.parameters, {resource: 'device', operation: 'getClients', id: 'owned-id'});
  let clients = Array.from({length: 1500}, (_, id) => ({id, seen: 1}));
  state.respond = options => {
    if (options.uri.endsWith('/devices/owned-id')) return {site_id: 'owned-site'};
    const {skip, limit} = options.qs;
    const page = {items: clients.slice(skip, skip + limit), total: clients.length};
    // The last client is seen while the first page is on its way.
    clients = [{id: 1499, seen: 2}, ...clients.slice(0, 1499)];
    return page;
  };
  const [rows] = await new FreeSDN().execute.call(ctx);
  const ids = rows[0].json.items.map(c => c.id);
  assert.equal(new Set(ids).size, ids.length);
  // 1499 moved to a page that was already read: the next run has it.
  assert.deepEqual(ids, Array.from({length: 1499}, (_, id) => id));
  assert.equal(rows[0].json.total, 1499);
});

// HTTP 200 with success: false ended the step green, and the workflow went on.
const everyOperation = {
  fabric: ['invoke', 'emit'], device: ['get', 'getAll', 'getClients', 'getPorts', 'reboot'],
  alert: ['get', 'getAll', 'acknowledge', 'resolve'], vlan: ['create', 'delete', 'get', 'getAll', 'update'],
  site: ['get', 'getAll'], controller: ['get', 'getAll'], wifi: ['get', 'getAll'],
  automation: ['getAll', 'enable', 'disable'], backup: ['create', 'get', 'getAll'],
};
test('the list of operations is the whole node', () => {
  const fields = new FreeSDN().description.properties.filter(p => p.name === 'operation');
  const offered = fields.flatMap(p => p.displayOptions.show.resource.flatMap(r => p.options.map(o => `${r} ${o.value}`)));
  const listed = Object.entries(everyOperation).flatMap(([r, all]) => all.map(o => `${r} ${o}`));
  assert.deepEqual(offered.sort(), listed.sort());
});
for (const [resource, operations] of Object.entries(everyOperation)) {
  for (const operation of operations) {
    test(`${resource} ${operation} fails when FreeSDN says that it failed`, async () => {
      const {ctx, state} = context();
      Object.assign(state.parameters, {resource, operation, id: 'owned-id', returnAll: true, confirmReboot: true, fabricOperationId: 'owned'});
      state.respond = () => ({success: false, message: 'The device is offline'});
      await assert.rejects(() => new FreeSDN().execute.call(ctx), /The device is offline/);
      ctx.continueOnFail = () => true;
      const [rows] = await new FreeSDN().execute.call(ctx);
      assert.match(rows[0].json.error, /The device is offline/);
    });
  }
}

// What DELETE /network/vlans/{id} answers when the VLAN stays (backend: _delete_on_controller).
const kept = {success: false, record_kept: true, controller_synced: false};
const vlanStays = {
  refused: {...kept, controller_warning: 'The VLAN is in use',
    reason: 'The controller did not delete this VLAN, so FreeSDN kept it: The VLAN is in use.'},
  lost: {...kept, controller_warning: 'No answer in 30 seconds', controller_warning_code: 'outcome_unknown',
    reason: 'The controller may have deleted this VLAN, but its answer was lost.'},
};
for (const [name, answer] of Object.entries(vlanStays)) {
  test(`vlan delete says why the VLAN stays: ${name}`, async () => {
    const {ctx, state} = context();
    Object.assign(state.parameters, {resource: 'vlan', operation: 'delete', id: 'owned-id'});
    state.respond = () => answer;
    const text = `FreeSDN reported a failure${name === 'lost' ? ' (outcome_unknown)' : ''}: ${answer.reason}`;
    await assert.rejects(() => new FreeSDN().execute.call(ctx), error => {
      assert.equal(error.message, text);
      assert.equal(error.type, answer.controller_warning_code);
      assert.equal(error.description, answer.controller_warning);
      return true;
    });
    ctx.continueOnFail = () => true;
    const [rows] = await new FreeSDN().execute.call(ctx);
    // Only this field: n8n sends an item to the error output of the node by it.
    assert.deepEqual(rows[0].json, {error: text});
  });
}

test('a failure that has only the warning of the controller gives that', async () => {
  const {ctx, state} = context();
  state.respond = () => ({...kept, reason: '', controller_warning: 'The controller is busy'});
  await assert.rejects(() => apiRequest.call(ctx, 'DELETE', '/network/vlans/owned'),
    {message: 'FreeSDN reported a failure: The controller is busy'});
});

test('a failure without a reason is one too, and success is none', async () => {
  const {ctx, state} = context();
  state.respond = () => ({success: false, message: '', error: null});
  await assert.rejects(() => apiRequest.call(ctx, 'GET', '/sites/owned'), /gave no reason/);
  for (const answer of [{success: true}, {id: 'owned'}, [], '', undefined]) {
    state.respond = () => answer;
    assert.equal(await apiRequest.call(ctx, 'GET', '/sites/owned'), answer);
  }
});

// These envelope/query contracts come from the backend routers and OpenAPI.
const listContracts = [
  ['device', '/devices/', 'page', 'items'], ['site', '/sites/', 'page', 'items'],
  ['controller', '/controllers/', 'page', 'items'], ['automation', '/automation/', 'page', 'items'],
  ['backup', '/backups/', 'page', 'items'], ['vlan', '/network/vlans', 'skip', 'items'],
  ['wifi', '/network/wifi', 'skip', 'items'], ['alert', '/alert-rules/alerts', 'offset', 'alerts'],
];
for (const [resource, route, pagination, key] of listContracts) {
  for (const returnAll of [true, false]) {
    test(`${resource} Get Many ${returnAll ? 'returns all pages' : 'honors the requested limit'}`, async () => {
      const {ctx, state} = context();
      Object.assign(state.parameters, {resource, operation: 'getAll', returnAll, limit: 125});
      const records = Array.from({length: 205}, (_, id) => ({id}));
      state.respond = options => {
        assert.equal(options.uri, 'https://owned.example.invalid/api/v1' + route);
        const size = options.qs[pagination === 'page' ? 'per_page' : 'limit'];
        assert.ok(size > 0 && size <= 100, 'use a page size valid for every supported router');
        const offset = pagination === 'page' ? (options.qs.page - 1) * size : options.qs[pagination];
        return {[key]: records.slice(offset, offset + size), total: records.length};
      };
      const [rows] = await new FreeSDN().execute.call(ctx);
      assert.deepEqual(rows.map(r => r.json), records.slice(0, returnAll ? 205 : 125));
      assert.ok(rows.every(r => r.pairedItem === 0));
      assert.equal(state.calls.length, returnAll ? 3 : 2);
    });
  }
}

test('Get Many surfaces an invalid response instead of silently losing records', async () => {
  const {ctx, state} = context();
  Object.assign(state.parameters, {resource: 'device', operation: 'getAll', returnAll: true});
  state.respond = () => ({detail: 'unexpected envelope'});
  await assert.rejects(() => new FreeSDN().execute.call(ctx), /paginated response/i);
});

test('backup creation includes the required name and keeps the safe backend defaults', async () => {
  const {ctx, state} = context();
  Object.assign(state.parameters, {resource: 'backup', operation: 'create', backupName: 'Owned configuration snapshot'});
  await new FreeSDN().execute.call(ctx);
  assert.equal(state.calls[0].uri, 'https://owned.example.invalid/api/v1/backups/');
  assert.deepEqual(state.calls[0].body, {name: 'Owned configuration snapshot'});
  const field = new FreeSDN().description.properties.find(p => p.name === 'backupName');
  assert.equal(field.required, true);
});
