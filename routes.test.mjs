import assert from 'node:assert/strict'
import { test } from 'node:test'
import { configureRoutes, matchesRoute } from './routes.mjs'

// All chat IDs below are synthetic placeholders (the project's isChatId only
// accepts `oc_` followed by alphanumerics), never real Feishu identifiers.
const SPECIAL = 'oc_example1'
const OTHER = 'oc_example2'
const THIRD = 'oc_example3'
const WEBHOOK_A = 'https://hooks.orca.dev/hooks/wh_fixture/fixture_key'
const WEBHOOK_B = 'https://hooks.orca.dev/hooks/wh_fixture/project_key'

const configure = (routes) => configureRoutes({ routes })

test('excludeChats is optional and keeps the original behavior when omitted', () => {
  const [route] = configure([{ name: 'default', webhookUrl: WEBHOOK_A }])
  assert.equal(route.error, undefined)
  assert.equal(route.excludeChats, undefined)
  assert.equal(matchesRoute(route, { type: 'mentioned', chat_id: SPECIAL }), true)
})

test('excludeChats accepts a valid array, dedupes and preserves order', () => {
  const [route] = configure([{
    name: 'default', webhookUrl: WEBHOOK_A,
    excludeChats: [OTHER, SPECIAL, OTHER, SPECIAL, THIRD]
  }])
  assert.equal(route.error, undefined)
  assert.deepEqual(route.excludeChats, [OTHER, SPECIAL, THIRD])
})

test('excludeChats accepts an empty array as a no-op denylist', () => {
  const [route] = configure([{ name: 'default', webhookUrl: WEBHOOK_A, excludeChats: [] }])
  assert.equal(route.error, undefined)
  assert.deepEqual(route.excludeChats, [])
  assert.equal(matchesRoute(route, { type: 'mentioned', chat_id: SPECIAL }), true)
})

test('excludeChats rejects malformed values with a clear Chinese error', () => {
  const invalidValues = [
    'oc_example1', // not an array
    ['not-a-chat-id'],
    ['oc_bad-id'],
    ['oc_'],
    [123],
    [null],
    [{}],
    [true],
    [SPECIAL, 'nope']
  ]
  for (const excludeChats of invalidValues) {
    const [route] = configure([{ name: 'default', webhookUrl: WEBHOOK_A, excludeChats }])
    assert.match(route.error, /^excludeChats 必须是由飞书群聊编号组成的数组。$/,
      `expected a clear error for ${JSON.stringify(excludeChats)}`)
    assert.equal(route.excludeChats, null)
  }
})

test('matchesRoute excludes a chat that hits excludeChats and keeps the rest', () => {
  const [route] = configure([{ name: 'default', webhookUrl: WEBHOOK_A, excludeChats: [SPECIAL] }])
  assert.equal(matchesRoute(route, { type: 'mentioned', chat_id: SPECIAL }), false)
  assert.equal(matchesRoute(route, { type: 'mentioned', chat_id: OTHER }), true)
})

test('events without a chatId (system notices) are never excluded', () => {
  // Even when the route restricts types to the system events, the missing
  // chatId means excludeChats cannot drop them.
  const route = {
    types: ['login_expired', 'channel_degraded', 'channel_login_expired'],
    excludeChats: [SPECIAL]
  }
  for (const type of ['login_expired', 'channel_degraded', 'channel_login_expired']) {
    assert.equal(matchesRoute(route, { type }), true, type)
  }
  // A configured route without types also keeps matching system events.
  const configured = configure([{ name: 'default', webhookUrl: WEBHOOK_A, excludeChats: [SPECIAL] }])[0]
  assert.equal(matchesRoute(configured, { type: 'login_expired' }), true)
})

test('excludeChats reads conversation.parent/id the same way chats does', () => {
  const [route] = configure([{ name: 'default', webhookUrl: WEBHOOK_A, excludeChats: [SPECIAL] }])
  assert.equal(matchesRoute(route, { kind: 'watched', conversation: { id: SPECIAL } }), false)
  assert.equal(matchesRoute(route, { kind: 'thread', conversation: { parent: SPECIAL } }), false)
  assert.equal(matchesRoute(route, { kind: 'watched', conversation: { id: OTHER } }), true)
})

test('chats and excludeChats together: allowlist first, then denylist', () => {
  const [route] = configure([{
    name: 'edge', webhookUrl: WEBHOOK_A, chats: [SPECIAL, OTHER], excludeChats: [SPECIAL]
  }])
  // In the allowlist but explicitly excluded -> no match.
  assert.equal(matchesRoute(route, { type: 'mentioned', chat_id: SPECIAL }), false)
  // In the allowlist and not excluded -> match.
  assert.equal(matchesRoute(route, { type: 'mentioned', chat_id: OTHER }), true)
  // Outside the allowlist -> no match even though not excluded.
  assert.equal(matchesRoute(route, { type: 'mentioned', chat_id: THIRD }), false)
  // System events carry no chatId, so the chat filters do not apply.
  assert.equal(matchesRoute(route, { type: 'login_expired' }), true)
})

test('excludeChats composes with types and includeOwnWatchedMessages', () => {
  const [route] = configure([{
    name: 'mixed', orcaBot: 'bot:fixture',
    types: ['mentioned', 'chat_update'], excludeChats: [SPECIAL], includeOwnWatchedMessages: true
  }])
  assert.equal(route.error, undefined)
  assert.equal(matchesRoute(route, { type: 'mentioned', chat_id: OTHER, ownWatched: true }), true)
  assert.equal(matchesRoute(route, { type: 'mentioned', chat_id: SPECIAL, ownWatched: true }), false)
  // Type filter still applies independently.
  assert.equal(matchesRoute(route, { type: 'thread_update', chat_id: OTHER }), false)
  // Own-messages gate still applies independently (a webhook route leaves the
  // flag unset, so the result is falsy rather than a strict boolean).
  const [strict] = configure([{
    name: 'strict', webhookUrl: WEBHOOK_A, excludeChats: [SPECIAL]
  }])
  assert.ok(!matchesRoute(strict, { type: 'chat_update', chat_id: OTHER, ownWatched: true }))
  // Non-own messages are unaffected by that gate.
  assert.equal(matchesRoute(strict, { type: 'chat_update', chat_id: OTHER }), true)
})

test('default with excludeChats plus a dedicated chats+types route never double-delivers', () => {
  const routes = configure([
    { name: 'default', webhookUrl: WEBHOOK_A, excludeChats: [SPECIAL] },
    {
      name: 'project', webhookUrl: WEBHOOK_B,
      types: ['mentioned', 'chat_update', 'thread_update'], chats: [SPECIAL]
    }
  ])
  const matchedNames = (event) => routes.filter((route) => matchesRoute(route, event)).map(({ name }) => name)

  // The dedicated group hits only the project route, not default.
  assert.deepEqual(matchedNames({ type: 'mentioned', chat_id: SPECIAL }), ['project'])
  assert.deepEqual(matchedNames({ type: 'chat_update', chat_id: SPECIAL }), ['project'])
  assert.deepEqual(matchedNames({ type: 'thread_update', chat_id: SPECIAL }), ['project'])

  // Other groups still fall through to default.
  assert.deepEqual(matchedNames({ type: 'mentioned', chat_id: OTHER }), ['default'])

  // Private/direct messages still go to default only.
  assert.deepEqual(matchedNames({ type: 'direct_message', chat_id: OTHER }), ['default'])

  // System alerts have no chatId: default only, never the type-restricted project route.
  for (const type of ['login_expired', 'channel_degraded', 'channel_login_expired']) {
    assert.deepEqual(matchedNames({ type }), ['default'], type)
  }
})

test('a dedicated route that overlaps an excluded chat can still match it via chats', () => {
  // Sanity check that exclusion on default does not touch a separate route that
  // independently allowlists the same chat.
  const routes = configure([
    { name: 'default', webhookUrl: WEBHOOK_A, excludeChats: [SPECIAL] },
    { name: 'project', webhookUrl: WEBHOOK_B, chats: [SPECIAL] }
  ])
  const matched = routes.filter((route) => matchesRoute(route, { type: 'mentioned', chat_id: SPECIAL }))
  assert.deepEqual(matched.map(({ name }) => name), ['project'])
})
