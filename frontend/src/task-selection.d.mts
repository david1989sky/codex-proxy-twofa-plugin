interface ManualTask { id: string, items: Array<{ id: string, status: string }> }
export function selectWaitingItem(task: ManualTask | undefined, selectedId?: string): string | undefined
export function canSendManual(task: ManualTask | undefined, selectedId: string | undefined, screenTarget: { taskId: string, itemId: string } | undefined): boolean
