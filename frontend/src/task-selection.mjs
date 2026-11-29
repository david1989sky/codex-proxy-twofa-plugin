export function selectWaitingItem(task, selectedId) {
  const waiting = task?.items.filter(item => item.status === 'waiting') || []
  return waiting.find(item => item.id === selectedId)?.id || waiting[0]?.id
}

export function canSendManual(task, selectedId, screenTarget) {
  return !!task && !!selectedId && screenTarget?.taskId === task.id
    && screenTarget.itemId === selectedId
    && task.items.some(item => item.id === selectedId && item.status === 'waiting')
}
