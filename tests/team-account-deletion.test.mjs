import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../server/index.mjs', import.meta.url), 'utf8');
const accountId = '3eadd54a-f246-42bb-be50-85aa8c31f320';

function setup({ exists = true, failSessions = false } = {}) {
  const queries = [];
  let released = false;
  const client = { async query(sql, args) {
    queries.push({ sql, args });
    if (sql.includes('update user_accounts')) return { rows: exists ? [{ id: accountId, role: 'employee' }] : [] };
    if (failSessions && sql.startsWith('delete from auth_sessions')) throw new Error('database failure');
    return { rows: [] };
  }, release() { released = true; } };
  const database = () => {}, owner = () => {};
  let handlers;
  vm.runInNewContext(source.slice(source.indexOf('app.delete("/api/owner/team-accounts/:id"'), source.indexOf('app.get("/api/owner/operations"')), {
    app: { delete: (_path, ...items) => { handlers = items; } }, requireDatabase: database, requireOwner: owner,
    pool: { connect: async () => client },
  });
  assert.equal(handlers[0], database);
  assert.equal(handlers[1], owner);
  return { handler: handlers[2], queries, released: () => released };
}

async function invoke(scenario, body = { confirmation: 'DELETE' }, id = accountId) {
  const res = { code: 200, body: null, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  let failure;
  await scenario.handler({ params: { id }, body, authUser: { id: 'owner' } }, res, error => { failure = error; });
  return { res, failure };
}

test('owner deletion anonymizes only team roles, revokes access and records the action atomically', async () => {
  const scenario = setup();
  const { res } = await invoke(scenario);
  assert.equal(res.body.deleted, true);
  const update = scenario.queries.find(q => q.sql.includes('update user_accounts'));
  assert.match(update.sql, /role in \('employee', 'salesman'\)/);
  assert.match(update.sql, /google_sub not like 'deleted:%'/);
  assert.equal(update.args[1], `deleted:${accountId}`);
  assert.ok(scenario.queries.some(q => q.sql.startsWith('delete from auth_sessions')));
  assert.ok(scenario.queries.some(q => q.sql.startsWith('delete from push_subscriptions')));
  assert.ok(scenario.queries.some(q => q.sql.startsWith('insert into activity_log')));
  assert.equal(scenario.queries.at(-1).sql, 'commit');
  assert.equal(scenario.released(), true);
});

test('deletion rejects unconfirmed, missing or invalid accounts and rolls back on errors', async () => {
  let scenario = setup();
  assert.equal((await invoke(scenario, {})).res.code, 400);
  assert.equal(scenario.queries.length, 0);
  scenario = setup();
  assert.equal((await invoke(scenario, { confirmation: 'DELETE' }, 'invalid')).res.code, 400);
  assert.equal(scenario.queries.length, 0);
  scenario = setup({ exists: false });
  assert.equal((await invoke(scenario)).res.code, 404);
  assert.equal(scenario.queries.at(-1).sql, 'rollback');
  scenario = setup({ failSessions: true });
  assert.equal((await invoke(scenario)).failure.message, 'database failure');
  assert.equal(scenario.queries.at(-1).sql, 'rollback');
  assert.equal(scenario.released(), true);
});
