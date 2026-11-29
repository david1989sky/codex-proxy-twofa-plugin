/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canSendManual, selectWaitingItem } from '../src/task-selection.mjs'

test('manual selection keeps the chosen parallel challenge until it leaves waiting', () => {
  const task = { id: 'task', items: [{ id: 'first', status: 'waiting' }, { id: 'second', status: 'waiting' }] }
  assert.equal(selectWaitingItem(task, 'second'), 'second')
  task.items[1].status = 'succeeded'
  assert.equal(selectWaitingItem(task, 'second'), 'first')
  task.items[0].status = 'skipped'
  assert.equal(selectWaitingItem(task, 'first'), undefined)
})

test('manual input requires a screen belonging to the current task and selected waiting item', () => {
  const task = { id: 'task', items: [{ id: 'first', status: 'waiting' }, { id: 'second', status: 'waiting' }] }
  assert.equal(canSendManual(task, 'second', { taskId: 'task', itemId: 'second' }), true)
  assert.equal(canSendManual(task, 'second', { taskId: 'task', itemId: 'first' }), false)
  assert.equal(canSendManual(task, 'second', { taskId: 'previous', itemId: 'second' }), false)
  task.items[1].status = 'skipped'
  assert.equal(canSendManual(task, 'second', { taskId: 'task', itemId: 'second' }), false)
})
